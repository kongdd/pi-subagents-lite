// Herdr runs this file with Node on the machine that owns the parent terminal.
// Keep the wire protocol independent of Pi and of the worker process layout.
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, rmdir, unlink } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { stripVTControlCharacters } from "node:util";

const validId = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const payloadActions = new Set(["draft", "steer", "interrupt", "room", "role", "say", "moderate", "cancel-snapshot", "transfer", "members"]);
const validAction = value => value === "status" || value === "cancel" || value === "cancel-dead" || value === "pause" || value === "continue" || payloadActions.has(value);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Membership is current presentation state, never task authority or historical lineage.
export function publicMemberState(memberId, state) {
	if (!validId(memberId) || !isObject(state) ||
		!(state.managerId === null || validId(state.managerId)) || typeof state.assignable !== "boolean") return;
	const { managerId, memberState, standbyReason, assignable } = state;
	if (memberState === "busy") {
		if (assignable || standbyReason !== undefined) return;
	} else if (memberState === "standby") {
		if (managerId === null || (standbyReason !== undefined && standbyReason !== "assigned")) return;
	} else if (memberState === "available") {
		if (managerId !== null || !assignable || (standbyReason !== undefined && standbyReason !== "released" && standbyReason !== "team-ended")) return;
	} else if (memberState === "archived") {
		if (managerId !== null || assignable || standbyReason !== undefined) return;
	} else return;
	return { managerId, memberState, assignable, ...(standbyReason !== undefined && { standbyReason }) };
}
const maxRequest = 64 * 1024;
const maxReply = 512 * 1024;

export function validMembersPayload(payload) {
	if (!isObject(payload)) return false;
	const keys = Object.keys(payload);
	if (payload.action === "preview") return keys.length === 1;
	return (payload.action === "archive" || payload.action === "recall") && keys.length === 3 &&
		validId(payload.previewId) && Array.isArray(payload.memberIds) &&
		payload.memberIds.every(validId) && new Set(payload.memberIds).size === payload.memberIds.length;
}

export function publicMembersResult(action, result) {
	if (!isObject(result)) return;
	if (action === "preview") {
		if (!validId(result.previewId) || typeof result.complete !== "boolean" || !Array.isArray(result.members)) return;
		const members = result.members.map(member => {
			if (!isObject(member) || !validId(member.memberId) ||
				![member.name, member.role, member.version].every(value => typeof value === "string") ||
				(member.latestTaskId !== undefined && !validId(member.latestTaskId)) ||
				typeof member.archived !== "boolean" || typeof member.eligible !== "boolean" ||
				(member.archived && member.eligible) ||
				(member.reason !== undefined && typeof member.reason !== "string")) return;
			const { memberId, name, role, version, latestTaskId, archived, eligible, reason } = member;
			return { memberId, name, role, version, ...(latestTaskId !== undefined && { latestTaskId }), archived, eligible, ...(reason !== undefined && { reason }) };
		});
		if (members.includes(undefined) || new Set(members.map(member => member.memberId)).size !== members.length) return;
		return { previewId: result.previewId, complete: result.complete, members };
	}
	if (action !== "archive" && action !== "recall") return;
	const { kept, archived, skipped, recalled } = result;
	if (![kept, archived, skipped, recalled].every(value => Number.isSafeInteger(value) && value >= 0)) return;
	return { kept, archived, skipped, recalled };
}

function validPayload(action, payload) {
	if (action === "members") return validMembersPayload(payload);
	return isObject(payload) && (action !== "transfer" || (
		Object.keys(payload).length === 2 &&
		Object.hasOwn(payload, "leaderId") && Object.hasOwn(payload, "expectedParentId") &&
		(payload.leaderId === null || validId(payload.leaderId)) &&
		(payload.expectedParentId === null || validId(payload.expectedParentId))
	));
}

const isTaskNumber = value => Number.isSafeInteger(value) && value > 0;
const isTransferAck = data => data.ok === true && isTaskNumber(data.target) && (data.leader === null || isTaskNumber(data.leader));

function endpoint(session, parent) {
	if (!validId(session) || typeof parent !== "string" || !/^t[0-9a-z]{1,99}$/.test(parent)) {
		throw new Error("Invalid SDK control endpoint");
	}
	// Keep AF_UNIX paths short. TMPDIR and HOME can differ in an SSH shell.
	const key = createHash("sha256").update(`${session}:${parent}`).digest("hex").slice(0, 32);
	return `/tmp/pi-lite-sdk-${process.getuid()}-${key}`;
}

