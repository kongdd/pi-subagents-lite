export type SdkControlAction = "status" | "cancel" | "cancel-dead" | "steer" | "interrupt" | "pause" | "continue" | "room" | "role" | "say" | "moderate" | "transfer" | "members";

export type SdkControlRequest =
	| { action: Exclude<SdkControlAction, "transfer" | "members">; id: string; payload?: Record<string, unknown> }
	| { action: "transfer"; id: string; payload: { leaderId: string | null; expectedParentId: string | null } }
	| { action: "members"; id: "roster"; payload: MembersPayload };

export type MembersPayload = { action: "preview" } | { action: "archive" | "recall"; previewId: string; memberIds: string[] };
export function validMembersPayload(payload: unknown): payload is MembersPayload;
export function publicMembersResult(action: string, result: unknown): unknown;

export type MemberState =
	| { managerId: string | null; memberState: "busy" | "standby" | "available"; assignable: boolean; standbyReason?: "assigned" | "released" | "team-ended" }
	| { managerId: null; memberState: "archived"; assignable: false; standbyReason?: never };

export function publicMemberState(memberId: unknown, state: unknown): MemberState | undefined;

export interface SdkControlData {
	status: string;
	memberId?: string;
	managerId?: string | null;
	memberState?: MemberState["memberState"];
	standbyReason?: MemberState["standbyReason"];
	assignable?: boolean;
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
	target?: number;
	leader?: number | null;
	error?: string;
	room?: unknown;
	result?: unknown;
}

type Result = SdkControlData | undefined;

export function startSdkControl(
	session: string,
	parent: string,
	handle: (request: SdkControlRequest) => Result | Promise<Result>,
): Promise<{ close(): Promise<void> }>;
