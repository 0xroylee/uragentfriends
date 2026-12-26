import { Effect } from "effect";
import { recoverUnreadableSession, sessionBlockerKind, verifiedSessionTask } from "./directory.ts";
import { failWith, type FriendsError } from "./errors.ts";
import { awaitTask } from "./dispatch.ts";
import { deliverable } from "./threads.ts";
import { stripAssignmentBlocks } from "./prompts.ts";
import { nameProblem, runtimeLabel, sessionRuntime, type LiveSession, type Task } from "./model.ts";
import { coordinatorPlanState } from "./plans.ts";
import { AgentRuntime, HostEnv, Ledger } from "./ports.ts";
import { isCoordinatorTurn } from "./recorded-plan.ts";
import { RECENTLY_FINISHED_WINDOW_MS } from "./views.ts";

export const ACTIVITY_GROUPS = [
  ["needsYou", "Needs you", "needs-you"],
  ["running", "Running", "running"],
  ["waiting", "Waiting", "waiting"],
  ["recentlyFinished", "Recently finished", "recently-finished"],
] as const;

type Group = (typeof ACTIVITY_GROUPS)[number][2] | "quiet";
type Reason =
  | "permission"
  | "unavailable"
  | "error"
  | "attention"
  | "delivery-unconfirmed"
  | "failed"
  | "blocked"
  | "active-turn"
  | "attached"
  | "uncollected"
  | "awaiting-team"
  | "completed";

export interface ActivityItem {
  readonly taskId: number;
  readonly originTaskId: number;
  readonly friend: string;
  readonly target: string;
  readonly group: Group;
  readonly reason: Reason;
  readonly liveStatus: LiveSession["status"] | "missing";
  readonly taskStatus: Task["status"] | "unreadable";
  readonly origin: "created" | "linked";
  readonly runtimeLabel: string;
  readonly updatedAt: string;
  readonly revision: number;
}

export interface ActivitySnapshot {
  readonly version: 1;
  readonly runtimeLabel: string;
  readonly followedCount: number;
  readonly groups: Readonly<Record<(typeof ACTIVITY_GROUPS)[number][0], readonly ActivityItem[]>>;
}

const classify = (
  live: LiveSession | null,
  task: Task,
  root: Task,
  now: number,
  view: ActivityView,
) =>
  Effect.gen(function* (): Effect.fn.Return<readonly [Group, Reason], FriendsError, Ledger> {
    const status = live?.status;
    const blocker = status && sessionBlockerKind(status, task.status);
    if (blocker && blocker !== "blocked") return ["needs-you", blocker];
    // In the inbox a concrete next step takes precedence over a generic attention flag.
    const attached = task.status === "running" && task.kind === "attached";
    if (
      live?.attention &&
      (view !== "inbox" || status === "running" || task.status === "completed" || attached)
    )
      return ["needs-you", "attention"];
    if (status !== "running") {
      if (task.status === "uncertain" || task.status === "dispatching")
        return ["needs-you", "delivery-unconfirmed"];
      if (task.status === "failed") return ["needs-you", "failed"];
      if (!live && (task.status === "needs-attention" || task.status === "running"))
        return ["needs-you", "blocked"];
      if (task.status === "completed" && isCoordinatorTurn(task)) {
        const team = yield* coordinatorPlanState(task, root);
        if (team === "blocked") return ["needs-you", "blocked"];
        if (team === "waiting") return ["waiting", "awaiting-team"];
      }
    }
    if (status === "running") return ["running", "active-turn"];
    if (attached) return ["waiting", "attached"];
    if (task.status === "running" || task.status === "needs-attention")
      return ["waiting", "uncollected"];
    return [
      now - Date.parse(task.updatedAt) < RECENTLY_FINISHED_WINDOW_MS
        ? "recently-finished"
        : "quiet",
      "completed",
    ];
  });

const matchesRuntime = (recorded: string | null | undefined, name: string) =>
  recorded == null || recorded === name;

const discoveryTimeout = <A, E>(operation: Effect.Effect<A, E>) =>
  operation.pipe(
    Effect.timeoutOption("8 seconds"),
    Effect.flatMap((result) =>
      result._tag === "Some"
        ? Effect.succeed(result.value)
        : failWith("unavailable", "Runtime discovery timed out."),
    ),
  );

export interface ActivityWatchHandle {
  readonly host: string;
  readonly agentId: string;
  readonly originTaskId: number | null;
  readonly expectedRevision: number;
}

interface ActivityEntry {
  readonly item: ActivityItem;
  readonly followed: boolean;
  readonly handle: ActivityWatchHandle;
  readonly projectPath: string | null;
  readonly observedAt: string | null;
  readonly editable: boolean;
}

