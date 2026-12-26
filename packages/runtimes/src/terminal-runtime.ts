import { Effect } from "effect";

import { lstatSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentRuntime,
  FriendsError,
  type LiveSession,
  type SessionAccess,
  type StartSession,
  type SendMessage,
  type TurnOutcome,
} from "@gettomo/core";
import {
  herdrSession,
  launch,
  provider,
  providers,
  problem,
  type Environment,
  type TerminalHost,
} from "./terminal-host.ts";
import {
  checked,
  checksum,
  uuid,
  invalidStore,
  openTerminalStore,
  handoffMs,
  type TerminalStore,
  type Turn,
} from "./terminal-store.ts";
import { fingerprint, profileScope } from "./terminal-worker.ts";
import {
  changedFiles,
  createWorktree,
  sourceCheckout,
  verifyWorktree,
  type WorktreeRecord,
} from "./worktree.ts";

interface Options {
  kind: TerminalHost;
  home: string;
  entry: string;
  env: Environment;
  readonly?: boolean;
}
type Runtime = (typeof AgentRuntime)["Service"];
const status = (row: Turn): LiveSession["status"] =>
  row.state === "completed" ? "idle" : row.state === "failed" ? "error" : "running";
const workspace = (tree: WorktreeRecord | null) =>
  tree ? { path: tree.path, base: tree.base, source: tree.source } : undefined;
// Access is chosen when a session starts. A later request can neither widen
// nor narrow it, so a chat follow-up never inherits or drops edit access.
const mismatch = (recorded: SessionAccess) =>
  problem(
    "conflict",
    recorded === "edit"
      ? "This session can edit files in its worktree. Continue it from the CLI with --edit. Nothing was sent."
      : "This session is read-only. Start a new one with gettomo ask <friend> --edit. Nothing was sent.",
  );

