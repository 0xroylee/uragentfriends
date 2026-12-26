import { sessionRuntime } from "./model.ts";
import { Duration, Effect, Option } from "effect";
import { FriendsError, failWith } from "./errors.ts";
import {
  type DeliveryReceipt,
  isGroupTarget,
  isSdkSpaceScope,
  type ProjectNote,
  type SessionAccess,
  type Task,
  type TaskKind,
  type Workspace,
} from "./model.ts";
import {
  AgentRuntime,
  type AssignmentGuard,
  FriendRegistry,
  HostEnv,
  Ledger,
  ProjectNotes,
} from "./ports.ts";
import { type Assignment, MAX_LIMIT } from "./prompts.ts";

export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// ---------------------------------------------------------------------------
// Dispatch, delivery receipts and turns

/**
 * `sent`: delivered by this call. `already-sent`: an earlier attempt delivered it.
 * `in-progress` and `uncertain`: not sent again because an earlier attempt may have.
 */
export type Delivery = "sent" | "already-sent" | "failed" | "uncertain" | "in-progress";

export interface DispatchResult {
  readonly task: Task;
  readonly delivery: Delivery;
  readonly error: FriendsError | null;
}

export interface AssignmentReport extends Assignment {
  readonly ordinal: number;
  readonly outcome: "assigned" | "rejected" | "waiting" | "blocked";
  readonly reason: string | null;
  readonly child: DispatchResult | null;
}

export interface TurnReport extends DispatchResult {
  /** Where an editable session keeps its changes. */
  readonly workspace?: Workspace;
  readonly synthesis?: DispatchResult;
  readonly synthesisRequested?: boolean;
  readonly assignments: ReadonlyArray<AssignmentReport>;
  readonly assignmentProblem: string | null;
}

export interface WaitOptions {
  readonly wait: boolean;
  readonly timeoutMs: number;
  readonly deadlineMs?: number | undefined;
  readonly requireSameCwd?: boolean | undefined;
  /** Most group assignments in flight at once, enforced by the ledger. Defaults to 4. */
  readonly limit?: number | undefined;
  /** Request the lead's final report even when its plan did not ask for one (queued runs). */
  readonly synthesize?: boolean | undefined;
}

/** The reason a ready assignment waits: the turn already has `limit` assignments in flight. */
export const AT_CAPACITY = "waiting for a free slot";

/** Recorded as the reason of an owner's cancellation. Never authorizes a send. */
export const CANCELLED = "cancelled by the owner";

export const isCancelledAssignment = (
  assignment: Pick<AssignmentReport, "outcome" | "reason">,
): boolean => assignment.outcome === "rejected" && assignment.reason === CANCELLED;

export const cancelledError = () => new FriendsError({ code: "rejected", message: CANCELLED });

/** Rejects an out-of-range concurrency limit before anything is sent. */
export const checkLimit = (limit: number | undefined) =>
  limit === undefined || (Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT)
    ? Effect.void
    : failWith("usage", `--limit must be a whole number from 1 to ${MAX_LIMIT}`);

/**
 * Owner notes for the current project, as context for a new session. Outside a Git checkout
 * there is no project and no notes. Any unreadable note blocks new work in its project.
 */
export const notesForWork = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(ProjectNotes);
  if (Option.isNone(service)) return [] as ProjectNote[];
  const env = yield* HostEnv;
  const project = yield* Effect.result(service.value.project(env.cwd));
  if (project._tag === "Failure") {
    if (project.failure.code === "invalid") return [] as ProjectNote[];
    return yield* Effect.fail(project.failure);
  }
  const notes: ProjectNote[] = [];
  for (const entry of yield* service.value.list(project.success.id)) {
    if (entry._tag === "UnreadableNote")
      return yield* failWith(
        "blocked",
        `project note #${entry.id} is unreadable (${entry.problem}). It was kept. Restore the database or remove that note with 'gettomo notes remove ${entry.id}'. Nothing was sent.`,
      );
    notes.push(entry.note);
  }
  return notes;
});

