import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type MemberScope = { session: string; cwd: string };
export type StoredMember = { id: string; checkpoint: Buffer; metadata: Buffer };
export type MemberClaim = StoredMember & { token: string };
export type MemberMove = StoredMember & { source?: { index: string; data: string } };
export type LifecycleRecord = { memberId: string; version: string; archived: boolean; data: Buffer; resumeIds: string[] };

// Session and canonical cwd are supplied by the caller. Hashing avoids storing their paths in the index.
function scopeKey(scope: MemberScope): string {
	return createHash("sha256").update(JSON.stringify([scope.session, scope.cwd])).digest("hex");
}

/** Open a private archive. The first put for a key wins until it is removed. */
export function openMemberStore(path: string) {
	const file = resolve(path);
	const dir = dirname(file);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const directory = lstatSync(dir);
	if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 ||
		(typeof process.getuid === "function" && directory.uid !== process.getuid())) {
		throw new Error(`Archive directory must be private and owned by the current user: ${dir}`);
	}

	// Pre-create the database without following links; SQLite creates its sidecars in the private directory.
	const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 ||
			(typeof process.getuid === "function" && stat.uid !== process.getuid())) {
			throw new Error(`Archive must be a private regular file: ${file}`);
		}
		fchmodSync(fd, 0o600);
	} finally {
		closeSync(fd);
	}

	const db = new DatabaseSync(file);
	let writer: DatabaseSync | undefined;
	try {
		db.exec(`PRAGMA busy_timeout = 5000;
			CREATE TABLE IF NOT EXISTS members (key TEXT PRIMARY KEY, bytes BLOB NOT NULL);
			CREATE TABLE IF NOT EXISTS session_members (
				scope TEXT NOT NULL, id TEXT NOT NULL, checkpoint BLOB NOT NULL,
				metadata BLOB NOT NULL, claim TEXT, PRIMARY KEY (scope, id)
			);
			CREATE TABLE IF NOT EXISTS session_tasks (
				scope TEXT NOT NULL, id TEXT NOT NULL, metadata BLOB NOT NULL, PRIMARY KEY (scope, id)
			);
			CREATE TABLE IF NOT EXISTS lifecycle (scope TEXT NOT NULL, memberId TEXT NOT NULL, version TEXT NOT NULL, archived INTEGER NOT NULL, data BLOB NOT NULL, resumes TEXT NOT NULL, PRIMARY KEY(scope, memberId));
			CREATE TABLE IF NOT EXISTS blocked (scope TEXT NOT NULL, id TEXT NOT NULL, memberId TEXT NOT NULL, PRIMARY KEY(scope, id, memberId));
			CREATE TABLE IF NOT EXISTS member_revision (scope TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(scope, id));
			CREATE TRIGGER IF NOT EXISTS member_claim_revision AFTER UPDATE OF claim ON session_members BEGIN
				INSERT INTO member_revision VALUES (OLD.scope, OLD.id, 1) ON CONFLICT(scope, id) DO UPDATE SET revision = revision + 1;
			END;`);
		const rememberTask = db.prepare("INSERT INTO session_tasks (scope, id, metadata) VALUES (?, ?, ?) ON CONFLICT(scope, id) DO NOTHING");
		const listTasks = db.prepare("SELECT id, metadata FROM session_tasks WHERE scope = ? ORDER BY id");
		const insert = db.prepare("INSERT INTO members (key, bytes) VALUES (?, ?) ON CONFLICT(key) DO NOTHING");
		const select = db.prepare("SELECT bytes FROM members WHERE key = ?");
		const keys = db.prepare("SELECT key FROM members ORDER BY key");
		const remove = db.prepare("DELETE FROM members WHERE key = ?");
		const saveMember = db.prepare("INSERT INTO session_members (scope, id, checkpoint, metadata) VALUES (?, ?, ?, ?) ON CONFLICT(scope, id) DO NOTHING");
		const listMembers = db.prepare("SELECT id, metadata FROM session_members WHERE scope = ? AND claim IS NULL ORDER BY id");
		const peekMember = db.prepare("SELECT checkpoint, metadata FROM session_members WHERE scope = ? AND id = ? AND claim IS NULL");
		const readMemberCheckpoint = db.prepare(`SELECT
			CASE WHEN metadata <> ? THEN 'changed' WHEN claim IS NOT NULL THEN 'claimed' END AS unavailable,
			CASE WHEN metadata = ? AND claim IS NULL THEN checkpoint END AS checkpoint
			FROM session_members WHERE scope = ? AND id = ?`);
		const claimMember = db.prepare("UPDATE session_members SET claim = ? WHERE scope = ? AND id = ? AND claim IS NULL AND NOT EXISTS (SELECT 1 FROM blocked WHERE blocked.id = session_members.id AND blocked.scope = session_members.scope) RETURNING checkpoint, metadata");
		const releaseMember = db.prepare("UPDATE session_members SET claim = NULL WHERE scope = ? AND id = ? AND claim = ?");
		const consumeMember = db.prepare("DELETE FROM session_members WHERE scope = ? AND id = ? AND claim = ?");
		const replaceMember = db.prepare("UPDATE session_members SET id = ?, checkpoint = ?, metadata = ?, claim = NULL WHERE scope = ? AND id = ? AND claim = ?");
		function peek(key: string): Buffer | undefined {
			const row = select.get(key) as { bytes: Uint8Array } | undefined;
			return row ? Buffer.from(row.bytes) : undefined;
		}
		return {
			acquireWriter(scope: MemberScope) {
				if (writer) throw new Error("Writer lease already held.");
				const lockFile = `${file}.${scopeKey(scope)}.writer`;
				const lockFd = openSync(lockFile, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
				try {
					const stat = fstatSync(lockFd);
					if (!stat.isFile() || stat.nlink !== 1 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Invalid writer lease file.");
					fchmodSync(lockFd, 0o600);
				} finally { closeSync(lockFd); }
				const lease = new DatabaseSync(lockFile);
				try { lease.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE"); writer = lease; }
				catch (error) { lease.close(); throw error; }
			},
			lifecycle(scope: MemberScope): LifecycleRecord[] {
				const rows = db.prepare("SELECT memberId, version, archived, data, resumes FROM lifecycle WHERE scope = ?").all(scopeKey(scope)) as { memberId: string; version: string; archived: number; data: Uint8Array; resumes: string }[];
				return rows.map(row => ({ memberId: row.memberId, version: row.version, archived: !!row.archived, data: Buffer.from(row.data), resumeIds: JSON.parse(row.resumes) }));
			},
			isBlocked(id: string) { return !!db.prepare("SELECT 1 FROM blocked WHERE id = ? LIMIT 1").get(id); },
			revision(scope: MemberScope, ids: string[]) {
				const query = db.prepare("SELECT revision FROM member_revision WHERE scope = ? AND id = ?");
				const key = scopeKey(scope);
				return ids.map(id => [id, (query.get(key, id) as { revision: number } | undefined)?.revision ?? 0]);
			},
			commitLifecycle(scope: MemberScope, record: LifecycleRecord, expectedVersion: string | null, expectedRevision?: string, moves: MemberMove[] = []): boolean {
				const key = scopeKey(scope);
				db.exec("BEGIN IMMEDIATE");
				try {
					const current = db.prepare("SELECT version FROM lifecycle WHERE scope = ? AND memberId = ?").get(key, record.memberId) as { version: string } | undefined;
					const revisions = db.prepare("SELECT revision FROM member_revision WHERE scope = ? AND id = ?");
					const revision = JSON.stringify(record.resumeIds.map(id => [id, (revisions.get(key, id) as { revision: number } | undefined)?.revision ?? 0]));
					const members = db.prepare("SELECT id, metadata, claim FROM session_members WHERE scope = ?").all(key) as { id: string; metadata: Uint8Array; claim: string | null }[];
					const conflict = members.some(row => {
						let memberId: unknown;
						try { memberId = JSON.parse(Buffer.from(row.metadata).toString()).memberId; } catch { return record.resumeIds.includes(row.id); }
						return (memberId === record.memberId || record.resumeIds.includes(row.id)) && (row.claim !== null || !record.resumeIds.includes(row.id));
					});
					if ((current?.version ?? null) !== expectedVersion || conflict || (expectedRevision !== undefined && revision !== expectedRevision)) { db.exec("ROLLBACK"); return false; }
					// A foreground checkpoint and its archive flag must move together, or not at all.
					for (const { id, checkpoint, metadata, source } of moves) {
						if (!record.archived || !record.resumeIds.includes(id) ||
							(source && (!remove.run(source.data).changes || !remove.run(source.index).changes)) ||
							!saveMember.run(key, id, checkpoint, metadata).changes) {
							db.exec("ROLLBACK");
							return false;
						}
					}
					db.prepare("INSERT INTO lifecycle VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(scope, memberId) DO UPDATE SET version=excluded.version, archived=excluded.archived, data=excluded.data, resumes=excluded.resumes").run(key, record.memberId, record.version, Number(record.archived), record.data, JSON.stringify(record.resumeIds));
					db.prepare("DELETE FROM blocked WHERE scope = ? AND memberId = ?").run(key, record.memberId);
					if (record.archived) for (const id of record.resumeIds) db.prepare("INSERT INTO blocked VALUES (?, ?, ?)").run(key, id, record.memberId);
					db.exec("COMMIT"); return true;
				} catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
			},
			rememberTask(scope: MemberScope, id: string, metadata: Buffer): boolean {
				return rememberTask.run(scopeKey(scope), id, metadata).changes === 1;
			},
			listTasks(scope: MemberScope): { id: string; metadata: Buffer }[] {
				return (listTasks.all(scopeKey(scope)) as { id: string; metadata: Uint8Array }[])
					.map(row => ({ id: row.id, metadata: Buffer.from(row.metadata) }));
			},
			/** Atomically persist a completed checkpoint and its list metadata; never overwrite an existing id. */
			saveMember(scope: MemberScope, member: StoredMember): boolean {
				return saveMember.run(scopeKey(scope), member.id, member.checkpoint, member.metadata).changes === 1;
			},
			/** List only unclaimed members, without loading checkpoint histories. */
			listMembers(scope: MemberScope): { id: string; metadata: Buffer }[] {
				return (listMembers.all(scopeKey(scope)) as { id: string; metadata: Uint8Array }[])
					.map(row => ({ id: row.id, metadata: Buffer.from(row.metadata) }));
			},
			/** Inspect an available member; claimMember must still succeed before use. */
			peekMember(scope: MemberScope, id: string): StoredMember | undefined {
				const row = peekMember.get(scopeKey(scope), id) as { checkpoint: Uint8Array; metadata: Uint8Array } | undefined;
				return row && { id, checkpoint: Buffer.from(row.checkpoint), metadata: Buffer.from(row.metadata) };
			},
			/** Read the listed checkpoint only. The caller's metadata contains a fresh job ID on each continuation. */
			readMemberCheckpoint(scope: MemberScope, id: string, metadata: Buffer) {
				const row = readMemberCheckpoint.get(metadata, metadata, scopeKey(scope), id) as
					{ unavailable: "claimed" | "changed"; checkpoint: null } |
					{ unavailable: null; checkpoint: Uint8Array } | undefined;
				if (!row) return { unavailable: "missing" } as const;
				return row.unavailable ? { unavailable: row.unavailable } : { checkpoint: Buffer.from(row.checkpoint) };
			},
			/** Claim once without retaining a database transaction while the worker runs. */
			claimMember(scope: MemberScope, id: string): MemberClaim | undefined {
				const token = randomUUID();
				const row = claimMember.get(token, scopeKey(scope), id) as { checkpoint: Uint8Array; metadata: Uint8Array } | undefined;
				return row && { id, token, checkpoint: Buffer.from(row.checkpoint), metadata: Buffer.from(row.metadata) };
			},
			/** Return the original checkpoint only when the claim token still matches. */
			releaseMember(scope: MemberScope, id: string, token: string): boolean {
				return releaseMember.run(scopeKey(scope), id, token).changes === 1;
			},
			/** Consume a completed claim when there is no replacement checkpoint. */
			consumeMember(scope: MemberScope, id: string, token: string): boolean {
				return consumeMember.run(scopeKey(scope), id, token).changes === 1;
			},
			/** Replace the claimed checkpoint atomically; a conflicting new id leaves the claim intact. */
			replaceMember(scope: MemberScope, id: string, token: string, member: StoredMember): boolean {
				return replaceMember.run(member.id, member.checkpoint, member.metadata, scopeKey(scope), id, token).changes === 1;
			},
			peek,
			put(key: string, bytes: Buffer): void {
				insert.run(key, bytes);
			},
			take(key: string): Buffer | undefined {
				db.exec("BEGIN IMMEDIATE");
				try {
					const bytes = peek(key);
					if (bytes) remove.run(key);
					db.exec("COMMIT");
					return bytes;
				} catch (error) {
					try { db.exec("ROLLBACK"); } catch { /* Preserve the original error. */ }
					throw error;
				}
			},
			list(): string[] {
				return (keys.all() as { key: string }[]).map(row => row.key);
			},
			remove(key: string): void {
				remove.run(key);
			},
			close(): void {
				writer?.close();
				db.close();
			},
		};
	} catch (error) {
		db.close();
		throw error;
	}
}
