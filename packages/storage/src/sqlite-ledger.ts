import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { Database } from "bun:sqlite";
import {
  type Decision,
  delegatedSlotStatuses,
  type DeliveryReceipt,
  FriendsError,
  isSdkSpaceScope,
  Ledger,
  type NewTask,
  receiptStatuses,
  sessionOriginReceipt,
  sessionTurnReceipt,
  type SessionLink,
  type SessionWatch,
  runtimeNames,
  type Task,
  type TaskEntry,
  type TaskPatch,
  taskAttemptReceipt,
  taskKinds,
  taskOrigin,
  taskStatuses,
} from "@gettomo/core";
import {
  createPrivateDatabaseFile,
  enableSqliteWal,
  isSqliteBusy,
  openExistingDatabase,
  openReadonlyDatabase,
  ReadonlyDatabaseChanged,
} from "@gettomo/platform";
import { Effect, Layer } from "effect";

type LedgerShape = (typeof Ledger)["Service"];

export const SCHEMA_VERSION = 3;

const SCHEMA_V1 = `
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  friend TEXT NOT NULL,
  parent_id INTEGER REFERENCES tasks(id),
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  host TEXT NOT NULL,
  session_mode TEXT NOT NULL,
  request_scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (request_scope, request_id)
);
CREATE TABLE receipts (
  request_scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  status TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  detail TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (request_scope, request_id)
);
CREATE TABLE sessions (
  agent_id TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  friend TEXT NOT NULL,
  model TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  origin TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE decisions (
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  ordinal INTEGER NOT NULL,
  coordinator TEXT NOT NULL,
  member TEXT NOT NULL,
  instructions TEXT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT,
  child_task_id INTEGER REFERENCES tasks(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, ordinal)
);
CREATE INDEX tasks_parent ON tasks(parent_id);
`;

const ADD_TASK_METADATA = `
ALTER TABLE tasks ADD COLUMN origin TEXT NOT NULL DEFAULT 'local';
ALTER TABLE tasks ADD COLUMN retry_of_id INTEGER REFERENCES tasks(id);
CREATE INDEX tasks_agent ON tasks(agent_id);
CREATE INDEX tasks_updated ON tasks(updated_at);
CREATE UNIQUE INDEX tasks_retry ON tasks(retry_of_id) WHERE retry_of_id IS NOT NULL;
`;

const ADD_WATCHES = `
ALTER TABLE sessions ADD COLUMN runtime TEXT;
CREATE TABLE session_watches (
  host TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES sessions(agent_id),
  followed INTEGER NOT NULL CHECK(followed IN (0, 1)),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  runtime TEXT,
  updated_at TEXT NOT NULL,
  integrity TEXT NOT NULL,
  PRIMARY KEY(host, agent_id)
) STRICT;
`;

type Row = Record<string, unknown>;

const str = (row: Row, key: string): string => {
  const value = row[key];
  if (typeof value !== "string") throw new Error(`column ${key} is not text`);
  return value;
};
const optStr = (row: Row, key: string): string | null => {
  const value = row[key];
  if (value === null || typeof value === "string") return value;
  throw new Error(`column ${key} is not text`);
};
const optInt = (row: Row, key: string): number | null => {
  const value = row[key];
  if (value === null || (typeof value === "number" && Number.isInteger(value))) return value;
  throw new Error(`column ${key} is not an integer`);
};
const oneOf = <T extends string>(row: Row, key: string, allowed: ReadonlyArray<T>): T => {
  const value = str(row, key);
  if (!(allowed as ReadonlyArray<string>).includes(value)) {
    throw new Error(`column ${key} has unknown value "${value}"`);
  }
  return value as T;
};

const toTask = (row: Row): Task => ({
  id: optInt(row, "id") ?? 0,
  kind: oneOf(row, "kind", taskKinds),
  target: str(row, "target"),
  friend: str(row, "friend"),
  parentId: optInt(row, "parent_id"),
  prompt: str(row, "prompt"),
  status: oneOf(row, "status", taskStatuses),
  agentId: str(row, "agent_id"),
  host: str(row, "host"),
  sessionMode: oneOf(row, "session_mode", ["new", "existing"] as const),
  requestScope: str(row, "request_scope"),
  requestId: str(row, "request_id"),
  result: optStr(row, "result"),
  error: optStr(row, "error"),
  createdAt: str(row, "created_at"),
  updatedAt: str(row, "updated_at"),
});

const toReceipt = (row: Row): DeliveryReceipt => ({
  requestScope: str(row, "request_scope"),
  requestId: str(row, "request_id"),
  taskId: optInt(row, "task_id") ?? 0,
  status: oneOf(row, "status", receiptStatuses),
  agentId: str(row, "agent_id"),
  messageId: str(row, "message_id"),
  attempts: optInt(row, "attempts") ?? 0,
  detail: optStr(row, "detail"),
  updatedAt: str(row, "updated_at"),
});

const storedRuntime = (row: Row) =>
  row["runtime"] == null ? null : oneOf(row, "runtime", [...runtimeNames, "scripted"]);

const watchFields = (watch: SessionWatch) =>
  [
    watch.host,
    watch.agentId,
    Number(watch.followed),
    watch.revision,
    watch.runtime,
    watch.updatedAt,
  ] as const;

const integrity = (watch: SessionWatch) =>
  createHash("sha256")
    .update(JSON.stringify(watchFields(watch)))
    .digest("hex");

const readWatch = (row: Row): SessionWatch => {
  try {
    const followed = optInt(row, "followed");
    const revision = optInt(row, "revision") ?? 0;
    const watch = {
      host: str(row, "host"),
      agentId: str(row, "agent_id"),
      followed: followed === 1,
      revision,
      runtime: storedRuntime(row),
      updatedAt: str(row, "updated_at"),
    };
    if (
      (followed !== 0 && followed !== 1) ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      followed !== revision % 2 ||
      !Number.isFinite(Date.parse(watch.updatedAt)) ||
      integrity(watch) !== str(row, "integrity")
    )
      throw new Error("Invalid watch");
    return watch;
  } catch {
    throw new Unreadable("invalid session watch");
  }
};

