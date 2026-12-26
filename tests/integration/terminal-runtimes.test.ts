import { beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, initialize, initialized, mcp } from "./mcp-sandbox.ts";
import { changedFiles } from "../../packages/runtimes/src/worktree.ts";

const root = join(import.meta.dir, "../..");
const cli = join(root, "apps/cli/dist/gettomo.js");
beforeAll(() => {
  expect(Bun.spawnSync(["bun", "run", "build"], { cwd: join(root, "apps/cli") }).exitCode).toBe(0);
});

// Run the real handoff worker across process boundaries. Only the terminal
// managers and model CLIs are fixtures. No credentials or sockets are needed.
function setup(runtime: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "friends ' terminal-")));
  const home = join(dir, "home"),
    log = join(dir, "launches"),
    turns = join(dir, "turns");
  const env = {
    PATH: dir + ":" + process.env["PATH"],
    HOME: dir,
    GETTOMO_HOME: home,
    GETTOMO_RUNTIME: runtime,
    GETTOMO_HERDR_SESSION: "test",
    LOG: log,
    TURNS: turns,
  };
  const executable = (name: string, src: string) => {
    const path = join(dir, name);
    writeFileSync(path, "#!" + process.execPath + "\n" + src);
    chmodSync(path, 0o700);
  };
  const prelude = `import {appendFileSync} from "node:fs";const args=process.argv.slice(2);const flag=k=>args[args.indexOf(k)+1];`;
  for (const host of ["orca", "herdr", "rex"])
    executable(
      host,
      prelude +
        `
  const host=${JSON.stringify(host)};
  appendFileSync(process.env.LOG,JSON.stringify([host,...args])+"\\n");
  if(host==="herdr"&&args.includes("workspace")){console.log(JSON.stringify({result:{root_pane:{pane_id:"w3:p7"}}}));process.exit(0)}
  if(host==="herdr" && (!args.includes("w3:p7")||flag("--session")!=="test"))process.exit(8);
  if(host==="orca" && (!flag("--worktree").startsWith("path:")||flag("--environment")!=="local"))process.exit(9);
  if(host==="rex" && !args.includes("--shell=none"))process.exit(7);
  if(process.env.REJECT)process.exit(1);
  if(process.env.MOVE_FROM)(await import("node:fs")).renameSync(process.env.MOVE_FROM,process.env.MOVE_TO);
  if(process.env.WRONG_PROFILE){process.env.HOME="/wrong";process.env.CODEX_HOME="/wrong/.codex"}
  const launch=host==="rex"?args.slice(args.indexOf("--")+1):["/bin/sh","-c",host==="orca"?flag("--command"):args.at(-1)];
  const swap=process.env.REPLACE_DURING_CLAIM;let held;
  if(swap){held=new (await import("bun:sqlite")).Database(launch[5]);held.exec("BEGIN IMMEDIATE")}
  if(!process.env.UNCLAIMED)Bun.spawn(launch,{env:{...process.env},stdout:"ignore",stderr:"ignore",stdin:"ignore"}).unref();
  if(held){const fs=await import("node:fs");await Bun.sleep(800);fs.renameSync(swap,swap+".old");fs.cpSync(swap+".old",swap,{recursive:true});held.exec("COMMIT");held.close()}
  if(process.env.REPEAT)Bun.spawn(launch,{stdout:"ignore",stderr:"ignore",stdin:"ignore"}).unref();
  console.log(JSON.stringify({ok:true,result:{terminal:{handle:"term_example"}},session_id:"session:test"}));
  if(process.env.LOST)process.exit(1);
 `,
    );
  for (const provider of ["codex", "claude"])
    executable(
      provider,
      prelude +
        `
  if(args[0]==="debug"){console.log(JSON.stringify({models:[{slug:"test-model",visibility:"list",display_name:"Test"}]}));process.exit(0)}
  const prompt=await Bun.stdin.text();
  const resume=args.includes("resume")?flag("resume"):args.includes("--resume")?flag("--resume"):null;
  const sid=process.env.FIXED_ID??resume??(args.includes("--session-id")?flag("--session-id"):crypto.randomUUID());
  appendFileSync(process.env.TURNS,JSON.stringify({prompt,resume,sid,home:process.env.HOME,profile:process.env.CODEX_HOME,args,cwd:process.cwd(),gitDir:process.env.GIT_DIR??null})+"\\n");
  const write=/WRITE (\\S+)/.exec(prompt);if(write&&(args.includes("workspace-write")||args.includes("acceptEdits")))(await import("node:fs")).writeFileSync("a.txt",write[0]);
  if(prompt.includes("HOLD"))await Bun.sleep(1600);
  const text=prompt.includes("## Group @engineering")?"Plan\\n"+String.fromCharCode(96).repeat(3)+"friends-assignments\\n"+JSON.stringify({assignments:[{member:"max",instructions:"inspect login"}]})+"\\n"+String.fromCharCode(96).repeat(3):"verified result";
  const id=prompt.includes("DRIFT")?crypto.randomUUID():sid;
  if(${JSON.stringify(provider)}==="claude")console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,session_id:id,result:text}));
  else for(const event of [{type:"thread.started",thread_id:id},{type:"turn.started"},{type:"item.completed",item:{type:"agent_message",text}},{type:"turn.completed"}])console.log(JSON.stringify(event));
  if(process.env.EXTRA_TURN){console.log(JSON.stringify({type:"turn.started"}));console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"unconfirmed"}}))}
 `,
    );
  const run = (args: string[], extra: Record<string, string> = {}, cwd = dir) =>
    Bun.spawnSync([cli, ...args, "--json"], {
      env: { ...env, ...extra },
      cwd,
      timeout: 28000,
    });
  const ok = (args: string[], extra: Record<string, string> = {}, cwd = dir) => {
    const r = run(args, extra, cwd);
    expect(r.exitCode, r.stderr.toString() + r.stdout.toString()).toBe(0);
    return JSON.parse(r.stdout.toString());
  };
  const calls = () =>
    readFileSync(turns, "utf8")
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
  return { ok, run, dir, home, log, calls, env };
}
for (const runtime of ["orca", "herdr", "rex"]) {
  test(runtime + " MCP dispatch stays read-only even when the prompt requests edits", () => {
    const s = setup(runtime);
    s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
    const [, reply] = mcp(
      s.dir,
      { ...s.env, GETTOMO_RUNTIME: "paseo" },
      [
        initialize,
        initialized,
        call("ask", { target: "max", prompt: "--edit WRITE test", requestId: "read-only" }),
      ],
      ["--runtime", runtime],
    );
    expect(JSON.parse(reply.result.content[0].text).task.result).toBe("verified result");
    expect(s.calls()[0].args).toContain("read-only");
    expect(existsSync(join(s.dir, "a.txt"))).toBe(false);
  });
  test(runtime +
    " owns the model session across restart, duplicate worker launches and lost acknowledgements", () => {
    const s = setup(runtime);
    expect(s.ok(["models"]).find((p: any) => p.id === "codex").models[0].id).toBe("test-model");
    s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
    const ask = [
      "ask",
      "max",
      "private-login-redirect $(touch should-not-run)",
      "--request-id",
      "one",
    ];
    const first = s.ok(ask, { REPEAT: "1", LOST: "1" });
    expect(first.task.result).toBe("verified result");
    expect(s.ok(ask).task.id).toBe(first.task.id);
    expect(s.ok(["sessions", "--live"])[0]).toMatchObject({
      agentId: first.task.agentId,
      status: "idle",
    });
    expect(
      s.run(["resume", "1", "other", "--runtime", runtime === "rex" ? "orca" : "rex"]).exitCode,
    ).not.toBe(0);
    if (runtime === "herdr") {
      expect(
        s.run(["resume", "1", "wrong session"], { GETTOMO_HERDR_SESSION: "other" }).exitCode,
      ).toBe(5);
      expect(s.calls()).toHaveLength(1);
    }
    const again = s.ok(["resume", "1", "second"]);
    expect(again.task.agentId).toBe(first.task.agentId);
    expect(s.calls()).toHaveLength(2);
    expect(s.calls()[1].resume).toBe(s.calls()[0].sid);
    expect(readFileSync(s.log, "utf8")).not.toContain("private-login");
    expect(Bun.spawnSync(["test", "!", "-e", join(s.dir, "should-not-run")]).exitCode).toBe(0);
    expect(s.run(["resume", "2", "DRIFT"]).exitCode).not.toBe(0);
    expect(s.calls()).toHaveLength(3);
  }, 55000);
}
test("terminal group dispatch uses separate provider sessions, and a busy worker is never interrupted", () => {
  const s = setup("rex");
  s.ok(["create", "alex", "--model", "claude/sonnet", "--preset", "manager"]);
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  s.ok(["group", "create", "engineering", "--lead", "alex", "--members", "alex,max"]);
  const plan = s.ok(["ask", "@engineering", "inspect"]);
  expect(plan.assignments[0].child.task.result).toBe("verified result");
  expect(s.calls()[0].sid).not.toBe(s.calls()[1].sid);
  s.ok(["resume", "1", "HOLD", "--no-wait"]);
  expect(s.run(["resume", "1", "not now"]).exitCode).not.toBe(0);
  expect(s.ok(["resume", "3"]).task.result).toBe("verified result");
  expect(s.calls()[2].resume).toBe(s.calls()[0].sid);
  expect(s.calls()).toHaveLength(3);
}, 50000);
test("terminal failure before launch is retryable and unreadable state is preserved", () => {
  const s = setup("rex");
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  const args = ["ask", "max", "test", "--request-id", "one"];
  expect(s.run(args, { REJECT: "yes" }).exitCode).not.toBe(0);
  expect(s.ok(args).task.id).toBe(1);
  const path = join(s.home, "rex.db");
  const db = new Database(path);
  db.run("UPDATE turns SET session=?", [crypto.randomUUID()]);
  expect(s.run(["resume", "1", "do not send"]).exitCode).toBe(4);
  expect(s.ok(["tasks"])).toHaveLength(1);
  db.run("UPDATE turns SET state='damaged'");
  db.close();
  expect(s.run(["resume", "1", "do not send"]).exitCode).toBe(4);
  expect(s.calls()).toHaveLength(1);
  const read = new Database(path, { readonly: true });
  expect(read.query("SELECT state FROM turns").get()).toEqual({ state: "damaged" });
  read.close();
  unlinkSync(join(s.dir, "rex"));
}, 40000);

