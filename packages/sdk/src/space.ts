import { preset } from "./choices.js";
import { prepareRpcConnection, spawnRpcClient } from "./client.js";
import { TomoError } from "./errors.js";
import type {
  CreateTomoClientOptions,
  EnsureBotParams,
  TomoBriefing,
  TomoTaskStatus,
  TomoThreadView,
  TomoTurnReport,
} from "./types.js";

export type Bot = EnsureBotParams;

const isIdentifier = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && !/\p{Cc}/u.test(value);
const SPACE_SCOPE = /^(space:[0-9a-f]{32}:)[0-9a-f]{32}$/u;

export function bot(definition: Bot): Bot {
  if (definition === null || typeof definition !== "object") {
    throw new TomoError("invalid", "Bot definition must be an object.");
  }
  const { name, model, role, preset: selected, description } = definition;
  if (!isIdentifier(name) || !isIdentifier(model)) {
    throw new TomoError("invalid", "Bot name and model must be non-empty strings.");
  }
  if (
    selected === undefined
      ? typeof role !== "string" || role.trim() === "" || role.includes("\0")
      : (selected !== preset.manager && selected !== preset.engineer) || role !== undefined
  ) {
    throw new TomoError("invalid", "Provide a manager or engineer preset, or a custom role.");
  }
  if (
    description !== undefined &&
    (typeof description !== "string" || description.includes("\0"))
  ) {
    throw new TomoError("invalid", "Bot description must be a string.");
  }
  return Object.freeze({ ...definition });
}

export interface Operation {
  readonly id: number;
  readonly spaceId: string;
  readonly status: TomoTaskStatus;
  readonly result: string | null;
  readonly report: TomoTurnReport;
}

interface WaitOptions {
  readonly wait?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

interface ThreadOptions {
  readonly id: string;
  readonly bot: Bot;
}

export interface Thread {
  readonly id: string;
  ask(params: WaitOptions & { requestId: string; prompt: string }): Promise<Operation>;
}

export interface ThreadGroup {
  readonly id: string;
  thread(options: ThreadOptions): Thread;
}

type RpcClient = ReturnType<typeof spawnRpcClient>;

export interface Space {
  thread(options: ThreadOptions): Thread;
  threadGroup(options: { id: string }): ThreadGroup;
  resume(params: WaitOptions & { operationId: number }): Promise<Operation>;
  history(operationId: number): Promise<TomoThreadView>;
  briefing(): Promise<TomoBriefing>;
  close(): Promise<void>;
}

function operation(report: TomoTurnReport): Operation {
  const { id, status, result, requestScope } = report.task;
  const spaceId =
    typeof requestScope === "string" ? SPACE_SCOPE.exec(requestScope)?.[1] : undefined;
  if (spaceId === undefined)
    throw new TomoError("failed", "Invalid Space scope in GetTomo report.");
  return { id, spaceId, status, result, report };
}

export async function space(options: CreateTomoClientOptions): Promise<Space> {
  const connection = prepareRpcConnection(options);
  const client = spawnRpcClient(connection);
  let pinned: typeof connection;
  try {
    const { host } = await client.catalog();
    if (!isIdentifier(host)) {
      throw new TomoError("failed", "Invalid host in GetTomo catalog.");
    }
    if (connection.hostId !== undefined && connection.hostId !== host) {
      throw new TomoError("conflict", "GetTomo catalog returned a different host.");
    }
    pinned = { ...connection, hostId: host };
  } catch (error) {
    await client.close();
    throw error;
  }

  const threads = new Map<string, Promise<void>>();
  const pending = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  let primaryBusy = false;
  let ensuring = Promise.resolve();

  function start<T>(work: () => Promise<T>): Promise<T> {
    if (closing !== undefined) {
      return Promise.reject(new TomoError("unavailable", "Space is closed."));
    }
    const result = Promise.resolve().then(work);
    const settled = result
      .catch(() => undefined)
      .then(() => {
        pending.delete(settled);
      });
    pending.add(settled);
    return result;
  }

  async function call<T>(work: (rpc: RpcClient) => Promise<T>): Promise<T> {
    if (primaryBusy) {
      const spare = spawnRpcClient(pinned);
      try {
        return await work(spare);
      } finally {
        await spare.close();
      }
    }
    primaryBusy = true;
    try {
      return await work(client);
    } finally {
      primaryBusy = false;
    }
  }

  function ensureBot(rpc: RpcClient, definition: Bot): Promise<{ readonly name: string }> {
    const result = ensuring.then(() => rpc.ensureBot(definition));
    ensuring = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function thread({ id, bot: definition }: ThreadOptions, groupId?: string): Thread {
    if (!isIdentifier(id)) throw new TomoError("invalid", "Invalid thread ID.");
    const bound = bot(definition);
    const key = JSON.stringify([groupId, id]);
    return {
      id,
      ask({ requestId, prompt, wait, timeoutMs }) {
        return start(async () => {
          if (!isIdentifier(requestId)) throw new TomoError("invalid", "Invalid request ID.");
          if (typeof prompt !== "string" || prompt.trim() === "" || prompt.includes("\0")) {
            throw new TomoError("invalid", "Prompt must be a non-empty string.");
          }
          const prior = threads.get(key);
          const result = (async () => {
            await prior;
            return call(async (rpc) => {
              const { name } = await ensureBot(rpc, bound);
              return operation(
                await rpc.spaceAsk({
                  threadId: id,
                  groupId,
                  target: name,
                  requestId,
                  prompt,
                  wait,
                  timeoutMs,
                }),
              );
            });
          })();
          const settled = result
            .catch(() => undefined)
            .then(() => {
              if (threads.get(key) === settled) threads.delete(key);
            });
          threads.set(key, settled);
          return result;
        });
      },
    };
  }

  return {
    thread: (params) => thread(params),
    threadGroup: ({ id }) => {
      if (!isIdentifier(id)) throw new TomoError("invalid", "Invalid thread group ID.");
      return { id, thread: (params) => thread(params, id) };
    },
    resume: ({ operationId, wait, timeoutMs }) =>
      start(() =>
        call(async (rpc) =>
          operation(await rpc.spaceResume({ taskId: operationId, wait, timeoutMs })),
        ),
      ),
    history: (operationId) => start(() => call((rpc) => rpc.spaceThread({ taskId: operationId }))),
    briefing: () => start(() => call((rpc) => rpc.spaceBriefing({}))),
    close() {
      closing ??= Promise.all(pending).then(() => client.close());
      return closing;
    },
  };
}