const getWatch = (handle: Database, host: string, agentId: string) => {
  const row = handle
    .query<Row, [string, string]>("SELECT * FROM session_watches WHERE host = ? AND agent_id = ?")
    .get(host, agentId);
  return row === null ? null : readWatch(row);
};

const toSession = (row: Row): SessionLink => ({
  runtime: storedRuntime(row),
  agentId: str(row, "agent_id"),
  host: str(row, "host"),
  friend: str(row, "friend"),
  model: str(row, "model"),
  taskId: optInt(row, "task_id"),
  origin: oneOf(row, "origin", ["created", "linked"] as const),
  createdAt: str(row, "created_at"),
});

const toDecision = (row: Row): Decision => ({
  taskId: optInt(row, "task_id") ?? 0,
  ordinal: optInt(row, "ordinal") ?? 0,
  coordinator: str(row, "coordinator"),
  member: str(row, "member"),
  instructions: str(row, "instructions"),
  outcome: oneOf(row, "outcome", ["assigned", "rejected"] as const),
  reason: optStr(row, "reason"),
  childTaskId: optInt(row, "child_task_id"),
  createdAt: str(row, "created_at"),
});

/** Carries a refusal to touch an unreadable database through synchronous helpers. */
class Unreadable extends Error {}

const normalizeSchema = (sql: string) =>
  sql
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/\s*([(),])\s*/gu, "$1")
    .toLowerCase();

const readSchema = (handle: Database) =>
  handle
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND sql IS NOT NULL",
    )
    .all()
    .map((row) => normalizeSchema(row.sql))
    .toSorted();

const expectedV1 = SCHEMA_V1.split(";").map(normalizeSchema).filter(Boolean).toSorted();
let expectedV2: readonly string[] | undefined;

let expectedV3: readonly string[] | undefined;

const currentSchema = (version: number) => {
  if (expectedV2 === undefined || expectedV3 === undefined) {
    using reference = new Database(":memory:");
    reference.exec(SCHEMA_V1);
    reference.exec(ADD_TASK_METADATA);
    expectedV2 = readSchema(reference);
    reference.exec(ADD_WATCHES);
    expectedV3 = readSchema(reference);
  }
  return version === 2 ? expectedV2 : expectedV3;
};

const verify = (handle: Database): number => {
  let version: number;
  let schema: string[];
  try {
    // Keep version and schema in one snapshot across concurrent first opens.
    [version, schema] = handle
      .transaction(
        () =>
          [
            handle.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version,
            readSchema(handle),
          ] as const,
      )
      .deferred();
  } catch (error) {
    // Contention is not damage: let the caller report a retryable storage error.
    if (
      isSqliteBusy(error) ||
      String((error as { code?: string }).code).startsWith("SQLITE_CANTOPEN")
    )
      throw error;
    throw new Unreadable((error as Error).message);
  }
  if (version > SCHEMA_VERSION) {
    throw new Unreadable(`schema version ${version} is newer than supported ${SCHEMA_VERSION}`);
  }
  if (version < 0) throw new Unreadable("invalid schema version");
  if (version === 0) {
    if (schema.length > 0) throw new Unreadable("not a friends database");
    return version;
  }
  // Backfill and journal changes require the constraints written by GetTomo.
  const expected = version === 1 ? expectedV1 : currentSchema(version);
  if (schema.length !== expected.length || schema.some((sql, i) => sql !== expected[i]))
    throw new Unreadable(`unrecognized v${version} task schema`);
  return version;
};

const taskEntry = (row: Row): TaskEntry => {
  try {
    return { _tag: "Task", task: toTask(row) };
  } catch (error) {
    return {
      _tag: "UnreadableTask",
      id: typeof row["id"] === "number" ? row["id"] : 0,
      problem: (error as Error).message,
    };
  }
};

function sessionForTask(handle: Database, task: Pick<Task, "agentId">) {
  const row = handle
    .query<Row, [string]>("SELECT * FROM sessions WHERE agent_id = ?")
    .get(task.agentId);
  return row ? readSession(row) : null;
}

function matchingAttemptReceipt(handle: Database, task: Task, receipt: DeliveryReceipt | null) {
  const session = receipt && receipt.agentId !== task.agentId ? sessionForTask(handle, task) : null;
  return taskAttemptReceipt(task, receipt, session);
}

function backfillMetadata(handle: Database) {
  const origins = handle.query("UPDATE tasks SET origin=? WHERE id=?");
  for (const row of handle
    .query<{ id: number; request_id: string }, []>("SELECT id, request_id FROM tasks")
    .all()) {
    if (typeof row.request_id !== "string") throw new Unreadable("invalid v1 request ID");
    const origin = taskOrigin(row.request_id);
    if (origin !== "local") origins.run(origin, row.id);
  }

  const claims = new Set(
    handle
      .query<{ id: number }, []>(
        `SELECT DISTINCT t.id FROM decisions d JOIN tasks t ON t.id=d.child_task_id
         WHERE d.outcome='assigned' AND d.task_id=t.parent_id AND t.kind='delegated'
           AND d.member=t.friend AND d.instructions=t.prompt`,
      )
      .all()
      .map(({ id }) => id),
  );
  const replacements = handle
    .query(
      "SELECT * FROM tasks WHERE kind='delegated' AND request_id GLOB 'retry-of:*' ORDER BY id",
    )
    .all() as Row[];
  const link = handle.query("UPDATE tasks SET retry_of_id=? WHERE id=?");
  for (const row of replacements) {
    const task = toTask(row);
    // An ordinary first claim uses <member>:<hash>, even for a teammate named retry-of.
    if (task.friend === "retry-of" && claims.has(task.id)) continue;
    const match = /^retry-of:([1-9][0-9]*)$/u.exec(task.requestId);
    const priorId = Number(match?.[1]);
    if (!claims.has(priorId) || priorId >= task.id || task.parentId === null)
      throw new Unreadable("invalid assignment retry predecessor");
    const prior = readTask(handle, priorId);
    const lead = readTask(handle, task.parentId);
    const receipt = readReceipt(handle, task.requestScope, task.requestId);
    if (
      (lead.kind !== "group" && lead.kind !== "followup") ||
      !lead.target.startsWith("@") ||
      prior.kind !== "delegated" ||
      prior.parentId !== task.parentId ||
      prior.requestScope !== task.requestScope ||
      prior.prompt !== task.prompt ||
      prior.host !== task.host ||
      task.host !== lead.host ||
      !matchingAttemptReceipt(handle, task, receipt)
    )
      throw new Unreadable("invalid assignment retry lineage");
    link.run(priorId, task.id);
    claims.add(task.id);
  }
}