interface DispatchInput {
  readonly scope: string;
  readonly requestId: string;
  readonly kind: TaskKind;
  readonly target: string;
  readonly friend: { readonly name: string; readonly model: string };
  readonly parentId: number | null;
  readonly prompt: string;
  readonly wire: string;
  readonly access: SessionAccess;
  readonly requireSameCwd?: boolean | undefined;
  readonly guard?: AssignmentGuard;
  readonly expectedHost?: string | undefined;
  readonly expectedScopeHead?: number | null | undefined;
  /** A fixed message ID, so a repeated owner request can find the attempt it made. */
  readonly messageId?: string;
  readonly session:
    | { readonly mode: "new" }
    | {
        readonly mode: "existing";
        readonly agentId: string;
        readonly host: string;
        readonly expectedMessageId?: string;
      };
}

const resumeHint = (id: number) => `Run 'gettomo resume ${id}' to check.`;

/** One reply per turn: a session's next turn waits until the previous task's reply is recorded. */
export const unsettledMessage = (task: Task) =>
  `task #${task.id} on session ${task.agentId} has no recorded reply yet (${task.status}); nothing was sent. Run 'gettomo resume ${task.id}' first so each reply stays with its own task.`;

/** Refuses to resolve a stored session ID on a different runtime host. */
export const requireHost = (expected: string, what: string) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const current = yield* runtime.host();
    if (current !== expected) {
      return yield* failWith(
        "conflict",
        `${what} belongs to host ${expected}, but the connected host is ${current}; refusing to continue it on a different host`,
      );
    }
    return current;
  });

export const existingOutcome = (task: Task, receipt: DeliveryReceipt): DispatchResult => {
  if (receipt.status === "delivered") return { task, delivery: "already-sent", error: null };
  if (receipt.status === "failed")
    return {
      task,
      delivery: "failed",
      error: new FriendsError({
        code: "rejected",
        message: `Task #${task.id} was not delivered: ${receipt.detail ?? "failed"}. Nothing was sent again.`,
      }),
    };
  if (receipt.status === "sending") {
    return {
      task,
      delivery: "in-progress",
      error: new FriendsError({
        code: "conflict",
        message: `request "${receipt.requestId}" is already being delivered as task #${task.id}; it was not sent again. ${resumeHint(task.id)}`,
      }),
    };
  }
  return {
    task,
    delivery: "uncertain",
    error: new FriendsError({
      code: "uncertain",
      message: `delivery of task #${task.id} is unconfirmed; it was not sent again. ${resumeHint(task.id)}`,
    }),
  };
};

/** A repeated request must name its session's access, even when it would only return the earlier result. */
export const sameAccess = (prior: DeliveryReceipt, access: SessionAccess) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    if (!runtime.editing) return;
    const state = yield* runtime.inspect(prior.agentId);
    if (state !== null && (state.access ?? "read-only") !== access)
      return yield* failWith(
        "conflict",
        `request "${prior.requestId}" belongs to a session with ${state.access ?? "read-only"} access; repeat it with the same flags. Nothing was sent.`,
      );
  });

// A concurrent inspection can move dispatching to uncertain before confirmation.
// Use the snapshot from settlement and never reopen an already collected turn.
const markRunning = (ledger: typeof Ledger.Service, task: Task, now: string) =>
  task.status === "dispatching" || task.status === "uncertain"
    ? ledger.updateTask(task.id, { status: "running", error: null }, now, task)
    : Effect.succeed(task);

