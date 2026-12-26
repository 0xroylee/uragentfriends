import { sessionRuntime } from "./model.ts";
import { Effect } from "effect";
import { planRoute, routingMembers } from "./directory.ts";
import { failWith } from "./errors.ts";
import {
  type FriendConfig,
  type FriendPaths,
  isGroupTarget,
  isSdkSpaceScope,
  type SessionLink,
  type Task,
} from "./model.ts";
import { AgentRuntime, FriendRegistry, HostEnv, Ledger } from "./ports.ts";
import {
  DEFAULT_LIMIT,
  type ThreadContextMessage,
  coordinatorPrompt,
  directPrompt,
} from "./prompts.ts";
import { readTarget } from "./target.ts";
import {
  AGENT_ID,
  cancelledError,
  checkLimit,
  type Delivery,
  dispatch,
  existingOutcome,
  notesForWork,
  reconcile,
  requireHost,
  sameAccess,
  type SpaceCollect,
  unsettledMessage,
  type WaitOptions,
  withWorkspace,
} from "./dispatch.ts";
import { finishTurn, runScope } from "./plans.ts";
import { checkName } from "./roster.ts";

export { latestAttempt, retryRequestId } from "./recorded-plan.ts";
export {
  type CreateFriendInput,
  type CreateGroupInput,
  type UpdateFriendInput,
  createFriend,
  createGroup,
  editablePaths,
  friendSettings,
  initHome,
  isUsable,
  listFriends,
  listGroups,
  listModels,
  readMemory,
  remember,
  replaceRole,
  setFriend,
  showFriend,
  showGroup,
  updateFriend,
  validateModel,
} from "./roster.ts";
export {
  type AssignmentReport,
  CANCELLED,
  checkLimit,
  type Delivery,
  type DispatchResult,
  isCancelledAssignment,
  notesForWork,
  type TurnReport,
  type WaitOptions,
} from "./dispatch.ts";
export {
  cancelPlan,
  capableMembers,
  type PlanSlot,
  type PlanView,
  planView,
  resolvePlan,
  type RetryOptions,
  retryPlan,
  runScope,
  type SlotState,
  turnReportFromPlan,
} from "./plans.ts";
export {
  deliverable,
  listSessions,
  listTasks,
  readThread,
  taskDetail,
  type ThreadSynthesis,
  type ThreadTurn,
  type ThreadView,
  type ThreadWorker,
} from "./threads.ts";
export type { FriendPaths };

/** Pins a direct thread append to a host and to the head observed before dispatch. */
interface ThreadAppend {
  readonly scope: string;
  readonly host: string;
  readonly head: number | null;
}

export interface AskInput extends WaitOptions {
  readonly threadAppend?: ThreadAppend;
  readonly reuse?: boolean;
  /** Start a session that may edit files in its own Git worktree. Only the local CLI sets it. */
  readonly edit?: boolean;
  readonly target: string;
  readonly prompt: string;
  readonly requestId?: string | undefined;
  /** Only the run queue sets it: the lead request then uses the queue's own scope. */
  readonly queued?: boolean;
  /** Untrusted prior chat thread messages included only in the initial wire prompt. */
  readonly threadContext?: ReadonlyArray<ThreadContextMessage> | undefined;
}

