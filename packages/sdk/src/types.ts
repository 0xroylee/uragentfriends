import type { preset, runtime, status } from "./choices.js";
import type { TomoErrorCode } from "./errors.js";

export type TomoRuntimeName = (typeof runtime)[keyof typeof runtime];
export type TomoPreset = (typeof preset)[keyof typeof preset];

export type TomoTaskKind = "direct" | "group" | "delegated" | "synthesis" | "followup" | "attached";

export type TomoTaskStatus = (typeof status)[keyof typeof status];

export type TomoDelivery = "sent" | "already-sent" | "failed" | "uncertain" | "in-progress";

export interface CreateTomoClientOptions {
  /** Absolute path of the workspace directory pinned to this client. */
  readonly cwd: string;
  /** Optional GetTomo data directory override (`--home`). */
  readonly home?: string | undefined;
  /** Optional runtime override (`--runtime`). */
  readonly runtime?: TomoRuntimeName | undefined;
  /** Optional Paseo WebSocket URL (`--paseo-url`), valid only when runtime is `"paseo"` or omitted. */
  readonly paseoUrl?: string | undefined;
  /** Optional expected runtime host ID (`--host-id`). */
  readonly hostId?: string | undefined;
  /** Custom command tuple used to invoke the GetTomo CLI, defaulting to `["gettomo"]`. */
  readonly command?: readonly [string, ...string[]] | undefined;
  /** Environment variables passed to the `gettomo rpc` child process. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface CatalogModel {
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
}

export interface CatalogFriend {
  readonly name: string;
  readonly preset: TomoPreset;
  readonly model: string;
  readonly description: string;
  readonly avatar?: string | undefined;
  readonly readable: boolean;
}

export interface CatalogGroup {
  readonly name: string;
  readonly lead: string;
  readonly members: ReadonlyArray<string>;
  readonly readable: boolean;
}

export interface TomoCatalog {
  readonly host: string;
  readonly models: ReadonlyArray<CatalogModel>;
  readonly friends: ReadonlyArray<CatalogFriend>;
  readonly groups: ReadonlyArray<CatalogGroup>;
}

export interface ThreadContextEntry {
  readonly author: string;
  readonly ts: string;
  readonly text: string;
}

export interface AskParams {
  readonly target: string;
  readonly prompt: string;
  readonly requestId: string;
  readonly threadContext?: ReadonlyArray<ThreadContextEntry> | undefined;
  readonly wait?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly limit?: number | undefined;
}

export interface ResumeParams {
  readonly taskId: number;
  readonly prompt?: string | undefined;
  readonly requestId?: string | undefined;
  readonly wait?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly limit?: number | undefined;
}

export type EnsureBotParams = {
  readonly name: string;
  readonly model: string;
  readonly description?: string | undefined;
} & (
  | { readonly preset: Exclude<TomoPreset, typeof preset.custom>; readonly role?: never }
  | { readonly role: string; readonly preset?: never }
);

export interface SpaceAskParams
  extends Pick<AskParams, "target" | "prompt" | "requestId" | "wait" | "timeoutMs"> {
  readonly threadId: string;
  readonly groupId?: string | undefined;
}

export type SpaceResumeParams = Pick<ResumeParams, "taskId" | "wait" | "timeoutMs">;

export interface TomoTask {
  readonly id: number;
  readonly kind: TomoTaskKind;
  readonly target: string;
  readonly friend: string;
  readonly parentId: number | null;
  readonly prompt: string;
  readonly status: TomoTaskStatus;
  readonly agentId: string;
  readonly host: string;
  readonly sessionMode: "new" | "existing";
  readonly requestScope: string;
  readonly requestId: string;
  readonly result: string | null;
  readonly error: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

type BriefingEntry = Pick<TomoTask, "id" | "friend" | "status" | "parentId">;

export interface TomoBriefing {
  readonly asOf: string;
  readonly completed: ReadonlyArray<BriefingEntry>;
  readonly failed: ReadonlyArray<BriefingEntry>;
  readonly open: ReadonlyArray<BriefingEntry>;
  readonly unreadable: ReadonlyArray<number>;
}

export interface TomoWireError {
  readonly code: TomoErrorCode;
  readonly message: string;
}

export interface TomoDispatchResult {
  readonly task: TomoTask;
  readonly delivery: TomoDelivery;
  readonly error: TomoWireError | null;
}

export interface TomoAssignmentReport {
  readonly member: string;
  readonly capability?: string | undefined;
  readonly instructions: string;
  readonly dependsOn?: ReadonlyArray<string> | undefined;
  readonly ordinal: number;
  readonly outcome: "assigned" | "rejected" | "waiting" | "blocked";
  readonly reason: string | null;
  readonly child: TomoDispatchResult | null;
}

export interface TomoTurnReport extends TomoDispatchResult {
  readonly synthesis?: TomoDispatchResult | undefined;
  readonly synthesisRequested?: boolean | undefined;
  readonly assignments: ReadonlyArray<TomoAssignmentReport>;
  readonly assignmentProblem: string | null;
}

export interface TomoThreadWorker {
  readonly ordinal: number;
  readonly member: string;
  readonly instructions: string;
  readonly dependsOn: ReadonlyArray<string>;
  readonly status: TomoTaskStatus | "planned" | "rejected" | "cancelled";
  readonly taskId: number | null;
  readonly agentId: string | null;
  readonly reply: string | null;
}

export interface TomoThreadSynthesis {
  readonly taskId: number;
  readonly friend: string;
  readonly agentId: string;
  readonly status: TomoTaskStatus;
  readonly reply: string | null;
}

export interface TomoThreadTurn {
  readonly taskId: number;
  readonly kind: "direct" | "group" | "followup" | "attached";
  readonly friend: string;
  readonly agentId: string;
  readonly status: TomoTaskStatus;
  readonly prompt: string;
  readonly reply: string | null;
  readonly workers: ReadonlyArray<TomoThreadWorker>;
  readonly synthesis: TomoThreadSynthesis | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TomoThreadView {
  readonly rootId: number;
  readonly target: string;
  readonly host: string;
  readonly turns: ReadonlyArray<TomoThreadTurn>;
}

export interface TomoStoppedSlot {
  readonly ordinal: number;
  readonly member: string;
  readonly state: string;
  readonly taskId: number | null;
}

export interface TomoStopResult {
  readonly taskId: number;
  readonly leadStatus: TomoTaskStatus;
  readonly cancelled: ReadonlyArray<number>;
  readonly kept: ReadonlyArray<TomoStoppedSlot>;
  readonly interrupted: false;
}

export interface RenderTurnChecklistOptions {
  readonly stopped?: boolean | undefined;
  readonly detailed?: boolean | undefined;
  readonly maxChars?: number | undefined;
}

export interface TomoClient {
  catalog(): Promise<TomoCatalog>;
  ask(params: AskParams): Promise<TomoTurnReport>;
  resume(params: ResumeParams): Promise<TomoTurnReport>;
  thread(taskId: number): Promise<TomoThreadView>;
  stop(taskId: number): Promise<TomoStopResult>;
  close(): Promise<void>;
}