const readTask = (handle: Database, id: number): Task => {
  const row = handle.query("SELECT * FROM tasks WHERE id = ?").get(id) as Row | null;
  if (row === null) {
    throw new FriendsError({
      code: "not-found",
      message: `no task #${id}. Run 'gettomo tasks' to list tasks.`,
    });
  }
  try {
    return toTask(row);
  } catch (error) {
    throw new FriendsError({
      code: "blocked",
      message: `task #${id} is unreadable (${(error as Error).message}). It was left unchanged; work on it is blocked until it is repaired.`,
    });
  }
};

const readReceipt = (handle: Database, scope: string, requestId: string) => {
  const row = handle
    .query("SELECT * FROM receipts WHERE request_scope = ? AND request_id = ?")
    .get(scope, requestId) as Row | null;
  if (row === null) return null;
  try {
    return toReceipt(row);
  } catch (error) {
    throw new FriendsError({
      code: "blocked",
      message: `the delivery receipt for request "${requestId}" (${scope}) is unreadable (${(error as Error).message}). It was left unchanged; work on that task is blocked until it is repaired.`,
    });
  }
};

const readSession = (row: Row): SessionLink => {
  try {
    return toSession(row);
  } catch (error) {
    throw new FriendsError({
      code: "blocked",
      message: `the session link for ${String(row["agent_id"])} is unreadable (${(error as Error).message}). It was left unchanged; work on that session is blocked until it is repaired.`,
    });
  }
};

const readDecision = (row: Row): Decision => {
  try {
    return toDecision(row);
  } catch (error) {
    throw new FriendsError({
      code: "blocked",
      message: `coordinator decision ${String(row["ordinal"])} of task #${String(row["task_id"])} is unreadable (${(error as Error).message}). It was left unchanged; work on that turn is blocked until it is repaired.`,
    });
  }
};

const readDecisions = (handle: Database, taskId: number): Array<Decision> =>
  (
    handle
      .query("SELECT * FROM decisions WHERE task_id = ? ORDER BY ordinal")
      .all(taskId) as Array<Row>
  ).map(readDecision);

const blockedConversation = (taskId: number, reason: string) =>
  new FriendsError({
    code: "blocked",
    message: `the conversation of task #${taskId} cannot be trusted (${reason}). It was left unchanged; work on it is blocked until it is repaired.`,
  });

/**
 * Integrity guard for one conversation: walks parent links to the first task (refusing cycles
 * and missing parents), then decodes every task, receipt, session link and decision reachable
 * from it. Any failure is `blocked`; tasks of other conversations are not read.
 */
const checkConversation = (handle: Database, taskId: number) => {
  const chain = new Set<number>();
  let root = readTask(handle, taskId);
  chain.add(root.id);
  while (root.parentId !== null) {
    if (chain.has(root.parentId)) {
      throw blockedConversation(taskId, `task #${root.id} has a parent link that forms a cycle`);
    }
    const parentId: number = root.parentId;
    const exists = handle.query("SELECT 1 FROM tasks WHERE id = ?").get(parentId);
    if (exists === null) {
      throw blockedConversation(taskId, `task #${root.id} points to missing parent #${parentId}`);
    }
    root = readTask(handle, parentId);
    chain.add(root.id);
  }
  const tasks: Array<Task> = [];
  const seen = new Set<number>();
  const pending = [root.id];
  while (pending.length > 0) {
    const id = pending.pop() as number;
    if (seen.has(id)) continue;
    seen.add(id);
    const task = readTask(handle, id);
    tasks.push(task);
    readReceipt(handle, task.requestScope, task.requestId);
    const link = handle
      .query("SELECT * FROM sessions WHERE agent_id = ?")
      .get(task.agentId) as Row | null;
    if (link !== null) readSession(link);
    readDecisions(handle, id);
    const children = handle
      .query("SELECT id FROM tasks WHERE parent_id = ? ORDER BY id")
      .all(id) as Array<{ id: number }>;
    for (const child of children) pending.push(child.id);
  }
  return { root, tasks: tasks.toSorted((a, b) => a.id - b.id) };
};

const validateConversationReceipts = (handle: Database, id: number, validated: Set<number>) => {
  if (validated.has(id)) return;
  for (const task of checkConversation(handle, id).tasks) {
    if (validated.has(task.id)) continue;
    const receipt = readReceipt(handle, task.requestScope, task.requestId);
    const link = sessionForTask(handle, task);
    if (!taskAttemptReceipt(task, receipt, link))
      throw blockedConversation(task.id, "missing or inconsistent delivery receipt");
    if (
      link?.taskId === task.id &&
      link.agentId === task.agentId &&
      (link.host !== task.host ||
        link.friend !== task.friend ||
        !sessionOriginReceipt(task, link, receipt))
    )
      throw blockedConversation(task.id, "missing or inconsistent origin receipt");
    validated.add(task.id);
  }
};