// One request and one response per connection. A hard deadline also bounds slow readers.
function readLine(socket, limit) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => socket.destroy(), 2000);
		const chunks = [];
		let size = 0;
		socket.once("close", () => {
			clearTimeout(timer);
			reject(new Error("SDK control disconnected"));
		});
		socket.on("error", () => socket.destroy());
		socket.on("data", function read(chunk) {
			size += chunk.length;
			const newline = chunk.indexOf(10);
			if (size > limit + 1 || (newline >= 0 && newline !== chunk.length - 1)) return socket.destroy();
			if (newline < 0) {
				chunks.push(chunk);
				return;
			}
			socket.off("data", read);
			chunks.push(chunk.subarray(0, newline));
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			} catch {
				socket.destroy();
			}
		});
	});
}

function preview(value, bytes, multiline = false) {
	if (typeof value !== "string") return;
	const text = stripVTControlCharacters(value.slice(0, bytes + 1))
		.replace(multiline ? /(?!\n)[\p{Cc}\p{Cf}\p{Cs}]/gu : /[\p{Cc}\p{Cf}\p{Cs}]+/gu, " ");
	if (Buffer.byteLength(text) <= bytes) return text;
	const prefix = Buffer.from(text).subarray(0, bytes - 3).toString("utf8").replace(/�$/, "");
	return prefix + "…";
}

// Allow only navigation/search fields; never serialize arbitrary tool arguments.
// Suppress suspicious values rather than trying to reveal part of a credential.
const sensitive = /(?:password|passwd|secret|token|api[_-]?key|authorization|credential|private[_-]?key|bearer\s|(?:sk|ghp|github_pat)[-_][a-z0-9])/i;
function toolArguments(name, args) {
	if (!isObject(args)) return;
	const allowed = {
		ls: ["path", "limit"], find: ["pattern", "path", "limit"],
		read: ["path", "offset", "limit"],
		grep: ["pattern", "path", "glob", "ignoreCase", "literal", "context", "limit"],
	};
	if (!Object.hasOwn(allowed, name)) return;
	const fields = allowed[name];
	const parts = [];
	for (const key of fields) {
		const value = args[key];
		if (typeof value === "string") {
			if (!value || /[\r\n]/.test(value) || sensitive.test(value)) continue;
			parts.push(`${key}=${JSON.stringify(preview(value, 256))}`);
		} else if (typeof value === "boolean" || (Number.isSafeInteger(value) && value >= 0)) {
			parts.push(`${key}=${value}`);
		}
	}
	return parts.join(" ") || undefined;
}

const roomStates = new Set(["running", "paused", "completed", "aborted", "failed"]);
const messageKinds = new Set(["speak", "reply", "agree", "challenge", "summary"]);
const isSeat = value => Number.isSafeInteger(value) && value >= 0;
const isText = value => typeof value === "string";

// Prompts and speeches are public inside a room; any other field stays out of the wire protocol.
function publicRoom(room) {
	if (!isObject(room) || !validId(room.id) || !isText(room.topic) || !roomStates.has(room.state)) return;
	if (room.active !== null && !isSeat(room.active)) return;
	if (!Array.isArray(room.roles) || !Array.isArray(room.messages) || typeof room.more !== "boolean") return;
	const roles = room.roles.map(publicRole);
	const messages = room.messages.map(publicMessage);
	if (roles.includes(undefined) || messages.includes(undefined)) return;
	return { id: room.id, topic: room.topic, state: room.state, active: room.active, roles, messages, more: room.more };
}

function publicRole(role) {
	if (!isObject(role)) return;
	const { seat, name, role: title, avatar, model, thinkingLevel, systemPrompt, instructions } = role;
	if (!isSeat(seat) || ![name, title, avatar, model, thinkingLevel, systemPrompt, instructions].every(isText)) return;
	return { seat, name, role: title, avatar, model, thinkingLevel, systemPrompt, instructions };
}

function publicMessage(message) {
	if (!isObject(message)) return;
	const { id, round, from, kind, text } = message;
	const to = message.to ?? undefined;
	const replyTo = message.replyTo ?? undefined;
	if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(round) || round < 1) return;
	if (!(from === -1 || isSeat(from)) || !messageKinds.has(kind) || !isText(text)) return;
	if (to !== undefined && !isSeat(to)) return;
	if (replyTo !== undefined && !(Number.isSafeInteger(replyTo) && replyTo >= 1)) return;
	return { id, round, from, kind, text, ...(to !== undefined && { to }), ...(replyTo !== undefined && { replyTo }) };
}

