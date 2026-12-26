import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import {
  createPrivateDatabaseFile,
  isSqliteBusy,
  openExistingDatabase,
  sdkSpacePrefix,
} from "@gettomo/platform";
import { sanitizeThreadContext } from "@gettomo/channels";
import {
  AgentRuntime,
  AT_CAPACITY,
  type AssignmentReport,
  CANCELLED,
  type DispatchResult,
  type ErrorCode,
  exitCodeFor,
  Friends,
  FriendsError,
  failWith,
  Ledger,
  HostEnv,
  isGroupTarget,
  isPresetId,
  nameProblem,
  runtimeLabel,
  spaceBriefing,
  status,
  stripAssignmentBlocks,
  type Task,
  type ThreadContextMessage,
  type ThreadTurn,
  type ThreadView,
  type TurnReport,
} from "@gettomo/core";
import { Duration, Effect, Option } from "effect";
import type { CliIo, Services } from "./cli-context.ts";
import {
  checkOwningRunWorkspace,
  checkWorkspaceVisibility,
  inspectWorkspaceSessions,
  loadAgents,
  sanitizePanelError,
  type WorkspaceSessionsSnapshot,
} from "./panel.ts";

export const MAX_RPC_LINE_BYTES = 1_048_576;
export const RPC_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,123}$/u;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 600_000;

type RpcId = string | number;

type RpcReason = FriendsError["reason"] | "invalid_target" | "invalid_request_id";

interface RpcErrorPayload {
  readonly code: number;
  readonly message: string;
  readonly data: {
    readonly code: ErrorCode;
    readonly exitCode: number;
    readonly reason?: RpcReason;
  };
}

export type RpcResponse =
  | { readonly jsonrpc: "2.0"; readonly id: RpcId; readonly result: unknown }
  | { readonly jsonrpc: "2.0"; readonly id: RpcId | null; readonly error: RpcErrorPayload };

class RpcParamError extends Error {
  readonly code: "usage" | "invalid";
  readonly reason: RpcReason;
  constructor(code: "usage" | "invalid", message: string, reason?: RpcReason) {
    super(message);
    this.code = code;
    this.reason = reason;
  }
}

const rpcCodeFor = (code: ErrorCode): number => {
  switch (code) {
    case "usage":
    case "invalid":
      return -32602;
    case "not-found":
      return -32003;
    case "blocked":
      return -32004;
    case "conflict":
      return -32005;
    case "uncertain":
      return -32006;
    case "unavailable":
      return -32007;
    case "rejected":
      return -32008;
    case "storage":
      return -32009;
    case "failed":
      return -32001;
  }
};

export const errorResponse = (
  id: RpcId | null,
  rpcCode: number,
  message: string,
  code: ErrorCode,
  reason?: RpcReason,
): RpcResponse => ({
  jsonrpc: "2.0",
  id,
  error: {
    code: rpcCode,
    message,
    data: { code, exitCode: exitCodeFor(code), ...(reason ? { reason } : {}) },
  },
});