export const dispatch = (
  input: DispatchInput,
): Effect.Effect<DispatchResult, FriendsError, HostEnv | Ledger | AgentRuntime> =>
  Effect.gen(function* () {
    const host = yield* HostEnv;
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    if (!REQUEST_ID.test(input.requestId)) {
      return yield* failWith(
        "invalid",
        `request ID "${input.requestId}" must be 1-128 letters, digits, dots, colons, underscores or hyphens`,
      );
    }
    if (input.access === "edit" && !runtime.editing)
      return yield* failWith(
        "unavailable",
        `the ${runtime.name} runtime cannot run editable sessions; use --runtime orca, herdr or rex. Nothing was sent.`,
      );
    // Integrity guard before any runtime call: a repeated request or a task added to a
    // conversation needs that whole conversation readable. The claim checks again atomically.
    const prior = yield* ledger.receipt(input.scope, input.requestId);
    if (prior !== null) yield* ledger.conversation(prior.taskId);
    else if (input.parentId !== null) yield* ledger.conversation(input.parentId);
    if (prior !== null) yield* sameAccess(prior, input.access);
    const runtimeHost =
      input.session.mode === "existing"
        ? yield* requireHost(input.session.host, `session ${input.session.agentId}`)
        : input.expectedHost === undefined
          ? yield* runtime.host()
          : yield* requireHost(input.expectedHost, "Original space");
    if (input.expectedHost !== undefined && runtimeHost !== input.expectedHost)
      return yield* failWith("conflict", "Runtime host mismatch.");
    let lastMessageId: string | undefined;
    if (
      input.session.mode === "existing" &&
      runtime.validateSession &&
      (!prior || (prior.status === "failed" && input.expectedScopeHead === undefined))
    ) {
      // A retry keeps its old task number, so task order cannot tell us
      // which message ran last. Let the runtime reconcile all delivered IDs.
      const messages: string[] = [];
      for (const row of (yield* ledger.tasksForSession(input.session.agentId)).toReversed()) {
        if (row._tag !== "Task" || row.task.host !== runtimeHost || row.task.kind === "attached")
          continue;
        const previous = yield* ledger.receipt(row.task.requestScope, row.task.requestId);
        if (
          !previous ||
          previous.taskId !== row.task.id ||
          previous.agentId !== row.task.agentId ||
          !previous.messageId
        )
          return yield* failWith("blocked", "Missing or inconsistent session receipt.");
        if (previous.status === "failed") continue;
        if (previous.status !== "delivered")
          return yield* failWith("conflict", unsettledMessage(row.task));
        messages.push(previous.messageId);
      }
      if (!messages.length)
        return yield* failWith("blocked", "No verified delivery for this session.");
      lastMessageId = yield* runtime.validateSession(input.session.agentId, messages, input.access);
    }
    const claim = yield* ledger.claim({
      scope: input.scope,
      requestId: input.requestId,
      messageId: input.messageId ?? `friends-${host.newId()}`,
      now: host.now(),
      task: {
        kind: input.kind,
        target: input.target,
        friend: input.friend.name,
        parentId: input.parentId,
        prompt: input.prompt,
        agentId: input.session.mode === "existing" ? input.session.agentId : host.newId(),
        host: runtimeHost,
        sessionMode: input.session.mode,
      },
      guard: input.guard,
      expectedScopeHead: input.expectedScopeHead,
    });
    if (claim._tag === "Cancelled") return yield* Effect.fail(cancelledError());
    if (claim._tag === "AtCapacity")
      return yield* failWith(
        "conflict",
        `${AT_CAPACITY}: ${claim.inFlight} assignments of this request are in flight (limit ${input.guard?.limit}). Nothing was sent.`,
      );
    if (claim._tag === "Mismatch") {
      return yield* failWith(
        "conflict",
        claim.field === "request"
          ? `request ID "${input.requestId}" was already used for task #${claim.task.id} with a different request; nothing was sent`
          : `request ID "${input.requestId}" belongs to task #${claim.task.id} on host ${claim.task.host}, but the connected host is ${runtimeHost}; nothing was sent`,
        claim.field === "request" ? "request_mismatch" : undefined,
      );
    }
    if (claim._tag === "SessionBusy")
      return yield* failWith("conflict", unsettledMessage(claim.task));
    if (claim._tag === "Existing") return existingOutcome(claim.task, claim.receipt);
    const { task, receipt } = claim;
    const send =
      input.session.mode === "new"
        ? runtime.start({
            agentId: task.agentId,
            model: input.friend.model,
            cwd: host.cwd,
            title: `${input.friend.name} · gettomo task #${task.id}`,
            prompt: input.wire,
            idempotencyKey: receipt.messageId,
            labels: { "agent-friends.friend": input.friend.name },
            access: input.access,
          })
        : runtime.send({
            lastMessageId,
            ...(input.requireSameCwd ? { cwd: host.cwd } : {}),
            agentId: task.agentId,
            prompt: input.wire,
            messageId: receipt.messageId,
            access: input.access,
            expected:
              input.session.expectedMessageId === undefined
                ? undefined
                : {
                    messageId: input.session.expectedMessageId,
                    cwd: host.cwd,
                    model: input.friend.model,
                  },
          });

    const settle = (status: "delivered" | "failed" | "uncertain", detail: string | null) =>
      ledger.settleReceipt({
        scope: input.scope,
        requestId: input.requestId,
        status,
        detail,
        now: host.now(),
      });

    const delivered: Effect.Effect<DispatchResult, FriendsError> = Effect.gen(function* () {
      const confirmed = yield* settle("delivered", null);
      if (input.session.mode === "new") {
        yield* ledger.linkSession({
          runtime: sessionRuntime(runtime.name),
          agentId: task.agentId,
          host: task.host,
          friend: input.friend.name,
          model: input.friend.model,
          taskId: task.id,
          origin: "created",
          createdAt: host.now(),
        });
      }
      const running = yield* markRunning(ledger, confirmed.task, host.now());
      return { task: running, delivery: "sent", error: null } satisfies DispatchResult;
    });

    const failed = (error: FriendsError): Effect.Effect<DispatchResult, FriendsError> =>
      Effect.gen(function* () {
        const outcome = yield* settle("failed", error.message);
        if (outcome.receipt.status !== "failed")
          return existingOutcome(outcome.task, outcome.receipt);
        return { task: outcome.task, delivery: "failed", error } satisfies DispatchResult;
      });

    const uncertain = (error: FriendsError): Effect.Effect<DispatchResult, FriendsError> =>
      Effect.gen(function* () {
        const outcome = yield* settle("uncertain", error.message);
        if (outcome.receipt.status !== "uncertain")
          return existingOutcome(outcome.task, outcome.receipt);
        const reported = new FriendsError({
          code: "uncertain",
          message: `delivery of task #${task.id} is unconfirmed (${error.message}); it will not be sent again automatically. ${resumeHint(task.id)}`,
        });
        return {
          task: outcome.task,
          delivery: "uncertain",
          error: reported,
        } satisfies DispatchResult;
      });

    /** The session exists, so the request must never be resent, but its first prompt failed. */
    const createdButRefused = (error: FriendsError): Effect.Effect<DispatchResult, FriendsError> =>
      Effect.gen(function* () {
        const result = yield* delivered;
        const updated = yield* ledger.updateTask(
          task.id,
          { status: "failed", error: error.message },
          host.now(),
        );
        return { ...result, task: updated, error };
      });

    return yield* Effect.matchEffect(send, {
      onSuccess: () => delivered,
      onFailure: (error): Effect.Effect<DispatchResult, FriendsError> => {
        if (error.code === "unavailable" || error.code === "conflict") return failed(error);
        if (input.session.mode === "existing") {
          return error.code === "rejected" ? failed(error) : uncertain(error);
        }
        // A new session has a known ID, so ask the runtime whether it exists.
        return Effect.matchEffect(runtime.inspect(task.agentId), {
          onFailure: () => uncertain(error),
          onSuccess: (state) =>
            state === null
              ? error.code === "rejected"
                ? failed(error)
                : uncertain(error)
              : error.code === "rejected"
                ? createdButRefused(error)
                : delivered,
        });
      },
    });
  });