/** Both outcomes use the ask receipt. Never re-rank work on retry. */
const askBinding = (input: AskInput, friend: FriendConfig, requestId: string) =>
  Effect.gen(function* () {
    const fresh = { session: { mode: "new" as const }, parentId: null };
    if (!input.reuse) return fresh;
    const ledger = yield* Ledger;
    const prior = yield* ledger.receipt("ask:" + input.target, requestId);
    let parentId: number;
    if (prior) {
      yield* ledger.conversation(prior.taskId);
      const old = yield* ledger.getTask(prior.taskId);
      if (old.prompt !== input.prompt || old.friend !== friend.name || old.target !== input.target)
        return yield* failWith("conflict", "Request ID already belongs to different work.");
      if (prior.status !== "failed") {
        yield* requireHost(old.host, "Original request");
        // --reuse never edits.
        yield* sameAccess(prior, "read-only");
        return { existing: existingOutcome(old, prior) };
      }
      if (old.parentId === null) return fresh;
      parentId = old.parentId;
    } else {
      const plan = yield* planRoute(input.target, input.prompt, friend);
      if (plan.decision === "none") return fresh;
      if (plan.decision !== "reuse" || !plan.match?.taskId)
        return yield* failWith("conflict", plan.reason + " Nothing sent.");
      parentId = plan.match.taskId;
    }
    const base = yield* ledger.getTask(parentId);
    const link = yield* ledger.session(base.agentId);
    const receipt = yield* ledger.receipt(base.requestScope, base.requestId);
    if (
      base.target !== input.target ||
      base.friend !== friend.name ||
      base.status !== "completed" ||
      link?.host !== base.host ||
      link.friend !== base.friend ||
      receipt?.status !== "delivered" ||
      receipt.taskId !== base.id ||
      receipt.agentId !== base.agentId ||
      !receipt.messageId
    )
      return yield* failWith("blocked", "Cannot verify the previous turn for reuse.");
    if (prior?.status === "failed") {
      const runtime = yield* AgentRuntime;
      const env = yield* HostEnv;
      yield* requireHost(base.host, "Original session");
      const live = (yield* runtime.discover()).find((s) => s.agentId === base.agentId);
      if (live?.cwd !== env.cwd || live.status !== "idle" || live.model !== friend.model)
        return yield* failWith("conflict", "The original session is not ready here. Nothing sent.");
    }
    return {
      session: {
        mode: "existing" as const,
        host: base.host,
        agentId: base.agentId,
        expectedMessageId: receipt.messageId,
      },
      parentId,
    };
  });

/** Sends a prompt to a friend, or to a group's coordinator, under a scoped request ID. */
export const ask = (input: AskInput) =>
  Effect.gen(function* () {
    const timed = input;
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    if (input.prompt.trim() === "") return yield* failWith("usage", "the prompt is empty");
    if (input.edit && isGroupTarget(input.target))
      return yield* failWith("usage", "--edit starts one Friend's session, not a group's");
    if (input.edit && input.reuse)
      return yield* failWith(
        "usage",
        "--edit starts a new session. Continue an editable one with 'gettomo resume <task-id> --edit'.",
      );
    yield* checkLimit(input.limit);
    const requestId = input.requestId ?? host.newId();
    const notes = yield* notesForWork;
    const target = yield* readTarget(input.target);
    if (target.kind === "group") {
      if (input.threadAppend !== undefined)
        return yield* failWith("invalid", "A thread append requires an individual Friend.");
      const group = target.group;
      const name = group.name;
      const lead = yield* registry.readFriend(group.lead);
      const roster = [];
      for (const member of group.members) {
        if (member === group.lead) continue;
        const profile = yield* registry.readFriend(member);
        roster.push({
          name: profile.name,
          preset: profile.preset,
          description: profile.description,
        });
      }
      if (input.queued && input.reuse)
        return yield* failWith("usage", "a queued run starts a new lead session");
      const binding = yield* askBinding(input, lead, requestId);
      if ("existing" in binding) return yield* finishTurn(binding.existing, timed);
      const dispatched = yield* dispatch({
        scope: input.queued ? runScope(name) : `ask:@${name}`,
        requestId,
        kind: binding.parentId === null ? "group" : "followup",
        target: `@${name}`,
        friend: lead,
        prompt: input.prompt,
        wire: coordinatorPrompt(
          lead,
          group,
          roster,
          input.prompt,
          notes,
          input.limit ?? DEFAULT_LIMIT,
          input.threadContext,
        ),
        access: "read-only",
        ...binding,
      });
      return yield* finishTurn(dispatched, timed);
    }
    const friend = target.friend;
    const binding = yield* askBinding(input, friend, requestId);
    if ("existing" in binding) return yield* finishTurn(binding.existing, timed);
    const dispatched = yield* dispatch({
      scope: input.threadAppend?.scope ?? `ask:${friend.name}`,
      requestId,
      kind: binding.parentId === null ? "direct" : "followup",
      target: friend.name,
      friend,
      prompt: input.prompt,
      wire:
        binding.parentId === null
          ? directPrompt(friend, input.prompt, notes, input.threadContext)
          : input.prompt,
      access: input.edit ? "edit" : "read-only",
      expectedHost: input.threadAppend?.host,
      expectedScopeHead: input.threadAppend?.head,
      ...binding,
    });
    return yield* withWorkspace(yield* finishTurn(dispatched, timed));
  });