type ActivityView = "watchlist" | "find" | "inbox";

const recentEnough = (now: number, updatedAt: string) =>
  now - Date.parse(updatedAt) < RECENTLY_FINISHED_WINDOW_MS;

const scanActivity = (view: ActivityView, taskId?: number) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const { now } = yield* HostEnv;
    const label = runtimeLabel(runtime.name);
    if (taskId !== undefined) yield* ledger.conversation(taskId);
    const sessionIds =
      taskId === undefined
        ? yield* ledger.listSessionIds()
        : [(yield* ledger.getTask(taskId)).agentId];
    const [host, sessions] = yield* discoveryTimeout(
      Effect.gen(function* () {
        const activeHost = yield* runtime.host();
        return [activeHost, yield* runtime.discover()] as const;
      }),
    );
    const liveById = new Map(sessions.map((live) => [live.agentId, live]));
    const watches = new Map(
      (view === "inbox" ? [] : yield* ledger.listSessionWatches(host))
        .filter((watch) => matchesRuntime(watch.runtime, runtime.name))
        .map((watch) => [watch.agentId, watch]),
    );
    // Scan identity separately so a corrupt link cannot hide healthy cards.
    const followedIds = [...watches.values()]
      .filter((watch) => watch.followed)
      .map((watch) => watch.agentId);
    const ids =
      view === "inbox"
        ? sessionIds
        : view === "find"
          ? new Set([...followedIds, ...sessionIds])
          : followedIds;
    const rows: ActivityEntry[] = [];
    const nowMs = Date.parse(now());
    for (const agentId of ids) {
      const watch = watches.get(agentId);
      const followed = watch?.followed ?? false;
      const live = liveById.get(agentId) ?? null;
      const link = yield* recoverUnreadableSession(ledger.session(agentId));
      const eligible = link && link.host === host && matchesRuntime(link.runtime, runtime.name);
      const resolved = eligible
        ? yield* recoverUnreadableSession(verifiedSessionTask(link, { isolateDamaged: true }))
        : null;
      if (
        resolved &&
        view === "find" &&
        !followed &&
        !live &&
        !recentEnough(nowMs, resolved.latest.updatedAt)
      )
        continue;
      const status = resolved
        ? yield* recoverUnreadableSession(
            classify(live, resolved.latest, resolved.root, nowMs, view),
          )
        : null;
      const revision = watch?.revision ?? 0;
      const base = {
        runtimeLabel: label,
        liveStatus: live?.status ?? ("missing" as const),
        revision,
      };
      const originTaskId =
        link?.taskId != null && Number.isSafeInteger(link.taskId) && link.taskId > 0
          ? link.taskId
          : null;
      let item: ActivityItem;
      if (resolved && status) {
        item = {
          ...base,
          taskId: resolved.latest.id,
          originTaskId: resolved.origin.id,
          friend: resolved.latest.friend,
          target: resolved.latest.target,
          group: status[0],
          reason: status[1],
          taskStatus: resolved.latest.status,
          origin: link!.origin,
          updatedAt: resolved.latest.updatedAt,
        };
      } else {
        if (!followed || !watch) continue;
        const friend = link && !nameProblem("friend", link.friend) ? link.friend : "unknown";
        item = {
          ...base,
          taskId: originTaskId ?? 0,
          originTaskId: originTaskId ?? 0,
          friend,
          target: friend,
          group: "needs-you",
          reason: "blocked",
          taskStatus: "unreadable",
          origin: link?.origin ?? "created",
          updatedAt: watch.updatedAt,
        };
      }
      rows.push({
        item,
        followed,
        projectPath: live?.workspace?.source ?? live?.cwd ?? null,
        observedAt: live?.updatedAt ?? null,
        editable: !!live?.workspace,
        handle: {
          host,
          agentId,
          originTaskId: eligible ? originTaskId : null,
          expectedRevision: revision,
        },
      });
    }
    rows.sort(
      ({ item: a }, { item: b }) =>
        b.updatedAt.localeCompare(a.updatedAt) ||
        b.taskId - a.taskId ||
        a.originTaskId - b.originTaskId,
    );
    return { label, rows };
  });

const activity = (view: ActivityView, taskId?: number) =>
  Ledger.use((ledger) => {
    const reader = ledger.readOnly?.();
    const scan = scanActivity(view, taskId);
    return reader ? Effect.provide(scan, reader) : scan;
  });