export const awaitTask = (
  task: Task,
  timeoutMs: number,
  deadlineMs?: number,
  replyOnly?: { messageId: string; authorized: () => boolean },
) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const ledger = yield* Ledger;
    const host = yield* HostEnv;
    const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
    if (
      !receipt ||
      receipt.taskId !== task.id ||
      receipt.status !== "delivered" ||
      !receipt.messageId
    )
      return yield* failWith("blocked", `Task #${task.id} has no matching delivered receipt.`);
    let messageId: string | null = receipt.messageId;
    if (replyOnly && (receipt.agentId !== task.agentId || messageId !== replyOnly.messageId))
      return yield* failWith("conflict", "The selected turn changed.");
    if (task.kind === "attached" || receipt.agentId !== task.agentId) {
      const link = yield* ledger.session(task.agentId);
      if (
        !link ||
        (task.kind === "attached"
          ? task.requestId !== task.agentId ||
            receipt.agentId !== task.agentId ||
            receipt.messageId !== "attach-" + task.agentId
          : link.origin !== "linked" || link.taskId !== task.id) ||
        link.host !== task.host ||
        link.friend !== task.friend ||
        isGroupTarget(task.target)
      )
        return yield* failWith("blocked", "The receipt does not identify this session.");
      messageId = null;
    }
    if (deadlineMs === undefined) {
      yield* requireHost(task.host, `task #${task.id}`);
    } else {
      const budgetBeforeHost = deadlineMs - Date.now();
      if (budgetBeforeHost <= 0) return task;
      const hostCheck = yield* requireHost(task.host, `task #${task.id}`).pipe(
        Effect.timeoutOption(Duration.millis(budgetBeforeHost)),
      );
      if (Option.isNone(hostCheck)) return task;
    }
    const remainingMs = deadlineMs === undefined ? timeoutMs : deadlineMs - Date.now();
    if (remainingMs <= 0) return task;
    const outcome = yield* runtime.awaitTurn(task.agentId, remainingMs, messageId).pipe(
      Effect.mapError(
        (error) =>
          new FriendsError({
            code: error.code,
            message: `${error.message}. Task #${task.id} was delivered; run 'gettomo resume ${task.id}' later.`,
          }),
      ),
    );
    // Inbox collection may only record a completed reply. A stale runtime snapshot,
    // permission pause or timeout must leave the pending task untouched.
    if (replyOnly && (outcome.status !== "completed" || !replyOnly.authorized()))
      return yield* failWith("conflict", "The selected reply is no longer ready.");
    switch (outcome.status) {
      case "completed":
        return yield* ledger.updateTask(
          task.id,
          { status: "completed", result: outcome.text, error: null },
          host.now(),
          task,
        );
      case "failed":
        return yield* ledger.updateTask(
          task.id,
          { status: "failed", error: outcome.error },
          host.now(),
          task,
        );
      case "needs-attention":
        return yield* ledger.updateTask(
          task.id,
          { status: "needs-attention", error: outcome.detail },
          host.now(),
          task,
        );
      case "running":
        return task.status === "running"
          ? task
          : yield* ledger.updateTask(task.id, { status: "running" }, host.now(), task);
    }
  });