/** Report where an editable session keeps its changes. Read-only sessions have none. */

export const resumeScope = (taskId: number) => `resume:${taskId}`;

export interface ResumeInput extends WaitOptions {
  readonly threadAppend?: ThreadAppend;
  readonly taskId: number;
  readonly prompt?: string | undefined;
  /** Required to continue an editable session, refused for a read-only one. */
  readonly edit?: boolean;
  readonly requestId?: string | undefined;
}

/**
 * Without a prompt: confirm delivery, wait for the reply and settle assignments.
 * With a prompt: continue the task's linked session with a follow-up task.
 */
const resumeTurn = (input: ResumeInput, spaceCollect?: SpaceCollect) =>
  Effect.gen(function* () {
    const timed = input;
    const ledger = yield* Ledger;
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    yield* checkLimit(input.limit);
    // Integrity guard: the whole conversation must be readable before any runtime call.
    yield* ledger.conversation(input.taskId);
    const base = yield* ledger.getTask(input.taskId);
    if (input.prompt === undefined) {
      if (input.edit) return yield* failWith("usage", "--edit needs a follow-up prompt");
      let task = base;
      if (task.status === "dispatching" || task.status === "uncertain")
        task = yield* reconcile(task, { requireSameCwd: input.requireSameCwd, spaceCollect });
      return yield* withWorkspace(
        yield* finishTurn({ task, delivery: "already-sent", error: null }, timed),
      );
    }
    if (input.prompt.trim() === "") return yield* failWith("usage", "the prompt is empty");
    if (base.status === "dispatching" || base.status === "uncertain") {
      return yield* failWith(
        "uncertain",
        `task #${base.id} has unconfirmed delivery. Run 'gettomo resume ${base.id}' without a prompt first.`,
      );
    }
    const session = yield* ledger.session(base.agentId);
    if (session === null) {
      return yield* failWith(
        "not-found",
        `task #${base.id} has no linked session. Ask again, or attach one with 'gettomo link ${base.id} --agent <id>'.`,
      );
    }
    const friend = yield* registry.readFriend(base.friend);
    const dispatched = yield* dispatch({
      scope: input.threadAppend?.scope ?? resumeScope(base.id),
      requestId: input.requestId ?? host.newId(),
      kind: "followup",
      target: base.target,
      friend,
      parentId: base.id,
      prompt: input.prompt,
      wire: input.prompt,
      access: input.edit ? "edit" : "read-only",
      requireSameCwd: input.requireSameCwd,
      expectedHost: input.threadAppend?.host,
      expectedScopeHead: input.threadAppend?.head,
      session: { mode: "existing", agentId: base.agentId, host: session.host },
    });
    return yield* withWorkspace(yield* finishTurn(dispatched, timed));
  });

export const resume = (input: ResumeInput) => resumeTurn(input);

/** The Space adapter verifies visibility and ownership before granting recovery. */
export const resumeSpaceTurn = (
  input: WaitOptions & { taskId: number; deadlineMs: number },
  binding: Omit<SpaceCollect, "wait" | "deadlineMs">,
) => resumeTurn(input, { ...binding, wait: input.wait, deadlineMs: input.deadlineMs });

