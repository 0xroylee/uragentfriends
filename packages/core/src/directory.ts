import { readTarget } from "./target.ts";
import { Effect } from "effect";
import { failWith, FriendsError } from "./errors.ts";
import {
  isGroupTarget,
  isSdkSpaceScope,
  runtimeLabel,
  type Blocker,
  type DeliveryReceipt,
  type LiveSession,
  type SessionLink,
  type TaskEntry,
  type Task,
} from "./model.ts";
import { AgentRuntime, FriendRegistry, HostEnv, Ledger } from "./ports.ts";

export interface SessionSummary extends LiveSession {
  readonly host: string;
  readonly friend: string | null;
  readonly taskId: number | null;
  readonly taskStatus: Task["status"] | null;
  readonly summary: string;
  readonly action: string | null;
}

export const sessionBlockerKind = (
  status: LiveSession["status"],
  taskStatus: Task["status"] | null,
): Blocker["kind"] | null => {
  if (status === "permission" || status === "error" || status === "unavailable") return status;
  if (status === "idle" && (taskStatus === "uncertain" || taskStatus === "failed"))
    return "blocked";
  return null;
};

const compact = (text: string) => text.replace(/\s+/gu, " ").trim().slice(0, 160);

const actionFor = (session: LiveSession, label: string, task?: Task): string | null => {
  if (session.status === "permission") return `Answer in ${label}`;
  if (session.status === "unavailable") return `Check provider in ${label}`;
  if (task?.status === "uncertain" || task?.status === "dispatching")
    return `Check delivery: gettomo resume ${task.id}`;
  if (session.status === "running") return null;
  if (session.status === "error" || task?.status === "failed")
    return task ? `Inspect: gettomo task ${task.id}` : `Inspect error in ${label}`;
  if (task?.status === "needs-attention" || task?.status === "running")
    return `Collect reply: gettomo resume ${task.id}`;
  return session.attention ? `Review in ${label}` : null;
};

export interface DirectoryOptions {
  readonly all: boolean;
  readonly inbox: boolean;
  readonly search?: string | undefined;
}

interface Candidate {
  readonly session: SessionSummary;
  readonly topics: string;
  readonly localAsk: boolean;
  readonly damage: FriendsError | null;
  readonly task: Task | undefined;
}