test("orca panel shows an unclaimed handoff in its workspace until the same request succeeds", () => {
  const s = setup("orca");
  const panel = ["panel"];
  const ask = ["ask", "max", "private handoff prompt", "--request-id", "unclaimed"];
  try {
    s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
    const empty = s.ok(panel);
    expect(empty).toEqual({
      targets: [{ name: "max", detail: "codex/test-model" }],
      sessions: [],
      receipt: null,
    });

    // The fixture acknowledges terminal creation without running the worker.
    const failed = s.run(ask, { UNCLAIMED: "1" });
    expect(failed.exitCode).toBe(6);
    expect(failed.stdout.toString()).toContain("No worker started.");
    const task = s.ok(["task", "1"]);
    expect(task.task).toMatchObject({ id: 1, status: "failed" });
    expect(task.receipt).toMatchObject({ status: "failed", attempts: 1 });
    expect(s.ok(["briefing"]).failed).toMatchObject([{ id: 1, status: "failed" }]);
    expect(s.ok(["inbox", "--all"])).toEqual([]);
    expect(s.run(["panel", "--thread", "1"]).exitCode).toBe(5);

    const launches = readFileSync(s.log, "utf8");
    const snapshot = s.ok(panel);
    expect(snapshot).toEqual({
      ...empty,
      dispatchFailures: [{ taskId: 1, status: "failed", action: "Inspect: gettomo task 1" }],
    });
    expect(JSON.stringify(snapshot)).not.toContain(ask[2]!);
    expect(JSON.stringify(snapshot)).not.toContain(s.dir);
    const otherWorkspace = join(s.dir, "other-workspace");
    mkdirSync(otherWorkspace);
    expect(s.ok(panel, {}, otherWorkspace)).toEqual(empty);
    expect(s.ok(panel, { ORCA_USER_DATA_PATH: otherWorkspace })).toEqual(empty);
    expect(readFileSync(s.log, "utf8")).toBe(launches);

    expect(s.ok(ask).task).toMatchObject({ id: 1, status: "completed" });
    expect(s.ok(["task", "1"]).receipt).toMatchObject({ status: "delivered", attempts: 2 });
    expect(s.ok(panel)).not.toHaveProperty("dispatchFailures");
    expect(s.calls()).toHaveLength(1);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}, 45000);

test("detached coordinator keeps an explicit runtime override without sending prompts", async () => {
  const s = setup("orca");
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  s.ok(["ask", "max", "hello", "--runtime", "rex"]);
  writeFileSync(join(s.home, "orca.db"), "damaged", { mode: 0o600 });
  try {
    s.ok(["daemon", "start", "--runtime", "rex", "--interval", "1"]);
    let status = s.ok(["daemon", "status"]);
    for (let i = 0; i < 40 && !status.lastScan; i++) {
      await Bun.sleep(150);
      status = s.ok(["daemon", "status"]);
    }
    expect(typeof status.lastScan).toBe("number");
    expect(status).toMatchObject({ running: true, problem: null });
    expect(s.calls()).toHaveLength(1);
  } finally {
    s.run(["daemon", "stop"]);
  }
}, 25000);

const ready = () => {
  const s = setup("rex");
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  return s;
};
test("restore of a stale terminal database cannot redirect a later follow-up", () => {
  const s = ready();
  s.ok(["ask", "max", "start"]);
  s.ok(["resume", "1", "second"]);
  const db = new Database(join(s.home, "rex.db"));
  db.run("DELETE FROM turns WHERE seq=2");
  db.close();
  expect(s.run(["resume", "2", "never send"]).exitCode).toBe(4);
  expect(s.ok(["tasks"])).toHaveLength(2);
  expect(s.calls()).toHaveLength(2);
});
test("worker pins the caller's provider profile across terminal startup", () => {
  const s = ready();
  const profile = join(s.dir, "my config");
  s.ok(["ask", "max", "start"], { WRONG_PROFILE: "1", CODEX_HOME: profile });
  expect(s.calls()[0]).toMatchObject({ home: s.dir, profile });
});
test("a second agent cannot claim the same provider session", () => {
  const s = ready();
  const extra = { FIXED_ID: crypto.randomUUID() };
  s.ok(["ask", "max", "one"], extra);
  expect(s.run(["ask", "max", "two"], extra).exitCode).not.toBe(0);
  expect(s.ok(["task", "2"]).task.status).toBe("failed");
  expect(s.run(["resume", "2", "no"]).exitCode).not.toBe(0);
  expect(s.calls()).toHaveLength(2);
});
test("an existing truncated store stays empty and blocked", () => {
  const s = ready();
  const file = join(s.home, "rex.db");
  writeFileSync(file, "");
  expect(s.run(["models"]).exitCode).toBe(4);
  expect(readFileSync(file)).toHaveLength(0);
});
test("a partial second provider turn cannot replace a completed answer", () => {
  const s = ready();
  expect(s.run(["ask", "max", "first"], { EXTRA_TURN: "yes" }).exitCode).not.toBe(0);
  expect(s.ok(["task", "1"]).task.result).toBeNull();
});
test("a rejected model before launch allows a corrected explicit retry", () => {
  const s = ready();
  const file = join(s.home, "friends/max/friend.yaml");
  const profile = readFileSync(file, "utf8");
  writeFileSync(file, profile.replace("codex/test-model", "other/test-model"));
  const ask = ["ask", "max", "one", "--request-id", "fix"];
  expect(s.run(ask).exitCode).not.toBe(0);
  expect(s.ok(["task", "1"]).receipt.status).toBe("failed");
  writeFileSync(file, profile);
  expect(s.ok(ask).task.id).toBe(1);
  expect(s.calls()).toHaveLength(1);
});

test("a late successful retry advances the session even when its task number is lower", () => {
  const s = ready();
  const { task } = s.ok(["ask", "max", "one"]);
  const args = ["resume", "1", "retry A", "--request-id", "retry-a"];
  expect(s.run(args, { REJECT: "yes" }).exitCode).not.toBe(0);
  expect(s.ok(["resume", "1", "turn B"]).task.id).toBe(3);
  expect(s.ok(args).task.id).toBe(2);
  {
    using ledger = new Database(join(s.home, "friends.db"));
    const watch = [task.host, task.agentId, 1, 1, "rex", task.updatedAt] as const;
    const digest = createHash("sha256").update(JSON.stringify(watch)).digest("hex");
    ledger.run("INSERT INTO session_watches VALUES (?, ?, ?, ?, ?, ?, ?)", [...watch, digest]);
  }
  expect(s.ok(["activity"]).groups.recentlyFinished).toMatchObject([
    { taskId: 2, originTaskId: 1 },
  ]);
  expect(s.ok(["sessions", "--live"])[0]?.taskId).toBe(2);

  const path = join(s.home, "rex.db");
  const snapshot = readFileSync(path);
  const db = new Database(path);
  db.run("DELETE FROM turns WHERE seq=(SELECT MAX(seq) FROM turns)");
  db.close();
  expect(s.run(["resume", "2", "stale"]).exitCode).toBe(4);
  expect(s.calls()).toHaveLength(3);
  writeFileSync(path, snapshot);
  expect(s.ok(["resume", "2", "current"]).task.id).toBe(4);
  expect(s.calls()).toHaveLength(4);
}, 20000);

// Editable sessions: a real Git repository, real worktrees and the real
// worker. Only terminal managers and model CLIs are fixtures.
const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
  });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  return r.stdout.toString().trim();
};
function project(runtime: string, model = "codex/test-model") {
  const s = setup(runtime);
  const repo = join(s.dir, "project");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "committed\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-qm", "base");
  // Local work that must stay put.
  writeFileSync(join(repo, "a.txt"), "uncommitted\n");
  writeFileSync(join(repo, "local.txt"), "untracked\n");
  s.ok(["create", "max", "--model", model, "--preset", "engineer"]);
  const ok = (args: string[], extra: Record<string, string> = {}) => s.ok(args, extra, repo);
  const run = (args: string[], extra: Record<string, string> = {}) => s.run(args, extra, repo);
  const untouched = () => {
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("uncommitted\n");
    expect(readFileSync(join(repo, "local.txt"), "utf8")).toBe("untracked\n");
    expect(git(repo, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(git(repo, "status", "--porcelain")).toBe("M a.txt\n?? local.txt");
  };
  return { ...s, raw: s.run, repo, ok, run, untouched, head: git(repo, "rev-parse", "HEAD") };
}

for (const runtime of ["orca", "herdr", "rex"])
  for (const model of ["codex/test-model", "claude/sonnet"])
    test(`${runtime} ${model} edits only in its own worktree and keeps its access`, () => {
      const p = project(runtime, model);
      const first = p.ok(["ask", "max", "WRITE first", "--edit"]);
      const tree = first.workspace;
      expect(tree).toMatchObject({ base: p.head, source: p.repo });
      expect(tree.path).toBe(join(p.home, "worktrees", first.task.agentId));
      expect(p.calls()[0].cwd).toBe(tree.path);
      expect(p.calls()[0].args).toContain(
        model.startsWith("codex") ? "workspace-write" : "acceptEdits",
      );
      expect(p.calls()[0].args.join(" ")).not.toContain("danger");
      expect(readFileSync(join(tree.path, "a.txt"), "utf8")).toBe("WRITE first");
      expect(existsSync(join(tree.path, "local.txt"))).toBe(false);
      p.untouched();
      // Continue the same provider session in the same worktree, after a restart.
      const second = p.ok(["resume", "1", "WRITE second", "--edit"]);
      expect(second.workspace).toEqual(tree);
      expect(p.calls()[1]).toMatchObject({ resume: p.calls()[0].sid, cwd: tree.path });
      expect(p.ok(["sessions", "--live"])[0].workspace).toEqual(tree);
      // A follow-up without the flag, as chat or the daemon would send, is refused unsent.
      expect(p.run(["resume", "2", "WRITE chat"]).exitCode).toBe(5);
      // Read-only stays the default, even when the prompt asks for edits.
      const plain = p.ok(["ask", "max", "WRITE please use --edit"]);
      expect(plain.workspace).toBeUndefined();
      expect(p.calls()[2].cwd).toBe(p.repo);
      expect(p.calls()[2].args).toContain(model.startsWith("codex") ? "read-only" : "dontAsk");
      expect(p.run(["resume", String(plain.task.id), "WRITE now", "--edit"]).exitCode).toBe(5);
      expect(p.calls()).toHaveLength(3);
      p.untouched();
      expect(readFileSync(join(tree.path, "a.txt"), "utf8")).toBe("WRITE second");
    }, 40000);

test("Inbox change review reads eligible tracked and new files without staging them", () => {
  const p = project("rex");
  const { workspace } = p.ok(["ask", "max", "WRITE first", "--edit"]);
  writeFileSync(join(workspace.path, "new.txt"), "new");
  writeFileSync(join(workspace.path, ".env"), "private");
  writeFileSync(join(workspace.path, "MEMORY.md"), "private");
  const before = git(workspace.path, "status", "--porcelain");
  expect(changedFiles(p.env, workspace)).toEqual(["a.txt", "new.txt"]);
  expect(git(workspace.path, "status", "--porcelain")).toBe(before);
  expect(p.calls()).toHaveLength(1);
  p.untouched();
});

test("concurrent editable sessions get separate worktrees and duplicates add none", () => {
  const p = project("rex");
  // One session is still running while the next one starts on the same checkout.
  const one = p.ok(["ask", "max", "WRITE one HOLD", "--edit", "--request-id", "one", "--no-wait"]);
  expect(one.task.status).toBe("running");
  const two = p.ok(["ask", "max", "WRITE two", "--edit", "--request-id", "two"]);
  expect(p.ok(["resume", "1"]).task.result).toBe("verified result");
  const reports = [one, two];
  const [a, b] = reports.map((r) => r.workspace.path);
  expect(a).not.toBe(b);
  expect(new Set([a, b].map((x) => readFileSync(join(x, "a.txt"), "utf8")))).toEqual(
    new Set(["WRITE one", "WRITE two"]),
  );
  expect(
    p.ok(["ask", "max", "WRITE one HOLD", "--edit", "--request-id", "one"]).workspace.path,
  ).toBe(reports[0].workspace.path);
  expect(readdirSync(join(p.home, "worktrees"))).toHaveLength(2);
  expect(p.calls()).toHaveLength(2);
  p.untouched();
}, 30000);

test("a missing, replaced or borrowed worktree blocks the session and keeps its record", () => {
  const p = project("rex");
  const tree = p.ok(["ask", "max", "WRITE first", "--edit"]).workspace.path;
  const other = p.ok(["ask", "max", "WRITE other", "--edit"]).workspace.path;
  const db = join(p.home, "rex.db");
  const record = () => {
    const read = new Database(db, { readonly: true });
    const rows = read.query("SELECT * FROM worktrees ORDER BY created").all();
    read.close();
    return rows;
  };
  const saved = record();
  const aside = join(p.dir, "aside");
  renameSync(tree, aside);
  expect(p.run(["resume", "1", "WRITE missing", "--edit"]).exitCode).toBe(4);
  renameSync(aside, tree);
  // Restored in place, the same directory is accepted again.
  p.ok(["resume", "1", "WRITE back", "--edit"]);
  const dotgit = readFileSync(join(tree, ".git"));
  copyFileSync(join(other, ".git"), join(tree, ".git"));
  expect(p.run(["resume", "3", "WRITE borrowed", "--edit"]).exitCode).toBe(4);
  unlinkSync(join(tree, ".git"));
  symlinkSync(join(other, ".git"), join(tree, ".git"));
  expect(p.run(["resume", "3", "WRITE linked", "--edit"]).exitCode).toBe(4);
  unlinkSync(join(tree, ".git"));
  writeFileSync(join(tree, ".git"), dotgit);
  git(p.repo, "worktree", "remove", "--force", other);
  git(p.repo, "worktree", "add", "-q", "--detach", other, p.head);
  expect(p.run(["resume", "2", "WRITE replaced", "--edit"]).exitCode).toBe(4);
  expect(record()).toEqual(saved);
  const damaged = new Database(db);
  damaged.run("UPDATE worktrees SET base=? WHERE path=?", ["0".repeat(40), tree]);
  damaged.close();
  expect(p.run(["resume", "3", "WRITE damaged", "--edit"]).exitCode).toBe(4);
  expect(p.calls().map((c) => c.prompt.split("\n").at(-1))).toEqual([
    "WRITE first",
    "WRITE other",
    "WRITE back",
  ]);
  expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("WRITE back");
  p.untouched();
}, 40000);

test("editing is refused unsent outside a checkout, for groups and on Paseo", () => {
  const p = project("rex");
  const plain = join(p.dir, "plain");
  mkdirSync(plain);
  expect(p.raw(["ask", "max", "WRITE x", "--edit"], {}, plain).exitCode).toBe(1);
  p.ok(["group", "create", "eng", "--lead", "max", "--members", "max"]);
  expect(p.run(["ask", "@eng", "WRITE x", "--edit"]).exitCode).toBe(2);
  expect(p.run(["ask", "max", "WRITE x", "--edit", "--reuse"]).exitCode).toBe(2);
  expect(p.run(["route", "max", "WRITE x", "--send", "--edit"]).exitCode).toBe(2);
  const paseo = ["--runtime", "paseo", "--paseo-url", "ws://127.0.0.1:9/ws"];
  expect(p.run(["ask", "max", "WRITE x", "--edit", ...paseo]).exitCode).toBe(6);
  const nested = { GETTOMO_HOME: join(p.repo, ".friends") };
  p.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"], nested);
  expect(p.run(["ask", "max", "WRITE x", "--edit"], nested).exitCode).toBe(1);
  expect(existsSync(join(p.repo, ".friends", "worktrees"))).toBe(false);
  // A name that only starts with two dots is still inside the checkout.
  const dotted = { GETTOMO_HOME: join(p.repo, "..friends") };
  p.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"], dotted);
  expect(p.run(["ask", "max", "WRITE x", "--edit"], dotted).exitCode).toBe(1);
  expect(existsSync(join(p.repo, "..friends", "worktrees"))).toBe(false);
  expect(existsSync(join(p.dir, "turns"))).toBe(false);
}, 30000);

test("an upgraded version 1 store keeps its sessions read-only", () => {
  const p = project("rex");
  p.ok(["ask", "max", "WRITE old"]);
  const path = join(p.home, "rex.db");
  const db = new Database(path);
  db.exec("DROP TABLE worktrees;ALTER TABLE turns DROP COLUMN access;PRAGMA user_version=1;");
  db.close();
  expect(p.run(["resume", "1", "WRITE now", "--edit"]).exitCode).toBe(5);
  const next = p.ok(["resume", "1", "WRITE later"]);
  expect(next.workspace).toBeUndefined();
  expect(p.calls()[1]).toMatchObject({ resume: p.calls()[0].sid, cwd: p.repo });
  expect(p.calls()).toHaveLength(2);
  p.untouched();
}, 20000);

test("simultaneous first editable asks in a fresh home both start, in separate worktrees", async () => {
  for (let round = 0; round < 4; round++) {
    const p = project("rex");
    // Both CLIs create the task database at the same moment.
    expect(existsSync(join(p.home, "friends.db"))).toBe(false);
    const runs = ["one", "two"].map((id) =>
      Bun.spawn([cli, "ask", "max", "WRITE " + id, "--edit", "--request-id", id, "--json"], {
        env: p.env,
        cwd: p.repo,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const reports = await Promise.all(
      runs.map(async (r) => {
        const [out, err, code] = await Promise.all([
          new Response(r.stdout).text(),
          new Response(r.stderr).text(),
          r.exited,
        ]);
        expect(code, err).toBe(0);
        return JSON.parse(out);
      }),
    );
    const paths = reports.map((r) => r.workspace.path);
    expect(new Set(paths).size).toBe(2);
    expect(paths.map((x) => readFileSync(join(x, "a.txt"), "utf8")).toSorted()).toEqual([
      "WRITE one",
      "WRITE two",
    ]);
    expect(p.calls()).toHaveLength(2);
    p.untouched();
  }
}, 60000);

test("a repeated request keeps its session's access", () => {
  const p = project("rex");
  p.ok(["ask", "max", "WRITE one", "--edit", "--request-id", "one"]);
  expect(p.run(["ask", "max", "WRITE one", "--request-id", "one"]).exitCode).toBe(5);
  const again = ["resume", "1", "WRITE two", "--request-id", "two"];
  p.ok([...again, "--edit"]);
  expect(p.run(again).exitCode).toBe(5);
  expect(p.ok([...again, "--edit"]).task.id).toBe(2);
  expect(p.run(["ask", "max", "WRITE one", "--request-id", "one", "--reuse"]).exitCode).toBe(5);
  p.ok(["ask", "max", "WRITE plain", "--request-id", "plain"]);
  expect(p.run(["ask", "max", "WRITE plain", "--request-id", "plain", "--edit"]).exitCode).toBe(5);
  expect(p.calls()).toHaveLength(3);
}, 30000);

test("an editable request refused before launch stays retryable from its own checkout", () => {
  const p = project("rex");
  const ask = ["ask", "max", "WRITE one", "--edit", "--request-id", "one"];
  expect(p.run(ask, { REJECT: "1" }).exitCode).not.toBe(0);
  const other = join(p.dir, "other");
  mkdirSync(other);
  git(other, "init", "-q");
  git(other, "commit", "-q", "--allow-empty", "-m", "other");
  expect(p.raw(ask, {}, other).exitCode).toBe(1);
  expect(p.ok(["task", "1"]).task.status).toBe("failed");
  const done = p.ok(ask);
  expect(done.task.id).toBe(1);
  expect(readdirSync(join(p.home, "worktrees"))).toEqual([done.task.agentId]);
  expect(p.calls()).toHaveLength(1);
  p.untouched();
}, 30000);

test("a worktree moved during handoff runs nothing and the session recovers when restored", () => {
  const p = project("rex");
  const tree = p.ok(["ask", "max", "WRITE first", "--edit"]).workspace.path;
  const aside = join(p.dir, "aside");
  const moved = p.run(["resume", "1", "WRITE moved", "--edit"], {
    MOVE_FROM: tree,
    MOVE_TO: aside,
  });
  expect(moved.exitCode).toBe(1);
  expect(moved.stderr.toString()).toContain("missing or changed");
  expect(p.ok(["task", "2"]).task.status).toBe("failed");
  renameSync(aside, tree);
  expect(p.ok(["resume", "1", "WRITE back", "--edit"]).workspace.path).toBe(tree);
  expect(p.calls()).toHaveLength(2);
  expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("WRITE back");
}, 40000);

test("worktrees Git links with relative paths are verified", () => {
  const p = project("rex");
  const relative = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "worktree.useRelativePaths",
    GIT_CONFIG_VALUE_0: "true",
  };
  const tree = p.ok(["ask", "max", "WRITE first", "--edit"], relative).workspace.path;
  expect(readFileSync(join(tree, ".git"), "utf8")).not.toContain(p.repo);
  p.ok(["resume", "1", "WRITE again", "--edit"], relative);
  expect(p.calls()).toHaveLength(2);
}, 30000);

test("a worktree replaced while the worker waits for its claim is refused", () => {
  const p = project("rex");
  const tree = p.ok(["ask", "max", "WRITE first", "--edit"]).workspace.path;
  // The terminal holds the store lock, then swaps the directory for a copy.
  const swapped = p.run(["resume", "1", "WRITE swapped", "--edit"], { REPLACE_DURING_CLAIM: tree });
  expect(swapped.exitCode).toBe(1);
  expect(swapped.stderr.toString()).toContain("missing or changed");
  expect(p.calls()).toHaveLength(1);
  expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("WRITE first");
  rmSync(tree, { recursive: true });
  renameSync(tree + ".old", tree);
  p.ok(["resume", "1", "WRITE back", "--edit"]);
  expect(p.calls()).toHaveLength(2);
}, 40000);

test("an unusable worktrees directory refuses the first ask and allows a retry", () => {
  const p = project("rex");
  const blocker = join(p.home, "worktrees");
  writeFileSync(blocker, "");
  const ask = ["ask", "max", "WRITE one", "--edit", "--request-id", "one"];
  expect(p.run(ask).exitCode).toBe(1);
  expect(p.ok(["task", "1"]).task.status).toBe("failed");
  unlinkSync(blocker);
  expect(p.ok(ask).task.id).toBe(1);
  expect(p.calls()).toHaveLength(1);
}, 30000);

// Delivery: a real Git repository, real worktrees and a local bare repository standing in
// for github.com. A git shim maps only the ls-remote, fetch and push transports of
// https://github.com/acme/app.git to the bare repository; every other Git command, including
// URL resolution, is real. gh is a fixture that records pull requests in a file. Nothing
// leaves the machine.
const writeScript = (path: string, src: string) => {
  writeFileSync(path, "#!" + process.execPath + "\n" + src);
  chmodSync(path, 0o700);
};
function forge() {
  const p = project("rex");
  writeFileSync(join(p.repo, ".gitignore"), "*.log\n");
  writeFileSync(join(p.repo, "MEMORY.md"), "tracked original\n");
  git(p.repo, "add", ".gitignore", "MEMORY.md");
  git(p.repo, "commit", "-qm", "ignore logs");
  const bare = join(p.dir, "remote.git");
  git(p.dir, "init", "-q", "--bare", "-b", "main", bare);
  git(p.repo, "push", "-q", bare, "HEAD:refs/heads/main");
  git(p.repo, "remote", "add", "origin", "https://github.com/acme/app.git");
  writeFileSync(join(p.dir, ".gitconfig"), "[user]\n\tname = Owner\n\temail = owner@example.com\n");
  const shim = join(p.dir, "shim");
  mkdirSync(shim);
  const real = Bun.which("git")!;
  writeScript(
    join(shim, "git"),
    `const args=process.argv.slice(2);let i=0;while(i<args.length&&args[i].startsWith("-"))i+=args[i]==="-c"||args[i]==="-C"?2:1;
const lost=process.env.TEST_LOST_PUSH;
if(lost && args[i]==="ls-remote" && (await Bun.file(lost).exists()))process.exit(1);
const map=["ls-remote","fetch","push"].includes(args[i])?["-c","url."+${JSON.stringify(bare)}+".insteadOf=https://github.com/acme/app.git"]:[];
const r=Bun.spawnSync([${JSON.stringify(real)},...map,...args],{stdio:["inherit","inherit","inherit"]});if(lost && args[i]==="push" && r.exitCode===0){await Bun.write(lost,"accepted");process.exit(1)}
process.exit(r.exitCode??1);`,
  );
  const db = join(p.dir, "prs.json");
  writeScript(
    join(shim, "gh"),
    `import {readFileSync,writeFileSync,existsSync,appendFileSync} from "node:fs";
const args=process.argv.slice(2);const flag=k=>args[args.indexOf(k)+1];
const db=${JSON.stringify(db)};const prs=existsSync(db)?JSON.parse(readFileSync(db,"utf8")):[];
appendFileSync(db+".log",JSON.stringify(args)+"\\n");
if(args[0]==="--version"){console.log("gh fixture");process.exit(0)}
if(flag("--repo")!=="github.com/acme/app")process.exit(9);
if(args[1]==="list"){if(process.env.GH_MALFORMED){console.log(process.env.GH_MALFORMED);process.exit(0)}
console.log(JSON.stringify(prs.filter(p=>p.head===flag("--head")&&(!args.includes("--base")||p.base===flag("--base"))).map(({number,url,state,headRefOid,base})=>({number,url,state,headRefOid,baseRefName:base}))));process.exit(0)}
if(args[1]==="create"){if(process.env.GH_FAIL_CREATE){console.error("HTTP 502");process.exit(1)}
const head=flag("--head");const sha=Bun.spawnSync([${JSON.stringify(real)},"--git-dir="+${JSON.stringify(bare)},"rev-parse","--verify","refs/heads/"+head]).stdout.toString().trim();
if(!sha)process.exit(3);
const n=prs.length+1;prs.push({number:n,url:"https://github.com/acme/app/pull/"+n,state:"OPEN",headRefOid:sha,head,base:flag("--base"),title:flag("--title"),body:readFileSync(flag("--body-file"),"utf8")});
writeFileSync(db,JSON.stringify(prs));console.log(prs.at(-1).url);process.exit(process.env.GH_LOSE_CREATE?1:0)}
process.exit(2)`,
  );
  const env = { PATH: shim + ":" + p.env.PATH };
  const prs = (): any[] => (existsSync(db) ? JSON.parse(readFileSync(db, "utf8")) : []);
  const branches = () =>
    git(bare, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads")
      .split("\n")
      .filter(Boolean);
  return {
    ...p,
    bare,
    env: { ...p.env, ...env },
    db,
    prs,
    branches,
    ok: (args: string[], extra: Record<string, string> = {}) => p.ok(args, { ...env, ...extra }),
    run: (args: string[], extra: Record<string, string> = {}) => p.run(args, { ...env, ...extra }),
  };
}

test("MCP previews local delivery without exposing paths, granting edit access or publishing", () => {
  const f = forge();
  const nested = join(f.repo, "nested");
  mkdirSync(nested);
  const started = f.raw(["ask", "max", "WRITE private-prompt-text", "--edit"], {}, nested);
  expect(started.exitCode).toBe(0);
  const original = JSON.parse(started.stdout.toString());
  const marker = join(f.dir, "must-not-run");
  const preview = call("previewDelivery", {
    taskId: original.task.id,
    checks: [`touch "${marker}"`],
  });
  const [, result, follow, publish] = mcp(
    nested,
    f.env,
    [
      initialize,
      initialized,
      preview,
      call("resume", { taskId: original.task.id, prompt: "WRITE followup", requestId: "edit" }),
      call("publishDelivery", { taskId: original.task.id }),
    ],
    ["--runtime", "rex"],
  );
  expect(result.result.isError).not.toBe(true);
  const text = result.result.content[0].text;
  expect(JSON.parse(text)).toMatchObject({ repo: "acme/app", base: "main", files: 1, taskId: 1 });
  expect(text).not.toContain(f.dir);
  expect(text).not.toMatch(/approval|private-prompt-text|a\.txt/);
  expect(follow.result.isError).toBe(true);
  expect(publish.error.code).toBe(-32602);
  expect(mcp(f.repo, f.env, [initialize, initialized, preview])[1].result.isError).toBe(true);
  expect(f.calls()).toHaveLength(1);
  expect(existsSync(marker)).toBe(false);
  expect(f.prs()).toEqual([]);
  expect(f.branches()).toHaveLength(1);
  f.untouched();
});

test("deliver previews exactly, publishes once after checks and never changes local work", () => {
  const f = forge();
  const first = f.ok(["ask", "max", "WRITE private-prompt-text", "--edit"]);
  const tree = first.workspace.path;
  for (const [file, text] of [
    ["new.txt", "new\n"],
    ["docs/guide.md", "guide\n"],
    [".env", "TOKEN=hunter2\n"],
    ["key.pem", "-----BEGIN PRIVATE KEY-----\n"],
    ["MEMORY.md", "private memory\n"],
    [".agent-friends/groups/team.yaml", "private fixture"],
    [".agent-friends/coordinator.lock", "private lock"],
    [".gettomo/groups/team.yaml", "private group"],
    ["build.log", "noise\n"],
  ] as const) {
    mkdirSync(join(tree, file, ".."), { recursive: true });
    writeFileSync(join(tree, file), text);
  }
  const treeStatus = git(tree, "status", "--porcelain", "--ignored");
  // A stale remote-tracking ref stays stale: preview fetches objects only.
  git(f.repo, "update-ref", "refs/remotes/origin/main", "HEAD~1");
  const stale = git(f.repo, "rev-parse", "refs/remotes/origin/main");
  const check = ["--check", "test -f new.txt && ! ls -a | grep -q pem"];
  const preview = f.ok(["deliver", "preview", "1", ...check]);
  expect(git(f.repo, "rev-parse", "refs/remotes/origin/main")).toBe(stale);
  expect(existsSync(join(f.repo, ".git", "FETCH_HEAD"))).toBe(false);
  expect(preview).toMatchObject({
    repo: "acme/app",
    remote: "origin",
    base: "main",
    from: first.workspace.base,
    branch: "gettomo/task-1",
    title: "Deliver gettomo task #1",
    remoteBranch: null,
    pullRequests: [],
  });
  expect(preview.baseHead).toBe(git(f.bare, "rev-parse", "main"));
  expect(preview.files).toEqual([
    { status: "M", path: "a.txt" },
    { status: "A", path: "docs/guide.md" },
    { status: "A", path: "new.txt" },
  ]);
  expect(preview.excluded.map((e: any) => e.path).toSorted()).toEqual([
    ".agent-friends/coordinator.lock",
    ".agent-friends/groups/team.yaml",
    ".env",
    ".gettomo/groups/team.yaml",
    "MEMORY.md",
    "key.pem",
  ]);
  expect(preview.ignored).toEqual(["build.log"]);
  // Preview writes nothing anywhere.
  expect(f.branches()).toEqual([`main ${preview.baseHead}`]);
  expect(git(tree, "status", "--porcelain", "--ignored")).toBe(treeStatus);
  f.untouched();
  const text = f.run(["deliver", "preview", "1", ...check]).stdout.toString();
  expect(text).toContain(preview.approval);

  // Refused without checks, approval, or with a changed approval.
  expect(f.run(["deliver", "preview", "1"]).exitCode).toBe(2);
  expect(f.run(["deliver", "publish", "1", ...check]).exitCode).toBe(2);
  expect(
    f.run(["deliver", "publish", "1", ...check, "--approve", "0000000000000000"]).exitCode,
  ).toBe(5);
  expect(
    f.run(["deliver", "publish", "1", ...check, "--title", "x", "--approve", preview.approval])
      .exitCode,
  ).toBe(5);
  // A failing check publishes nothing.
  const failing = f.ok(["deliver", "preview", "1", "--check", "false"]);
  const failed = f.run([
    "deliver",
    "publish",
    "1",
    "--check",
    "false",
    "--approve",
    failing.approval,
  ]);
  expect(failed.exitCode).toBe(1);
  expect(f.branches()).toHaveLength(1);
  expect(f.prs()).toEqual([]);

  // gh fails after the push: the repeat reconciles the branch, runs the checks again and
  // opens exactly one pull request.
  const publish = ["deliver", "publish", "1", ...check, "--approve", preview.approval];
  expect(f.run(publish, { GH_FAIL_CREATE: "1" }).exitCode).toBe(1);
  expect(f.branches()).toHaveLength(2);
  const done = f.ok(publish, { GH_LOSE_CREATE: "1" });
  expect(done).toMatchObject({ push: "existing", pr: { number: 1, action: "existing" } });
  expect(done.checks.map((c: any) => c.exitCode)).toEqual([0]);
  const again = f.ok(publish);
  expect(again).toMatchObject({
    commit: done.commit,
    push: "existing",
    pr: { number: 1, action: "existing" },
  });
  expect(f.prs()).toHaveLength(1);
  expect(f.branches()).toContain(`gettomo/task-1 ${done.commit}`);
  expect(git(f.bare, "log", "-1", "--format=%P", done.commit)).toBe(first.workspace.base);
  expect(git(f.bare, "ls-tree", "-r", "--name-only", done.commit).split("\n").toSorted()).toEqual([
    ".gitignore",
    "MEMORY.md",
    "a.txt",
    "docs/guide.md",
    "new.txt",
  ]);
  expect(git(f.bare, "show", done.commit + ":MEMORY.md")).toBe("tracked original");
  // Checks are bound by digest; their text, which may name local paths, is never published.
  const message = git(f.bare, "log", "-1", "--format=%B", done.commit);
  expect(message).toContain("GetTomo-Checks: 1 sha256:");
  expect(message).not.toContain("pem");
  // The pull request carries neither the private prompt nor excluded paths.
  const pr = f.prs()[0];
  expect(pr.title).toBe("Deliver gettomo task #1");
  for (const secret of ["private-prompt-text", ".env", "key.pem", "MEMORY.md", "hunter2", "pem"])
    expect(pr.title + pr.body).not.toContain(secret);
  // A new check list is a new commit: refused before it could be claimed as passed.
  const other = f.ok(["deliver", "preview", "1", ...check, "--check", "false"]);
  const changed = f.run([
    "deliver",
    "publish",
    "1",
    ...check,
    "--check",
    "false",
    "--approve",
    other.approval,
  ]);
  expect(changed.exitCode).toBe(5);
  expect(changed.stdout.toString() + changed.stderr.toString()).not.toContain("passed");
  expect(f.prs()).toHaveLength(1);
  // Never merged, local work intact, no check worktrees left behind.
  expect(git(f.bare, "rev-parse", "main")).toBe(preview.baseHead);
  expect(git(tree, "status", "--porcelain", "--ignored")).toBe(treeStatus);
  expect(git(f.repo, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
  f.untouched();
}, 90000);

test("deliver refuses moved bases, closed pull requests, unreadable gh data and redirected remotes", () => {
  const f = forge();
  const first = f.ok(["ask", "max", "WRITE change", "--edit"]);
  const check = ["--check", "true"];
  const preview = f.ok(["deliver", "preview", "1", ...check]);
  const publish = ["deliver", "publish", "1", ...check, "--approve", preview.approval];
  for (const url of ["", "https://github.com/other/app/pull/1"]) {
    const malformed = [
      { number: 1, url, state: "OPEN", headRefOid: "a".repeat(40), baseRefName: "main" },
    ];
    expect(f.run(publish, { GH_MALFORMED: JSON.stringify(malformed) }).exitCode).toBe(4);
  }
  // Unreadable gh data blocks before any push.
  for (const bad of ["not json", '[{"number":1}]', '{"a":1}'])
    expect(f.run(publish, { GH_MALFORMED: bad }).exitCode).toBe(4);
  expect(f.branches()).toHaveLength(1);
  // A closed pull request for the branch, whose branch was deleted, is reconciled before any push.
  writeFileSync(
    f.db,
    JSON.stringify([
      {
        number: 7,
        url: "https://github.com/acme/app/pull/7",
        state: "CLOSED",
        headRefOid: "a".repeat(40),
        head: "gettomo/task-1",
        base: "earlier-base",
      },
    ]),
  );
  expect(f.run(publish).exitCode).toBe(5);
  expect(f.branches()).toHaveLength(1);
  writeFileSync(f.db, "[]");
  // Redirected or unsupported destinations.
  for (const [key, value] of [
    ["remote.origin.pushurl", "https://github.com/evil/app.git"],
    ["url.https://github.com/evil/.insteadOf", "https://github.com/acme/"],
    ["url.https://example.com/acme/app.git.pushInsteadOf", "https://github.com/acme/app.git"],
  ] as const) {
    git(f.repo, "config", key, value);
    const refused = f.run(publish);
    expect(refused.exitCode, key).toBe(1);
    expect(refused.stderr.toString()).toContain("delivery destination");
    expect(refused.stderr.toString()).not.toContain("evil");
    git(f.repo, "config", "--unset", key);
  }
  git(f.repo, "config", "--add", "remote.origin.url", "https://github.com/acme/app.git");
  expect(f.run(publish).exitCode).toBe(1);
  git(f.repo, "config", "--unset-all", "remote.origin.url");
  git(f.repo, "config", "remote.origin.url", "https://github.com/acme/app.git");
  git(f.repo, "remote", "add", "lab", "https://gitlab.example/acme/app.git");
  expect(f.run(["deliver", "preview", "1", ...check, "--remote", "lab"]).exitCode).toBe(1);
  expect(f.run(["deliver", "preview", "1", ...check, "--branch", "main"]).exitCode).toBe(2);
  // The base moved after approval.
  const moved = join(f.dir, "moved");
  git(f.dir, "clone", "-q", f.bare, moved);
  writeFileSync(join(moved, "b.txt"), "b\n");
  git(moved, "add", "b.txt");
  git(moved, "commit", "-qm", "move");
  git(moved, "push", "-q", "origin", "main");
  expect(f.run(publish).exitCode).toBe(5);
  expect(f.branches()).toHaveLength(1);
  expect(f.prs()).toEqual([]);
  // Changed work after approval is refused too.
  const fresh = f.ok(["deliver", "preview", "1", ...check]);
  writeFileSync(join(first.workspace.path, "late.txt"), "late\n");
  expect(f.run(["deliver", "publish", "1", ...check, "--approve", fresh.approval]).exitCode).toBe(
    5,
  );
  expect(f.branches()).toHaveLength(1);
  // Only a Friend's own completed edit session can be delivered.
  const plain = f.ok(["ask", "max", "read only"]);
  expect(f.run(["deliver", "preview", String(plain.task.id), ...check]).exitCode).toBe(5);
  f.untouched();
}, 90000);

test("deliver never re-pushes a deleted branch and re-checks the base before every write", () => {
  const f = forge();
  const first = f.ok(["ask", "max", "WRITE change", "--edit"]);
  // gh fails after the push; the owner then deletes the branch. A repeat does not recreate it.
  const check = ["--check", "true"];
  const preview = f.ok(["deliver", "preview", "1", ...check]);
  const publish = ["deliver", "publish", "1", ...check, "--approve", preview.approval];
  expect(f.run(publish, { GH_FAIL_CREATE: "1" }).exitCode).toBe(1);
  expect(f.branches()).toHaveLength(2);
  git(f.bare, "branch", "-D", "gettomo/task-1");
  const again = f.run(publish);
  expect(again.exitCode).toBe(5);
  expect(again.stderr.toString()).toContain("not recreated");
  const other = ["--check", "echo revised"];
  const revised = f.ok(["deliver", "preview", "1", ...other]);
  expect(f.run(["deliver", "publish", "1", ...other, "--approve", revised.approval]).exitCode).toBe(
    5,
  );
  expect(f.branches()).toHaveLength(1);
  expect(f.prs()).toEqual([]);
  // The remote accepts a push, then both the push response and head lookup fail.
  const pending = ["--branch", "gettomo/unconfirmed", "--check", "true"];
  const code = f.ok(["deliver", "preview", "1", ...pending]).approval;
  const againAfterLoss = ["deliver", "publish", "1", ...pending, "--approve", code];
  const marker = join(f.dir, "lost-push");
  expect(f.run(againAfterLoss, { TEST_LOST_PUSH: marker }).exitCode).not.toBe(0);
  expect(existsSync(marker)).toBe(true);
  git(f.bare, "branch", "-D", "gettomo/unconfirmed");
  expect(f.run(againAfterLoss).exitCode).toBe(5);
  expect(f.branches()).toHaveLength(1);
  expect(f.prs()).toEqual([]);
  // The base moves while a check runs: nothing is pushed and no pull request is opened.
  const moved = join(f.dir, "moved");
  git(f.dir, "clone", "-q", f.bare, moved);
  // The temporary directory name contains a quote; escape it for the shell.
  const mover = `cd '${moved.replaceAll("'", `'\\''`)}' && git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m move && git push -q origin main`;
  const branch = ["--branch", "gettomo/moving-base", "--check", mover];
  const racing = f.ok(["deliver", "preview", "1", ...branch]);
  const raced = f.run(["deliver", "publish", "1", ...branch, "--approve", racing.approval]);
  expect(raced.exitCode).toBe(5);
  expect(raced.stderr.toString()).toContain("moved");
  expect(f.branches().filter((b) => b.startsWith("gettomo/"))).toEqual([]);
  expect(f.prs()).toEqual([]);
  expect(readFileSync(join(first.workspace.path, "a.txt"), "utf8")).toBe("WRITE change");
  f.untouched();
}, 90000);
