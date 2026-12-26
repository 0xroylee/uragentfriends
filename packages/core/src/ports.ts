import { Context, type Effect, type Layer } from "effect";
import type { FriendsError } from "./errors.ts";
import type {
  CommandEntry,
  Decision,
  DeliveryReceipt,
  FriendConfig,
  FriendEntry,
  FriendPaths,
  FriendProfile,
  GroupConfig,
  GroupRun,
  GroupEntry,
  HomeConfig,
  LiveSession,
  NoteEntry,
  ProjectNote,
  ProjectRef,
  ProviderInfo,
  RunEntry,
  RunState,
  SessionAccess,
  SessionLink,
  SessionWatch,
  SetSessionWatchInput,
  SetSessionWatchResult,
  SessionMode,
  Task,
  TaskEntry,
  TaskKind,
  TaskStatus,
  Workspace,
} from "./model.ts";

/**
 * Editable local files: one directory per friend and one file per group.
 * Reads fail with `blocked` when a file exists but cannot be read or parsed;
 * implementations must never rewrite such a file.
 */
export class FriendRegistry extends Context.Service<
  FriendRegistry,
  {
    readonly home: string;
    readonly init: () => Effect.Effect<ReadonlyArray<string>, FriendsError>;
    readonly paths: (name: string) => FriendPaths;
    readonly groupPath: (name: string) => string;
    readonly readHomeConfig?: () => Effect.Effect<HomeConfig | null, FriendsError>;
    readonly listCommands?: () => Effect.Effect<ReadonlyArray<CommandEntry>, FriendsError>;
    readonly listFriends: () => Effect.Effect<ReadonlyArray<FriendEntry>, FriendsError>;
    readonly readFriend: (name: string) => Effect.Effect<FriendProfile, FriendsError>;
    readonly createFriend: (profile: FriendProfile) => Effect.Effect<FriendPaths, FriendsError>;
    readonly writeConfig: (config: FriendConfig) => Effect.Effect<void, FriendsError>;
    readonly writeRole: (name: string, role: string) => Effect.Effect<void, FriendsError>;
    readonly appendMemory: (name: string, line: string) => Effect.Effect<void, FriendsError>;
    readonly listGroups: () => Effect.Effect<ReadonlyArray<GroupEntry>, FriendsError>;
    readonly readGroup: (name: string) => Effect.Effect<GroupConfig, FriendsError>;
    readonly createGroup: (group: GroupConfig) => Effect.Effect<string, FriendsError>;
  }
>()("@gettomo/core/FriendRegistry") {}

export interface NewTask {
  readonly kind: TaskKind;
  readonly target: string;
  readonly friend: string;
  readonly parentId: number | null;
  readonly prompt: string;
  readonly agentId: string;
  readonly host: string;
  readonly sessionMode: SessionMode;
}

export interface ClaimInput {
  readonly scope: string;
  readonly requestId: string;
  readonly messageId: string;
  readonly task: NewTask;
  readonly now: string;
  /** An append must still have this scope head when claimed. Its request IDs are single-use. */
  readonly expectedScopeHead?: number | null | undefined;
  /**
   * An assignment slot. A new or retried claim is refused once the slot holds a rejection.
   * With `limit`, it is also refused while that many assignments of the same turn are in
   * flight (dispatching, running, needing attention or unconfirmed), checked atomically.
   */
  readonly guard?: AssignmentGuard | undefined;
}

/**
 * Binds a delegated claim to one slot of a coordinator turn. A new claim records the slot's
 * decision (member and child) in the same transaction, so the slot keeps its member and child
 * across crashes and roster changes without matching instruction text.
 */
export interface AssignmentGuard {
  readonly taskId: number;
  readonly ordinal: number;
  readonly coordinator: string;
  /** Only an explicit owner retry may target another member of an occupied slot. */
  readonly retryOf?: number;
  readonly limit?: number | undefined;
}

/**
 * `Claimed`: this caller owns delivery and must send.
 * `Existing`: another attempt holds the request; the caller must not send.
 * `Mismatch`: the request ID already names a task with a different request or host; nothing changed.
 * `SessionBusy`: another task on the same existing session has no recorded reply yet; nothing changed.
 * `Cancelled`: the guarded slot holds a rejection. `AtCapacity`: the guard's limit is reached.
 * A `failed` receipt is re-claimed atomically, so only one retry wins.
 */
