// A task cancellation owns the whole session. An interrupt owns only the current run.
export class TaskFlow {
	private gate?: ReturnType<typeof Promise.withResolvers<void>>;
	private stopped = false;
	private urgent?: { text: string; ack: (ok: boolean) => void };
	private waiting = false;

	constructor(
		private abortRun: (text: string) => void,
		private notify: (event: "control" | "paused" | "continued") => void,
	) {}

	get state(): "running" | "pausing" | "paused" | "interrupting" {
		if (this.urgent) return "interrupting";
		if (this.gate) return this.waiting ? "paused" : "pausing";
		return "running";
	}

	private checkRunning() {
		if (this.stopped || this.state !== "running") throw new Error("Task is not accepting control requests.");
	}

	pause() {
		this.checkRunning();
		this.gate = Promise.withResolvers<void>();
		this.notify("control");
	}

	// Never suspend a running tool. The SDK calls this at a request or turn boundary.
	boundary() {
		if (!this.gate) return;
		this.waiting = true;
		this.notify("paused");
		return this.gate.promise;
	}

	resume() {
		if (!this.gate) throw new Error("Task is not paused.");
		this.gate.resolve();
		this.gate = undefined;
		this.waiting = false;
		this.notify("continued");
	}

	interrupt(text: string) {
		this.checkRunning();
		const receipt = Promise.withResolvers<boolean>();
		this.urgent = { text, ack: receipt.resolve };
		try {
			this.abortRun(text);
			this.notify("control");
		} catch (error) {
			this.urgent = undefined;
			throw error;
		}
		return receipt.promise;
	}

	get instruction() { return this.urgent; }

	delivered() {
		this.urgent?.ack(true);
		this.urgent = undefined;
	}

	close() {
		this.stopped = true;
		this.gate?.resolve();
		this.urgent?.ack(false);
		this.urgent = undefined;
	}
}

export const taskFlows = new WeakMap<object, TaskFlow>();
