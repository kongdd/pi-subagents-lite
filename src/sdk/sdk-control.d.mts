export type SdkControlAction = "status" | "cancel" | "cancel-dead" | "steer" | "interrupt" | "pause" | "continue" | "room" | "role" | "say" | "moderate";

export interface SdkControlRequest {
	action: SdkControlAction;
	id: string;
	payload?: Record<string, unknown>;
}

export interface SdkControlData {
	status: string;
	parentId?: string;
	n?: number;
	agent?: string;
	task?: string;
	action?: string;
	elapsed?: string;
	turns?: number;
	contextPercent?: number;
	answer?: string;
	model?: string;
	activeModel?: string;
	nextModel?: string;
	quotaPaused?: boolean;
	canSteer?: boolean;
	flow?: "running" | "pausing" | "paused" | "interrupting";
	repeated?: boolean;
	instructions?: { index: number; text: string; state: "queued" | "delivered" | "missed" }[];
	history?: import("@earendil-works/pi-ai").Message[];
	ok?: boolean;
	error?: string;
	room?: unknown;
}

type Result = SdkControlData | undefined;

export function startSdkControl(
	session: string,
	parent: string,
	handle: (request: SdkControlRequest) => Result | Promise<Result>,
): Promise<{ close(): Promise<void> }>;