export type ClaimResult =
  | { readonly _tag: "Claimed"; readonly task: Task; readonly receipt: DeliveryReceipt }
  | { readonly _tag: "Existing"; readonly task: Task; readonly receipt: DeliveryReceipt }
  | { readonly _tag: "Mismatch"; readonly task: Task; readonly field: "request" | "host" }
  | { readonly _tag: "SessionBusy"; readonly task: Task }
  | { readonly _tag: "Cancelled"; readonly decision: Decision }
  | { readonly _tag: "AtCapacity"; readonly inFlight: number };

/**
 * `Cancelled`: the slot was empty and now holds the rejection. `Decided`: a decision already
 * exists. `Dispatched`: a child task for these instructions was already claimed.
 */
export type CancelResult =
  | { readonly _tag: "Cancelled"; readonly decision: Decision }
  | { readonly _tag: "Decided"; readonly decision: Decision }
  | { readonly _tag: "Dispatched"; readonly task: Task };

export interface TaskPatch {
  readonly status?: TaskStatus;
  readonly agentId?: string;
  readonly result?: string | null;
  readonly error?: string | null;
}

/** Durable record of tasks, delivery receipts, session links and coordinator decisions. */
export class Ledger extends Context.Service<
  Ledger,
  {
    readonly location: string;
    readonly readOnly?: () => Layer.Layer<Ledger>;
    readonly init: () => Effect.Effect<void, FriendsError>;
    readonly claim: (input: ClaimInput) => Effect.Effect<ClaimResult, FriendsError>;
    /** Settle failure or doubt with the task in one transaction. On confirmation the
     * caller links the session before promoting the returned task snapshot to running. */
    readonly settleReceipt: (input: {
      readonly scope: string;
      readonly requestId: string;
      readonly status: "delivered" | "failed" | "uncertain";
      readonly detail: string | null;
      readonly now: string;
    }) => Effect.Effect<{ readonly task: Task; readonly receipt: DeliveryReceipt }, FriendsError>;
    /** Fails with `blocked` when the receipt is unreadable. */
    readonly receipt: (
      scope: string,
      requestId: string,
    ) => Effect.Effect<DeliveryReceipt | null, FriendsError>;
    /** Locate both durable sides of a delivery without trusting its request scope. */
    readonly requestEvidence: (requestId: string) => Effect.Effect<
      {
        readonly tasks: ReadonlyArray<number>;
        readonly receipts: ReadonlyArray<number>;
      },
      FriendsError
    >;
    readonly updateTask: (
      id: number,
      patch: TaskPatch,
      now: string,
      /** Compare and update atomically. Return the current row if a concurrent caller advanced it. */
      expected?: Pick<Task, "status" | "agentId">,
    ) => Effect.Effect<Task, FriendsError>;
    /** Fails with `not-found`, or `blocked` when the row is unreadable. */
    readonly getTask: (id: number) => Effect.Effect<Task, FriendsError>;
    /**
     * Integrity guard run before any runtime call on existing work: decodes every task,
     * receipt, session link and decision of the task's conversation and returns its first task.
     * Unreadable data, missing parents and parent cycles fail with `blocked`.
     */
    readonly conversation: (
      id: number,
    ) => Effect.Effect<{ readonly root: Task; readonly tasks: ReadonlyArray<Task> }, FriendsError>;
    /** A task on this session, other than `exceptTaskId`, that has no recorded reply yet. */
    readonly unsettledOn: (
      agentId: string,
      exceptTaskId: number | null,
    ) => Effect.Effect<Task | null, FriendsError>;
    readonly listTasks: (scope?: string) => Effect.Effect<ReadonlyArray<TaskEntry>, FriendsError>;
    /** Complete per-session history, newest task ID first. Origin is internal routing metadata. */
    readonly tasksForSession: (
      agentId: string,
    ) => Effect.Effect<ReadonlyArray<TaskEntry & { readonly local: boolean }>, FriendsError>;
    /** Latest task IDs, newest first, including unreadable rows. */
    readonly recentTasks: (limit: number) => Effect.Effect<ReadonlyArray<TaskEntry>, FriendsError>;
    readonly retryAfter: (task: Task) => Effect.Effect<Task | null, FriendsError>;
    readonly children: (parentId: number) => Effect.Effect<ReadonlyArray<Task>, FriendsError>;
    /** Inserts once per agent ID and returns the stored link. */
    readonly sessionWatch: (
      host: string,
      agentId: string,
    ) => Effect.Effect<SessionWatch | null, FriendsError>;
    readonly listSessionWatches: (
      host?: string,
    ) => Effect.Effect<ReadonlyArray<SessionWatch>, FriendsError>;
    readonly setSessionWatch: (
      input: SetSessionWatchInput,
    ) => Effect.Effect<SetSessionWatchResult, FriendsError>;
    readonly linkSession: (link: SessionLink) => Effect.Effect<SessionLink, FriendsError>;
    readonly session: (agentId: string) => Effect.Effect<SessionLink | null, FriendsError>;
    readonly listSessionIds: () => Effect.Effect<readonly string[], FriendsError>;
    readonly listSessions: () => Effect.Effect<ReadonlyArray<SessionLink>, FriendsError>;
    /** Inserts once per (task, ordinal); a later call only fills a missing child task. */
    readonly recordDecision: (decision: Decision) => Effect.Effect<Decision, FriendsError>;
    readonly decisions: (taskId: number) => Effect.Effect<ReadonlyArray<Decision>, FriendsError>;
    /**
     * Atomically records a rejection for an assignment that has neither a decision nor a
     * claimed child task for the same member and instructions. Serialized with guarded claims.
     */
    readonly cancelAssignment: (decision: Decision) => Effect.Effect<CancelResult, FriendsError>;
  }
