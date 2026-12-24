import { createHash, randomUUID } from "node:crypto";
import type { createSessionMemberArchive, PendingMove } from "./member-pool.ts";
import type { createTeamPool } from "./team-pool.ts";

type Task = { memberId?: string; id: string; n: number; name: string; role: string; status: string; parentId?: string; resumeId?: string };
type Match = { cwd: string; agent: string };
type Data = { name: string; role: string; latestTaskId?: string; match?: Match; acceptance?: "verified" | "unknown"; summary?: string; modules?: string[] };
type Record = import("./member-store.ts").LifecycleRecord;
type Archive = ReturnType<typeof createSessionMemberArchive>;
type Row = Data & { memberId: string; version: string; archived: boolean; eligible: boolean; reason?: string; resumeIds: string[]; team: boolean; revision?: string };
const LIMIT = 512;
const TTL = 60_000;
const terminal = new Set(["completed", "failed", "partial", "aborted", "skipped"]);
const validText = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 512;
const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

/** Session-owned authority. No method awaits between the final check and mutation. */
export function createReorganization({ teams, tasks, changed, busy, prepareArchive }: {
	teams: ReturnType<typeof createTeamPool>; tasks: () => Task[]; changed: () => void; busy: (resumeId: string) => boolean; prepareArchive?: (resumeIds: string[]) => PendingMove[] | false;
}) {
	let archive: Archive | undefined;
	let disabled = false;
	const saved = new Map<string, Record>();
	const touches = new Map<string, number>();
	const previews = new Map<string, { expires: number; versions: Map<string, string> }>();
	function decode(record: Record): Data {
		if (!validText(record.memberId) || !validText(record.version) || typeof record.archived !== "boolean" ||
			!Buffer.isBuffer(record.data) || record.data.length > 32768 || !Array.isArray(record.resumeIds) ||
			record.resumeIds.length > LIMIT || !record.resumeIds.every(validText)) throw new Error("Invalid lifecycle record.");
		const data = JSON.parse(record.data.toString()) as Data;
		if (!data || !validText(data.name) || !validText(data.role) ||
			(data.latestTaskId !== undefined && !validText(data.latestTaskId)) ||
			(data.acceptance !== undefined && data.acceptance !== "verified" && data.acceptance !== "unknown") ||
			(data.summary !== undefined && (typeof data.summary !== "string" || data.summary.length > 4096)) ||
			(data.modules !== undefined && (!Array.isArray(data.modules) || data.modules.length > 32 || !data.modules.every(validText))) ||
			(data.match !== undefined && (!/^[a-f0-9]{64}$/.test(data.match.cwd) || !/^[a-f0-9]{64}$/.test(data.match.agent)))) throw new Error("Invalid lifecycle data.");
		return data;
	}
	function refresh() {
		if (!archive) return;
		const records = archive.lifecycle();
		if (records.length > LIMIT) throw new Error("Lifecycle limit exceeded.");
		const next = new Map<string, Record>();
		for (const record of records) {
			decode(record);
			if (next.has(record.memberId)) throw new Error("Duplicate lifecycle identity.");
			next.set(record.memberId, record);
		}
		saved.clear(); for (const [id, record] of next) saved.set(id, record);
	}
	function snapshot() {
		refresh();
		const all = tasks(), team = teams.lifecycle();
		let complete = all.length <= LIMIT && team.length <= LIMIT && saved.size <= LIMIT;
		const groups = new Map<string, Task[]>();
		for (const task of all) {
			if (!validText(task.memberId)) { complete = false; continue; }
			if (!validText(task.id) || !validText(task.name) || !validText(task.role) || !Number.isFinite(task.n) || !validText(task.status) ||
				(task.resumeId !== undefined && !validText(task.resumeId))) { complete = false; continue; }
			const group = groups.get(task.memberId) ?? []; group.push(task); groups.set(task.memberId, group);
		}
		const teamMap = new Map(team.map(person => [person.memberId, person]));
		const ids = new Set([...groups.keys(), ...teamMap.keys(), ...saved.keys()]);
		if (ids.size > LIMIT) complete = false;
		const activeParents = new Set(all.filter(t => !terminal.has(t.status)).map(t => t.parentId).filter(Boolean));
		const rows: Row[] = [];
		for (const memberId of ids) {
			const history = (groups.get(memberId) ?? []).sort((a, b) => b.n - a.n || b.id.localeCompare(a.id));
			const person = teamMap.get(memberId), record = saved.get(memberId), data = record && decode(record);
			const latest = history[0];
			const name = person?.name ?? latest?.name ?? data?.name, role = person?.role ?? latest?.role ?? data?.role;
			if (!validText(name) || !validText(role)) { complete = false; continue; }
			const resumeIds = [...new Set([...(record?.resumeIds ?? []), ...history.flatMap(t => t.resumeId ? [t.resumeId] : [])])].sort();
			if (resumeIds.length > LIMIT) complete = false;
			const active = history.some(t => !terminal.has(t.status) || activeParents.has(t.id)) || resumeIds.some(busy);
			const archived = record?.archived ?? person?.archived ?? false;
			// A child task without a live team identity is not an independent member.
			const eligible = !archived && !active && (person ? person.eligible : !data?.match && !history.some(t => t.parentId));
			const latestTaskId = latest?.id ?? person?.latestTaskId ?? data?.latestTaskId;
			const revision = archive?.revision?.(resumeIds);
			const version = digest({ history, person, record: record?.version, resumeIds, revision, occupied: resumeIds.map(id => [id, busy(id), touches.get(id) ?? 0]) });
			rows.push({ memberId, name, role, latestTaskId, match: person?.match ?? data?.match,
				acceptance: (person && "acceptance" in person && (person.acceptance === "verified" || person.acceptance === "unknown") ? person.acceptance : undefined) ?? data?.acceptance,
				summary: person && "summary" in person && typeof person.summary === "string" ? person.summary : latest ? undefined : data?.summary,
				modules: person && "modules" in person && Array.isArray(person.modules) ? person.modules : latest ? undefined : data?.modules, version, archived, eligible,
				reason: eligible ? undefined : archived ? "archived" : active ? "active" : "assigned or unavailable", resumeIds, team: !!person || !!data?.match, revision });
		}
		return { rows, complete };
	}
	function execute(input: unknown) {
		if (disabled) throw new Error("Member authority unavailable.");
		if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid reorganization request.");
		const args = input as { action?: unknown; previewId?: unknown; memberIds?: unknown };
		if (args.action === "preview" && Object.keys(args).length === 1) {
			const { rows, complete: snapshotComplete } = snapshot(), previewId = randomUUID();
			const members = rows.slice(0, LIMIT).map(({ memberId, name, role, version, latestTaskId, archived, eligible, reason }) =>
				({ memberId, name, role, version, latestTaskId, archived, eligible, reason }));
			const complete = snapshotComplete && Buffer.byteLength(JSON.stringify({ previewId, complete: true, members })) < 45 * 1024;
			for (const [id, p] of previews) if (p.expires <= Date.now()) previews.delete(id);
			if (complete) {
				while (previews.size >= 32) previews.delete(previews.keys().next().value!);
				const versions = new Map(members.map(m => [m.memberId, m.version]));
				previews.set(previewId, { versions, expires: Date.now() + TTL });
			}
			return { previewId, complete, members };
		}
		if ((args.action !== "archive" && args.action !== "recall") || Object.keys(args).sort().join(",") !== "action,memberIds,previewId" ||
			!validText(args.previewId) || !Array.isArray(args.memberIds) || !args.memberIds.length || args.memberIds.length > LIMIT ||
			!args.memberIds.every(validText) || new Set(args.memberIds).size !== args.memberIds.length) throw new Error("Invalid reorganization request.");
		const preview = previews.get(args.previewId); previews.delete(args.previewId);
		if (!preview || preview.expires <= Date.now()) throw new Error("Preview unavailable or incomplete.");
		if (args.memberIds.some(id => !preview.versions.has(id))) throw new Error("Unknown preview member.");
		const current = snapshot();
		if (!current.complete) throw new Error("Current snapshot incomplete.");
		const now = new Map(current.rows.map(row => [row.memberId, row]));
		let archived = 0, recalled = 0, skipped = 0;
		for (const id of args.memberIds) {
			const row = now.get(id), target = args.action === "archive";
			if (!row || row.version !== preview.versions.get(id) || row.archived === target || (target && !row.eligible)) { skipped++; continue; }
			const prior = saved.get(id);
			const summary = row.summary && Buffer.byteLength(row.summary) <= 4096 ? row.summary : undefined;
			const data = { name: row.name, role: row.role, latestTaskId: row.latestTaskId, match: row.match,
				acceptance: row.acceptance === "verified" && !summary ? "unknown" as const : row.acceptance,
				summary, modules: row.modules?.filter(validText).slice(0, 32) };
			let bytes = Buffer.from(JSON.stringify(data));
			if (bytes.length > 32768) bytes = Buffer.from(JSON.stringify({ ...data, modules: undefined }));
			const record = { memberId: id, version: randomUUID(), archived: target, data: bytes, resumeIds: row.resumeIds };
			try {
				decode(record);
				const moves = archive && target ? prepareArchive?.(row.resumeIds) : undefined;
				if (moves === false || (archive && !archive.commitLifecycle(record, prior?.version ?? null, row.revision, moves))) {
					skipped++;
					continue;
				}
			} catch { skipped++; continue; }
			saved.set(id, record);
			if (row.team && !teams.archiveMember(id, target)) throw new Error("Team lifecycle changed during commit.");
			if (target) archived++; else recalled++;
		}
		if (archived || recalled) changed();
		return { kept: current.rows.filter(row => !(saved.get(row.memberId)?.archived ?? row.archived)).length, archived, skipped, recalled };
	}
	return {
		execute,
		disable() { disabled = true; previews.clear(); },
		restore(value: ReturnType<typeof createSessionMemberArchive>) {
			value.acquireWriter();
			archive = value; refresh(); previews.clear();
			for (const record of saved.values()) {
				const data = decode(record);
				if (data.match) teams.restoreMember(record.memberId, { ...data, match: data.match, lastTaskId: data.latestTaskId, archived: record.archived });
			}
		},
		isArchived(memberId: string) { return saved.get(memberId)?.archived ?? false; },
		blocks(resumeId: string) { return disabled || [...saved.values()].some(record => record.archived && record.resumeIds.includes(resumeId)); },
		invalidate() { previews.clear(); },
		touch(resumeId: string) { if (validText(resumeId)) touches.set(resumeId, (touches.get(resumeId) ?? 0) + 1); },
		roster() {
			const roster = new Map(teams.masterList().map(({ memberId, name, role }) => [memberId, { memberId, name, role }]));
			for (const record of saved.values()) if (record.archived && !roster.has(record.memberId)) {
				const { name, role } = decode(record); roster.set(record.memberId, { memberId: record.memberId, name, role });
			}
			return [...roster.values()];
		},
	};
}