// A superseded link keeps its origin task for history but no longer owns its turns.
const validateSessionReceipts = (
  handle: Database,
  session: SessionLink,
  validated = new Set<number>(),
) => {
  if (session.taskId === null) throw new Unreadable("session has no origin task");
  const origin = readTask(handle, session.taskId);
  if (origin.host !== session.host || origin.friend !== session.friend)
    throw blockedConversation(origin.id, "inconsistent session origin");
  if (origin.agentId !== session.agentId) return false;
  validateConversationReceipts(handle, origin.id, validated);
  const receipt = readReceipt(handle, origin.requestScope, origin.requestId);
  if (!sessionOriginReceipt(origin, session, receipt))
    throw blockedConversation(origin.id, "missing or inconsistent origin receipt");
  const turns = handle
    .query<{ id: number }, [string, string, number]>(
      "SELECT id FROM tasks WHERE agent_id = ? AND host = ? AND id > ? ORDER BY id",
    )
    .all(session.agentId, session.host, origin.id);
  for (const { id } of turns) {
    const task = readTask(handle, id);
    if (task.friend !== session.friend) continue;
    validateConversationReceipts(handle, id, validated);
    if (!sessionTurnReceipt(task, readReceipt(handle, task.requestScope, task.requestId)))
      throw blockedConversation(id, "missing or inconsistent session receipt");
  }
  return true;
};

const validateMigrationRows = (handle: Database) => {
  try {
    if (handle.query("PRAGMA foreign_key_check").get() !== null)
      throw new Unreadable("invalid ledger reference");
    for (const row of handle.query<Row, []>("SELECT * FROM receipts").iterate()) {
      const receipt = toReceipt(row);
      const task = readTask(handle, receipt.taskId);
      if (
        !receipt.messageId ||
        task.requestScope !== receipt.requestScope ||
        task.requestId !== receipt.requestId
      )
        throw new Unreadable("receipt does not match its task");
    }
    for (const row of handle.query<Row, []>("SELECT * FROM decisions").iterate()) readDecision(row);
    const seen = new Set<number>();
    for (const { id } of handle.query<{ id: number }, []>("SELECT id FROM tasks").all())
      validateConversationReceipts(handle, id, seen);
    for (const row of handle.query<Row, []>("SELECT * FROM sessions").iterate())
      validateSessionReceipts(handle, readSession(row), seen);
  } catch (error) {
    if (isSqliteBusy(error)) throw error;
    throw new Unreadable("invalid ledger records before migration");
  }
};

const ownershipConflict = () =>
  new FriendsError({ code: "conflict", message: "Continue this thread through its owning Space." });

// Claims reserve an agent before its session link exists. A historical attachment
// or a superseded link must never make that agent available to another owner.
const checkSessionOwner = (
  handle: Database,
  target: NewTask | SessionLink,
  root: Task | null,
  scope: string | null,
) => {
  const { agentId } = target;
  const link = sessionForTask(handle, target);
  if (scope !== null && isSdkSpaceScope(scope)) {
    if (root === null) {
      if (
        !("sessionMode" in target) ||
        target.sessionMode !== "new" ||
        link ||
        handle.query("SELECT 1 FROM tasks WHERE agent_id=? LIMIT 1").get(agentId)
      )
        throw ownershipConflict();
      return;
    }
    const owner = link ?? ("origin" in target ? target : null);
    if (
      root.requestScope !== scope ||
      root.sessionMode !== "new" ||
      root.agentId !== agentId ||
      root.host !== target.host ||
      root.friend !== target.friend ||
      owner?.origin !== "created" ||
      owner.taskId !== root.id ||
      owner.host !== root.host ||
      owner.friend !== root.friend ||
      !sessionOriginReceipt(root, owner, readReceipt(handle, scope, root.requestId))
    )
      throw ownershipConflict();
    return;
  }
  if (root && isSdkSpaceScope(root.requestScope)) throw ownershipConflict();
  const owners = handle
    .query<{ request_scope: string }, [string, number | null]>(
      "SELECT request_scope FROM tasks WHERE agent_id=? OR id=?",
    )
    .iterate(agentId, link?.taskId ?? null);
  for (const row of owners) {
    if (isSdkSpaceScope(row.request_scope)) throw ownershipConflict();
  }
};

const UNSETTLED = "('dispatching', 'running', 'uncertain', 'needs-attention')";

/** Another task on the same session whose reply is not recorded yet; its reply could be misread. */
const unsettledOn = (handle: Database, agentId: string, exceptTaskId: number | null) => {
  const row = handle
    .query(
      `SELECT id FROM tasks WHERE agent_id = ? AND status IN ${UNSETTLED} AND id IS NOT ? ORDER BY id LIMIT 1`,
    )
    .get(agentId, exceptTaskId) as { id: number } | null;
  return row === null ? null : readTask(handle, row.id);
};

/**
 * Tasks, receipts, session links and decisions in one SQLite file.
 * An existing file that is not a friends database is never modified.
 */