// Keep the directory read-only. The runtime supplies metadata; only local prompts
// are used for matching. No timeline fetches or memory reads are needed.
const directory = (all: boolean, routing = false) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const label = runtimeLabel(runtime.name);
    const ledger = yield* Ledger;
    const { cwd } = yield* HostEnv;
    const links = yield* ledger.listSessions();
    const host = yield* runtime.host();
    const owners = new Map(
      links
        .filter(
          (link) => link.host === host && (link.runtime == null || link.runtime === runtime.name),
        )
        .map((link) => [link.agentId, link]),
    );
    const rows: Candidate[] = [];
    for (const live of yield* runtime.discover()) {
      if (!all && live.cwd !== cwd) continue;
      const link = owners.get(live.agentId);
      const { recent: history, verified, damage } = yield* resolveSession(live.agentId, host, link);
      // A historical CLI attachment can be newer than the owning Space turn.
      if (routing && history.some(({ task }) => isSdkSpaceScope(task.requestScope))) continue;
      const recent: typeof history = [];
      let sessionDamage: FriendsError | null = damage;
      const ambiguousRefusalIds = new Set<number>();
      // A refused send did not create a turn. Keep it visible in the inbox,
      // but do not use unsent prompts as context for a new route.
      for (const entry of history) {
        const { task } = entry;
        if (routing && task.status === "failed" && task.kind === "followup") {
          const receipt = yield* Effect.catch(
            ledger.receipt(task.requestScope, task.requestId),
            (error) => {
              if (error.code === "blocked") {
                sessionDamage ??= error;
                ambiguousRefusalIds.add(task.id);
              } else if (error.code !== "not-found") {
                return Effect.fail(error);
              }
              return Effect.succeed(null);
            },
          );
          if (receipt?.status === "failed") continue;
        }
        recent.push(entry);
      }
      const task = recent[0]?.task;
      const prompts: string[] = [];
      let inspected = 0;
      // Preserve ambiguous prompts for fail-closed matching without displacing known turns.
      for (const entry of recent) {
        if (inspected === 5) break;
        if (entry.task.prompt) prompts.push(entry.task.prompt);
        if (!ambiguousRefusalIds.has(entry.task.id)) inspected++;
      }
      const session: SessionSummary = {
        ...live,
        host,
        friend: routing ? (link?.friend ?? null) : (verified?.origin.friend ?? null),
        taskId: task?.id ?? null,
        taskStatus: task?.status ?? null,
        summary: compact(prompts[0] || live.title) || "Untitled session",
        action: actionFor(live, label, task),
      };
      const root = history.reduce<Task | undefined>(
        (first, entry) => (!first || entry.task.id < first.id ? entry.task : first),
        undefined,
      );
      const localAsk =
        !!root &&
        (root.kind === "direct" || root.kind === "group") &&
        root.requestScope === "ask:" + root.target &&
        history.every((entry) => entry.local && entry.task.kind !== "attached");
      rows.push({
        session,
        task,
        localAsk,
        damage:
          sessionDamage ??
          (routing && link && !verified
            ? new FriendsError({
                code: "blocked",
                message: "Cannot verify the previous turn for reuse.",
              })
            : null),
        topics: [live.title, ...prompts].join(" "),
      });
    }
    return rows;
  });

export const discoverSessions = (options: DirectoryOptions) =>
  Effect.gen(function* () {
    const query = options.search?.toLowerCase().trim();
    const entries = yield* directory(options.all);
    return entries
      .filter(
        ({ session: s, topics }) =>
          (!options.inbox || s.action !== null) &&
          (!query ||
            [topics, s.agentId, s.model, s.cwd, s.friend, s.status].some((v) =>
              v?.toLowerCase().includes(query),
            )),
      )
      .map((e) => e.session)
      .toSorted(
        (a, b) =>
          Number(Boolean(b.action)) - Number(Boolean(a.action)) ||
          b.updatedAt.localeCompare(a.updatedAt) ||
          a.agentId.localeCompare(b.agentId),
      );
  });

// Exclude the CLI's boilerplate and conversational filler from topic evidence.
const ignored = new Set(
  (
    "a an and are as at be by do did for from had has if in is it me my no of on or our that the this to up we was will with would your " +
    "can you should help how what about new existing first second one suggest give follow run agent session sessions paseo file files only changes current project using task read report please now fix check friends gettomo issue continue investigate debug debugging work again review update implement test tests"
  ).split(" "),
);
const tokens = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
      (t) => t.length >= 2 && !ignored.has(t),
    ),
  );

export interface RoutePlan {
  readonly decision: "reuse" | "none" | "ambiguous" | "blocked";
  readonly match: SessionSummary | null;
  readonly reason: string;
  readonly candidates: ReadonlyArray<{
    session: SessionSummary;
    matched: ReadonlyArray<string>;
    skills: ReadonlyArray<string>;
  }>;
}

export const routingMembers = (target: string) =>
  Effect.gen(function* () {
    const resolved = yield* readTarget(target);
    if (resolved.kind === "friend") return [resolved.friend.name];
    return resolved.group.members.filter((member) => member !== resolved.group.lead);
  });

