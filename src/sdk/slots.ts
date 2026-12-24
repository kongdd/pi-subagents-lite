export type Slots = { active: number; limit: number };

// Every batch, including nested work, shares the same session capacity.
export function createSlotPool(limit: number) {
	let active = 0;
	const queue: Array<{ batch: Slots; ready: () => void }> = [];
	const available = (batch: Slots) => active < limit && batch.active < batch.limit;

	function acquire(batch: Slots, nested: boolean) {
		active++;
		if (!nested) batch.active++;
		return true;
	}

	function reserve(batch: Slots, signal?: AbortSignal, nested = false) {
		if (signal?.aborted) return false;
		if (nested) {
			// A batch limit covers its top-level tasks only; delegated members use spare session slots.
			// A manager holds a slot while waiting for its reports. Never queue behind it.
			if (active >= limit) return false;
			return acquire(batch, true);
		}
		if (available(batch)) return acquire(batch, false);

		return new Promise<boolean>(resolve => {
			const ready = () => {
				signal?.removeEventListener("abort", cancel);
				resolve(acquire(batch, false));
			};
			const waiter = { batch, ready };
			const cancel = () => {
				const index = queue.indexOf(waiter);
				if (index !== -1) queue.splice(index, 1);
				resolve(false);
			};
			queue.push(waiter);
			signal?.addEventListener("abort", cancel, { once: true });
		});
	}

	function release(batch: Slots, nested = false) {
		active--;
		if (!nested) batch.active--;
		// A full batch must not block other batches with spare capacity.
		const index = queue.findIndex(waiter => available(waiter.batch));
		if (index !== -1) queue.splice(index, 1)[0].ready();
	}

	return { reserve, release, get free() { return limit - active; } };
}