export const makeSqliteLedger = (
  path: string,
  options?: { readonly readonly?: boolean },
): LedgerShape & { readonly close: () => void } => {
  let db: Database | null = null;
  let wal = false;

  const blockedError = (reason: string) =>
    new FriendsError({
      code: "blocked",
      message: `the task database ${path} is unreadable (${reason}). It was left unchanged; commands that need tasks are blocked until it is restored or moved aside.`,
    });

  const databaseStat = () => {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && (!st.isFile() || (st.mode & 0o077) !== 0))
      throw new Unreadable("invalid database file or permissions");
    return st;
  };

  const read = <A>(empty: A, body: (handle: Database, version: number) => A): A => {
    if (db !== null) return body(db, SCHEMA_VERSION);
    const st = databaseStat();
    if (!st?.size) return empty;
    let handle: Database | undefined;
    try {
      handle = openReadonlyDatabase(path, 10000);
      const version = verify(handle);
      if (version === 0) throw new Unreadable("invalid schema version");
      return body(handle, version);
    } catch (error) {
      if (error instanceof ReadonlyDatabaseChanged)
        throw new FriendsError({
          code: "storage",
          message: "Task database changed. Retry the read.",
        });
      if (error instanceof FriendsError || error instanceof Unreadable || isSqliteBusy(error))
        throw error;
      throw new Unreadable((error as Error).message);
    } finally {
      handle?.close();
    }
  };

  const open = (enableWal = true): Database => {
    if (db !== null) {
      if (enableWal && !wal) {
        enableSqliteWal(db, 10000);
        wal = true;
      }
      return db;
    }
    databaseStat();
    createPrivateDatabaseFile(path);
    let handle: Database;
    try {
      handle = openExistingDatabase(path);
    } catch (error) {
      if (isSqliteBusy(error)) throw error;
      throw new Unreadable((error as Error).message);
    }
    try {
      // Set before any read, so a concurrent writer is waited for instead of failing.
      handle.run("PRAGMA busy_timeout = 10000");
      handle.run("PRAGMA foreign_keys = ON");
      if (verify(handle) !== SCHEMA_VERSION)
        handle
          .transaction(() => {
            const version = verify(handle);
            if (version === SCHEMA_VERSION) return;
            if (version > 0) validateMigrationRows(handle);
            if (version === 0) handle.exec(SCHEMA_V1);
            if (version < 2) handle.exec(ADD_TASK_METADATA);
            if (version === 1) {
              try {
                backfillMetadata(handle);
              } catch (error) {
                if (isSqliteBusy(error)) throw error;
                throw new Unreadable("invalid v1 task metadata or retry lineage");
              }
            }
            handle.exec(ADD_WATCHES);
            handle.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
          })
          .immediate();
      if (enableWal) enableSqliteWal(handle, 10000);
    } catch (error) {
      handle.close();
      throw error;
    }
    db = handle;
    wal = enableWal;
    return handle;
  };

  const perform = <A>(
    action: string,
    body: () => A,
    busyConflict = false,
  ): Effect.Effect<A, FriendsError> =>
    Effect.suspend(() => {
      try {
        return Effect.succeed(body());
      } catch (error) {
        if (error instanceof FriendsError) return Effect.fail(error);
        if (error instanceof Unreadable) return Effect.fail(blockedError(error.message));
        if (busyConflict && isSqliteBusy(error))
          return Effect.fail(
            new FriendsError({
              code: "conflict",
              message: "Session watch database is busy. Retry the change.",
            }),
          );
        return Effect.fail(
          new FriendsError({
            code: "storage",
            message: `cannot ${action}: ${(error as Error).message}`,
          }),
        );
      }
    });

  const use = <A>(
    action: string,
    body: (handle: Database) => A,
    enableWal = true,
    busyConflict = false,
  ) =>
    perform(
      action,
      () => {
        if (!options?.readonly) return body(open(enableWal));
        const result = read(null as { value: A } | null, (handle) => ({ value: body(handle) }));
        if (result) return result.value;
        using empty = new Database(":memory:");
        empty.exec(SCHEMA_V1);
        empty.exec(ADD_TASK_METADATA);
        empty.exec(ADD_WATCHES);
        empty.run("PRAGMA query_only = ON");
        return body(empty);
      },
      busyConflict,
    );

  return {
    location: path,
    ...(options?.readonly
      ? {}
      : {
          readOnly: () => Layer.succeed(Ledger, makeSqliteLedger(path, { readonly: true })),
        }),
    sessionWatch: (host, agentId) =>
      perform("read the session watch", () =>
        read(null as SessionWatch | null, (handle, version) =>
          version < 3 ? null : getWatch(handle, host, agentId),
        ),
      ),
    listSessionWatches: (host) =>
      perform("list session watches", () =>
        read([] as SessionWatch[], (handle, version) =>
          version < 3
            ? []
            : (host === undefined
                ? handle
                    .query<Row, []>("SELECT * FROM session_watches ORDER BY host, agent_id")
                    .all()
                : handle
                    .query<Row, [string]>(
                      "SELECT * FROM session_watches WHERE host = ? ORDER BY agent_id",
                    )
                    .all(host)
              ).map(readWatch),
        ),
      ),
    setSessionWatch: (input) =>
      use(
        "update the session watch",
        (handle) =>
          handle
            .transaction(() => {
              const current = getWatch(handle, input.host, input.agentId);
              const revision = current?.revision ?? 0;
              if (input.expectedRevision !== undefined && input.expectedRevision !== revision)
                throw new FriendsError({ code: "conflict", message: "Session watch changed." });
              const row = handle
                .query<Row, [string]>("SELECT * FROM sessions WHERE agent_id = ?")
                .get(input.agentId);
              const session = row && readSession(row);
              if (!session)
                throw new FriendsError({
                  code: "not-found",
                  message: "Session link is missing.",
                });
              if (
                session.host !== input.host ||
                (session.runtime != null && session.runtime !== input.runtime) ||
                (input.originTaskId !== undefined && session.taskId !== input.originTaskId)
              )
                throw new FriendsError({
                  code: "conflict",
                  message: "Session host or link changed.",
                });
              if (session.taskId === null)
                throw new FriendsError({ code: "not-found", message: "Session has no task." });
              if (!validateSessionReceipts(handle, session))
                throw new FriendsError({ code: "conflict", message: "Session link changed." });
              if ((current?.followed ?? false) === input.followed)
                return { changed: false, watch: current };
              const watch: SessionWatch = {
                host: input.host,
                agentId: input.agentId,
                followed: input.followed,
                revision: revision + 1,
                runtime: input.runtime,
                updatedAt: input.updatedAt,
              };
              const fields = watchFields(watch);
              const digest = integrity(watch);
              readWatch({
                host: watch.host,
                agent_id: watch.agentId,
                followed: fields[2],
                revision: watch.revision,
                runtime: watch.runtime,
                updated_at: watch.updatedAt,
                integrity: digest,
              });
              if (input.authorized && !input.authorized())
                throw new FriendsError({ code: "rejected", message: "Activity access changed." });
              if (current) {
                handle.run(
                  "UPDATE session_watches SET followed=?, revision=?, runtime=?, updated_at=?, integrity=? WHERE host=? AND agent_id=?",
                  [fields[2], fields[3], fields[4], fields[5], digest, fields[0], fields[1]],
                );
              } else
                handle
                  .query(
                    `INSERT INTO session_watches (host, agent_id, followed, revision, runtime, updated_at, integrity)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
                  )
                  .run(...fields, digest);
              return { changed: true, watch };
            })
            .immediate(),
        // Preserve the journal mode on failed or rejected watch updates.
        false,
        true,
      ),
    close: () => {
      db?.close();
      db = null;
    },
    init: () => use("open the task database", () => undefined),
    claim: (input) =>
      use("record the request", (handle) =>
        handle
          .transaction(() => {
            const existing = readReceipt(handle, input.scope, input.requestId);
            // Nothing is claimed in a conversation that holds unreadable or inconsistent data.
            const source = existing?.taskId ?? input.task.parentId;
            const root = source === null ? null : checkConversation(handle, source).root;
            const target = existing ? readTask(handle, existing.taskId) : input.task;
            if (existing === null || existing.status === "failed" || target.kind === "attached")
              checkSessionOwner(handle, target, root, input.scope);
            if (existing === null && input.expectedScopeHead !== undefined) {
              const head = handle
                .query<{ id: number }, [string]>(
                  "SELECT id FROM tasks WHERE request_scope = ? ORDER BY id DESC LIMIT 1",
                )
                .get(input.scope);
              if ((head?.id ?? null) !== input.expectedScopeHead) {
                throw new FriendsError({
                  code: "conflict",
                  message: "Another turn advanced the thread.",
                });
              }
            }
            if (existing !== null) {
              const task = readTask(handle, existing.taskId);
              if (
                task.prompt !== input.task.prompt ||
                task.target !== input.task.target ||
                task.sessionMode !== input.task.sessionMode ||
                (input.task.sessionMode === "existing" &&
                  (task.agentId !== input.task.agentId || task.friend !== input.task.friend))
              ) {
                return { _tag: "Mismatch" as const, task, field: "request" as const };
              }
              if (task.host !== input.task.host) {
                return { _tag: "Mismatch" as const, task, field: "host" as const };
              }
            }
            // An owner retry's fixed message ID names one attempt: once it failed, the same
            // request reports that failure and never sends again.
            const reclaim =
              existing !== null &&
              existing.status === "failed" &&
              input.expectedScopeHead === undefined &&
              !(
                input.messageId.startsWith("friends-retry-") &&
                existing.messageId === input.messageId
              );
            if ((existing === null || reclaim) && input.guard) {
              const slot = handle
                .query("SELECT * FROM decisions WHERE task_id = ? AND ordinal = ?")
                .get(input.guard.taskId, input.guard.ordinal) as Row | null;
              const decision = slot === null ? null : readDecision(slot);
              if (decision?.outcome === "rejected") return { _tag: "Cancelled" as const, decision };
              // A competing step can choose another member before we acquire this lock.
              // The first child already owns the slot, even if its receipt key differs.
              if (
                decision &&
                input.guard.retryOf === undefined &&
                (decision.member !== input.task.friend ||
                  decision.instructions !== input.task.prompt ||
                  (decision.childTaskId !== null && decision.childTaskId !== existing?.taskId))
              ) {
                throw new FriendsError({
                  code: "conflict",
                  message:
                    "Another step claimed this assignment. Nothing was sent. Check the run again.",
                });
              }
              if (input.guard.limit !== undefined) {
                // Strict cap across processes: the count and the insert share this transaction.
                const busy = handle
                  .query(
                    `SELECT COUNT(*) AS n FROM tasks WHERE parent_id = ? AND kind = 'delegated'
                       AND status IN (${delegatedSlotStatuses.map(() => "?").join(", ")})`,
                  )
                  .get(input.guard.taskId, ...delegatedSlotStatuses) as { n: number };
                if (busy.n >= input.guard.limit)
                  return { _tag: "AtCapacity" as const, inFlight: busy.n };
              }
            }
            if ((existing === null || reclaim) && input.task.sessionMode === "existing") {
              const busy = unsettledOn(handle, input.task.agentId, existing?.taskId ?? null);
              if (busy !== null) return { _tag: "SessionBusy" as const, task: busy };
            }
            if (existing === null) {
              const inserted = handle
                .query(
                  `INSERT INTO tasks (kind, target, friend, parent_id, prompt, status, agent_id,
                     host, session_mode, request_scope, request_id, created_at, updated_at, origin, retry_of_id)
                   VALUES (?, ?, ?, ?, ?, 'dispatching', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
                )
                .get(
                  input.task.kind,
                  input.task.target,
                  input.task.friend,
                  input.task.parentId,
                  input.task.prompt,
                  input.task.agentId,
                  input.task.host,
                  input.task.sessionMode,
                  input.scope,
                  input.requestId,
                  input.now,
                  input.now,
                  taskOrigin(input.requestId),
                  input.guard?.retryOf ?? null,
                ) as { id: number };
              handle
                .query(
                  `INSERT INTO receipts (request_scope, request_id, task_id, status, agent_id,
                     message_id, attempts, updated_at)
                   VALUES (?, ?, ?, 'sending', ?, ?, 1, ?)`,
                )
                .run(
                  input.scope,
                  input.requestId,
                  inserted.id,
                  input.task.agentId,
                  input.messageId,
                  input.now,
                );
              if (input.guard)
                // The slot's first child, bound by ordinal. A later claim for the slot (an owner
                // retry) keeps the original decision.
                handle
                  .query(
                    `INSERT INTO decisions (task_id, ordinal, coordinator, member, instructions,
                       outcome, reason, child_task_id, created_at)
                     VALUES (?, ?, ?, ?, ?, 'assigned', NULL, ?, ?)
                     ON CONFLICT (task_id, ordinal) DO NOTHING`,
                  )
                  .run(
                    input.guard.taskId,
                    input.guard.ordinal,
                    input.guard.coordinator,
                    input.task.friend,
                    input.task.prompt,
                    inserted.id,
                    input.now,
                  );
              return {
                _tag: "Claimed" as const,
                task: readTask(handle, inserted.id),
                receipt: readReceipt(handle, input.scope, input.requestId) as DeliveryReceipt,
              };
            }
            if (reclaim) {
              handle
                .query(
                  `UPDATE receipts SET status = 'sending', attempts = attempts + 1, detail = NULL,
                     updated_at = ? WHERE request_scope = ? AND request_id = ? AND status = 'failed'`,
                )
                .run(input.now, input.scope, input.requestId);
              handle
                .query(
                  "UPDATE tasks SET status = 'dispatching', error = NULL, updated_at = ? WHERE id = ?",
                )
                .run(input.now, existing.taskId);
              return {
                _tag: "Claimed" as const,
                task: readTask(handle, existing.taskId),
                receipt: readReceipt(handle, input.scope, input.requestId) as DeliveryReceipt,
              };
            }
            return {
              _tag: "Existing" as const,
              task: readTask(handle, existing.taskId),
              receipt: existing,
            };
          })
          .immediate(),
      ),
    settleReceipt: (input) =>
      use("update the delivery receipt", (handle) =>
        handle
          .transaction(() => {
            const receipt = readReceipt(handle, input.scope, input.requestId);
            if (!receipt) throw new Unreadable("missing delivery receipt");
            const task = readTask(handle, receipt.taskId);
            if (task.requestScope !== input.scope || task.requestId !== input.requestId)
              throw new Unreadable("mismatched delivery receipt");
            // A retry can reclaim a failure as soon as it commits. Never leave a task
            // write from the old sender pending beyond that commit.
            if (input.status !== "delivered") {
              if (
                receipt.status === "delivered" ||
                receipt.status === "failed" ||
                (task.status !== "dispatching" && task.status !== "uncertain")
              )
                return { task, receipt };
              handle
                .query("UPDATE tasks SET status=?, error=?, updated_at=? WHERE id=?")
                .run(input.status, input.detail, input.now, task.id);
            }
            handle
              .query(
                `UPDATE receipts SET status = ?, detail = ?, updated_at = ?
                 WHERE request_scope = ? AND request_id = ?`,
              )
              .run(input.status, input.detail, input.now, input.scope, input.requestId);
            return {
              task: input.status === "delivered" ? task : readTask(handle, task.id),
              receipt: {
                ...receipt,
                status: input.status,
                detail: input.detail,
                updatedAt: input.now,
              },
            };
          })
          .immediate(),
      ),
    receipt: (scope, requestId) =>
      use("read the delivery receipt", (handle) => readReceipt(handle, scope, requestId)),
    requestEvidence: (requestId) =>
      use("locate request evidence", (handle) => {
        const rows = handle
          .query<{ id: number; source: string }, [string, string]>(
            `SELECT id, 'task' AS source FROM tasks WHERE request_id=?
           UNION ALL SELECT task_id, 'receipt' FROM receipts WHERE request_id=?`,
          )
          .all(requestId, requestId);
        return {
          tasks: rows.filter((row) => row.source === "task").map((row) => row.id),
          receipts: rows.filter((row) => row.source === "receipt").map((row) => row.id),
        };
      }),
    updateTask: (id, patch: TaskPatch, now, expected) =>
      use(`update task #${id}`, (handle) => {
        // An unreadable row is never overwritten: reading it first fails with `blocked`.
        readTask(handle, id);
        const sets: Array<string> = [];
        const values: Array<string | number | null> = [];
        const columns: Record<keyof TaskPatch, string> = {
          status: "status",
          agentId: "agent_id",
          result: "result",
          error: "error",
        };
        for (const key of Object.keys(columns) as Array<keyof TaskPatch>) {
          const value = patch[key];
          if (value !== undefined) {
            sets.push(`${columns[key]} = ?`);
            values.push(value);
          }
        }
        sets.push("updated_at = ?");
        values.push(now, id);
        const guard = expected ? " AND status=? AND agent_id=?" : "";
        if (expected) values.push(expected.status, expected.agentId);
        handle.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?${guard}`).run(...values);
        return readTask(handle, id);
      }),
    getTask: (id) => use(`read task #${id}`, (handle) => readTask(handle, id)),
    conversation: (id) =>
      use(`check the conversation of task #${id}`, (handle) => checkConversation(handle, id)),
    unsettledOn: (agentId, exceptTaskId) =>
      use("read session tasks", (handle) => unsettledOn(handle, agentId, exceptTaskId)),
    listTasks: (scope) =>
      use("list tasks", (handle) => {
        const rows =
          scope === undefined
            ? handle.query<Row, []>("SELECT * FROM tasks ORDER BY id").all()
            : handle
                .query<Row, [string]>("SELECT * FROM tasks WHERE request_scope = ? ORDER BY id")
                .all(scope);
        return rows.map(taskEntry);
      }),
    tasksForSession: (agentId) =>
      use("read session history", (handle) =>
        (
          handle
            .query("SELECT * FROM tasks WHERE agent_id=? ORDER BY id DESC")
            .all(agentId) as Row[]
        ).map((row) => ({ ...taskEntry(row), local: row["origin"] === "local" })),
      ),
    recentTasks: (limit) =>
      use("read recent tasks", (handle) => {
        if (!Number.isSafeInteger(limit) || limit < 0)
          throw new FriendsError({
            code: "invalid",
            message: "Task limit must be a non-negative integer.",
          });
        return (
          handle.query("SELECT * FROM tasks ORDER BY id DESC LIMIT ?").all(limit) as Row[]
        ).map(taskEntry);
      }),
    retryAfter: (task) =>
      use("read assignment retry", (handle) =>
        handle
          .transaction(() => {
            const legacy =
              handle.query<{ user_version: number }, []>("PRAGMA user_version").get()!
                .user_version === 1;
            const request = `retry-of:${task.id}`;
            const row = legacy
              ? handle
                  .query<Row, [string, string]>(
                    "SELECT * FROM tasks WHERE request_scope=? AND request_id=? AND kind='delegated'",
                  )
                  .get(task.requestScope, request)
              : handle.query<Row, [number]>("SELECT * FROM tasks WHERE retry_of_id=?").get(task.id);
            const receipt = readReceipt(handle, task.requestScope, request);
            if (!row && !receipt) return null;
            // An ordinary first claim by a teammate named retry-of can have this key.
            if (
              (!row || legacy) &&
              receipt &&
              handle
                .query(`SELECT 1 FROM tasks t JOIN decisions d ON d.child_task_id=t.id
                WHERE t.id=? AND t.friend='retry-of' AND t.kind='delegated' AND t.request_scope=?
                  AND t.request_id=? AND t.agent_id=? AND d.outcome='assigned'
                  AND d.task_id=t.parent_id AND d.member=t.friend AND d.instructions=t.prompt`)
                .get(receipt.taskId, task.requestScope, request, receipt.agentId)
            )
              return null;
            if (
              !row ||
              row["request_id"] !== request ||
              row["request_scope"] !== task.requestScope ||
              !receipt ||
              receipt.taskId !== row["id"]
            )
              throw blockedConversation(task.id, "inconsistent assignment retry");
            const next = readTask(handle, receipt.taskId);
            if (!matchingAttemptReceipt(handle, next, receipt))
              throw blockedConversation(task.id, "inconsistent retry receipt");
            return next;
          })
          .deferred(),
      ),
    children: (parentId) =>
      use(`list subtasks of #${parentId}`, (handle) =>
        (
          handle
            .query("SELECT id FROM tasks WHERE parent_id = ? ORDER BY id")
            .all(parentId) as Array<{
            id: number;
          }>
        ).map((row) => readTask(handle, row.id)),
      ),
    linkSession: (link) =>
      use("record the session link", (handle) =>
        handle
          .transaction(() => {
            const root = link.taskId === null ? null : checkConversation(handle, link.taskId).root;
            const scope = link.origin === "created" ? (root?.requestScope ?? null) : null;
            checkSessionOwner(handle, link, root, scope);
            handle
              .query(
                `INSERT INTO sessions (agent_id, host, friend, model, task_id, origin, created_at, runtime)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (agent_id) DO NOTHING`,
              )
              .run(
                link.agentId,
                link.host,
                link.friend,
                link.model,
                link.taskId,
                link.origin,
                link.createdAt,
                link.runtime ?? null,
              );
            return sessionForTask(handle, link)!;
          })
          .immediate(),
      ),
    session: (agentId) =>
      use("read the session link", (handle) => sessionForTask(handle, { agentId })),
    listSessionIds: () =>
      perform("list session identities", () =>
        read([] as string[], (handle) =>
          handle
            .query<{ agent_id: string }, []>(
              "SELECT agent_id FROM sessions WHERE typeof(agent_id) = 'text' ORDER BY agent_id",
            )
            .all()
            .map(({ agent_id }) => agent_id),
        ),
      ),
    listSessions: () =>
      use("list sessions", (handle) =>
        (
          handle.query("SELECT * FROM sessions ORDER BY created_at, agent_id").all() as Array<Row>
        ).map(readSession),
      ),
    recordDecision: (decision) =>
      use("record the coordinator decision", (handle) => {
        // An unreadable decision is never overwritten: reading first fails with `blocked`.
        readDecisions(handle, decision.taskId);
        handle
          .query(
            `INSERT INTO decisions (task_id, ordinal, coordinator, member, instructions, outcome,
               reason, child_task_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (task_id, ordinal) DO UPDATE
               SET child_task_id = COALESCE(decisions.child_task_id, excluded.child_task_id)`,
          )
          .run(
            decision.taskId,
            decision.ordinal,
            decision.coordinator,
            decision.member,
            decision.instructions,
            decision.outcome,
            decision.reason,
            decision.childTaskId,
            decision.createdAt,
          );
        return readDecision(
          handle
            .query("SELECT * FROM decisions WHERE task_id = ? AND ordinal = ?")
            .get(decision.taskId, decision.ordinal) as Row,
        );
      }),
    decisions: (taskId) =>
      use(`list decisions for #${taskId}`, (handle) => readDecisions(handle, taskId)),
    cancelAssignment: (decision) =>
      use("cancel the assignment", (handle) =>
        handle
          .transaction(() => {
            checkConversation(handle, decision.taskId);
            const existing = readDecisions(handle, decision.taskId).find(
              (d) => d.ordinal === decision.ordinal,
            );
            if (existing) return { _tag: "Decided" as const, decision: existing };
            // Conservative: a claimed child for this member and instructions counts as dispatched.
            const child = handle
              .query(
                "SELECT id FROM tasks WHERE parent_id = ? AND kind = 'delegated' AND friend = ? AND prompt = ? ORDER BY id LIMIT 1",
              )
              .get(decision.taskId, decision.member, decision.instructions) as {
              id: number;
            } | null;
            if (child) return { _tag: "Dispatched" as const, task: readTask(handle, child.id) };
            handle
              .query(
                `INSERT INTO decisions (task_id, ordinal, coordinator, member, instructions, outcome,
                   reason, child_task_id, created_at) VALUES (?, ?, ?, ?, ?, 'rejected', ?, NULL, ?)`,
              )
              .run(
                decision.taskId,
                decision.ordinal,
                decision.coordinator,
                decision.member,
                decision.instructions,
                decision.reason,
                decision.createdAt,
              );
            return {
              _tag: "Cancelled" as const,
              decision: readDecision(
                handle
                  .query("SELECT * FROM decisions WHERE task_id = ? AND ordinal = ?")
                  .get(decision.taskId, decision.ordinal) as Row,
              ),
            };
          })
          .immediate(),
      ),
  };
};