function publicCommand(action, id, data, payload) {
	if (action === "members") {
		if (data?.status !== "idle") return { id, status: "idle", error: "Invalid members reply" };
		if (typeof data.error === "string" && data.error.trim() && data.ok === undefined) return { id, status: "idle", error: preview(data.error, 512) };
		let result = data.ok === true && data.error === undefined && publicMembersResult(payload.action, data.result);
		if (result && payload.action !== "preview" && (payload.action === "archive"
			? result.recalled !== 0 || result.archived + result.skipped !== payload.memberIds.length
			: result.archived !== 0 || result.recalled + result.skipped !== payload.memberIds.length)) result = undefined;
		return result ? { id, status: "idle", ok: true, result } : { id, status: "idle", error: "Invalid members reply" };
	}
	if (!validId(data?.status)) return null;
	const head = { id, status: data.status };
	if (typeof data.error === "string") return { ...head, error: preview(data.error, 512) };
	if (action === "transfer") {
		return isTransferAck(data) ? { ...head, ok: true, target: data.target, leader: data.leader }
			: { ...head, error: "Invalid transfer reply" };
	}
	if (action !== "room") {
		const command = ["steer", "interrupt", "pause", "continue", "cancel-snapshot"].includes(action);
		return data.ok === true ? { ...head, ok: true } : { ...head, error: command ? "Invalid instruction reply" : "Invalid discussion reply" };
	}
	const room = publicRoom(data.room);
	return room ? { ...head, room } : { ...head, error: "Invalid room snapshot" };
}

// Only public chat text and tool metadata cross the socket. Join by call ID, not
// by order: tools from one turn may finish in parallel and in any order.
function activity(data) {
	if (!Array.isArray(data.history)) return {};
	const calls = [], messages = [], results = new Map();
	let turn = 0, model = data.model;
	for (const [index, message] of data.history.entries()) {
		if (message.role === "toolResult") {
			results.set(message.toolCallId, message.isError ? "failed" : "done");
			continue;
		}
		if (message.role !== "assistant" && message.role !== "user") continue;
		const assistant = message.role === "assistant";
		if (assistant) {
			turn++;
			if (message.model) model = message.provider ? `${message.provider}/${message.model}` : message.model;
		}
		const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
		const text = [];
		for (const part of parts) {
			if (assistant && part.type === "toolCall") {
				const raw = part.name === "bash" ? part.arguments?.command : undefined;
				const command = typeof raw === "string" && !sensitive.test(raw) ? raw : undefined;
				const args = toolArguments(part.name, part.arguments);
				calls.push({ index, turn, id: part.id, name: part.name, command, args });
			}
			if (part.type === "text" && part.text?.trim()) text.push(part.text);
		}
		if (text.length) messages.push({ index, role: message.role, text });
	}
	for (const note of data.instructions ?? []) {
		if (!isSeat(note.index) || !["queued", "delivered", "missed"].includes(note.state)) continue;
		messages.push({ index: note.index - 0.5, role: "user", text: [note.text], delivery: note.state });
	}

	if (data.instructions?.length) messages.sort((a, b) => a.index - b.index);

	// Keep even escaped JSON under maxReply. Report totals so a partial history is explicit.
	const pending = data.status === "running" ? "running" : "unknown";
	const tools = calls.slice(-256).map(({ index, turn, id, name, command, args }, i, recent) => ({
		index, turn, name: preview(name, 128), status: results.get(id) ?? pending,
		command: preview(command, i >= recent.length - 12 ? 2048 : 160, true),
		args: preview(args, i >= recent.length - 12 ? 1024 : 160),
	}));
	const chats = messages.slice(-48).map(({ index, role, text, delivery }) => ({
		index, role, delivery, text: preview(text.join("\n"), 3072, true),
	}));
	return {
		model: preview(data.activeModel || model, 256), nextModel: preview(data.nextModel, 256) ?? "",
		quotaPaused: data.quotaPaused === true, tools, chats, toolCount: calls.length, chatCount: messages.length,
	};
}

// Only expose bounded tool previews, never raw argument objects, results or error stacks.
function publicResult(action, id, data, payload) {
	if (action !== "status" && action !== "cancel" && action !== "cancel-dead") return publicCommand(action, id, data, payload);
	if (!validId(data?.status)) return null;
	if (action === "cancel-dead" && typeof data.error === "string") return { id, status: data.status, error: preview(data.error, 512) };
	if (action === "cancel" || action === "cancel-dead") return { id, status: data.status };
	return {
		id, status: data.status,
		parentId: validId(data.parentId) ? data.parentId : undefined,
		memberId: validId(data.memberId) ? data.memberId : undefined,
		...publicMemberState(data.memberId, data),
		n: Number.isSafeInteger(data.n) ? data.n : undefined,
		agent: preview(data.agent, 160), task: preview(data.task, 1024),
		action: preview(data.action, 512), elapsed: preview(data.elapsed, 32),
		turns: Number.isSafeInteger(data.turns) ? data.turns : undefined,
		contextPercent: Number.isFinite(data.contextPercent) ? data.contextPercent : undefined,
		answer: preview(data.answer, 4096),
		canSteer: data.canSteer === true, repeated: data.repeated === true,
		flow: ["running", "pausing", "paused", "interrupting"].includes(data.flow) ? data.flow : undefined,
		...activity(data),
	};
}

