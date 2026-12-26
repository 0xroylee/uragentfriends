import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { preset, rpcMethod, runtime } from "./choices.js";
import { isTomoErrorCode, TomoError, type TomoErrorCode } from "./errors.js";
import type {
  AskParams,
  CreateTomoClientOptions,
  EnsureBotParams,
  ResumeParams,
  SpaceAskParams,
  SpaceResumeParams,
  TomoBriefing,
  TomoCatalog,
  TomoClient,
  TomoRuntimeName,
  TomoStopResult,
  TomoThreadView,
  TomoTurnReport,
} from "./types.js";

const RUNTIMES: ReadonlySet<unknown> = new Set<TomoRuntimeName>(Object.values(runtime));
const SDK_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,123}$/u;
const MAX_RPC_LINE_BYTES = 1_048_576;
const DEFAULT_TURN_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const READ_RPC_TIMEOUT_MS = DEFAULT_TURN_TIMEOUT_MS;
const SAFETY_GRACE_MS = 5_000;
const MAX_STDERR_CHARS = 2048;

const hasControlChars = (value: string): boolean => /\p{Cc}/u.test(value);

const validatePaseoUrl = (raw: string): void => {
  if (raw.trim() !== raw || hasControlChars(raw) || raw.includes("?") || raw.includes("#"))
    throw new TomoError("invalid", "Invalid paseoUrl.");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TomoError("invalid", "paseoUrl must be a valid ws:// or wss:// URL.");
  }
  if (
    (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new TomoError(
      "invalid",
      "paseoUrl must use ws:// or wss:// without credentials, query, or hash.",
    );
  }
};

export function prepareRpcConnection(options: CreateTomoClientOptions) {
  const invalidOptions = checkKeys(options, [
    "cwd",
    "home",
    "runtime",
    "paseoUrl",
    "hostId",
    "command",
    "env",
  ]);
  if (invalidOptions) throw invalidOptions;
  if (
    typeof options.cwd !== "string" ||
    options.cwd.trim() === "" ||
    hasControlChars(options.cwd) ||
    !isAbsolute(options.cwd)
  ) {
    throw new TomoError("invalid", "cwd must be an absolute path without control characters.");
  }
  if (
    options.home !== undefined &&
    (typeof options.home !== "string" ||
      options.home.trim() === "" ||
      hasControlChars(options.home))
  ) {
    throw new TomoError("invalid", "home must be a non-empty path without control characters.");
  }
  if (options.runtime !== undefined && !RUNTIMES.has(options.runtime)) {
    throw new TomoError("invalid", "Unsupported runtime selection.");
  }
  if (options.paseoUrl !== undefined) {
    if (options.runtime !== undefined && options.runtime !== runtime.paseo) {
      throw new TomoError("usage", "paseoUrl applies only when runtime is paseo.");
    }
    if (typeof options.paseoUrl !== "string") throw new TomoError("invalid", "Invalid paseoUrl.");
    validatePaseoUrl(options.paseoUrl);
  }
  if (
    options.hostId !== undefined &&
    (typeof options.hostId !== "string" ||
      options.hostId.trim() === "" ||
      hasControlChars(options.hostId))
  ) {
    throw new TomoError("invalid", "hostId must be a non-empty string without control characters.");
  }

  if (
    options.env !== undefined &&
    (!isRecord(options.env) ||
      (Object.getPrototypeOf(options.env) !== Object.prototype &&
        Object.getPrototypeOf(options.env) !== null) ||
      Object.values(options.env).some((v) => v !== undefined && typeof v !== "string"))
  )
    throw new TomoError("invalid", "env must contain string values.");
  const command = options.command === undefined ? ["gettomo"] : options.command;
  if (!Array.isArray(command) || command.length === 0)
    throw new TomoError("invalid", "command must be a non-empty array of non-empty strings.");
  for (let i = 0; i < command.length; i++) {
    if (
      !(i in command) ||
      typeof command[i] !== "string" ||
      command[i]!.length === 0 ||
      command[i]!.includes("\0")
    )
      throw new TomoError("invalid", "command must be a non-empty array of non-empty strings.");
  }

  const [bin, ...prefixArgs] = command;
  const rpcArgs: string[] = [...prefixArgs, "rpc"];
  if (options.home !== undefined) rpcArgs.push("--home", options.home);
  if (options.runtime !== undefined) rpcArgs.push("--runtime", options.runtime);
  if (options.paseoUrl !== undefined) rpcArgs.push("--paseo-url", options.paseoUrl);
  return {
    bin: bin!,
    args: rpcArgs,
    cwd: options.cwd,
    env: { ...(options.env ?? process.env) },
    hostId: options.hostId,
  } as const;
}