>()("@gettomo/core/Ledger") {}

export interface StartSession {
  readonly agentId: string;
  readonly model: string;
  readonly cwd: string;
  readonly title: string;
  readonly prompt: string;
  readonly idempotencyKey: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly access: SessionAccess;
}

export interface SendMessage {
  readonly cwd?: string | undefined;
  /** When present, recheck the ledger's last delivery while claiming the turn. */
  readonly lastMessageId?: string | undefined;
  /** When routing automatically, refuse to continue a session whose latest turn changed. */
  readonly expected?:
    | { readonly messageId: string; readonly cwd: string; readonly model: string }
    | undefined;
  readonly agentId: string;
  readonly prompt: string;
  readonly messageId: string;
  /** Must equal the access the session started with. Runtimes refuse a mismatch unsent. */
  readonly access: SessionAccess;
}

export interface TurnRef {
  readonly agentId: string;
  readonly host: string;
  readonly messageId: string;
}

/** Opaque identity covers tool, arguments, request and turn. Never expose arguments in a channel. */
export interface ToolPermission {
  readonly id: string;
  readonly name: string;
  readonly fingerprint: string;
}
export interface ToolDecision {
  readonly fingerprint: string;
  readonly behavior: "allow" | "deny";
  readonly authorized: () => boolean;
}

export type TurnOutcome =
  | { readonly status: "completed"; readonly text: string }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "needs-attention"; readonly detail: string }
  | { readonly status: "running" };

export interface SessionState {
  readonly agentId: string;
  readonly cwd?: string | undefined;
  readonly model: string | null;
  readonly status: string;
  /** Reported by runtimes that support editing. Absent means read-only. */
  readonly access?: SessionAccess | undefined;
  readonly workspace?: Workspace | undefined;
}

/**
 * Port implemented by packages/runtimes adapters.
 * `start` and `send` fail with `unavailable`, `conflict` (busy session) or `rejected` only
 * when the runtime definitely did not carry out the request, and with `uncertain` otherwise.
 * `start` may fail with `rejected` after creating the session when its first prompt was refused;
 * core then finds the session by ID and records the task as failed without resending.
 * `send` must never interrupt a running turn.
 */