export const readActivity = Effect.map(
  activity("watchlist"),
  ({ label, rows }): ActivitySnapshot => {
    const followed = rows.map((row) => row.item);
    const groups: Record<(typeof ACTIVITY_GROUPS)[number][0], ActivityItem[]> = {
      needsYou: [],
      running: [],
      waiting: [],
      recentlyFinished: [],
    };
    for (const [key, , group] of ACTIVITY_GROUPS)
      groups[key] = followed.filter((item) => item.group === group);
    return { version: 1, runtimeLabel: label, followedCount: followed.length, groups };
  },
);

export const findActivityCandidates = Effect.map(activity("find"), ({ rows }) =>
  rows.map(({ followed, item }) => ({ ...item, followed })),
);

// Channel buttons retain session identity in memory. CLI projections omit it.
const activityCard = (find: boolean) =>
  Effect.map(activity(find ? "find" : "watchlist"), ({ label, rows }) => {
    const followed = rows.filter((row) => row.followed);
    const groups = ACTIVITY_GROUPS.map(
      ([key, , group]) => [key, followed.filter(({ item }) => item.group === group)] as const,
    );
    return {
      runtimeLabel: label,
      counts: Object.fromEntries(groups.map(([key, groupRows]) => [key, groupRows.length])),
      followedCount: followed.length,
      rows: (find ? rows : groups.flatMap(([, groupRows]) => groupRows)).map((row) => ({
        item: row.item,
        followed: row.followed,
        handle: row.handle,
      })),
    };
  });
const watchCard = activityCard(false);
const candidateCard = activityCard(true);
export const readActivityCard = (find: boolean) => (find ? candidateCard : watchCard);

const inboxNextSteps: Partial<Record<Reason, (id: number) => string>> = {
  permission: () => "Resolve permission in the runtime.",
  unavailable: () => "Runtime unavailable. Check the provider.",
  error: (id: number) => `Session error. Inspect with gettomo task ${id}.`,
  attention: () => "Review the session in the runtime.",
  "delivery-unconfirmed": (id: number) => `Delivery unconfirmed. Check with gettomo resume ${id}.`,
  failed: (id: number) => `Task failed. Inspect with gettomo task ${id}.`,
  blocked: (id: number) => `Task blocked. Inspect with gettomo task ${id}.`,
  uncollected: (id: number) => `Collect reply with gettomo resume ${id}.`,
};

const projectBasename = (path: string | null) => {
  const name = path
    ?.split(/[\\/]/u)
    .at(-1)
    ?.replace(/[^\p{L}\p{N} ._-]+/gu, "_")
    .trim();
  return name ? Array.from(name).slice(0, 64).join("") : "Unknown project";
};

// Only the channel's in-memory callback map holds the selection. Never send it to chat.
export interface InboxSelection {
  readonly taskId: number;
  readonly snapshot: string;
}

const selection = (row: ActivityEntry): InboxSelection => ({
  taskId: row.item.taskId,
  snapshot: JSON.stringify(row),
});

interface InboxRow {
  taskId: number;
  friend: string;
  nextStep: string;
  selection: InboxSelection;
}

const inboxCards = (recent: boolean) =>
  Effect.map(activity("inbox"), ({ rows }) => {
    const projects = new Map<string | null, InboxRow[]>();
    // Include quiet projects when assigning labels so clearing a blocker doesn't rename its peers.
    const names = new Map<string, Set<string | null>>();
    for (const row of rows) {
      const { item, projectPath } = row;
      const path = projectPath?.replace(/[\\/]+$/u, "") || null;
      const name = projectBasename(path);
      const paths = names.get(name) ?? new Set<string | null>();
      paths.add(path);
      names.set(name, paths);
      if (
        recent
          ? item.group !== "recently-finished"
          : item.group !== "needs-you" && item.reason !== "uncollected"
      )
        continue;
      const nextStep = recent
        ? row.editable
          ? "Review changes"
          : "Completed"
        : inboxNextSteps[item.reason]?.(item.taskId);
      if (!nextStep) continue;
      const tasks = projects.get(path) ?? [];
      if (!projects.has(path)) projects.set(path, tasks);
      tasks.push({ taskId: item.taskId, friend: item.friend, nextStep, selection: selection(row) });
    }
    const labels = new Map<string | null, string>();
    for (const [name, paths] of names)
      [...paths].toSorted().forEach((path, index) => {
        labels.set(path, paths.size === 1 ? name : `${name} (${index + 1})`);
      });
    return Array.from(projects, ([path, tasks]) => ({ project: labels.get(path)!, tasks }));
  });

export const readInboxCards = inboxCards(false);
export const readRecentCards = inboxCards(true);
export const readActivityInbox = Effect.map(readInboxCards, (groups) =>
  groups.map(({ project, tasks }) => ({
    project,
    tasks: tasks.map(({ taskId, friend, nextStep }) => ({ taskId, friend, nextStep })),
  })),
);