const validatePositiveInt = (value: number, label: string, max?: number): void => {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    (max !== undefined && value > max)
  ) {
    throw new TomoError(
      "invalid",
      max !== undefined
        ? `${label} must be an integer from 1 to ${max}.`
        : `${label} must be a positive integer.`,
    );
  }
};

type RpcResults = {
  [rpcMethod.catalog]: TomoCatalog;
  [rpcMethod.ask]: TomoTurnReport;
  [rpcMethod.resume]: TomoTurnReport;
  [rpcMethod.thread]: TomoThreadView;
  [rpcMethod.stop]: TomoStopResult;
  [rpcMethod.ensureBot]: { readonly name: string };
  [rpcMethod.spaceAsk]: TomoTurnReport;
  [rpcMethod.spaceResume]: TomoTurnReport;
  [rpcMethod.spaceThread]: TomoThreadView;
  [rpcMethod.spaceBriefing]: TomoBriefing;
};

interface PendingCall {
  readonly id: number;
  readonly method: keyof RpcResults;
  readonly mutating: boolean;
  readonly params: Record<string, unknown>;
  readonly deadlineMs: number;
  written: boolean;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: TomoError) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const checkKeys = (value: unknown, allowed: readonly string[]): TomoError | null => {
  if (
    !isRecord(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  )
    return new TomoError("usage", "Expected a plain object.");
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  return unknown === undefined ? null : new TomoError("usage", `Unknown parameter "${unknown}".`);
};

const isValidRpcError = (
  value: unknown,
): value is Record<string, unknown> & { code: number; message: string } =>
  isRecord(value) &&
  typeof value["code"] === "number" &&
  Number.isSafeInteger(value["code"]) &&
  typeof value["message"] === "string";

const codeFromRpcNumber = (rpcCode: number): TomoErrorCode => {
  switch (rpcCode) {
    case -32700:
    case -32600:
      return "invalid";
    case -32601:
    case -32602:
      return "usage";
    case -32003:
      return "not-found";
    case -32004:
      return "blocked";
    case -32005:
      return "conflict";
    case -32006:
      return "uncertain";
    case -32007:
      return "unavailable";
    case -32008:
      return "rejected";
    case -32009:
      return "storage";
    default:
      return "failed";
  }
};

interface RpcClient extends TomoClient {
  ensureBot(params: EnsureBotParams): Promise<RpcResults[typeof rpcMethod.ensureBot]>;
  spaceAsk(params: SpaceAskParams): Promise<TomoTurnReport>;
  spaceResume(params: SpaceResumeParams): Promise<TomoTurnReport>;
  spaceThread(params: { readonly taskId: number }): Promise<TomoThreadView>;
  spaceBriefing(params: Record<string, never>): Promise<TomoBriefing>;
}

const turnTimeout = ({ wait, timeoutMs }: Pick<AskParams, "wait" | "timeoutMs">): number => {
  if (wait !== undefined && typeof wait !== "boolean")
    throw new TomoError("usage", "wait must be a boolean.");
  const duration = timeoutMs === undefined ? DEFAULT_TURN_TIMEOUT_MS : timeoutMs;
  validatePositiveInt(duration, "timeoutMs", MAX_TIMEOUT_MS);
  return duration;
};

export function createTomoClient(options: CreateTomoClientOptions): TomoClient {
  return createRpcClient(options);
}

export function createRpcClient(options: CreateTomoClientOptions): RpcClient {
  return spawnRpcClient(prepareRpcConnection(options));
}

export function spawnRpcClient(connection: ReturnType<typeof prepareRpcConnection>): RpcClient {
  const { bin, args, cwd, env, hostId } = connection;
  const encoder = new TextEncoder();
  const child = spawn(bin, hostId === undefined ? args : [...args, "--host-id", hostId], {
    cwd,
    env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const queue: PendingCall[] = [];
  let active: PendingCall | null = null;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;
  let nextId = 1;
  let spawned = false;
  let closing = false;
  let deadReason: TomoError | null = null;
  let closingPromise: Promise<void> | null = null;
  let drainResolvers: Array<() => void> = [];
  const stderrDecoder = new StringDecoder("utf8");
  let stderrTail = "";

  const childExited = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.once("error", () => resolve());
  });

  child.stdin.on("error", () => {
    // Handled via child close/error lifecycle.
  });

  child.stderr.on("data", (chunk: Uint8Array | string) => {
    const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
    const cleaned = text.replace(/[^\P{Cc}\n\t]/gu, "");
    stderrTail = (stderrTail + cleaned).slice(-MAX_STDERR_CHARS);
  });

  child.stderr.on("end", () => {
    const rest = stderrDecoder.end().replace(/[^\P{Cc}\n\t]/gu, "");
    if (rest.length > 0) {
      stderrTail = (stderrTail + rest).slice(-MAX_STDERR_CHARS);
    }
  });

  const clearActiveTimer = (): void => {
    if (activeTimer !== null) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
  };

  const notifyIdleIfDrained = (): void => {
    if (active === null && queue.length === 0 && drainResolvers.length > 0) {
      const waiters = drainResolvers;
      drainResolvers = [];
      for (const resolve of waiters) resolve();
    }
  };

  const failTransport = (
    baseMessage: string,
    activeReadCode: TomoErrorCode = "unavailable",
  ): void => {
    clearActiveTimer();
    const hint = stderrTail.trim();
    const detail = hint
      ? `${baseMessage} (${hint.split("\n").at(-1)?.slice(0, 200)})`
      : baseMessage;
    if (deadReason === null) {
      deadReason = new TomoError("unavailable", detail);
    }
    const current = active;
    active = null;
    if (current !== null) {
      const code: TomoErrorCode =
        current.mutating && current.written && spawned ? "uncertain" : activeReadCode;
      current.reject(new TomoError(code, detail));
    }
    while (queue.length > 0) {
      const queued = queue.shift()!;
      queued.reject(new TomoError("unavailable", detail));
    }
    notifyIdleIfDrained();
  };

  const pump = (): void => {
    if (!spawned || active !== null || deadReason !== null) return;
    while (queue.length > 0) {
      const head = queue.shift()!;
      let jsonLine: string;
      try {
        jsonLine = JSON.stringify({
          jsonrpc: "2.0",
          id: head.id,
          method: head.method,
          params: head.params,
        });
      } catch {
        head.reject(new TomoError("invalid", "RPC request parameters must be JSON-serializable."));
        continue;
      }
      if (encoder.encode(jsonLine).byteLength > MAX_RPC_LINE_BYTES) {
        head.reject(
          new TomoError("invalid", `RPC request line exceeds ${MAX_RPC_LINE_BYTES} bytes.`, -32600),
        );
        continue;
      }

      active = head;
      activeTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Child may already be gone.
        }
        failTransport("GetTomo RPC worker timed out.");
      }, head.deadlineMs);

      try {
        head.written = true;
        child.stdin.write(`${jsonLine}\n`);
      } catch {
        head.written = false;
        failTransport("Failed to write to GetTomo RPC worker.");
      }
      return;
    }
    notifyIdleIfDrained();
  };

  child.once("spawn", () => {
    spawned = true;
    pump();
  });

  const handleStdoutLine = (line: string): void => {
    if (line.length === 0) return;
    if (active === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error.
      }
      failTransport("Unexpected unsolicited output from GetTomo RPC worker.", "failed");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error.
      }
      failTransport("Malformed JSON output from GetTomo RPC worker.", "failed");
      return;
    }

    if (
      isRecord(parsed) &&
      parsed["jsonrpc"] === "2.0" &&
      parsed["id"] === null &&
      !("result" in parsed) &&
      isValidRpcError(parsed["error"]) &&
      (parsed["error"]["code"] === -32600 || parsed["error"]["code"] === -32700)
    ) {
      const finished = active;
      active = null;
      clearActiveTimer();
      const errObj = parsed["error"];
      const rpcCode = errObj["code"] as number;
      const message =
        typeof errObj["message"] === "string" ? errObj["message"] : "Invalid RPC request.";
      const data = isRecord(errObj["data"]) ? errObj["data"] : undefined;
      const code = isTomoErrorCode(data?.["code"]) ? data["code"] : codeFromRpcNumber(rpcCode);
      finished.reject(new TomoError(code, message, rpcCode));
      pump();
      return;
    }

    if (!isRecord(parsed) || parsed["jsonrpc"] !== "2.0" || parsed["id"] !== active.id) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error.
      }
      failTransport("Invalid JSON-RPC response envelope from GetTomo RPC worker.", "failed");
      return;
    }

    const hasResult = "result" in parsed;
    const hasError = "error" in parsed;
    if (hasError && !isValidRpcError(parsed["error"])) {
      breakFrame("Invalid JSON-RPC error object from GetTomo RPC worker.");
      return;
    }
    if (hasResult === hasError) {
      breakFrame("Invalid JSON-RPC response envelope from GetTomo RPC worker.");
      return;
    }
    const finished = active;
    active = null;
    clearActiveTimer();

    if ("error" in parsed && isRecord(parsed["error"])) {
      const errObj = parsed["error"];
      const rpcCode = errObj["code"] as number;
      const message =
        typeof errObj["message"] === "string" ? errObj["message"] : "RPC request failed.";
      const data = isRecord(errObj["data"]) ? errObj["data"] : undefined;
      const code = isTomoErrorCode(data?.["code"]) ? data["code"] : codeFromRpcNumber(rpcCode);
      finished.reject(new TomoError(code, message, rpcCode));
    } else if ("result" in parsed) {
      finished.resolve(parsed["result"]);
    } else {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error.
      }
      finished.reject(
        new TomoError(finished.mutating ? "uncertain" : "failed", "Malformed RPC response."),
      );
      failTransport("GetTomo RPC stream terminated after malformed response.", "failed");
      return;
    }

    pump();
  };

  const fatalUtf8 = new TextDecoder("utf8", { fatal: true });
  let pendingChunks: Uint8Array[] = [];
  let pendingStdoutBytes = 0;
  const breakFrame = (message: string, readCode: TomoErrorCode = "failed") => {
    try {
      child.kill("SIGKILL");
    } catch {
      /* Already exited. */
    }
    failTransport(message, readCode);
  };
  child.stdout.on("data", (chunk: Uint8Array | string) => {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    let start = 0;
    while (start < bytes.length) {
      const nl = bytes.indexOf(10, start);
      const end = nl === -1 ? bytes.length : nl;
      const slice = bytes.subarray(start, end);
      pendingStdoutBytes += slice.byteLength;
      if (pendingStdoutBytes > MAX_RPC_LINE_BYTES) {
        breakFrame(`RPC response line exceeds ${MAX_RPC_LINE_BYTES} bytes.`);
        return;
      }
      pendingChunks.push(slice);
      if (nl === -1) break;
      const frame = new Uint8Array(pendingStdoutBytes);
      let offset = 0;
      for (const part of pendingChunks) {
        frame.set(part, offset);
        offset += part.length;
      }
      pendingChunks = [];
      pendingStdoutBytes = 0;
      let line: string;
      try {
        line = fatalUtf8.decode(frame.at(-1) === 13 ? frame.subarray(0, frame.length - 1) : frame);
      } catch {
        breakFrame("Malformed UTF-8 output from GetTomo RPC worker.");
        return;
      }
      handleStdoutLine(line);
      if (deadReason !== null) return;
      start = nl + 1;
    }
  });
  child.stdout.on("end", () => {
    if (pendingStdoutBytes > 0)
      breakFrame("Truncated JSON-RPC frame from GetTomo RPC worker.", "unavailable");
  });

  child.once("error", (err) => {
    failTransport(`Failed to start GetTomo RPC worker: ${err.message}`);
  });

  child.once("close", (code, signal) => {
    if (closing && active === null && queue.length === 0) {
      if (deadReason === null) {
        deadReason = new TomoError("unavailable", "TomoClient is closed.");
      }
      return;
    }
    const status = signal !== null ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
    failTransport(`GetTomo RPC worker exited unexpectedly (${status}).`);
  });

  const enqueue = <Method extends keyof RpcResults>(
    method: Method,
    params: Record<string, unknown>,
    mutating: boolean,
    timeoutMs: number,
  ): Promise<RpcResults[Method]> => {
    if (closing) {
      return Promise.reject(new TomoError("unavailable", "TomoClient is closed."));
    }
    if (deadReason !== null) {
      return Promise.reject(new TomoError("unavailable", deadReason.message));
    }
    return new Promise<RpcResults[Method]>((resolve, reject) => {
      queue.push({
        id: nextId++,
        method,
        mutating,
        params,
        deadlineMs: timeoutMs + SAFETY_GRACE_MS,
        written: false,
        resolve: (val) => resolve(val as RpcResults[Method]),
        reject,
      });
      pump();
    });
  };

  const close = (): Promise<void> => {
    if (closingPromise !== null) return closingPromise;
    closing = true;
    closingPromise = (async () => {
      if (active !== null || queue.length > 0) {
        await new Promise<void>((resolve) => {
          drainResolvers.push(resolve);
        });
      }
      if (deadReason === null) {
        deadReason = new TomoError("unavailable", "TomoClient is closed.");
      }
      try {
        child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill error.
        }
      }, 3_000);
      killTimer.unref?.();
      await childExited;
      clearTimeout(killTimer);
    })();
    return closingPromise;
  };

  const checkOpen = (): TomoError | null => {
    if (closing) return new TomoError("unavailable", "TomoClient is closed.");
    if (deadReason !== null) return new TomoError("unavailable", deadReason.message);
    return null;
  };
  const api: RpcClient = {
    catalog(): Promise<TomoCatalog> {
      const closed = checkOpen();
      if (closed !== null) return Promise.reject(closed);
      return enqueue(rpcMethod.catalog, {}, false, READ_RPC_TIMEOUT_MS);
    },

    ask(params: AskParams): Promise<TomoTurnReport> {
      const closed = checkOpen();
      if (closed !== null) return Promise.reject(closed);
      const invalid = checkKeys(params, [
        "target",
        "prompt",
        "requestId",
        "wait",
        "timeoutMs",
        "limit",
        "threadContext",
      ]);
      if (invalid) return Promise.reject(invalid);
      if (typeof params.target !== "string" || params.target.trim() === "") {
        return Promise.reject(new TomoError("invalid", "target must be a non-empty string."));
      }
      if (
        typeof params.prompt !== "string" ||
        params.prompt.trim() === "" ||
        params.prompt.includes("\0")
      ) {
        return Promise.reject(new TomoError("invalid", "prompt must be a non-empty string."));
      }
      if (typeof params.requestId !== "string" || !SDK_REQUEST_ID.test(params.requestId)) {
        return Promise.reject(new TomoError("invalid", "Invalid requestId format."));
      }
      let timeoutMs: number;
      try {
        timeoutMs = turnTimeout(params);
      } catch (err) {
        return Promise.reject(err);
      }
      if (params.limit !== undefined) {
        try {
          validatePositiveInt(params.limit, "limit", 8);
        } catch (err) {
          return Promise.reject(err);
        }
      }
      const wireParams: Record<string, unknown> = {
        target: params.target,
        prompt: params.prompt,
        requestId: params.requestId,
        timeoutMs,
      };
      if (params.wait !== undefined) wireParams["wait"] = params.wait;
      if (params.limit !== undefined) wireParams["limit"] = params.limit;
      if (params.threadContext !== undefined) {
        if (
          !Array.isArray(params.threadContext) ||
          params.threadContext.some(
            (item) =>
              checkKeys(item, ["author", "ts", "text"]) !== null ||
              [item.author, item.ts, item.text].some(
                (v) => typeof v !== "string" || v.includes("\0"),
              ),
          )
        )
          return Promise.reject(new TomoError("usage", "Invalid threadContext."));
        wireParams["threadContext"] = params.threadContext;
      }
      return enqueue(rpcMethod.ask, wireParams, true, timeoutMs);
    },

    resume(params: ResumeParams): Promise<TomoTurnReport> {
      const closed = checkOpen();
      if (closed !== null) return Promise.reject(closed);
      const invalid = checkKeys(params, [
        "taskId",
        "prompt",
        "requestId",
        "wait",
        "timeoutMs",
        "limit",
      ]);
      if (invalid) return Promise.reject(invalid);
      try {
        validatePositiveInt(params.taskId, "taskId");
      } catch (err) {
        return Promise.reject(err);
      }
      if ((params.prompt !== undefined) !== (params.requestId !== undefined)) {
        return Promise.reject(
          new TomoError("usage", "prompt and requestId must be provided together on resume."),
        );
      }
      if (params.prompt !== undefined) {
        if (
          typeof params.prompt !== "string" ||
          params.prompt.trim() === "" ||
          params.prompt.includes("\0")
        ) {
          return Promise.reject(new TomoError("invalid", "prompt must be a non-empty string."));
        }
        if (typeof params.requestId !== "string" || !SDK_REQUEST_ID.test(params.requestId)) {
          return Promise.reject(new TomoError("invalid", "Invalid requestId format."));
        }
      }
      let timeoutMs: number;
      try {
        timeoutMs = turnTimeout(params);
      } catch (err) {
        return Promise.reject(err);
      }
      if (params.limit !== undefined) {
        try {
          validatePositiveInt(params.limit, "limit", 8);
        } catch (err) {
          return Promise.reject(err);
        }
      }
      const wireParams: Record<string, unknown> = {
        taskId: params.taskId,
        timeoutMs,
      };
      if (params.prompt !== undefined) wireParams["prompt"] = params.prompt;
      if (params.requestId !== undefined) wireParams["requestId"] = params.requestId;
      if (params.wait !== undefined) wireParams["wait"] = params.wait;
      if (params.limit !== undefined) wireParams["limit"] = params.limit;
      return enqueue(rpcMethod.resume, wireParams, true, timeoutMs);
    },

    thread(taskId: number): Promise<TomoThreadView> {
      const closed = checkOpen();
      if (closed !== null) return Promise.reject(closed);
      try {
        validatePositiveInt(taskId, "taskId");
      } catch (err) {
        return Promise.reject(err);
      }
      return enqueue(rpcMethod.thread, { taskId }, false, READ_RPC_TIMEOUT_MS);
    },

    stop(taskId: number): Promise<TomoStopResult> {
      const closed = checkOpen();
      if (closed !== null) return Promise.reject(closed);
      try {
        validatePositiveInt(taskId, "taskId");
      } catch (err) {
        return Promise.reject(err);
      }
      return enqueue(rpcMethod.stop, { taskId }, true, READ_RPC_TIMEOUT_MS);
    },

    async ensureBot(params) {
      const closed = checkOpen();
      if (closed !== null) throw closed;
      const invalid = checkKeys(params, ["name", "model", "preset", "role", "description"]);
      if (invalid) throw invalid;
      if (
        params.preset !== undefined &&
        params.preset !== preset.manager &&
        params.preset !== preset.engineer
      ) {
        throw new TomoError("invalid", "Unsupported Bot preset.");
      }
      if ((params.preset === undefined) === (params.role === undefined)) {
        throw new TomoError("usage", "Provide exactly one of preset or role.");
      }
      return enqueue(rpcMethod.ensureBot, params, true, READ_RPC_TIMEOUT_MS);
    },

    async spaceAsk(params) {
      const closed = checkOpen();
      if (closed !== null) throw closed;
      const invalid = checkKeys(params, [
        "threadId",
        "groupId",
        "target",
        "requestId",
        "prompt",
        "wait",
        "timeoutMs",
      ]);
      if (invalid) throw invalid;
      const timeoutMs = turnTimeout(params);
      return enqueue(rpcMethod.spaceAsk, { ...params, timeoutMs }, true, timeoutMs);
    },

    async spaceResume(params) {
      const closed = checkOpen();
      if (closed !== null) throw closed;
      const invalid = checkKeys(params, ["taskId", "wait", "timeoutMs"]);
      if (invalid) throw invalid;
      validatePositiveInt(params.taskId, "taskId");
      const timeoutMs = turnTimeout(params);
      return enqueue(rpcMethod.spaceResume, { ...params, timeoutMs }, false, timeoutMs);
    },

    async spaceThread(params) {
      const closed = checkOpen();
      if (closed !== null) throw closed;
      const invalid = checkKeys(params, ["taskId"]);
      if (invalid) throw invalid;
      validatePositiveInt(params.taskId, "taskId");
      return enqueue(rpcMethod.spaceThread, params, false, READ_RPC_TIMEOUT_MS);
    },

    async spaceBriefing(params) {
      const closed = checkOpen();
      if (closed !== null) throw closed;
      const invalid = checkKeys(params, []);
      if (invalid) throw invalid;
      return enqueue(rpcMethod.spaceBriefing, params, false, READ_RPC_TIMEOUT_MS);
    },

    close,
  };

  if (typeof Symbol.asyncDispose === "symbol") {
    Object.defineProperty(api, Symbol.asyncDispose, {
      value: close,
      enumerable: false,
      configurable: true,
    });
  }

  return api;
}