const fileBadge = (url: string, backtick: boolean): string => {
  const rest = url.slice("file:///".length);
  const hash = rest.indexOf("#");
  const rawPath = hash === -1 ? rest : rest.slice(0, hash);
  const fragment = hash === -1 ? "" : rest.slice(hash + 1);
  const cleanPath = rawPath.split("?", 1)[0] ?? "";
  let name =
    cleanPath
      .replace(/%(?:2f|5c)/giu, "/")
      .split(/[/\\]+/u)
      .filter(Boolean)
      .at(-1) ?? "file";
  try {
    name = decodeURIComponent(name);
  } catch {
    /* Preserve malformed escapes. */
  }
  name = (
    name
      .split(/[/\\]+/u)
      .filter(Boolean)
      .at(-1) || "file"
  ).replace(/[\p{Cc}`\s<>|/\\]/gu, "_");
  const lines = /^L(\d+)(?:-L?(\d+))?$/u.exec(fragment ?? "");
  const label = `${name}${lines ? `:${lines[1]}${lines[2] ? `-${lines[2]}` : ""}` : ""}`;
  return backtick ? `\`${label}\`` : label;
};

export const scrubFileUris = (text: string): string =>
  text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]+`)/gu)
    .map((part, index) =>
      index % 2 === 1
        ? part.replace(/file:\/\/\/[^\s<>)`"']+/gu, (uri) => {
            const trailing = /[.,;:!?]+$/u.exec(uri)?.[0] ?? "";
            return `${fileBadge(trailing ? uri.slice(0, -trailing.length) : uri, false)}${trailing}`;
          })
        : part.replace(
            /\[[^\]\n]*\]\((file:\/\/\/[^\s)]+)\)|(file:\/\/\/[^\s<>)`]+)/gu,
            (whole, linked: string | undefined, bare: string | undefined) => {
              void whole;
              if (linked !== undefined) return fileBadge(linked, true);
              const uri = bare ?? "";
              const trailing = /[.,;:!?]+$/u.exec(uri)?.[0] ?? "";
              return `${fileBadge(trailing ? uri.slice(0, -trailing.length) : uri, true)}${trailing}`;
            },
          ),
    )
    .join("");

const scrubReplyText = (text: string | null): string | null => {
  if (text === null) return null;
  const cleaned = scrubFileUris(stripAssignmentBlocks(text, true)).trim();
  return cleaned === "" ? null : cleaned;
};

const sanitizeTaskErrorText = (raw: string | null): string | null => {
  if (raw === null) return null;
  if (raw === CANCELLED) return CANCELLED;
  return "Runtime request failed.";
};

const sanitizeAssignmentReason = (raw: string | null): string | null => {
  if (raw === null) return null;
  if (raw === CANCELLED || raw === AT_CAPACITY || raw.startsWith(`${AT_CAPACITY} (`)) {
    return raw;
  }
  return "Assignment was not dispatched.";
};

const redactTask = (task: Task): Task => ({
  ...task,
  prompt: scrubFileUris(task.prompt),
  result: task.result === null ? null : (scrubReplyText(task.result) ?? ""),
  error: sanitizeTaskErrorText(task.error),
});

const redactDispatch = (
  entry: DispatchResult,
): {
  readonly task: Task;
  readonly delivery: DispatchResult["delivery"];
  readonly error: { readonly code: ErrorCode; readonly message: string } | null;
} => {
  const safeError = entry.error === null ? null : sanitizePanelError(entry.error, "rpc");
  return {
    task: redactTask(entry.task),
    delivery: entry.delivery,
    error: safeError === null ? null : { code: safeError.code, message: safeError.message },
  };
};

const redactAssignment = (assignment: AssignmentReport) => ({
  member: assignment.member,
  ...(assignment.capability !== undefined ? { capability: assignment.capability } : {}),
  instructions: scrubFileUris(assignment.instructions),
  ...(assignment.dependsOn !== undefined ? { dependsOn: [...assignment.dependsOn] } : {}),
  ordinal: assignment.ordinal,
  outcome: assignment.outcome,
  reason: sanitizeAssignmentReason(assignment.reason),
  child: assignment.child === null ? null : redactDispatch(assignment.child),
});

export const redactTurnReport = (report: TurnReport) => {
  const head = redactDispatch(report);
  return {
    ...head,
    ...(report.synthesis !== undefined ? { synthesis: redactDispatch(report.synthesis) } : {}),
    ...(report.synthesisRequested !== undefined
      ? { synthesisRequested: report.synthesisRequested }
      : {}),
    assignments: report.assignments.map(redactAssignment),
    assignmentProblem:
      report.assignmentProblem === null ? null : "Group lead returned an invalid assignment plan.",
  };
};

const redactThreadTurn = (turn: ThreadTurn): ThreadTurn => ({
  ...turn,
  prompt: scrubFileUris(turn.prompt),
  reply: scrubReplyText(turn.reply),
  workers: turn.workers.map((w) => ({
    ...w,
    instructions: scrubFileUris(w.instructions),
    reply: scrubReplyText(w.reply),
  })),
  synthesis:
    turn.synthesis === null
      ? null
      : {
          ...turn.synthesis,
          reply: scrubReplyText(turn.synthesis.reply),
        },
});

export const redactThreadView = (view: ThreadView) => ({
  rootId: view.rootId,
  target: view.target,
  host: view.host,
  turns: view.turns.map(redactThreadTurn),
});

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const assertAllowedKeys = (obj: Record<string, unknown>, allowed: ReadonlySet<string>) => {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new RpcParamError("usage", `Unknown RPC parameter "${key}".`);
    }
  }
};

export const parseTaskId = (raw: unknown): number => {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    throw new RpcParamError("invalid", "taskId must be a positive integer.");
  }
  return raw;
};

const parseRequestId = (raw: unknown): string => {
  if (typeof raw !== "string" || !RPC_REQUEST_ID.test(raw)) {
    throw new RpcParamError("invalid", "Invalid requestId format.", "invalid_request_id");
  }
  return raw;
};

export const parsePrompt = (raw: unknown): string => {
  if (typeof raw !== "string" || raw.trim() === "" || raw.includes("\0")) {
    throw new RpcParamError("invalid", "Prompt must be a non-empty string.");
  }
  return raw;
};

const parseWait = (raw: unknown): boolean => {
  if (raw === undefined) return true;
  if (typeof raw !== "boolean") throw new RpcParamError("usage", "wait must be a boolean.");
  return raw;
};

const parseTimeoutMs = (raw: unknown): number => {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_TIMEOUT_MS) {
    throw new RpcParamError("invalid", `timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}.`);
  }
  return raw;
};

const parseLimit = (raw: unknown): number | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > 8) {
    throw new RpcParamError("invalid", "limit must be an integer from 1 to 8.");
  }
  return raw;
};

const parseThreadContext = (raw: unknown): ReadonlyArray<ThreadContextMessage> | undefined => {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new RpcParamError("usage", "threadContext must be an array.");
  }
  const entries: Array<{ readonly author: string; readonly ts: string; readonly text: string }> =
    [];
  const allowed = new Set(["author", "ts", "text"]);
  for (const item of raw) {
    if (!isPlainObject(item)) {
      throw new RpcParamError("usage", "threadContext entries must be objects.");
    }
    assertAllowedKeys(item, allowed);
    const rawAuthor = item["author"];
    const rawTs = item["ts"];
    const rawText = item["text"];
    if (typeof rawAuthor !== "string" || typeof rawTs !== "string" || typeof rawText !== "string") {
      throw new RpcParamError("invalid", "threadContext entries require string author, ts, text.");
    }
    const author = rawAuthor.replace(/\p{Cc}/gu, "").trim();
    const ts = rawTs.replace(/\p{Cc}/gu, "").trim();
    if (author.length > 0) entries.push({ author, ts, text: rawText });
  }
  return sanitizeThreadContext(entries);
};

export const requirePinnedHost = (hostPin: { current: string | undefined }) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const runtimeHost = yield* runtime.host();
    if (hostPin.current !== undefined && runtimeHost !== hostPin.current) {
      return yield* failWith("conflict", `${runtimeLabel(runtime.name)} host mismatch.`);
    }
    hostPin.current ??= runtimeHost;
    return { runtime, runtimeHost };
  });

const PROVENANCE_DDL =
  "CREATE TABLE provenance (scope TEXT NOT NULL, request_id TEXT NOT NULL, cwd TEXT NOT NULL, PRIMARY KEY(scope, request_id))";
const normalizeSql = (sql: string) =>
  sql
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/\s*([(),])\s*/gu, "$1")
    .toLowerCase();
class UnreadableProvenance extends Error {}
const isStorageFailure = (error: unknown) => {
  if (isSqliteBusy(error)) return true;
  const code = String((error as { code?: unknown })?.code ?? "");
  return /^(?:E[A-Z]+|SQLITE_(?:IOERR|FULL|READONLY|CANTOPEN|PERM|BUSY|LOCKED))/u.test(code);
};
// The receipt predates runtime delivery and ties an otherwise invisible new session to its workspace.
const provenance = (scope: string, requestId: string, record: boolean) =>
  Effect.gen(function* () {
    const env = yield* HostEnv;
    if (env.home === undefined) return false;
    const path = join(env.home, "rpc-provenance.sqlite");
    return yield* Effect.try({
      try: () => {
        let existed = false;
        try {
          const stat = statSync(path);
          if (!stat.isFile()) throw new UnreadableProvenance();
          existed = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (!existed && !record) return false;
        if (!existed) createPrivateDatabaseFile(path);
        let db: ReturnType<typeof openExistingDatabase>;
        try {
          db = openExistingDatabase(path);
        } catch (error) {
          if (isStorageFailure(error)) throw error;
          throw new UnreadableProvenance();
        }
        try {
          if (!existed) db.run(PROVENANCE_DDL);
          let prior: { cwd: string } | null;
          try {
            const check = db.query("PRAGMA quick_check").get() as { quick_check: string } | null;
            if (check?.quick_check !== "ok") throw new UnreadableProvenance();
            const version = db
              .query<{ user_version: number }, []>("PRAGMA user_version")
              .get()?.user_version;
            const objects = db
              .query<{ type: string; name: string; sql: string | null }, []>(
                "SELECT type, name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'",
              )
              .all();
            const object = objects[0];
            const columns = db
              .query<{ name: string; notnull: number; pk: number }, []>(
                "PRAGMA table_info('provenance')",
              )
              .all();
            if (
              (version !== 0 && version !== 1) ||
              objects.length !== 1 ||
              object?.type !== "table" ||
              object.name !== "provenance" ||
              typeof object.sql !== "string" ||
              normalizeSql(object.sql) !== normalizeSql(PROVENANCE_DDL) ||
              columns.length !== 3 ||
              columns.some(
                (column, i) =>
                  column.name !== ["scope", "request_id", "cwd"][i] ||
                  column.notnull !== 1 ||
                  column.pk !== [1, 2, 0][i],
              )
            )
              throw new UnreadableProvenance();
            prior = db
              .query<{ cwd: string }, [string, string]>(
                "SELECT cwd FROM provenance WHERE scope = ? AND request_id = ?",
              )
              .get(scope, requestId);
            if (prior !== null && typeof prior.cwd !== "string") throw new UnreadableProvenance();
          } catch (error) {
            if (isStorageFailure(error)) throw error;
            throw new UnreadableProvenance();
          }
          if (record && prior === null) {
            try {
              db.query("INSERT INTO provenance (scope, request_id, cwd) VALUES (?, ?, ?)").run(
                scope,
                requestId,
                env.cwd,
              );
            } catch (error) {
              if (isStorageFailure(error)) throw error;
              throw new UnreadableProvenance();
            }
          }
          return prior === null ? record : prior.cwd === env.cwd;
        } finally {
          db.close();
        }
      },
      catch: (error) =>
        error instanceof UnreadableProvenance
          ? new FriendsError({
              code: "blocked",
              message: "Local provenance data is unreadable and was left unchanged.",
            })
          : new FriendsError({ code: "storage", message: "Cannot access local RPC storage." }),
    });
  });

const checkRpcVisibility = (
  root: Task,
  agentIds: readonly string[],
  allowUnlinkedLocal: boolean,
  allowMissing: boolean | "space",
) =>
  Effect.gen(function* () {
    const directory = yield* inspectWorkspaceSessions;
    const { localIds, visibleIds, offWorkspaceIds } = directory;
    if (agentIds.some((id) => offWorkspaceIds.has(id)))
      return yield* failWith("conflict", "Session no longer visible in this workspace.");
    const runtime = yield* AgentRuntime;
    for (const id of agentIds.filter((candidate) => !localIds.has(candidate)))
      if ((yield* runtime.inspect(id)) !== null)
        return yield* failWith("conflict", "Session no longer visible in this workspace.");
    const allowed = allowUnlinkedLocal ? localIds : visibleIds;
    if (
      !agentIds.some((id) => allowed.has(id)) &&
      allowMissing !== "space" &&
      (!allowMissing || !(yield* provenance(root.requestScope, root.requestId, false)))
    )
      return yield* failWith("conflict", "Session no longer visible in this workspace.");
    return directory;
  });

const refreshSnapshotLinks = (snapshot: WorkspaceSessionsSnapshot, runtimeHost: string) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const visibleIds = new Set(snapshot.visibleIds);
    for (const session of snapshot.local) {
      if (session.friend) continue;
      const link = yield* ledger.session(session.agentId);
      if (link !== null && link.host === runtimeHost) visibleIds.add(session.agentId);
    }
    return { ...snapshot, visibleIds };
  });

const boundedVisibility = <A, R>(
  check: Effect.Effect<A, FriendsError, R>,
  deadlineMs: number | undefined,
) =>
  Effect.gen(function* () {
    if (deadlineMs === undefined) return yield* check;
    const result = yield* check.pipe(
      Effect.timeoutOption(Duration.millis(Math.max(100, deadlineMs + 1_000 - Date.now()))),
    );
    if (Option.isNone(result))
      return yield* failWith("unavailable", "Runtime unavailable during workspace verification.");
    return result.value;
  });

const resetRuntime = async (reset: () => Promise<void>): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 250);
    timer.unref?.();
  });
  try {
    await Promise.race([
      Promise.resolve()
        .then(reset)
        .catch(() => undefined),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const reportAgentIds = (report: TurnReport): ReadonlyArray<string> => [
  report.task.agentId,
  ...(report.synthesis !== undefined ? [report.synthesis.task.agentId] : []),
  ...report.assignments.flatMap((a) => (a.child !== null ? [a.child.task.agentId] : [])),
];

const reportFailure = (report: TurnReport) => {
  if (report.error !== null)
    return new FriendsError({ code: report.error.code, message: report.error.message });
  if (
    report.task.status === "failed" &&
    (!isGroupTarget(report.task.target) || report.assignments.length === 0)
  )
    return new FriendsError({ code: "failed", message: report.task.error ?? "Agent turn failed." });
  if (report.synthesis?.error)
    return new FriendsError({
      code: report.synthesis.error.code,
      message: report.synthesis.error.message,
    });
  if (report.synthesis?.task.status === "failed")
    return new FriendsError({
      code: "failed",
      message: report.synthesis.task.error ?? "Agent turn failed.",
    });
  return null;
};

const ASK_KEYS = new Set([
  "target",
  "prompt",
  "requestId",
  "wait",
  "timeoutMs",
  "limit",
  "threadContext",
]);
const RESUME_KEYS = new Set(["taskId", "prompt", "requestId", "wait", "timeoutMs", "limit"]);
const TASK_ONLY_KEYS = new Set(["taskId"]);
const EMPTY_KEYS = new Set<string>();
const SPACE_RPC = {
  ensureBot: "ensureBot",
  ask: "spaceAsk",
  resume: "spaceResume",
  thread: "spaceThread",
  briefing: "spaceBriefing",
} as const;
const SPACE_METHODS: ReadonlySet<string> = new Set(Object.values(SPACE_RPC));
const ENSURE_BOT_KEYS = new Set(["name", "model", "preset", "role", "description"]);
const SPACE_ASK_KEYS = new Set([
  "threadId",
  "groupId",
  "target",
  "requestId",
  "prompt",
  "wait",
  "timeoutMs",
]);
const SPACE_RESUME_KEYS = new Set(["taskId", "wait", "timeoutMs"]);
const HASH = /^[0-9a-f]{32}$/u;

const spaceHash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

const parseSpaceId = (raw: unknown, field: string): string => {
  if (typeof raw !== "string" || raw.trim() === "" || /\p{Cc}/u.test(raw))
    throw new RpcParamError("invalid", `${field} must be a non-empty identifier.`);
  return raw;
};

const parseBotName = (raw: unknown): string => {
  if (typeof raw !== "string" || nameProblem("friend", raw) !== null)
    throw new RpcParamError("invalid", "Invalid Bot name.", "invalid_target");
  return raw;
};

const pinSpace = (hostPin: { current: string | undefined }, deadlineMs: number) =>
  boundedVisibility(
    Effect.gen(function* () {
      const { runtime, runtimeHost } = yield* requirePinnedHost(hostPin);
      const { cwd } = yield* HostEnv;
      const prefix = yield* Effect.try({
        try: () => sdkSpacePrefix(cwd, runtime.name, runtimeHost),
        catch: () =>
          new FriendsError({
            code: "conflict",
            message: "Session no longer visible in this workspace.",
          }),
      });
      return { prefix, host: runtimeHost };
    }),
    deadlineMs,
  );

type SpacePin = Effect.Success<ReturnType<typeof pinSpace>>;
type Conversation = Effect.Success<ReturnType<typeof Ledger.Service.conversation>>;

const redactSpaceTurnReport = (report: TurnReport) => {
  const safe = redactTurnReport(report);
  if (safe.task.status !== status.needsAttention) return safe;
  return {
    ...safe,
    task: {
      ...safe.task,
      error: "Runtime needs attention. Check the runtime for permission requests.",
    },
  };
};

const checkSpaceConversation = ({ root, tasks }: Conversation, space: SpacePin) =>
  Effect.gen(function* () {
    const scope = root.requestScope;
    if (!scope.startsWith(space.prefix) || !HASH.test(scope.slice(space.prefix.length)))
      return yield* failWith("not-found", "Space operation was not found.");
    if (
      root.kind !== "direct" ||
      root.sessionMode !== "new" ||
      root.target !== root.friend ||
      isGroupTarget(root.target) ||
      tasks.some(
        (task, index) =>
          task.requestScope !== scope ||
          !task.requestId.startsWith(`${scope}:`) ||
          !HASH.test(task.requestId.slice(scope.length + 1)) ||
          task.host !== space.host ||
          task.target !== root.target ||
          task.friend !== root.friend ||
          task.agentId !== root.agentId ||
          (index > 0 &&
            (task.parentId !== tasks[index - 1]?.id ||
              task.kind !== "followup" ||
              task.sessionMode !== "existing")),
      )
    )
      return yield* failWith("blocked", "Space thread binding is inconsistent.");
  });

const spaceVisibility = (task: Task, root: Task, deadlineMs: number, continuing: boolean) =>
  boundedVisibility(
    Effect.gen(function* () {
      const unconfirmed = task.status === status.dispatching || task.status === status.uncertain;
      const missing = !continuing && (unconfirmed || root.status === status.failed);
      const directory = yield* checkRpcVisibility(
        root,
        [task.agentId],
        !continuing && unconfirmed,
        missing ? "space" : false,
      );
      const runtime = yield* AgentRuntime;
      if (runtime.editing && directory.localIds.has(task.agentId)) {
        const live = yield* runtime.inspect(task.agentId);
        if (!live || (live.cwd !== undefined && live.cwd !== (yield* HostEnv).cwd))
          return yield* failWith("conflict", "Session no longer visible in this workspace.");
        if (live.access === "edit" || live.workspace !== undefined)
          return yield* failWith(
            "conflict",
            "Session access mismatch; RPC supports read-only sessions only.",
          );
      }
    }),
    deadlineMs,
  );

const collectSpace = (
  task: Task,
  root: Task,
  wait: boolean,
  timeoutMs: number,
  deadlineMs: number,
) =>
  Effect.gen(function* () {
    yield* spaceVisibility(task, root, deadlineMs, false);
    const ledger = yield* Ledger;
    const result = yield* Effect.result(
      Friends.resumeSpaceTurn(
        {
          taskId: task.id,
          wait,
          timeoutMs,
          deadlineMs,
          requireSameCwd: true,
        },
        { scope: root.requestScope, rootTaskId: root.id, host: root.host },
      ),
    );
    if (result._tag === "Failure") {
      if (result.failure.code !== "uncertain") return yield* Effect.fail(result.failure);
      return redactSpaceTurnReport({
        task: yield* ledger.getTask(task.id),
        delivery: "uncertain",
        error: result.failure,
        assignments: [],
        assignmentProblem: null,
      });
    }
    if (task.status === status.dispatching || task.status === status.uncertain)
      yield* spaceVisibility(result.success.task, root, deadlineMs, false);
    const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
    if (receipt?.taskId !== task.id || receipt.agentId !== result.success.task.agentId)
      return yield* failWith("blocked", "Space operation has no verified receipt.");
    return redactSpaceTurnReport(
      receipt.status === "failed" ? { ...result.success, delivery: "failed" } : result.success,
    );
  });

const readSpaceTask = (taskId: number) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const conversation = yield* ledger.conversation(taskId);
    const task = conversation.tasks.find(({ id }) => id === taskId);
    if (!task) return yield* failWith("blocked", "Space operation has no conversation.");
    return { conversation, task };
  });

const appendSpace = (
  input: {
    threadId: string;
    groupId: string | undefined;
    target: string;
    requestId: string;
    prompt: string;
    wait: boolean;
    timeoutMs: number;
  },
  hostPin: { current: string | undefined },
) =>
  Effect.gen(function* () {
    const { target, prompt, wait, timeoutMs } = input;
    const deadlineMs = Date.now() + timeoutMs;
    const space = yield* pinSpace(hostPin, deadlineMs);
    const scope = space.prefix + spaceHash([input.groupId ?? null, input.threadId]);
    const requestId = `${scope}:${spaceHash(input.requestId)}`;
    const ledger = yield* Ledger;
    const replay = (taskId: number) =>
      Effect.gen(function* () {
        const { task, conversation } = yield* readSpaceTask(taskId);
        yield* checkSpaceConversation(conversation, space);
        if (task.requestScope !== scope || task.requestId !== requestId)
          return yield* failWith("blocked", "Space operation receipt is inconsistent.");
        if (task.target !== target || task.prompt !== prompt)
          return yield* failWith(
            "conflict",
            "Request ID already belongs to different work.",
            "request_mismatch",
          );
        return yield* collectSpace(task, conversation.root, wait, timeoutMs, deadlineMs);
      });
    const prior = yield* ledger.receipt(scope, requestId);
    if (prior !== null) return yield* replay(prior.taskId);

    const rows = yield* ledger.listTasks(scope);
    if (rows.some((entry) => entry._tag === "UnreadableTask"))
      return yield* failWith("blocked", "Space thread is unreadable.");
    const recorded = rows.find(
      (entry) => entry._tag === "Task" && entry.task.requestId === requestId,
    );
    if (recorded?._tag === "Task") return yield* replay(recorded.task.id);
    const head = rows.at(-1);
    let parentId: number | null = null;
    if (head?._tag === "Task") {
      const { task, conversation } = yield* readSpaceTask(head.task.id);
      yield* checkSpaceConversation(conversation, space);
      if (task.target !== target)
        return yield* failWith("conflict", "Thread is already bound to another Bot.");
      const receipt = yield* ledger.receipt(scope, task.requestId);
      if (receipt?.taskId !== task.id || receipt.agentId !== task.agentId)
        return yield* failWith("blocked", "Space operation has no verified receipt.");
      // A definitively failed start has no session to continue. Keep the Bot
      // binding, and let a new request claim a replacement session atomically.
      const failedStart =
        task.sessionMode === "new" &&
        task.status === status.failed &&
        receipt.status === "failed" &&
        (yield* ledger.session(task.agentId)) === null;
      if (!failedStart) {
        if (task.status !== status.completed && task.status !== status.failed)
          return yield* failWith("conflict", "Thread has an unsettled turn.");
        yield* spaceVisibility(task, conversation.root, deadlineMs, true);
        parentId = task.id;
      }
    }

    const options = {
      prompt,
      requestId,
      wait,
      timeoutMs,
      ...(wait ? { deadlineMs } : {}),
      requireSameCwd: true,
      threadAppend: { scope, host: space.host, head: head?._tag === "Task" ? head.task.id : null },
    };
    const outcome = yield* Effect.result(
      parentId === null
        ? Friends.ask({ ...options, target })
        : Friends.resume({ ...options, taskId: parentId }),
    );
    if (outcome._tag === "Failure") {
      const claimed = yield* ledger.receipt(scope, requestId);
      if (
        claimed !== null &&
        (outcome.failure.code === "conflict" || outcome.failure.code === "uncertain")
      )
        return yield* replay(claimed.taskId);
      return yield* Effect.fail(outcome.failure);
    }
    const report = outcome.success;
    if (report.delivery !== "sent" && report.delivery !== "failed") {
      const { task, conversation } = yield* readSpaceTask(report.task.id);
      yield* checkSpaceConversation(conversation, space);
      yield* spaceVisibility(task, conversation.root, deadlineMs, false);
    }
    return redactSpaceTurnReport(report);
  });

export const dispatchRpcMethod = (
  method: string,
  rawParams: unknown,
  hostPin: { current: string | undefined },
  adapter: { source: "sdk" | "mcp"; turn: (report: TurnReport) => unknown } = {
    source: "sdk",
    turn: redactTurnReport,
  },
): Effect.Effect<unknown, FriendsError, Services> => {
  if (adapter.source !== "sdk" && SPACE_METHODS.has(method))
    return failWith("usage", "Unknown RPC method.");
  if (rawParams !== undefined && !isPlainObject(rawParams)) {
    throw new RpcParamError("usage", "RPC params must be an object.");
  }
  const params = rawParams ?? {};

  switch (method) {
    case SPACE_RPC.ensureBot: {
      assertAllowedKeys(params, ENSURE_BOT_KEYS);
      const name = parseBotName(params["name"]);
      const model = parseSpaceId(params["model"], "model");
      const preset = params["preset"];
      const role = params["role"];
      const description = params["description"];
      if ((preset === undefined) === (role === undefined))
        throw new RpcParamError("usage", "Provide exactly one of preset or role.");
      if (preset !== undefined && (typeof preset !== "string" || !isPresetId(preset)))
        throw new RpcParamError("invalid", "Unknown preset.");
      if (
        role !== undefined &&
        (typeof role !== "string" || role.trim() === "" || role.includes("\0"))
      )
        throw new RpcParamError("invalid", "Role must be a non-empty string.");
      if (
        description !== undefined &&
        (typeof description !== "string" || description.includes("\0"))
      )
        throw new RpcParamError("invalid", "Description must be a string.");
      return Effect.gen(function* () {
        yield* pinSpace(hostPin, Date.now() + DEFAULT_TIMEOUT_MS);
        yield* Friends.createFriend({ name, model, preset, role, description }, { ensure: true });
        return { name };
      });
    }
    case SPACE_RPC.ask: {
      assertAllowedKeys(params, SPACE_ASK_KEYS);
      return appendSpace(
        {
          threadId: parseSpaceId(params["threadId"], "threadId"),
          groupId:
            params["groupId"] === undefined
              ? undefined
              : parseSpaceId(params["groupId"], "groupId"),
          target: parseBotName(params["target"]),
          requestId: parseSpaceId(params["requestId"], "requestId"),
          prompt: parsePrompt(params["prompt"]),
          wait: parseWait(params["wait"]),
          timeoutMs: parseTimeoutMs(params["timeoutMs"]),
        },
        hostPin,
      );
    }
    case SPACE_RPC.resume: {
      assertAllowedKeys(params, SPACE_RESUME_KEYS);
      const taskId = parseTaskId(params["taskId"]);
      const wait = parseWait(params["wait"]);
      const timeoutMs = parseTimeoutMs(params["timeoutMs"]);
      return Effect.gen(function* () {
        const deadlineMs = Date.now() + timeoutMs;
        const { task, conversation } = yield* readSpaceTask(taskId);
        const space = yield* pinSpace(hostPin, deadlineMs);
        yield* checkSpaceConversation(conversation, space);
        return yield* collectSpace(task, conversation.root, wait, timeoutMs, deadlineMs);
      });
    }
    case SPACE_RPC.thread: {
      assertAllowedKeys(params, TASK_ONLY_KEYS);
      const taskId = parseTaskId(params["taskId"]);
      return Effect.gen(function* () {
        const deadlineMs = Date.now() + DEFAULT_TIMEOUT_MS;
        const { task, conversation } = yield* readSpaceTask(taskId);
        const space = yield* pinSpace(hostPin, deadlineMs);
        yield* checkSpaceConversation(conversation, space);
        const ledger = yield* Ledger;
        const rows = yield* ledger.listTasks(task.requestScope);
        const turns: ThreadTurn[] = [];
        let rootId = conversation.root.id;
        for (const row of rows) {
          if (row._tag === "UnreadableTask")
            return yield* failWith("blocked", "Space thread is unreadable.");
          if (row.task.parentId !== null) continue;
          const root = row.task;
          yield* checkSpaceConversation(yield* ledger.conversation(root.id), space);
          if (root.target !== task.target)
            return yield* failWith("blocked", "Space thread binding is inconsistent.");
          yield* spaceVisibility(root, root, deadlineMs, false);
          const view = yield* Friends.readThread(root.id);
          rootId = Math.min(rootId, view.rootId);
          turns.push(...view.turns);
        }
        return {
          rootId,
          target: task.target,
          host: space.host,
          turns: turns.map(redactThreadTurn),
        };
      });
    }
    case SPACE_RPC.briefing: {
      assertAllowedKeys(params, EMPTY_KEYS);
      return Effect.gen(function* () {
        const { prefix, host } = yield* pinSpace(hostPin, Date.now() + DEFAULT_TIMEOUT_MS);
        return yield* spaceBriefing(prefix, host);
      });
    }
    case "catalog": {
      assertAllowedKeys(params, EMPTY_KEYS);
      return Effect.gen(function* () {
        const { runtimeHost } = yield* requirePinnedHost(hostPin);
        const agents = yield* loadAgents;
        return {
          host: runtimeHost,
          models: agents.models,
          friends: agents.friends.map(({ name, preset, model, description, avatar, readable }) => ({
            name,
            preset,
            model,
            description,
            ...(avatar !== undefined ? { avatar } : {}),
            readable,
          })),
          groups: agents.groups,
        };
      });
    }

    case "route":
    case "ask": {
      assertAllowedKeys(params, ASK_KEYS);
      const target = params["target"];
      if (typeof target !== "string" || target === "") {
        throw new RpcParamError("invalid", "Invalid target name.", "invalid_target");
      }
      const problem = target.startsWith("@")
        ? nameProblem("group", target.slice(1))
        : nameProblem("friend", target);
      if (problem !== null) {
        throw new RpcParamError("invalid", "Invalid target name.", "invalid_target");
      }
      const prompt = parsePrompt(params["prompt"]);
      const requestId = parseRequestId(params["requestId"]);
      const wait = parseWait(params["wait"]);
      const timeoutMs = parseTimeoutMs(params["timeoutMs"]);
      const limit = parseLimit(params["limit"]);
      const threadContext = parseThreadContext(params["threadContext"]);
      const adapterId = `${adapter.source}:${requestId}`;
      const scope = `${method}:${target}`;

      return Effect.gen(function* () {
        const rpcDeadlineMs = Date.now() + timeoutMs;
        const deadlineMs = wait ? rpcDeadlineMs : undefined;
        const ledger = yield* Ledger;
        let preflightDirectory: WorkspaceSessionsSnapshot | undefined;
        let preflightIds: ReadonlySet<string> | undefined;
        let preflightHost: string | undefined;
        const prior = yield* ledger.receipt(scope, adapterId);
        if (prior !== null) {
          const conv = yield* ledger.conversation(prior.taskId);
          if (conv.tasks.some((t) => t.host !== conv.root.host))
            return yield* failWith("blocked", `conversation #${conv.root.id} spans multiple hosts`);
          yield* checkOwningRunWorkspace(conv.root);
          const { runtime, runtimeHost } = yield* boundedVisibility(
            requirePinnedHost(hostPin),
            rpcDeadlineMs,
          );
          if (conv.root.host !== runtimeHost || conv.tasks.some((t) => t.host !== runtimeHost)) {
            return yield* failWith("conflict", `${runtimeLabel(runtime.name)} host mismatch.`);
          }
          const convAgentIds = [...new Set(conv.tasks.map((t) => t.agentId))];
          preflightDirectory = yield* boundedVisibility(
            checkRpcVisibility(
              conv.root,
              convAgentIds,
              prior.status !== "delivered",
              conv.root.sessionMode === "new" &&
                ["dispatching", "uncertain", "failed"].includes(conv.root.status),
            ),
            rpcDeadlineMs,
          );
          preflightIds = new Set(convAgentIds);
          preflightHost = runtimeHost;
        } else {
          yield* boundedVisibility(requirePinnedHost(hostPin), rpcDeadlineMs);
          if (!(yield* provenance(scope, adapterId, true)))
            return yield* failWith("conflict", "Session no longer visible in this workspace.");
        }

        const send = method === "route" ? Friends.route : Friends.ask;
        const report = yield* send({
          target,
          prompt,
          requestId: adapterId,
          reuse: false,
          edit: false,
          requireSameCwd: true,
          wait,
          timeoutMs,
          ...(deadlineMs !== undefined ? { deadlineMs } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(threadContext !== undefined ? { threadContext } : {}),
        });

        const failure = reportFailure(report);
        if (failure !== null) return yield* Effect.fail(failure);
        if (report.delivery !== "sent") {
          const allowUnlinked =
            report.delivery === "in-progress" || report.delivery === "uncertain";
          const ids = reportAgentIds(report);
          if (
            preflightDirectory !== undefined &&
            preflightIds !== undefined &&
            preflightHost !== undefined &&
            ids.every((id) => preflightIds.has(id))
          ) {
            const snapshot = yield* refreshSnapshotLinks(preflightDirectory, preflightHost);
            if (
              !(
                allowUnlinked &&
                ids.every((id) => !snapshot.localIds.has(id) && !snapshot.offWorkspaceIds.has(id))
              )
            )
              yield* checkWorkspaceVisibility(ids, { allowUnlinkedLocal: allowUnlinked, snapshot });
          } else {
            yield* boundedVisibility(
              checkWorkspaceVisibility(ids, { allowUnlinkedLocal: allowUnlinked }),
              rpcDeadlineMs,
            );
          }
        }
        return adapter.turn(report);
      });
    }

    case "resume": {
      assertAllowedKeys(params, RESUME_KEYS);
      const taskId = parseTaskId(params["taskId"]);
      const rawPrompt = params["prompt"];
      const rawRequestId = params["requestId"];
      if ((rawPrompt !== undefined) !== (rawRequestId !== undefined)) {
        throw new RpcParamError(
          "usage",
          "prompt and requestId must be provided together on resume.",
        );
      }
      const prompt = rawPrompt !== undefined ? parsePrompt(rawPrompt) : undefined;
      const requestId = rawRequestId !== undefined ? parseRequestId(rawRequestId) : undefined;
      const wait = parseWait(params["wait"]);
      const timeoutMs = parseTimeoutMs(params["timeoutMs"]);
      const limit = parseLimit(params["limit"]);

      return Effect.gen(function* () {
        const rpcDeadlineMs = Date.now() + timeoutMs;
        const deadlineMs = wait ? rpcDeadlineMs : undefined;
        const ledger = yield* Ledger;
        const conv = yield* ledger.conversation(taskId);
        if (conv.tasks.some((t) => t.host !== conv.root.host))
          return yield* failWith("blocked", `conversation #${conv.root.id} spans multiple hosts`);
        const base = yield* ledger.getTask(taskId);
        yield* checkOwningRunWorkspace(conv.root);
        const { runtime, runtimeHost } = yield* boundedVisibility(
          requirePinnedHost(hostPin),
          rpcDeadlineMs,
        );
        if (
          conv.root.host !== runtimeHost ||
          base.host !== runtimeHost ||
          conv.tasks.some((t) => t.host !== runtimeHost)
        ) {
          return yield* failWith("conflict", `${runtimeLabel(runtime.name)} host mismatch.`);
        }
        const convAgentIds = [...new Set(conv.tasks.map((t) => t.agentId))];
        const unconfirmed = base.status === "dispatching" || base.status === "uncertain";
        const directory = yield* boundedVisibility(
          checkRpcVisibility(
            conv.root,
            convAgentIds,
            prompt === undefined && unconfirmed,
            prompt === undefined &&
              conv.root.sessionMode === "new" &&
              ["dispatching", "uncertain", "failed"].includes(conv.root.status),
          ),
          rpcDeadlineMs,
        );

        if (prompt !== undefined && !directory.visibleIds.has(base.agentId))
          return yield* failWith("conflict", "Session no longer visible in this workspace.");
        if (
          prompt === undefined &&
          !directory.localIds.has(base.agentId) &&
          (!(base.sessionMode === "new" && unconfirmed) ||
            !(yield* provenance(conv.root.requestScope, conv.root.requestId, false)))
        )
          return yield* failWith("conflict", "Session no longer visible in this workspace.");
        const report = yield* Friends.resume({
          taskId,
          requireSameCwd: true,
          ...(prompt !== undefined ? { prompt, edit: false } : {}),
          ...(requestId !== undefined ? { requestId: `${adapter.source}:${requestId}` } : {}),
          wait,
          timeoutMs,
          ...(deadlineMs !== undefined ? { deadlineMs } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });

        const failure = reportFailure(report);
        if (failure !== null) return yield* Effect.fail(failure);
        if (unconfirmed) {
          const stillUnconfirmed =
            report.task.status === "dispatching" || report.task.status === "uncertain";
          const ids = reportAgentIds(report);
          const priorIds = new Set(convAgentIds);
          const missing = ids.every(
            (id) => !directory.localIds.has(id) && !directory.offWorkspaceIds.has(id),
          );
          if (ids.every((id) => priorIds.has(id)) && (!missing || stillUnconfirmed)) {
            const snapshot = yield* refreshSnapshotLinks(directory, runtimeHost);
            if (!(stillUnconfirmed && missing))
              yield* checkWorkspaceVisibility(ids, {
                allowUnlinkedLocal: stillUnconfirmed,
                snapshot,
              });
          } else {
            yield* boundedVisibility(
              checkRpcVisibility(conv.root, ids, stillUnconfirmed, conv.root.sessionMode === "new"),
              rpcDeadlineMs,
            );
          }
        }
        return adapter.turn(report);
      });
    }

    case "thread": {
      assertAllowedKeys(params, TASK_ONLY_KEYS);
      const taskId = parseTaskId(params["taskId"]);

      return Effect.gen(function* () {
        const ledger = yield* Ledger;
        const conv = yield* ledger.conversation(taskId);
        if (conv.tasks.some((t) => t.host !== conv.root.host))
          return yield* failWith("blocked", `conversation #${conv.root.id} spans multiple hosts`);
        yield* checkOwningRunWorkspace(conv.root);
        const { runtime, runtimeHost } = yield* requirePinnedHost(hostPin);
        if (conv.root.host !== runtimeHost) {
          return yield* failWith("conflict", `${runtimeLabel(runtime.name)} host mismatch.`);
        }
        const directory = yield* inspectWorkspaceSessions;
        const ids = [...new Set(conv.tasks.map((task) => task.agentId))];
        yield* checkWorkspaceVisibility(ids, { snapshot: directory });
        const view = yield* Friends.readThread(taskId);
        if (view.host !== runtimeHost)
          return yield* failWith("conflict", `${runtimeLabel(runtime.name)} host mismatch.`);
        yield* checkWorkspaceVisibility(view.agentIds, { snapshot: directory });
        return redactThreadView(view);
      });
    }

    case "stop": {
      assertAllowedKeys(params, TASK_ONLY_KEYS);
      const taskId = parseTaskId(params["taskId"]);

      return Effect.gen(function* () {
        const ledger = yield* Ledger;
        const conv = yield* ledger.conversation(taskId);
        if (conv.tasks.some((t) => t.host !== conv.root.host))
          return yield* failWith("blocked", `conversation #${conv.root.id} spans multiple hosts`);
        const base = yield* ledger.getTask(taskId);
        yield* checkOwningRunWorkspace(conv.root);
        const { runtime, runtimeHost } = yield* requirePinnedHost(hostPin);
        if (
          conv.root.host !== runtimeHost ||
          base.host !== runtimeHost ||
          conv.tasks.some((t) => t.host !== runtimeHost)
        ) {
          return yield* failWith("conflict", `${runtimeLabel(runtime.name)} host mismatch.`);
        }
        const convAgentIds = [...new Set(conv.tasks.map((t) => t.agentId))];
        const unconfirmed = base.status === "dispatching" || base.status === "uncertain";
        yield* checkRpcVisibility(
          conv.root,
          convAgentIds,
          unconfirmed,
          conv.root.sessionMode === "new" &&
            ["dispatching", "uncertain", "failed"].includes(conv.root.status),
        );

        const plan = yield* Friends.cancelPlan(taskId);
        return {
          taskId: plan.lead,
          leadStatus: base.status,
          cancelled: [...plan.cancelled],
          kept: plan.kept.map((slot) => ({
            ordinal: slot.ordinal,
            member: slot.member,
            state: slot.state,
            taskId: slot.taskId,
          })),
          interrupted: false as const,
        };
      });
    }

    default:
      return Effect.fail(new FriendsError({ code: "usage", message: "Unknown RPC method." }));
  }
};

