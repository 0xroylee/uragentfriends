import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, isAbsolute, resolve, sep } from "node:path";
import {
  findExecutable,
  gitLine,
  PRIVATE_DIR_MODE,
  runGit,
  type Environment,
} from "@gettomo/platform";
import { problem } from "./terminal-host.ts";
import { exclusionReason } from "./delivery.ts";

/** A Git worktree owned by one editable session. Recorded only after Git created it. */
export interface WorktreeRecord {
  agent: string;
  host: string;
  path: string;
  /** Real path of the shared Git directory of the source repository. */
  repo: string;
  /** Real path of the caller's checkout. GetTomo never changes it. */
  source: string;
  base: string;
  /** Device and inode of the directory Git created, so a replacement is detected. */
  identity: string;
  created: number;
}

function git(env: Environment, cwd: string, args: string[]) {
  const bin = findExecutable(env, "git");
  if (!bin) throw problem("unavailable", "Install Git to use editable sessions.");
  return runGit(bin, env, cwd, args);
}
const real = (path: string | null | undefined) => {
  if (!path) return null;
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};
const within = (parent: string, path: string) => {
  const rel = relative(parent, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
};
const identity = (path: string) => {
  const st = lstatSync(path, { bigint: true });
  return st.isDirectory() ? st.dev + ":" + st.ino : null;
};

/** Resolve the caller's checkout and the commit an editable session starts from. */
export function sourceCheckout(env: Environment, cwd: string) {
  const source = real(gitLine(git(env, cwd, ["rev-parse", "--show-toplevel"])));
  const repo = real(
    gitLine(git(env, cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])),
  );
  if (!source || !repo)
    throw problem("rejected", "Editable sessions need a Git checkout. Nothing was sent.");
  const base = gitLine(git(env, cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]));
  if (!base || !/^[\da-f]{40}(?:[\da-f]{24})?$/.test(base))
    throw problem(
      "rejected",
      "Editable sessions start from a commit. Commit first. Nothing was sent.",
    );
  return { source, repo, base };
}

/**
 * Add a detached worktree at the recorded commit. Uncommitted changes stay in
 * the caller's checkout, which is never switched. Repository hooks do not run.
 */
export function createWorktree(
  env: Environment,
  home: string,
  agent: string,
  from: ReturnType<typeof sourceCheckout>,
) {
  const parent = join(realpathSync(home), "worktrees");
  // A linked or nested location could put session files inside the caller's checkout.
  if (within(from.source, parent) || within(from.repo, parent) || within(parent, from.source))
    throw problem(
      "rejected",
      "Set GETTOMO_HOME outside the repository to use editable sessions. Nothing was sent.",
    );
  let usable = false;
  try {
    mkdirSync(parent, { recursive: true, mode: PRIVATE_DIR_MODE });
    usable = lstatSync(parent).isDirectory() && realpathSync(parent) === parent;
  } catch {
    usable = false;
  }
  if (!usable) throw problem("rejected", parent + " must be a real directory. Nothing was sent.");
  const path = join(parent, agent);
  let exists = true;
  try {
    lstatSync(path);
  } catch {
    exists = false;
  }
  if (exists)
    throw problem(
      "blocked",
      "Unrecorded directory " + path + " is in the way. Inspect and remove it, then retry.",
    );
  const added = git(env, from.source, [
    "-c",
    "core.hooksPath=/dev/null",
    "worktree",
    "add",
    "--detach",
    "--quiet",
    path,
    from.base,
  ]);
  const id = added === null ? null : identity(path);
  if (!id) throw problem("unavailable", "Git could not create " + path + ". Nothing was sent.");
  return { path, identity: id };
}

/** Show tracked changes against the original base plus non-ignored new files. */
export function changedFiles(env: Environment, { path, base }: { path: string; base: string }) {
  const tracked = git(env, path, [
    "--no-optional-locks",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--name-only",
    "-z",
    base,
    "--",
  ]);
  const added = git(env, path, [
    "--no-optional-locks",
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  if (tracked === null || added === null)
    throw problem("unavailable", "Cannot read changed files.");
  return [
    ...new Set((tracked + added).split("\0").filter((file) => file && !exclusionReason(file))),
  ];
}

/** Refuse a missing, replaced, moved or unregistered worktree. Never repair it. */
export function verifyWorktree(env: Environment, tree: WorktreeRecord) {
  const fail = () =>
    problem(
      "blocked",
      "The session worktree " +
        tree.path +
        " is missing or changed. Nothing was sent. Inspect it with git -C '" +
        tree.source +
        "' worktree list.",
    );
  let id: string | null = null;
  try {
    id = identity(tree.path);
  } catch {
    throw fail();
  }
  if (id !== tree.identity) throw fail();
  const top = real(gitLine(git(env, tree.path, ["rev-parse", "--show-toplevel"])));
  const repo = real(
    gitLine(git(env, tree.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])),
  );
  if (top !== tree.path || repo !== tree.repo) throw fail();
  // Git reports the directory holding a .git file as the top level, so a
  // copied or linked .git file could borrow another worktree's index and HEAD.
  // Its administrative directory must belong to this repository and point back here.
  const admin = real(gitLine(git(env, tree.path, ["rev-parse", "--absolute-git-dir"])));
  let back: string | null = null;
  try {
    if (!lstatSync(join(tree.path, ".git")).isFile()) throw fail();
    back = gitLine(readFileSync(join(admin ?? "", "gitdir"), "utf8"));
  } catch {
    throw fail();
  }
  if (
    !admin ||
    dirname(admin) !== join(tree.repo, "worktrees") ||
    !back ||
    // Git may record the link relative to the administrative directory.
    real(resolve(admin, back)) !== join(tree.path, ".git")
  )
    throw fail();
  const list = git(env, tree.repo, [
    "--git-dir=" + tree.repo,
    "worktree",
    "list",
    "--porcelain",
    "-z",
  ]);
  if (list === null) throw fail();
  // Records are NUL-terminated fields separated by an empty field.
  const entries = list.split("\0\0").map((entry) => entry.split("\0"));
  const entry = entries.find((fields) => real(fields[0]?.replace(/^worktree /, "")) === tree.path);
  if (!entry || entry.some((field) => field.startsWith("prunable"))) throw fail();
}