function reply(action, id, data, payload) {
	const result = publicResult(action, id, data, payload);
	const line = JSON.stringify(result) + "\n";
	if (Buffer.byteLength(line) <= maxReply) return line;
	return JSON.stringify({ id, status: result?.status, error: "Reply exceeds size limit" }) + "\n";
}

export async function startSdkControl(session, parent, handle) {
	const dir = endpoint(session, parent);
	const path = dir + "/control";
	const peers = new Set();
	let closing;

	async function serve(socket) {
		const frame = await readLine(socket, maxRequest);
		if (closing || socket.destroyed || !Array.isArray(frame)) return socket.destroy();
		const [action, target, id, owner, payload] = frame;
		const write = payloadActions.has(action);
		if (!validAction(action) || !validId(id) || (action === "members" && id !== "roster") || target !== session || owner !== parent) return socket.destroy();
		if (frame.length !== (write ? 5 : 4) || (write && !validPayload(action, payload))) return socket.destroy();
		const data = await handle(write ? { action, id, payload } : { action, id });
		if (!closing && !socket.destroyed) socket.end(reply(action, id, data, payload));
	}

	const server = createServer(socket => {
		if (closing || peers.size >= 16) return socket.destroy();
		peers.add(socket);
		socket.once("close", () => peers.delete(socket));
		void serve(socket).catch(() => socket.destroy());
	});

	function close() {
		return closing ??= Promise.resolve().then(async () => {
			for (const socket of peers) socket.destroy();
			if (server.listening) await new Promise(resolve => server.close(resolve));
			// Node normally unlinks its socket on close. Some runtimes leave it behind.
			await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
			await rmdir(dir);
		});
	}

	// Exclusive creation prevents a second master from taking over an existing endpoint.
	await mkdir(dir, { mode: 0o700 });
	try {
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, 16, () => {
				server.off("error", reject);
				resolve();
			});
		});
		server.on("error", () => void close().catch(() => {}));
		server.unref();
		await chmod(path, 0o600);
		return { close };
	} catch (error) {
		await close();
		throw error;
	}
}

function parsePayload(action, body) {
	let payload;
	try {
		payload = JSON.parse(body);
	} catch {
		throw new Error("Invalid arguments");
	}
	if (!validPayload(action, payload)) throw new Error("Invalid arguments");
	return payload;
}

async function main(args) {
	const [action, session, id, parent, body] = args;
	const write = payloadActions.has(action);
	if (args.length !== (write ? 5 : 4) || !validAction(action) || !validId(id) || (action === "members" && id !== "roster")) throw new Error("Invalid arguments");
	const payload = write ? parsePayload(action, body) : undefined;
	const dir = endpoint(session, parent);
	const path = dir + "/control";
	const folder = await lstat(dir);
	const file = await lstat(path);
	if (!folder.isDirectory() || !file.isSocket() ||
		[folder, file].some(stat => stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
		throw new Error("Unsafe endpoint");
	}
	const socket = createConnection(path);
	try {
		const response = readLine(socket, maxReply);
		socket.write(JSON.stringify(write ? [action, session, id, parent, payload] : [action, session, id, parent]) + "\n");
		const result = await response;
		if (result?.id !== id || !validId(result.status)) throw new Error("SDK task is unavailable");
		if (action === "members") {
			const projected = publicCommand(action, id, result, payload);
			if (result.status !== "idle" || (result.ok !== true && !(typeof result.error === "string" && result.error.trim())) ||
				(result.ok === true && projected.error)) throw new Error("SDK members was not acknowledged");
			console.log(JSON.stringify(projected));
			return;
		}
		if (action === "transfer" && !isTransferAck(result) && !(typeof result.error === "string" && result.error.trim())) {
			throw new Error("SDK transfer was not acknowledged");
		}
		console.log(JSON.stringify(result));
	} finally {
		socket.destroy();
	}
}

if (import.meta.main) {
	main(process.argv.slice(2)).catch(() => {
		console.error("SDK task unavailable or no longer active");
		process.exitCode = 1;
	});
}