export const validRpcId = (id: unknown): id is RpcId =>
  (typeof id === "string" && id.length <= 256 && !/\p{Cc}/u.test(id)) ||
  (typeof id === "number" && Number.isSafeInteger(id));

interface RpcContext {
  readonly hostId: string | undefined;
  readonly hostPin?: { current: string | undefined };
  readonly startupError?: FriendsError | undefined;
  readonly exec: <A>(
    program: Effect.Effect<A, FriendsError, Services>,
  ) => Effect.Effect<A, FriendsError>;
  readonly reset: () => Promise<void>;
}

export interface StdioOptions extends RpcContext {
  readonly io: CliIo;
}

export async function handleRpcLine(line: string, options: RpcContext): Promise<RpcResponse> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return errorResponse(null, -32700, "Invalid JSON.", "invalid");
  }
  if (Array.isArray(parsed)) {
    return errorResponse(null, -32600, "Batch requests are not supported.", "invalid");
  }
  if (!isPlainObject(parsed) || parsed["jsonrpc"] !== "2.0") {
    return errorResponse(null, -32600, "Invalid JSON-RPC 2.0 request.", "invalid");
  }
  const rawId = parsed["id"];
  if (!validRpcId(rawId)) {
    return errorResponse(null, -32600, "Request id must be a string or safe integer.", "invalid");
  }
  const method = parsed["method"];
  if (typeof method !== "string" || method === "") {
    return errorResponse(rawId, -32600, "Request method must be a non-empty string.", "invalid");
  }
  if (options.startupError !== undefined) {
    const safe = sanitizePanelError(options.startupError, "rpc");
    return errorResponse(rawId, rpcCodeFor(safe.code), safe.message, safe.code);
  }
  if (
    !SPACE_METHODS.has(method) &&
    !["catalog", "ask", "resume", "thread", "stop"].includes(method)
  ) {
    return errorResponse(rawId, -32601, "Unknown RPC method.", "usage");
  }

  return executeRpc(rawId, options, () =>
    dispatchRpcMethod(method, parsed["params"], options.hostPin ?? { current: options.hostId }),
  );
}