export type InboxAction = "details" | "collect" | "changes" | "revision";

export const inboxDetail = (ref: InboxSelection, action: InboxAction, authorized: () => boolean) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const { rows } = yield* activity("inbox", ref.taskId);
    let row = rows[0];
    if (!row || selection(row).snapshot !== ref.snapshot || !authorized())
      return yield* sessionChanged();
    const { item, handle } = row;
    const { root } = yield* ledger.conversation(ref.taskId);
    let task = yield* ledger.getTask(ref.taskId);
    if (
      item.taskId !== ref.taskId ||
      task.agentId !== handle.agentId ||
      task.host !== handle.host ||
      task.friend !== item.friend ||
      task.updatedAt !== item.updatedAt ||
      task.status !== item.taskStatus
    )
      return yield* sessionChanged();
    const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
    const collectable =
      item.reason === "uncollected" &&
      task.kind !== "attached" &&
      receipt?.status === "delivered" &&
      receipt.agentId === task.agentId &&
      receipt.taskId === task.id;
    if (action === "collect") {
      if (!collectable || !authorized()) return yield* sessionChanged();
      // resume() can dispatch assignments and synthesis. Only settle this one delivered message.
      task = yield* awaitTask(task, 1500, undefined, { authorized, messageId: receipt.messageId });
      if (task.agentId !== handle.agentId || task.host !== handle.host)
        return yield* sessionChanged();
      row = (yield* activity("inbox", task.id)).rows[0];
      if (
        !row ||
        row.item.taskId !== task.id ||
        row.item.updatedAt !== task.updatedAt ||
        row.handle.host !== handle.host ||
        row.handle.agentId !== handle.agentId
      )
        return yield* sessionChanged();
    }
    let changes: readonly string[] | undefined;
    if (action === "changes") {
      if (!row.editable || !runtime.workspaceChanges) return yield* sessionChanged();
      const { workspace } = yield* deliverable(task.id);
      changes = yield* runtime.workspaceChanges(workspace);
    }
    if (!authorized()) return yield* sessionChanged();
    return {
      taskId: task.id,
      friend: task.friend,
      runtime: item.runtimeLabel,
      prompt: root.prompt,
      followup: root.id === task.id ? null : task.prompt,
      selection: selection(row),
      status: task.status,
      reason: row.item.reason,
      result: task.result ? stripAssignmentBlocks(task.result) : null,
      nextStep: inboxNextSteps[row.item.reason]?.(task.id),
      collectable: collectable && row.item.reason === "uncollected",
      editable: row.editable,
      changes,
      team: isCoordinatorTurn(task),
      canRevise:
        task.status === "completed" &&
        (task.kind === "direct" || task.kind === "followup") &&
        (row.item.liveStatus === "idle" || row.item.liveStatus === "closed") &&
        receipt?.status === "delivered",
    };
  });

const sessionChanged = () => failWith("conflict", "Session link or host changed.");

export const setActivityWatch = (
  input: ActivityWatchHandle & {
    readonly followed: boolean;
    readonly authorized?: (() => boolean) | undefined;
  },
) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const runtime = yield* AgentRuntime;
    const { now } = yield* HostEnv;
    const validateLink = Effect.gen(function* () {
      const reader = yield* Ledger;
      const link = yield* reader.session(input.agentId);
      if (!link) return yield* failWith("not-found", "Session link is missing.");
      if (link.host !== input.host || !matchesRuntime(link.runtime, runtime.name))
        return yield* sessionChanged();
      if (link.taskId === null) return yield* failWith("not-found", "Session has no task.");
      if (input.originTaskId !== null && link.taskId !== input.originTaskId)
        return yield* sessionChanged();
      yield* reader.conversation(link.taskId);
      const source = yield* reader.getTask(link.taskId);
      if (source.agentId !== input.agentId) return yield* sessionChanged();
      if (!(yield* verifiedSessionTask(link)))
        return yield* failWith("blocked", "Missing or inconsistent session receipt.");
      return link.taskId;
    });
    const reader = ledger.readOnly?.();
    const originTaskId = yield* reader ? Effect.provide(validateLink, reader) : validateLink;
    const host = yield* discoveryTimeout(runtime.host());
    if (host !== input.host) return yield* sessionChanged();
    return yield* ledger.setSessionWatch({
      host,
      agentId: input.agentId,
      originTaskId,
      followed: input.followed,
      runtime: sessionRuntime(runtime.name),
      updatedAt: now(),
      expectedRevision: input.expectedRevision,
      authorized: input.authorized,
    });
  });
