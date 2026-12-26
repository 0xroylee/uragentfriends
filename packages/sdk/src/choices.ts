export const runtime = {
  paseo: "paseo",
  orca: "orca",
  herdr: "herdr",
  rex: "rex",
  scripted: "scripted",
} as const;

export const preset = {
  manager: "manager",
  engineer: "engineer",
  custom: "custom",
} as const;

export const status = {
  dispatching: "dispatching",
  running: "running",
  completed: "completed",
  failed: "failed",
  uncertain: "uncertain",
  needsAttention: "needs-attention",
} as const;

export const rpcMethod = {
  catalog: "catalog",
  ask: "ask",
  resume: "resume",
  thread: "thread",
  stop: "stop",
  ensureBot: "ensureBot",
  spaceAsk: "spaceAsk",
  spaceResume: "spaceResume",
  spaceThread: "spaceThread",
  spaceBriefing: "spaceBriefing",
} as const;