export async function executeRpc(
  rawId: RpcId,
  options: RpcContext,
  program: () => Effect.Effect<unknown, FriendsError, Services>,
): Promise<RpcResponse> {
  let effect: Effect.Effect<unknown, FriendsError, Services>;
  try {
    effect = program();
  } catch (err) {
    if (err instanceof RpcParamError) {
      return errorResponse(rawId, -32602, err.message, err.code, err.reason);
    }
    return errorResponse(rawId, -32603, "Internal RPC error.", "failed");
  }

  try {
    const outcome = await Effect.runPromise(Effect.result(options.exec(effect)));
    if (outcome._tag === "Failure") {
      if (outcome.failure.code === "unavailable" || outcome.failure.code === "failed") {
        await resetRuntime(options.reset);
      }
      const safe = sanitizePanelError(outcome.failure, "rpc");
      return errorResponse(
        rawId,
        rpcCodeFor(safe.code),
        safe.message,
        safe.code,
        outcome.failure.reason,
      );
    }
    if (
      isPlainObject(outcome.success) &&
      Array.isArray(outcome.success["assignments"]) &&
      outcome.success["assignments"].some(
        (item: unknown) =>
          isPlainObject(item) &&
          isPlainObject(item["child"]) &&
          isPlainObject(item["child"]["error"]) &&
          item["child"]["error"]["code"] === "unavailable",
      )
    )
      await resetRuntime(options.reset);
    return { jsonrpc: "2.0", id: rawId, result: outcome.success };
  } catch {
    return errorResponse(rawId, -32603, "Internal RPC error.", "failed");
  }
}

