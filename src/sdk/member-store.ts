import { constants, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
	try {
		db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS members (key TEXT PRIMARY KEY, bytes BLOB NOT NULL)");
		const insert = db.prepare("INSERT INTO members (key, bytes) VALUES (?, ?) ON CONFLICT(key) DO NOTHING");
		const select = db.prepare("SELECT bytes FROM members WHERE key = ?");
		const keys = db.prepare("SELECT key FROM members ORDER BY key");
		const remove = db.prepare("DELETE FROM members WHERE key = ?");
		function peek(key: string): Buffer | undefined {
			const row = select.get(key) as { bytes: Uint8Array } | undefined;
			return row ? Buffer.from(row.bytes) : undefined;
		}
		return {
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
				db.close();
			},
		};
	} catch (error) {
		db.close();
		throw error;
	}
}