export const awaitable = (task: Task): boolean =>
  task.status === "running" || task.status === "needs-attention";

/** 53-bit string hash (cyrb53); keeps assignment request IDs short and deterministic. */
export const textHash = (text: string): string => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
};

export const collectDispatch = (dispatched: DispatchResult, options: WaitOptions) =>
  Effect.gen(function* () {
    let task = dispatched.task;
    // A duplicate can observe a committed delivery receipt before the task
    // or its session link was saved. Recover that acknowledgement without sending.
    if (dispatched.delivery === "already-sent" && task.status === "dispatching")
      task = yield* reconcile(task, { requireSameCwd: options.requireSameCwd });
    if (options.wait && awaitable(task))
      task = yield* awaitTask(task, options.timeoutMs, options.deadlineMs);
    return task;
  });

export const withWorkspace = (report: TurnReport) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    if (!runtime.editing || report.task.kind === "attached") return report;
    const state = yield* runtime
      .inspect(report.task.agentId)
      .pipe(Effect.orElseSucceed(() => null));
    return state?.workspace ? { ...report, workspace: state.workspace } : report;
  });

export interface SpaceCollect {
  readonly scope: string;
  readonly rootTaskId: number;
  readonly host: string;
  readonly wait: boolean;
  readonly deadlineMs: number;
}

const SPACE_RECOVERY_PROBE_MS = 2_000;

const probeSpaceFollowup = (task: Task, receipt: DeliveryReceipt, collect: SpaceCollect) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const host = yield* HostEnv;
    const session = yield* ledger.session(task.agentId);
    if (
      receipt.taskId !== task.id ||
      receipt.agentId !== task.agentId ||
      !receipt.messageId ||
      session?.taskId !== collect.rootTaskId ||
      session.host !== task.host ||
      session.friend !== task.friend ||
      session.runtime !== sessionRuntime(runtime.name)
    )
      return yield* failWith("blocked", "Follow-up delivery does not match its Space session.");

    const deadline = Math.min(collect.deadlineMs, Date.now() + SPACE_RECOVERY_PROBE_MS);
    const budget = deadline - Date.now();
    if (budget <= 0) return null;
    const visible = Effect.gen(function* () {
      yield* requireHost(task.host, `task #${task.id}`);
      const live = yield* runtime.inspect(task.agentId);
      if (live === null) return false;
      if (live.agentId !== task.agentId || live.cwd !== host.cwd)
        return yield* failWith("conflict", "Session no longer visible in this workspace.");
      if (live.access === "edit" || live.workspace !== undefined)
        return yield* failWith(
          "conflict",
          "Session access mismatch; RPC supports read-only sessions only.",
        );
      return true;
    });
    const probe = yield* Effect.gen(function* () {
      if (!(yield* visible)) return null;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      const outcome = yield* runtime
        .awaitTurn(task.agentId, collect.wait ? remaining : 0, receipt.messageId)
        .pipe(
          Effect.catch((error) =>
            error.code === "uncertain" || error.code === "unavailable" || error.code === "not-found"
              ? Effect.succeed(null)
              : Effect.fail(error),
          ),
        );
      return outcome?.status === "completed" && (yield* visible) ? outcome : null;
    }).pipe(Effect.timeoutOption(Duration.millis(budget)));
    if (Option.isNone(probe) || probe.value === null) return null;

    // Space claims never reclaim their receipt, and settlement protects a confirmed
    // delivery from a late uncertainty write by the original sender.
    const confirmed = yield* ledger.settleReceipt({
      scope: task.requestScope,
      requestId: task.requestId,
      status: "delivered",
      detail: null,
      now: host.now(),
    });
    const completion = { status: "completed", result: probe.value.text, error: null } as const;
    let current = confirmed.task;
    if (current.status === "dispatching" || current.status === "uncertain")
      current = yield* ledger.updateTask(task.id, completion, host.now(), current);
    // The original sender may have recorded running while the probe was completing.
    if (awaitable(current))
      current = yield* ledger.updateTask(task.id, completion, host.now(), current);
    return current;
  });