export class AgentRuntime extends Context.Service<
  AgentRuntime,
  {
    readonly name: string;
    /** True only when `access: "edit"` is supported. Others refuse it before sending. */
    readonly editing?: boolean;
    /** Stable identity of the connected host, so a session ID is never resolved on another host. */
    readonly host: () => Effect.Effect<string, FriendsError>;
    /** Ask the monitor to reconcile on directory changes. Release only its own subscription. */
    readonly subscribe?: (notify: () => void) => Promise<() => Promise<void>>;
    readonly discover: () => Effect.Effect<ReadonlyArray<LiveSession>, FriendsError>;
    /** Revoked first-turn handoffs on this host in the requested directory. */
    readonly unclaimedStarts?: (
      cwd: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly agentId: string; readonly messageId: string }>,
      FriendsError
    >;
    /** Omit when this runtime cannot verify one-time decisions against a live turn. */
    readonly pendingTool?: (turn: TurnRef) => Effect.Effect<ToolPermission | null, FriendsError>;
    readonly decideTool?: (
      turn: TurnRef,
      decision: ToolDecision,
    ) => Effect.Effect<boolean, FriendsError>;
    readonly providers: () => Effect.Effect<ReadonlyArray<ProviderInfo>, FriendsError>;
    /**
     * Verify the delivered history and return its head in execution order.
     * Fails with `conflict` when the session was started with a different access.
     */
    readonly validateSession?: (
      agentId: string,
      messages: ReadonlyArray<string>,
      access: SessionAccess,
    ) => Effect.Effect<string, FriendsError>;
    readonly start: (request: StartSession) => Effect.Effect<void, FriendsError>;
    readonly send: (request: SendMessage) => Effect.Effect<void, FriendsError>;
    readonly awaitTurn: (
      agentId: string,
      timeoutMs: number,
      /** Null only for manually attached snapshots with no GetTomo dispatch. */
      messageId: string | null,
    ) => Effect.Effect<TurnOutcome, FriendsError>;
    /** Returns null when the runtime has no session with this ID. */
    readonly inspect: (agentId: string) => Effect.Effect<SessionState | null, FriendsError>;
    /**
     * Verifies an editable session's worktree is the one recorded at creation and returns it.
     * Fails with `blocked` for a missing or replaced worktree. Omitted without editing support.
     */
    readonly verifyWorkspace?: (agentId: string) => Effect.Effect<Workspace, FriendsError>;
    /** Read changed file names in a verified editable workspace without preparing a delivery. */
    readonly workspaceChanges?: (
      workspace: Workspace,
    ) => Effect.Effect<readonly string[], FriendsError>;
  }
>()("@gettomo/core/AgentRuntime") {}

/**
 * Owner-managed project notes, shared by every Friend working in the same project.
 * `project` fails with `invalid` outside a Git checkout; there is no global fallback.
 * Reads fail with `blocked` when the store is unreadable. Implementations never rewrite
 * unreadable data. Note text is 1-2000 characters. A note ID belongs to one project;
 * other projects get `not-found` for it.
 */
export class ProjectNotes extends Context.Service<
  ProjectNotes,
  {
    readonly location: string;
    readonly project: (cwd: string) => Effect.Effect<ProjectRef, FriendsError>;
    readonly list: (project: string) => Effect.Effect<ReadonlyArray<NoteEntry>, FriendsError>;
    readonly get: (project: string, id: number) => Effect.Effect<ProjectNote, FriendsError>;
    readonly add: (
      project: string,
      text: string,
      now: string,
    ) => Effect.Effect<ProjectNote, FriendsError>;
    readonly update: (
      project: string,
      id: number,
      text: string,
      now: string,
    ) => Effect.Effect<ProjectNote, FriendsError>;
    /** Removes the row even when it is unreadable: an explicit owner repair. */
    readonly remove: (project: string, id: number) => Effect.Effect<void, FriendsError>;
  }
>()("@gettomo/core/ProjectNotes") {}

export type NewRun = Pick<
  GroupRun,
  "group" | "prompt" | "cwd" | "limit" | "requestId" | "runtime" | "host" | "lead"
>;

export interface RunPatch {
  readonly state?: RunState;
  readonly leadTask?: number;
  readonly note?: string | null;
}

/**
 * Durable queue of group runs. `add` is idempotent per request ID: the same request returns
 * the stored run, a different one is a `Mismatch`. Unreadable rows fail with `blocked` and
 * are never rewritten. `update` compares the state atomically and returns the current row.
 */
export class RunQueue extends Context.Service<
  RunQueue,
  {
    readonly location: string;
    readonly add: (
      run: NewRun,
      now: string,
    ) => Effect.Effect<
      | { readonly _tag: "Added" | "Existing"; readonly run: GroupRun }
      | { readonly _tag: "Mismatch"; readonly run: GroupRun },
      FriendsError
    >;
    readonly list: () => Effect.Effect<ReadonlyArray<RunEntry>, FriendsError>;
    readonly get: (id: number) => Effect.Effect<GroupRun, FriendsError>;
    readonly update: (
      id: number,
      patch: RunPatch,
      now: string,
      expected: RunState,
    ) => Effect.Effect<GroupRun, FriendsError>;
  }
>()("@gettomo/core/RunQueue") {}

/** Process facts core cannot read itself without platform APIs. */
export class HostEnv extends Context.Service<
  HostEnv,
  {
    readonly cwd: string;
    readonly home?: string | undefined;
    readonly now: () => string;
    readonly newId: () => string;
  }
>()("@gettomo/core/HostEnv") {}