const rank = (
  target: string | null,
  prompt: string,
  ask?: { name: string; model: string },
  advice = false,
) =>
  Effect.gen(function* () {
    const members = ask ? [ask.name] : target === null ? null : yield* routingMembers(target);
    const terms = tokens(prompt);
    const rows = yield* directory(false, true);
    const registry = yield* FriendRegistry;
    const profiles = yield* registry.listFriends();
    const skills = new Map<string, Set<string>>();
    const roles = new Map<string, string>();
    for (const entry of profiles) {
      if (entry._tag === "Readable" && (!members || members.includes(entry.friend.name))) {
        skills.set(entry.friend.name, tokens(entry.friend.description));
        roles.set(entry.friend.name, entry.friend.preset);
      }
    }
    const candidates = rows
      .flatMap(({ session, topics, task, localAsk, damage }) => {
        if (
          !task ||
          !session.friend ||
          (members && !members.includes(session.friend)) ||
          (advice && !skills.has(session.friend)) ||
          session.friend !== task.friend
        )
          return [];
        // A route selects a worker. An ask may only return to its own Friend
        // or the same group's lead, never a Slack thread or a delegated session.
        if (ask) {
          if (!localAsk || task.target !== target || session.model !== ask.model) return [];
        } else if (isGroupTarget(task.target) && !(advice && !target)) return [];
        const vocabulary = tokens(topics);
        const matched = [...terms].filter((term) => vocabulary.has(term));
        const expertise = [...terms].filter((term) => skills.get(session.friend ?? "")?.has(term));
        return matched.length ? [{ session, matched, skills: expertise, damage }] : [];
      })
      .toSorted(
        (a, b) =>
          b.matched.length - a.matched.length ||
          b.skills.length - a.skills.length ||
          b.session.updatedAt.localeCompare(a.session.updatedAt),
      );
    return { terms, skills, candidates, roles };
  });

export const planRoute = (target: string, prompt: string, ask?: { name: string; model: string }) =>
  Effect.gen(function* () {
    const { terms, candidates } = yield* rank(target, prompt, ask);
    return yield* select(candidates, ask ? 2 : Math.min(2, terms.size), !ask);
  });

const select = (
  candidates: ReadonlyArray<RoutePlan["candidates"][number] & { damage: FriendsError | null }>,
  minimum: number,
  allowClosed: boolean,
) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const label = runtimeLabel(runtime.name);
    const ledger = yield* Ledger;
    const best = candidates[0];
    const result = (
      decision: RoutePlan["decision"],
      reason: string,
      match: SessionSummary | null = null,
    ): RoutePlan => ({
      decision,
      reason,
      match,
      candidates: candidates
        .slice(0, 5)
        .map(({ session, matched, skills }) => ({ session, matched, skills })),
    });
    if (!best)
      return result(
        "none",
        "No matching linked session here. Use gettomo sessions --live, link a session, or start work with gettomo ask.",
      );
    if (
      best.matched.length === candidates[1]?.matched.length &&
      best.skills.length === candidates[1]?.skills.length
    )
      return result(
        "ambiguous",
        "Several sessions match equally. Choose one with gettomo resume <task>.",
      );
    if (best.matched.length < minimum)
      return result("ambiguous", "The match is weak. Choose a task with gettomo resume <task>.");
    const s = best.session;
    if (s.taskId === null) return result("blocked", "No task belongs to this session.", s);
    yield* ledger.conversation(s.taskId);
    if (best.damage) return yield* Effect.fail(best.damage);
    const pending = yield* ledger.unsettledOn(s.agentId, null);
    if (pending)
      return result(
        "blocked",
        `Task #${pending.id} has unsettled work. Run gettomo resume ${pending.id} first.`,
        s,
      );
    if (s.status !== "idle" && (!allowClosed || s.status !== "closed"))
      return result("blocked", `Session is ${s.status}. Check it in ${label}.`, s);
    if (s.taskStatus !== "completed")
      return result("blocked", `Inspect task #${s.taskId} before continuing.`, s);
    return result(
      "reuse",
      `Matched ${best.matched.join(", ")}.${best.skills.length ? ` Friend expertise: ${best.skills.join(", ")}.` : ""}`,
      s,
    );
  });