/** Pin retries to their original task, even if newer sessions now rank higher. */
export const route = (input: AskInput) =>
  Effect.gen(function* () {
    if (!input.prompt.trim()) return yield* failWith("usage", "the prompt is empty");
    if (input.edit) return yield* failWith("usage", "routing never starts an editable session");
    const ledger = yield* Ledger;
    const env = yield* HostEnv;
    const registry = yield* FriendRegistry;
    const scope = `route:${input.target}`;
    const requestId = input.requestId ?? env.newId();
    const prior = yield* ledger.receipt(scope, requestId);
    let base: Task;
    if (prior) {
      yield* ledger.conversation(prior.taskId);
      const previous = yield* ledger.getTask(prior.taskId);
      if (previous.parentId === null || previous.prompt !== input.prompt)
        return yield* failWith(
          "conflict",
          "This request ID already belongs to another prompt.",
          "request_mismatch",
        );
      const members = yield* routingMembers(input.target);
      if (!members.includes(previous.friend))
        return yield* failWith("conflict", "The original Friend is no longer a member.");
      base = yield* ledger.getTask(previous.parentId);
      if (
        base.agentId !== previous.agentId ||
        base.host !== previous.host ||
        base.friend !== previous.friend
      )
        return yield* failWith("conflict", "The original session binding has changed.");
      yield* requireHost(base.host, `task #${base.id}`);
      // Never attempt a claim after observing an in-flight request. Another
      // process may change it to failed between this read and the transaction.
      if (prior.status !== "failed")
        return yield* finishTurn(existingOutcome(previous, prior), input);
      const runtime = yield* AgentRuntime;
      const original = (yield* runtime.discover()).find((row) => row.agentId === base.agentId);
      if (
        !original ||
        original.cwd !== env.cwd ||
        (original.status !== "idle" && original.status !== "closed")
      )
        return yield* failWith(
          "conflict",
          "The original session is not ready in this directory. Nothing sent.",
        );
    } else {
      const plan = yield* planRoute(input.target, input.prompt);
      if (plan.decision !== "reuse" || !plan.match?.taskId)
        return yield* failWith(
          "conflict",
          plan.reason + " Nothing sent.",
          plan.decision === "none"
            ? "no_match"
            : plan.decision === "ambiguous"
              ? "ambiguous"
              : "route_blocked",
        );
      base = yield* ledger.getTask(plan.match.taskId);
      if (
        base.agentId !== plan.match.agentId ||
        base.host !== plan.match.host ||
        base.friend !== plan.match.friend
      )
        return yield* failWith("conflict", "Session changed, preview again.");
    }
    const friend = yield* registry.readFriend(base.friend);
    const result = yield* dispatch({
      scope,
      requestId,
      kind: "followup",
      target: base.target,
      friend,
      parentId: base.id,
      prompt: input.prompt,
      wire: input.prompt,
      access: "read-only",
      requireSameCwd: input.requireSameCwd,
      session: { mode: "existing", agentId: base.agentId, host: base.host },
    });
    return yield* finishTurn(result, input);
  });

const manualLinkTarget = (agentId: string) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const existing = yield* ledger.session(agentId);
    if (existing?.taskId != null) {
      const { root } = yield* ledger.conversation(existing.taskId);
      if (isSdkSpaceScope(root.requestScope))
        return yield* failWith("conflict", "Continue this thread through its owning Space.");
    }
    return existing;
  });

/** Attaches an existing runtime session to a task so later follow-ups continue there. */
export const link = (taskId: number, agentId: string) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    if (!AGENT_ID.test(agentId)) return yield* failWith("invalid", `invalid agent ID "${agentId}"`);
    // Integrity guard: the whole conversation must be readable before any runtime call.
    const { root } = yield* ledger.conversation(taskId);
    if (isSdkSpaceScope(root.requestScope))
      return yield* failWith("conflict", "Continue this thread through its owning Space.");
    const task = yield* ledger.getTask(taskId);
    const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
    const unsettled =
      task.status === "dispatching" || task.status === "uncertain" || task.status === "failed";
    if (!unsettled && task.agentId !== agentId) {
      return yield* failWith(
        "conflict",
        `task #${task.id} is already linked to session ${task.agentId}; follow up there with 'gettomo resume ${task.id} <prompt>'`,
      );
    }
    const existing = yield* manualLinkTarget(agentId);
    if (task.agentId !== agentId && (isGroupTarget(task.target) || existing !== null))
      return yield* failWith(
        "conflict",
        "Cannot rebind a group to another session or replace an existing task link. Nothing changed.",
      );
    if (existing !== null && existing.friend !== task.friend) {
      return yield* failWith(
        "conflict",
        `session ${agentId} belongs to ${existing.friend}, not ${task.friend}`,
      );
    }
    const runtimeHost = yield* requireHost(task.host, `task #${task.id}`);
    if (existing !== null) yield* requireHost(existing.host, `session ${agentId}`);
    const other = yield* ledger.unsettledOn(agentId, task.id);
    if (other !== null) return yield* failWith("conflict", unsettledMessage(other));
    const state = yield* runtime.inspect(agentId);
    if (state === null) {
      return yield* failWith("not-found", `no session ${agentId} exists on host ${runtimeHost}`);
    }
    const model =
      state.model ??
      (yield* registry.readFriend(task.friend).pipe(
        Effect.map((f) => f.model),
        Effect.orElseSucceed(() => "unknown"),
      ));
    const session: SessionLink = yield* ledger.linkSession({
      runtime: sessionRuntime(runtime.name),
      agentId,
      host: runtimeHost,
      friend: task.friend,
      model,
      taskId: task.id,
      origin: "linked",
      createdAt: host.now(),
    });
    // Another repair can win the unique session link during the runtime checks.
    // Only the winner may confirm a previously unlinked task's receipt.
    if (
      session.host !== task.host ||
      session.friend !== task.friend ||
      (task.agentId !== agentId && (session.taskId !== task.id || session.origin !== "linked"))
    )
      return yield* failWith(
        "conflict",
        "Another task owns that session. This task was not changed.",
      );
    if (receipt !== null && receipt.status !== "delivered") {
      yield* ledger.settleReceipt({
        scope: task.requestScope,
        requestId: task.requestId,
        status: "delivered",
        detail: `linked to session ${agentId}`,
        now: host.now(),
      });
    }
    const updated = yield* ledger.updateTask(
      task.id,
      unsettled ? { agentId, status: "running", error: null } : { agentId },
      host.now(),
    );
    return { task: updated, session };
  });