/** Use the receipt for follow-ups or inspect the pre-assigned new session. Never resend. */
export const reconcile = (
  task: Task,
  options?: {
    readonly requireSameCwd?: boolean | undefined;
    readonly spaceCollect?: SpaceCollect | undefined;
  },
) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    if (task.sessionMode === "existing") {
      let receipt = yield* ledger.receipt(task.requestScope, task.requestId);
      const collect = options?.spaceCollect;
      if (
        collect &&
        task.kind === "followup" &&
        task.requestScope === collect.scope &&
        isSdkSpaceScope(collect.scope) &&
        task.host === collect.host &&
        (receipt?.status === "sending" || receipt?.status === "uncertain")
      ) {
        const recovered = yield* probeSpaceFollowup(task, receipt, collect);
        if (recovered !== null) return recovered;
        // The sender can settle while the probe runs, including when it times out.
        receipt = yield* ledger.receipt(task.requestScope, task.requestId);
        task = yield* ledger.getTask(task.id);
        if (task.status !== "dispatching" && task.status !== "uncertain") return task;
      }
      if (
        (task.kind === "followup" || task.kind === "synthesis") &&
        receipt?.status === "delivered"
      ) {
        const session = yield* ledger.session(task.agentId);
        if (
          receipt.taskId !== task.id ||
          receipt.agentId !== task.agentId ||
          session?.host !== task.host ||
          session.friend !== task.friend
        )
          return yield* failWith(
            "blocked",
            "Follow-up delivery does not match the original task and session.",
          );
        yield* requireHost(task.host, `task #${task.id}`);
        return yield* markRunning(ledger, task, host.now());
      }
      return yield* failWith(
        "uncertain",
        `follow-up task #${task.id} to session ${task.agentId} is unconfirmed and will not be resent. Check the session, then confirm it with 'gettomo link ${task.id} --agent ${task.agentId}'.`,
      );
    }
    yield* requireHost(task.host, `task #${task.id}`);
    const state = yield* runtime.inspect(task.agentId);
    if (state === null) {
      yield* ledger.settleReceipt({
        scope: task.requestScope,
        requestId: task.requestId,
        status: "uncertain",
        detail: "no session found when resuming",
        now: host.now(),
      });
      return yield* failWith(
        "uncertain",
        `no session ${task.agentId} exists for task #${task.id}; the request may not have arrived and will not be resent. Ask again with a new request, or attach a session with 'gettomo link ${task.id} --agent <id>'.`,
      );
    }
    if (options?.requireSameCwd && state.cwd !== undefined && state.cwd !== host.cwd)
      return yield* failWith("conflict", "Session no longer visible in this workspace.");
    const model =
      state.model ??
      (yield* registry.readFriend(task.friend).pipe(
        Effect.map((f) => f.model),
        Effect.orElseSucceed(() => "unknown"),
      ));
    const confirmed = yield* ledger.settleReceipt({
      scope: task.requestScope,
      requestId: task.requestId,
      status: "delivered",
      detail: "confirmed when resuming",
      now: host.now(),
    });
    yield* ledger.linkSession({
      runtime: sessionRuntime(runtime.name),
      agentId: task.agentId,
      host: task.host,
      friend: task.friend,
      model,
      taskId: task.id,
      origin: "created",
      createdAt: host.now(),
    });
    return yield* markRunning(ledger, confirmed.task, host.now());
  });