type LineEvent =
  | { readonly kind: "line"; readonly line: string }
  | { readonly kind: "overflow" }
  | { readonly kind: "truncated" }
  | { readonly kind: "invalid-utf8" };

async function* readBoundedLines(
  stdin: AsyncIterable<Uint8Array | string>,
  maxBytes: number,
): AsyncGenerator<LineEvent> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf8", { fatal: true });
  let pendingChunks: Uint8Array[] = [];
  let pendingBytes = 0;
  let overflowing = false;
  for await (const rawChunk of stdin) {
    const chunk = typeof rawChunk === "string" ? encoder.encode(rawChunk) : rawChunk;
    let offset = 0;
    while (offset < chunk.length) {
      const nl = chunk.indexOf(10, offset);
      if (overflowing) {
        if (nl === -1) break;
        overflowing = false;
        offset = nl + 1;
        continue;
      }
      const end = nl === -1 ? chunk.length : nl;
      const slice = chunk.subarray(offset, end);
      pendingBytes += slice.length;
      if (pendingBytes > maxBytes) {
        pendingChunks = [];
        pendingBytes = 0;
        yield { kind: "overflow" };
        if (nl === -1) {
          overflowing = true;
          break;
        }
        offset = nl + 1;
        continue;
      }
      pendingChunks.push(slice);
      if (nl === -1) break;
      const frame = new Uint8Array(pendingBytes);
      let index = 0;
      for (const part of pendingChunks) {
        frame.set(part, index);
        index += part.length;
      }
      pendingChunks = [];
      pendingBytes = 0;
      offset = nl + 1;
      let text: string;
      try {
        text = decoder.decode(frame.at(-1) === 13 ? frame.subarray(0, frame.length - 1) : frame);
      } catch {
        yield { kind: "invalid-utf8" };
        continue;
      }
      if (text.length > 0) yield { kind: "line", line: text };
    }
  }
  if (!overflowing && pendingBytes > 0) yield { kind: "truncated" };
}