/**
 * Starts tracking an existing session for a friend without sending anything.
 * The agent ID is the request ID, so attaching the same session twice returns the same task.
 */
export const attach = (friendName: string, agentId: string) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const registry = yield* FriendRegistry;
    const host = yield* HostEnv;
    yield* checkName("friend", friendName);
    if (!AGENT_ID.test(agentId)) return yield* failWith("invalid", `invalid agent ID "${agentId}"`);
    const friend = yield* registry.readFriend(friendName);
    const existing = yield* manualLinkTarget(agentId);
    if (existing !== null && existing.friend !== friend.name) {
      return yield* failWith(
        "conflict",
        `session ${agentId} belongs to ${existing.friend}, not ${friend.name}`,
      );
    }
    const runtimeHost =
      existing !== null
        ? yield* requireHost(existing.host, `session ${agentId}`)
        : yield* runtime.host();
    const state = yield* runtime.inspect(agentId);
    if (state === null) {
      return yield* failWith("not-found", `no session ${agentId} exists on host ${runtimeHost}`);
    }
    const claim = yield* ledger.claim({
      scope: `attach:${friend.name}`,
      requestId: agentId,
      messageId: `attach-${agentId}`,
      now: host.now(),
      task: {
        kind: "attached",
        target: friend.name,
        friend: friend.name,
        parentId: null,
        prompt: "",
        agentId,
        host: runtimeHost,
        sessionMode: "existing",
      },
    });
    if (claim._tag === "Mismatch") {
      return yield* failWith(
        "conflict",
        `session ${agentId} is tracked as task #${claim.task.id} on host ${claim.task.host}, but the connected host is ${runtimeHost}`,
      );
    }
    if (claim._tag === "SessionBusy")
      return yield* failWith("conflict", unsettledMessage(claim.task));
    if (claim._tag === "Cancelled" || claim._tag === "AtCapacity")
      return yield* Effect.fail(cancelledError());
    if (claim._tag === "Existing") {
      if (claim.receipt.status !== "delivered") {
        return yield* failWith(
          "conflict",
          `session ${agentId} is already being attached as task #${claim.task.id}`,
        );
      }
      const session = yield* ledger.session(agentId);
      return { task: claim.task, session, delivery: "already-sent" as Delivery };
    }
    yield* ledger.settleReceipt({
      scope: `attach:${friend.name}`,
      requestId: agentId,
      status: "delivered",
      detail: "attached an existing session; nothing was sent",
      now: host.now(),
    });
    const session = yield* ledger.linkSession({
      runtime: sessionRuntime(runtime.name),
      agentId,
      host: runtimeHost,
      friend: friend.name,
      model: state.model ?? friend.model,
      taskId: claim.task.id,
      origin: "linked",
      createdAt: host.now(),
    });
    const task = yield* ledger.updateTask(claim.task.id, { status: "running" }, host.now());
    return { task, session, delivery: "sent" as Delivery };
  });