export const delivered = (task: Task, receipt: DeliveryReceipt | null) =>
  receipt?.status === "delivered" &&
  receipt.taskId === task.id &&
  receipt.agentId === task.agentId &&
  !!receipt.messageId;

export const sessionOrigin = (source: Task, session: SessionLink | null) =>
  Ledger.use((ledger) =>
    Effect.gen(function* () {
      if (
        !session ||
        session.agentId !== source.agentId ||
        session.friend !== source.friend ||
        session.host !== source.host ||
        session.taskId === null ||
        !Number.isSafeInteger(session.taskId) ||
        session.taskId < 1
      )
        return null;
      const origin = yield* ledger.getTask(session.taskId);
      return origin.id === session.taskId &&
        origin.agentId === source.agentId &&
        origin.host === source.host &&
        origin.friend === source.friend
        ? origin
        : null;
    }),
  );

export const linkedSessionReplacement = (source: Task, session: SessionLink | null, origin: Task) =>
  session?.origin === "linked" && origin.id === source.id && !isGroupTarget(source.target);

export const replacementDelivered = (
  source: Task,
  session: SessionLink | null,
  origin: Task,
  receipt: DeliveryReceipt | null,
) =>
  receipt?.status === "delivered" &&
  receipt.taskId === source.id &&
  !!receipt.messageId &&
  linkedSessionReplacement(source, session, origin) &&
  (source.kind !== "attached" ||
    receipt.agentId === source.agentId ||
    (source.requestScope === "attach:" + source.friend &&
      receipt.agentId === source.requestId &&
      receipt.messageId === "attach-" + receipt.agentId));

export const recoverUnreadableSession = <A, R>(effect: Effect.Effect<A, FriendsError, R>) =>
  Effect.catch(effect, (error) =>
    error.code === "blocked" || error.code === "not-found"
      ? Effect.succeed(null)
      : Effect.fail(error),
  );

type SessionTask = Extract<TaskEntry, { _tag: "Task" }> & { readonly local: boolean };

const unsettled = ({ status }: Task) =>
  status === "dispatching" ||
  status === "running" ||
  status === "uncertain" ||
  status === "needs-attention";

export const sessionTurnReceipt = (task: Task, receipt: DeliveryReceipt | null) =>
  receipt !== null &&
  receipt.taskId === task.id &&
  receipt.agentId === task.agentId &&
  !!receipt.messageId;

export const taskAttemptReceipt = (
  task: Task,
  receipt: DeliveryReceipt | null,
  session: SessionLink | null,
) =>
  sessionTurnReceipt(task, receipt) ||
  (session !== null &&
    session.agentId === task.agentId &&
    session.host === task.host &&
    session.friend === task.friend &&
    session.taskId === task.id &&
    replacementDelivered(task, session, task, receipt));

export const sessionOriginReceipt = (
  origin: Task,
  link: SessionLink,
  receipt: DeliveryReceipt | null,
) => delivered(origin, receipt) || replacementDelivered(origin, link, origin, receipt);

const missingSessionReceipt = () => failWith("blocked", "Missing or inconsistent session receipt.");

const verifyConversationTasks = (tasks: readonly Task[], validated: Set<number>) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    for (const task of tasks) {
      if (validated.has(task.id)) continue;
      const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
      const link = yield* ledger.session(task.agentId);
      if (!taskAttemptReceipt(task, receipt, link)) return yield* missingSessionReceipt();
      if (
        link?.taskId === task.id &&
        link.agentId === task.agentId &&
        (link.host !== task.host ||
          link.friend !== task.friend ||
          !sessionOriginReceipt(task, link, receipt))
      )
        return yield* missingSessionReceipt();
      validated.add(task.id);
    }
  });

