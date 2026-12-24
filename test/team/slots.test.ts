import { expect, test } from "bun:test";
import { createSlotPool } from "../../src/sdk/slots.ts";

test("nested delegation ignores a full batch but shares the global ceiling", async () => {
	const pool = createSlotPool(3);
	const batch = { active: 0, limit: 2 };
	expect(await pool.reserve(batch)).toBe(true);
	expect(await pool.reserve(batch)).toBe(true);
	expect(await pool.reserve(batch, undefined, true)).toBe(true);
	expect(pool.free).toBe(0);
	expect(await pool.reserve(batch, undefined, true)).toBe(false);
	pool.release(batch, true);
	pool.release(batch);
	expect(batch.active).toBe(1);
	expect(pool.free).toBe(2);
	pool.release(batch);
	expect(batch.active).toBe(0);
	expect(pool.free).toBe(3);
});

test("nested and top-level releases wake queued top-level work without going over limit", async () => {
	const pool = createSlotPool(2);
	const batch = { active: 0, limit: 2 };
	expect(await pool.reserve(batch)).toBe(true);
	expect(await pool.reserve(batch)).toBe(true);
	const waiting = pool.reserve(batch) as Promise<boolean>;
	expect(await pool.reserve(batch, undefined, true)).toBe(false);
	pool.release(batch);
	expect(await waiting).toBe(true);
	expect(pool.free).toBe(0);
	expect(batch.active).toBe(2);
	pool.release(batch);
	expect(batch.active).toBe(1);
	expect(pool.free).toBe(1);
});