export function runRpc(options: StdioOptions): Promise<void> {
  const hostPin = { current: options.hostId };
  return serveLines(options.io, (line) => handleRpcLine(line, { ...options, hostPin }));
}

export async function serveLines(
  io: CliIo,
  handleLine: (line: string) => Promise<RpcResponse | null>,
): Promise<void> {
  const stdin = io.stdin;
  if (stdin === undefined) return;

  const emit = async (payload: RpcResponse): Promise<boolean> => {
    let json = JSON.stringify(payload);
    if (Buffer.byteLength(json, "utf8") > MAX_RPC_LINE_BYTES)
      json = JSON.stringify(
        errorResponse(
          payload.id,
          -32001,
          `RPC response line exceeds ${MAX_RPC_LINE_BYTES} bytes.`,
          "failed",
        ),
      );
    const serialized = `${json}\n`;
    if (io.writeLine !== undefined) {
      return io.writeLine(serialized);
    }
    if (io.write !== undefined) {
      try {
        io.write(serialized);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EPIPE") return false;
        throw err;
      }
    }
    return true;
  };

  for await (const event of readBoundedLines(stdin, MAX_RPC_LINE_BYTES)) {
    const response =
      event.kind === "overflow"
        ? errorResponse(
            null,
            -32600,
            `RPC request line exceeds ${MAX_RPC_LINE_BYTES} bytes.`,
            "invalid",
          )
        : event.kind === "truncated"
          ? errorResponse(null, -32700, "Truncated JSON-RPC request frame.", "invalid")
          : event.kind === "invalid-utf8"
            ? errorResponse(null, -32700, "Invalid UTF-8 in JSON-RPC request.", "invalid")
            : await handleLine(event.line);
    if (response === null) continue;
    const alive = await emit(response);
    if (!alive) break;
  }
}