const verifiedOrigin = (link: SessionLink, validated: Set<number>) =>
  Effect.gen(function* () {
    if (link.taskId === null) return yield* missingSessionReceipt();
    const ledger = yield* Ledger;
    const conversation = yield* ledger.conversation(link.taskId);
    const source = yield* ledger.getTask(link.taskId);
    if (source.agentId !== link.agentId) return null;
    const origin = yield* sessionOrigin(source, link);
    if (!origin) return yield* missingSessionReceipt();
    const receipt = yield* ledger.receipt(origin.requestScope, origin.requestId);
    if (!sessionOriginReceipt(origin, link, receipt)) return yield* missingSessionReceipt();
    yield* verifyConversationTasks(conversation.tasks, validated);
    return { task: origin, receipt, root: conversation.root };
  });

const verifiedHistory = (link: SessionLink, recent: readonly SessionTask[]) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const validated = new Set<number>();
    const origin = yield* verifiedOrigin(link, validated);
    if (!origin) return null;
    const turns = [];
    for (const { task } of recent) {
      if (task.id < origin.task.id || task.friend !== link.friend) continue;
      let turn = origin.receipt;
      if (task.id !== origin.task.id) {
        if (!validated.has(task.id)) {
          const conversation = yield* ledger.conversation(task.id);
          yield* verifyConversationTasks(conversation.tasks, validated);
        }
        turn = yield* ledger.receipt(task.requestScope, task.requestId);
        if (!sessionTurnReceipt(task, turn)) return yield* missingSessionReceipt();
      }
      turns.push({
        task,
        executionAt: turn?.updatedAt ?? task.updatedAt,
        delivered: task.id === origin.task.id || turn?.status === "delivered",
      });
    }
    const ordered = turns.toSorted(
      (a, b) =>
        Number(unsettled(b.task)) - Number(unsettled(a.task)) ||
        b.executionAt.localeCompare(a.executionAt) ||
        Number(b.delivered) - Number(a.delivered) ||
        b.task.id - a.task.id,
    );
    return {
      origin: origin.task,
      root: origin.root,
      latest: ordered[0]?.task ?? origin.task,
      ordered,
    };
  });

export const resolveSession = (
  agentId: string,
  host: string,
  link?: SessionLink,
  { isolateDamaged = false }: { readonly isolateDamaged?: boolean } = {},
) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const entries = yield* ledger.tasksForSession(agentId);
    const recent = entries.flatMap((entry) =>
      entry._tag === "Task" && entry.task.host === host && entry.task.agentId === agentId
        ? [entry]
        : [],
    );
    let damage: FriendsError | null = null;
    const verified =
      link?.host === host && link.agentId === agentId
        ? yield* Effect.catch(verifiedHistory(link, recent), (error) => {
            if (error.code !== "blocked" && error.code !== "not-found") return Effect.fail(error);
            if (!isolateDamaged && error.code === "blocked") damage = error;
            return Effect.succeed(null);
          })
        : null;
    const order = new Map(verified?.ordered.map(({ task }, i) => [task.id, i]));
    const orderedRecent = verified
      ? recent.toSorted(
          (a, b) => (order.get(a.task.id) ?? order.size) - (order.get(b.task.id) ?? order.size),
        )
      : recent;
    return { recent: orderedRecent, verified, damage };
  });

export const verifiedSessionTask = (
  link: SessionLink,
  options?: { readonly isolateDamaged?: boolean },
) =>
  Effect.flatMap(resolveSession(link.agentId, link.host, link, options), ({ verified, damage }) =>
    damage ? Effect.fail(damage) : Effect.succeed(verified),
  );