export function makeTerminalRuntime({
  kind,
  home,
  entry,
  env,
  readonly = false,
}: Options): Runtime & { close: () => Promise<void> } {
  const path = join(home, kind + ".db");
  const profile =
    kind === "herdr"
      ? herdrSession(env)
      : kind === "orca"
        ? env["ORCA_USER_DATA_PATH"]
        : env["REX_SERVER"];
  const settings = Buffer.from(
    JSON.stringify({
      home: env["HOME"],
      codex: env["CODEX_HOME"],
      claude: env["CLAUDE_CONFIG_DIR"],
      profile: new Bun.CryptoHasher("sha256").update(profile ?? "").digest("hex"),
    }),
  ).toString("base64url");
  const scope = profileScope(settings);
  let store: TerminalStore | null = null;
  const use = <A>(f: (s: TerminalStore) => A | Promise<A>) =>
    Effect.tryPromise({
      try: async () => {
        const s = (store ??= openTerminalStore(path, kind, scope, true, readonly));
        s.verify();
        return f(s);
      },
      catch: (e) => (e instanceof FriendsError ? e : invalidStore()),
    });

  const read = <A>(missing: A, f: (s: TerminalStore) => A) =>
    Effect.gen(function* () {
      if (readonly && !store) {
        const present = yield* Effect.try({
          try: () => lstatSync(path, { throwIfNoEntry: false }) !== undefined,
          catch: invalidStore,
        });
        if (!present) return missing;
      }
      return yield* use(f);
    });

  // Create or find the session worktree before any turn exists. A revoked
  // handoff keeps its worktree, so an explicit retry reuses it.
  function prepare(s: TerminalStore, input: StartSession | SendMessage) {
    const first = "idempotencyKey" in input;
    const prior = s.latest(input.agentId);
    let tree = s.worktree(input.agentId);
    if (first && prior) return tree;
    if (prior && prior.access !== input.access) throw mismatch(prior.access);
    if (input.access === "read-only") {
      if (tree) throw mismatch("edit");
      return null;
    }
    if (first && !tree) {
      if (!uuid.test(input.agentId)) throw problem("rejected", "Invalid editable session ID.");
      const from = sourceCheckout(env, input.cwd);
      const made = createWorktree(env, home, input.agentId, from);
      const record = { agent: input.agentId, host: s.host, ...from, ...made, created: Date.now() };
      s.verify();
      s.db.transaction(() => s.record(record)).immediate();
      tree = record;
    }
    if (!tree) throw invalidStore();
    if (first && sourceCheckout(env, input.cwd).repo !== tree.repo)
      throw problem("conflict", "This request's worktree belongs to another repository.");
    verifyWorktree(env, tree);
    return tree;
  }

  async function dispatch(s: TerminalStore, input: StartSession | SendMessage) {
    const { db, host } = s;
    const first = "idempotencyKey" in input;
    if (first) s.clearUnclaimedStart(input.agentId, input.idempotencyKey);
    let tree: WorktreeRecord | null;
    try {
      tree = prepare(s, input);
    } catch (e) {
      // Nothing was launched. Core treats only `rejected` as a definite refusal
      // for a new session, so a corrected explicit retry stays possible.
      if (!(e instanceof FriendsError))
        throw problem("rejected", "Cannot prepare the session worktree. Nothing was sent.");
      if (e.code === "blocked" || e.code === "conflict") throw problem("rejected", e.message);
      throw e;
    }
    const job = db
      .transaction(() => {
        const prior = s.latest(input.agentId);
        const message = first ? input.idempotencyKey : input.messageId;
        if (!first && input.cwd !== undefined && prior && input.cwd !== prior.cwd)
          throw problem(
            "conflict",
            "Session no longer visible in this workspace; nothing was sent",
          );
        if (prior?.message === message && prior.state !== "queued") return null;
        if (first && prior) throw problem("conflict", "Session already exists.");
        if ((s.worktree(input.agentId)?.path ?? null) !== (tree?.path ?? null))
          throw invalidStore();
        if (!first) {
          if (!prior) throw problem("rejected", "Unknown GetTomo terminal session.");
          if (prior.access !== input.access) throw mismatch(prior.access);
          if (input.lastMessageId !== prior.message)
            throw problem("conflict", "The recorded session advanced before dispatch.");
          if (prior.state !== "completed" || !prior.session)
            throw problem("conflict", "This terminal session is busy or has no verified result.");
          const check = input.expected;
          if (
            check &&
            (check.cwd !== prior.cwd ||
              check.model !== prior.model ||
              check.messageId !== prior.message)
          )
            throw problem("conflict", "The selected session changed.");
        }
        const now = Date.now();
        const turn: Turn = {
          agent: input.agentId,
          ticket: crypto.randomUUID(),
          message,
          host,
          model: first ? input.model : prior!.model,
          cwd: first ? input.cwd : prior!.cwd,
          title: first ? input.title : prior!.title,
          session: prior?.session ?? null,
          state: "queued",
          created: now,
          updated: now,
          prompt: input.prompt,
          result: null,
          access: input.access,
        };
        const bin = provider(turn.model, env);
        db.run(
          "INSERT INTO turns(ticket,message,agent,host,model,cwd,title,prompt,session,state,created,updated,integrity,access) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [
            turn.ticket,
            message,
            turn.agent,
            host,
            turn.model,
            turn.cwd,
            turn.title,
            turn.prompt,
            turn.session,
            "queued",
            now,
            now,
            checksum(turn),
            turn.access,
          ],
        );
        return { turn, bin };
      })
      .immediate();
    if (!job) return;
    const { turn, bin } = job;
    const worker = [
      process.execPath,
      "--no-env-file",
      entry,
      "__terminal-worker",
      kind,
      path,
      settings,
      turn.ticket,
      bin,
      fingerprint(turn, bin, tree?.path ?? null),
    ];
    const result = await launch(
      kind,
      env,
      turn.cwd,
      worker,
      "gettomo-" + turn.ticket.slice(0, 8),
    ).catch((e: unknown) => (e instanceof FriendsError ? e : null));
    // A terminal receipt is not a worker acknowledgement. A transfer can
    // succeed even if its launching CLI exits nonzero.
    const deadline = Math.min(
      turn.created + handoffMs,
      Date.now() + (result && !(result instanceof FriendsError) && result.code === 0 ? 12000 : 750),
    );
    while (Date.now() < deadline) {
      if (s.ticket(turn.ticket)?.state !== "queued") break;
      await Bun.sleep(50);
    }
    s.verify();
    db.transaction(() => {
      const current = s.ticket(turn.ticket);
      if (!current) throw invalidStore();
      if (current.state !== "queued") return;
      // Revoke only an unclaimed handoff under the same lock as worker startup.
      // A delayed terminal cannot race a later explicit retry.
      db.run("DELETE FROM turns WHERE ticket=? AND state='queued'", [turn.ticket]);
      if (first) s.recordUnclaimedStart(current);
    }).immediate();
    if (!s.ticket(turn.ticket)) {
      // The worker refuses a worktree that changed after this process checked it.
      if (tree)
        try {
          verifyWorktree(env, tree);
        } catch (e) {
          throw problem("rejected", e instanceof FriendsError ? e.message : String(e));
        }
      if (result instanceof FriendsError) throw result;
      throw problem(
        "unavailable",
        "No worker started. Check " + kind + " and its local workspace, then retry.",
      );
    }
  }
  return {
    name: kind,
    editing: true,
    close: async () => {
      store?.db.close();
      store = null;
    },
    host: () => read(kind + ":uninitialized:" + scope, (s) => s.host),
    providers: () => use(() => providers(env)),
    unclaimedStarts: (cwd) => use((s) => s.unclaimedStarts(cwd)),
    discover: () =>
      read<LiveSession[]>([], (s) =>
        s.db
          .query<Turn, [string]>(
            `SELECT *, ${s.legacy ? "'read-only'" : "access"} AS access FROM turns WHERE seq IN (SELECT MAX(seq) FROM turns WHERE host=? GROUP BY agent)`,
          )
          .all(s.host)
          .map((raw) => {
            const row = checked(raw)!;
            return {
              agentId: row.agent,
              model: row.model,
              cwd: row.cwd,
              title: row.title,
              status: status(row),
              updatedAt: new Date(row.updated).toISOString(),
              attention: row.state === "failed",
              workspace: row.access === "edit" ? workspace(s.worktree(row.agent)) : undefined,
            };
          }),
      ),
    validateSession: (agent, messages, access) =>
      use((s) => {
        const history = s.db
          .query<Turn, [string, string]>(
            "SELECT * FROM turns WHERE agent=? AND host=? ORDER BY seq DESC",
          )
          .all(agent, s.host);
        const head = history[0];
        const expected = new Set(messages);
        if (!head || expected.size !== messages.length || history.length !== messages.length)
          throw invalidStore();
        for (const row of history) {
          checked(row);
          if (
            !expected.delete(row.message) ||
            row.session !== head.session ||
            row.model !== head.model ||
            row.cwd !== head.cwd ||
            row.access !== head.access
          )
            throw invalidStore();
        }
        if (head.access !== access) throw mismatch(head.access);
        if (head.access === "edit") {
          const tree = s.worktree(agent);
          if (!tree) throw invalidStore();
          verifyWorktree(env, tree);
        }
        return head.message;
      }),
    start: (input) => use((s) => dispatch(s, input)),
    send: (input) => use((s) => dispatch(s, input)),
    inspect: (agent) =>
      use((s) => {
        const row = s.latest(agent);
        return !row || row.state === "queued"
          ? null
          : {
              agentId: agent,
              cwd: row.cwd,
              model: row.model,
              status: status(row),
              access: row.access,
              workspace: row.access === "edit" ? workspace(s.worktree(agent)) : undefined,
            };
      }),
    verifyWorkspace: (agent) =>
      use((s) => {
        const row = s.latest(agent);
        if (!row || row.access !== "edit")
          throw problem("conflict", "This is not an editable session. Nothing was changed.");
        const tree = s.worktree(agent);
        if (!tree) throw invalidStore();
        verifyWorktree(env, tree);
        return workspace(tree)!;
      }),
    workspaceChanges: (tree) => use(() => changedFiles(env, tree)),
    awaitTurn: (agent, timeout, message) =>
      use(async (s): Promise<TurnOutcome> => {
        const deadline = Date.now() + timeout;
        for (;;) {
          s.verify();
          const row = s.latest(agent);
          if (!row || (message !== null && row.message !== message))
            throw problem("uncertain", "Cannot verify this terminal turn. No reply was collected.");
          if (row.state === "completed") return { status: "completed", text: row.result! };
          if (row.state === "failed") return { status: "failed", error: row.result! };
          if (Date.now() >= deadline) return { status: "running" };
          await Bun.sleep(Math.min(150, deadline - Date.now()));
        }
      }),
  };
}