// Suggestions and explicit thread links must agree on the origin and current membership.
export const canContinue = (source: Task, allowLinkedReplacement = false) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    if (
      source.status !== "completed" ||
      (source.target !== source.friend && !isGroupTarget(source.target))
    )
      return false;
    const session = yield* ledger.session(source.agentId);
    const receipt = yield* ledger.receipt(source.requestScope, source.requestId);
    if (!allowLinkedReplacement && !delivered(source, receipt)) return false;
    const origin = yield* sessionOrigin(source, session);
    if (
      !origin ||
      isSdkSpaceScope(origin.requestScope) ||
      (!delivered(source, receipt) && !replacementDelivered(source, session, origin, receipt))
    )
      return false;
    const profiles = yield* FriendRegistry;
    yield* profiles.readFriend(source.friend);
    const owner =
      origin.kind === "delegated" && origin.parentId !== null
        ? yield* ledger.getTask(origin.parentId)
        : source;
    if (isGroupTarget(owner.target)) {
      const group = yield* profiles.readGroup(owner.target.slice(1));
      if (group.lead !== owner.friend || !group.members.includes(source.friend)) return false;
    }
    return true;
  });

export interface Suggestion {
  decision: "session" | "friend" | "ambiguous" | "blocked" | "none";
  friend: string | null;
  taskId: number | null;
  reason: string;
}

const result = (
  decision: Suggestion["decision"],
  reason: string,
  friend: string | null = null,
  taskId: number | null = null,
): Suggestion => ({ decision, reason, friend, taskId });

// A shareable projection: never include the prompt, title, directory or matched terms.
export const suggestWork = (input: string) =>
  Effect.gen(function* () {
    const [first, ...rest] = input.trim().split(/\s+/u);
    const group = first?.startsWith("@") ? first : null;
    const prompt = group ? rest.join(" ") : input.trim();
    if (!prompt) return yield* failWith("usage", "Use suggest [@group] <prompt>.");
    const { terms, skills, candidates, roles } = yield* rank(group, prompt, undefined, true);
    const plan = yield* select(candidates, 2, true);
    if (plan.decision === "ambiguous") {
      const weak = (candidates[0]?.matched.length ?? 0) < 2;
      return result(
        "ambiguous",
        weak
          ? "Only one topic matched. Add more detail."
          : "Several sessions match equally. Choose a task from sessions.",
      );
    }
    if (plan.match) {
      const { taskId, friend, agentId, host } = plan.match;
      const ledger = yield* Ledger;
      if (plan.decision === "reuse" && taskId && friend) {
        const task = yield* ledger.getTask(taskId);
        if (
          task.agentId === agentId &&
          task.host === host &&
          task.friend === friend &&
          (yield* canContinue(task))
        )
          return result(
            "session",
            "Unique session matching " + candidates[0]!.matched.length + " topics.",
            friend,
            taskId,
          );
      }
      return result(
        "blocked",
        plan.decision === "blocked"
          ? plan.reason
          : "The session link, delivery receipt or current membership could not be verified.",
        friend,
        taskId,
      );
    }
    // Only use role verbs if descriptions give no signal. A role never
    // overrides evidence from the current session or an explicit description.
    const hints = new Set(prompt.toLowerCase().match(/[a-z]+/g) ?? []);
    const roleScore = (name: string) => {
      const role = roles.get(name);
      const words =
        role === "engineer"
          ? ["debug", "fix", "refactor", "implement", "bug", "code", "tests"]
          : role === "manager"
            ? ["plan", "assign", "coordinate", "delegate", "prioritize"]
            : [];
      return words.filter((w) => hints.has(w)).length;
    };
    const described = [...skills].map(([friend, words]) => ({
      friend,
      score: [...terms].filter((term) => words.has(term)).length,
    }));
    const byDescription = described.some((item) => item.score > 0);
    const experts = (
      byDescription
        ? described
        : described.map(({ friend }) => ({ friend, score: roleScore(friend) }))
    ).toSorted((a, b) => b.score - a.score);
    const best = experts[0];
    if (!best?.score)
      return result(
        "none",
        "No matching session or Friend description. Choose a Friend explicitly.",
      );
    if (best.score === experts[1]?.score)
      return result("ambiguous", "Several Friends match equally. Choose a Friend explicitly.");
    return result(
      "friend",
      byDescription ? "Best match by Friend description." : "Best match by preset role.",
      best.friend,
    );
  });
