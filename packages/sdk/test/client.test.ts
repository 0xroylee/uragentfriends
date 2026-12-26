import { afterAll, describe, expect, expectTypeOf, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rpcMethod } from "../src/choices.ts";
import { createRpcClient } from "../src/client.ts";
import { createTomoClient, preset, status, TomoError } from "../src/index.ts";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const writeMockWorker = (scriptBody: string): { dir: string; scriptPath: string } => {
  const dir = mkdtempSync(join(tmpdir(), "gettomo-sdk-unit-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "mock-worker.mjs");
  writeFileSync(scriptPath, scriptBody, "utf8");
  chmodSync(scriptPath, 0o755);
  return { dir, scriptPath };
};

describe("Space RPC client", () => {
  test("serializes the Space methods in order and rejects invalid local choices", async () => {
    type BotInput = Parameters<ReturnType<typeof createRpcClient>["ensureBot"]>[0];
    const bot = { name: "alex", model: "test/model", preset: preset.manager } satisfies BotInput;
    const invalidBot = { ...bot, preset: preset.custom } as const;
    expectTypeOf<typeof invalidBot>().not.toExtend<BotInput>();
    expectTypeOf<typeof bot & { role: string }>().not.toExtend<BotInput>();
    expectTypeOf<{ name: string; model: string; role: string }>().toExtend<BotInput>();

    const { dir, scriptPath } = writeMockWorker(`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const results = ${JSON.stringify({
        [rpcMethod.ensureBot]: { name: bot.name },
        [rpcMethod.spaceAsk]: { task: { id: 1, status: status.running } },
        [rpcMethod.spaceResume]: { task: { id: 1, status: status.completed } },
        [rpcMethod.spaceThread]: { rootId: 1 },
        [rpcMethod.spaceBriefing]: { asOf: "2026-12-26T00:00:00Z" },
      })};
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        appendFileSync("calls", JSON.stringify({ id, method, params }) + "\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }) + "\\n");
      }
    `);
    const client = createRpcClient({ cwd: dir, command: [process.execPath, scriptPath] });
    const ask = {
      threadId: "review",
      groupId: "run",
      target: bot.name,
      requestId: "coverage",
      prompt: "Review coverage",
      wait: false,
      timeoutMs: 1_000,
    };
    const collect = { taskId: 1, timeoutMs: 1_000 };
    try {
      await expect(client.ensureBot(invalidBot as unknown as BotInput)).rejects.toMatchObject({
        code: "invalid",
      });
      await expect(
        client.ensureBot({ ...bot, role: "Review coverage" } as never),
      ).rejects.toMatchObject({
        code: "usage",
      });
      await expect(
        client.ensureBot({ name: bot.name, model: bot.model } as never),
      ).rejects.toMatchObject({
        code: "usage",
      });
      await expect(
        client.spaceResume({ ...collect, prompt: ask.prompt } as never),
      ).rejects.toMatchObject({
        code: "usage",
      });
      await expect(client.spaceAsk({ ...ask, timeoutMs: 0 })).rejects.toMatchObject({
        code: "invalid",
      });
      const [ensured, started, completed, thread, briefing] = await Promise.all([
        client.ensureBot(bot),
        client.spaceAsk(ask),
        client.spaceResume(collect),
        client.spaceThread({ taskId: 1 }),
        client.spaceBriefing({}),
      ]);
      expect(ensured.name).toBe(bot.name);
      expect(started.task.status).toBe(status.running);
      expect(completed.task.status).toBe(status.completed);
      expect(thread.rootId).toBe(completed.task.id);
      expect(briefing.asOf).toBe("2026-12-26T00:00:00Z");
      const calls: unknown[] = readFileSync(join(dir, "calls"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(calls).toEqual([
        { id: 1, method: rpcMethod.ensureBot, params: bot },
        { id: 2, method: rpcMethod.spaceAsk, params: ask },
        { id: 3, method: rpcMethod.spaceResume, params: collect },
        { id: 4, method: rpcMethod.spaceThread, params: { taskId: 1 } },
        { id: 5, method: rpcMethod.spaceBriefing, params: {} },
      ]);
    } finally {
      await client.close();
    }
  });

  test("distinguishes a written send from queued work and a collect-only interruption", async () => {
    for (const method of [rpcMethod.spaceAsk, rpcMethod.spaceResume]) {
      const { dir, scriptPath } = writeMockWorker(
        `process.stdin.once("data", () => process.exit(1));`,
      );
      const client = createRpcClient({ cwd: dir, command: [process.execPath, scriptPath] });
      try {
        const active =
          method === rpcMethod.spaceAsk
            ? client.spaceAsk({
                threadId: "review",
                target: "alex",
                requestId: "coverage",
                prompt: "Review coverage",
              })
            : client.spaceResume({ taskId: 1 });
        await Promise.all([
          expect(active).rejects.toMatchObject({
            code: method === rpcMethod.spaceAsk ? "uncertain" : "unavailable",
          }),
          expect(client.spaceBriefing({})).rejects.toMatchObject({ code: "unavailable" }),
        ]);
      } finally {
        await client.close();
      }
    }
  });
});

describe("createTomoClient", () => {
  test("rejects extra keys and non-objects before writing", async () => {
    const { dir, scriptPath } = writeMockWorker(`process.stdin.on("data", () => process.exit(2));`);
    const client = createTomoClient({ cwd: dir, command: [process.execPath, scriptPath] });
    try {
      for (const value of [
        { target: "max", prompt: "hi", requestId: "x", edit: true },
        null,
        [],
        "bad",
        { target: "max", prompt: "hi", requestId: "x", reuse: true },
        { target: "max", prompt: "hi", requestId: "x", cwd: "/tmp" },
      ]) {
        await expect(client.ask(value as never)).rejects.toMatchObject({ code: "usage" });
      }
      for (const value of [
        null,
        [],
        "bad",
        { taskId: 1, edit: true },
        { taskId: 1, reuse: true },
        { taskId: 1, cwd: "/tmp" },
      ]) {
        await expect(client.resume(value as never)).rejects.toMatchObject({ code: "usage" });
      }
    } finally {
      await client.close();
    }
    expect(() => createTomoClient({ cwd: dir, extra: true } as never)).toThrow(TomoError);
  });

  test("kills a silent worker at the safety deadline and rejects queued work", async () => {
    const { dir, scriptPath } = writeMockWorker(`
      import { writeFileSync } from "node:fs";
      process.stdin.once("data", () => writeFileSync("worker.pid", String(process.pid)));
    `);
    const client = createTomoClient({ cwd: dir, command: [process.execPath, scriptPath] });
    try {
      const [active, queued] = await Promise.all([
        client
          .ask({ target: "max", prompt: "hang", requestId: "hang", timeoutMs: 50 })
          .catch((err: unknown) => err),
        client.catalog().catch((err: unknown) => err),
      ]);
      expect(active).toBeInstanceOf(TomoError);
      expect((active as TomoError).code).toBe("uncertain");
      expect(queued).toBeInstanceOf(TomoError);
      expect((queued as TomoError).code).toBe("unavailable");
      await expect(client.catalog()).rejects.toMatchObject({ code: "unavailable" });
      const pid = Number(readFileSync(join(dir, "worker.pid"), "utf8"));
      await client.close();
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await client.close();
    }
  }, 10_000);

  test("rejects invalid optional values and keeps draining after serialization failure", async () => {
    for (const options of [
      { command: null },
      { home: null },
      { runtime: null },
      { paseoUrl: null },
      { hostId: null },
      { env: null },
      { env: [] },
      { paseoUrl: "ws://127.0.0.1:6767?" },
      { paseoUrl: "ws://127.0.0.1:6767#" },
    ]) {
      expect(() => createTomoClient({ cwd: tmpdir(), ...options } as never)).toThrow(TomoError);
    }
    const { dir, scriptPath } = writeMockWorker(
      `process.stdin.on("data", (data) => { for (const line of String(data).trim().split("\\n")) { const msg = JSON.parse(line); process.stdout.write(JSON.stringify({jsonrpc:"2.0", id:msg.id, result:{host:"ok"}})+"\\n"); } });`,
    );
    const client = createTomoClient({ cwd: dir, command: [process.execPath, scriptPath] });
    try {
      for (const field of [{ timeoutMs: null }, { wait: null }]) {
        await expect(
          client.ask({ target: "max", prompt: "hi", requestId: "x", ...field } as never),
        ).rejects.toBeInstanceOf(TomoError);
        await expect(client.resume({ taskId: 1, ...field } as never)).rejects.toBeInstanceOf(
          TomoError,
        );
      }
      const context = [{ author: "a", ts: "1", text: "hi" }];
      Object.defineProperty(context, "toJSON", { value: () => 1n });
      const [bad, good] = await Promise.all([
        client
          .ask({ target: "max", prompt: "hi", requestId: "x", threadContext: context })
          .catch((e: unknown) => e),
        client.catalog(),
      ]);
      expect(bad).toMatchObject({ code: "invalid" });
      expect(good.host).toBe("ok");
    } finally {
      await client.close();
    }
  });

  test("rejects oversized and truncated worker frames", async () => {
    for (const mode of ["truncated", "oversized"] as const) {
      for (const method of ["ask", "stop", "catalog", "thread"] as const) {
        const body =
          mode === "truncated"
            ? `process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:1,result:{host:"ok"}}), () => process.exit(0));`
            : `process.stdout.write("x".repeat(1048577));`;
        const { dir, scriptPath } = writeMockWorker(
          `process.stdin.once("data", () => { ${body} });`,
        );
        const client = createTomoClient({ cwd: dir, command: [process.execPath, scriptPath] });
        try {
          const call =
            method === "ask"
              ? client.ask({ target: "max", prompt: "hi", requestId: "x" })
              : method === "stop"
                ? client.stop(1)
                : method === "thread"
                  ? client.thread(1)
                  : client.catalog();
          const error = await call.catch((e: unknown) => e);
          const code =
            method === "ask" || method === "stop"
              ? "uncertain"
              : mode === "truncated"
                ? "unavailable"
                : "failed";
          expect(error).toMatchObject({ code });
        } finally {
          await client.close();
        }
      }
    }
  });

  test("closed client rejects every new call while pending work drains", async () => {
    const { dir, scriptPath } = writeMockWorker(
      `process.stdin.once("data", data => { const msg = JSON.parse(String(data)); setTimeout(() => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:{host:"ok"}})+"\\n"), 50); });`,
    );
    const client = createTomoClient({ cwd: dir, command: [process.execPath, scriptPath] });
    const pending = client.catalog();
    const closing = client.close();
    const rejected = async () => {
      for (const promise of [
        client.thread(0),
        client.stop(0),
        client.ask({} as never),
        client.resume({} as never),
        client.catalog(),
      ])
        await expect(promise).rejects.toMatchObject({ code: "unavailable" });
    };
    await rejected();
    expect((await pending).host).toBe("ok");
    await closing;
    await rejected();
    const sparse: string[] = [];
    sparse.length = 1;
    expect(() => createTomoClient({ cwd: dir, command: sparse as never })).toThrow(TomoError);
  });

  test("rejects mixed envelopes and invalid UTF-8", async () => {
    for (const mode of ["mixed", "utf8"])
      for (const method of ["ask", "catalog"]) {
        const script =
          mode === "mixed"
            ? `process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:1,result:{host:"ok"},error:null})+"\\n");`
            : `process.stdout.write(Buffer.concat([Buffer.from(JSON.stringify({jsonrpc:"2.0",id:1,result:{host:"ok"}})),Buffer.from([0xf0,0x9f,0x0a])]));`;
        const { dir, scriptPath } = writeMockWorker(
          `process.stdin.once("data", () => { ${script} });`,
        );
        const client = createTomoClient({ cwd: dir, command: [process.execPath, scriptPath] });
        try {
          const call =
            method === "ask"
              ? client.ask({ target: "max", prompt: "hi", requestId: "x" })
              : client.catalog();
          await expect(call).rejects.toMatchObject({
            code: method === "ask" ? "uncertain" : "failed",
          });
        } finally {
          await client.close();
        }
      }
  });

  test("rejects invalid JSON-RPC error objects as corrupt frames", async () => {
    for (const id of [1, null])
      for (const method of ["ask", "catalog"]) {
        const { dir, scriptPath } = writeMockWorker(
          `process.stdin.once("data", () => process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:${id},error:{}})+"\\n"));`,
        );
        const client = createTomoClient({ cwd: dir, command: [process.execPath, scriptPath] });
        try {
          const call =
            method === "ask"
              ? client.ask({ target: "max", prompt: "hi", requestId: "x" })
              : client.catalog();
          await expect(call).rejects.toMatchObject({
            code: method === "ask" ? "uncertain" : "failed",
          });
        } finally {
          await client.close();
        }
      }
  });

  test("maps numeric RPC errors when data is absent", async () => {
    for (const [rpcCode, code] of [
      [-32700, "invalid"],
      [-32600, "invalid"],
      [-32601, "usage"],
      [-32602, "usage"],
      [-32001, "failed"],
      [-32003, "not-found"],
      [-32004, "blocked"],
      [-32005, "conflict"],
      [-32006, "uncertain"],
      [-32007, "unavailable"],
      [-32008, "rejected"],
      [-32009, "storage"],
    ] as const) {
      const { dir, scriptPath } = writeMockWorker(
        `process.stdin.once("data",()=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:1,error:{code:${rpcCode},message:"error"}})+"\\n"));`,
      );
      const client = createTomoClient({ cwd: dir, command: [process.execPath, scriptPath] });
      try {
        await expect(client.catalog()).rejects.toMatchObject({ code, rpcCode });
      } finally {
        await client.close();
      }
    }
  });

  test("validates options, missing binaries (ENOENT -> unavailable), and >1 MiB requests without killing worker", async () => {
    expect(() => createTomoClient({ cwd: "relative/path" })).toThrow(TomoError);
    expect(() => createTomoClient({ cwd: "/tmp\u0000bad" })).toThrow(TomoError);
    expect(() =>
      createTomoClient({ cwd: "/tmp", runtime: "orca", paseoUrl: "ws://127.0.0.1:6767/ws" }),
    ).toThrow(TomoError);
    expect(() =>
      createTomoClient({ cwd: "/tmp", paseoUrl: "ws://user:secret@127.0.0.1:6767/ws" }),
    ).toThrow(TomoError);

    // ENOENT on mutating ask/resume/stop MUST classify as unavailable, never uncertain
    const missingClient = createTomoClient({
      cwd: tmpdir(),
      command: ["/definitely-missing-gettomo-binary-xyz"],
    });
    const enoentErr = await missingClient
      .ask({ target: "max", prompt: "hi", requestId: "r-enoent" })
      .catch((e: unknown) => e);
    expect(enoentErr).toBeInstanceOf(TomoError);
    expect((enoentErr as TomoError).code).toBe("unavailable");
    await missingClient.close();

    const { dir, scriptPath } = writeMockWorker(`
      import { StringDecoder } from "node:string_decoder";
      const dec = new StringDecoder("utf8");
      let buf = "";
      process.stdin.on("data", (chunk) => {
        buf += dec.write(chunk);
        let idx;
        while ((idx = buf.indexOf("\\n")) !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          const msg = JSON.parse(line);
          if (msg.params?.prompt === "trigger-32600") {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Invalid envelope", data: { code: "invalid", exitCode: 2 } }
            }) + "\\n");
          } else {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { host: "alive-host", models: [], friends: [], groups: [] }
            }) + "\\n");
          }
        }
      });
    `);

    const client = createTomoClient({
      cwd: dir,
      command: [process.execPath, scriptPath],
    });

    // >1 MiB line rejected client-side with invalid (-32600) while keeping worker alive
    const hugeErr = await client
      .ask({ target: "max", prompt: "x".repeat(1_050_000), requestId: "huge-1" })
      .catch((e: unknown) => e);
    expect(hugeErr).toBeInstanceOf(TomoError);
    expect((hugeErr as TomoError).code).toBe("invalid");

    // Server-emitted id:null -32600 also rejects as invalid without killing worker
    const nullIdErr = await client
      .ask({ target: "max", prompt: "trigger-32600", requestId: "null-id-1" })
      .catch((e: unknown) => e);
    expect(nullIdErr).toBeInstanceOf(TomoError);
    expect((nullIdErr as TomoError).code).toBe("invalid");

    // Worker is still alive and serves catalog()
    const cat = await client.catalog();
    expect(cat.host).toBe("alive-host");

    // close() is idempotent and subsequent calls fail with unavailable
    await Promise.all([client.close(), client.close()]);
    const postClose = await client.catalog().catch((e: unknown) => e);
    expect((postClose as TomoError).code).toBe("unavailable");
  });

  test("serializes concurrent calls in FIFO order, drains before close, and classifies crash/corrupt stdout/timeout accurately", async () => {
    const { dir, scriptPath } = writeMockWorker(`
      import { StringDecoder } from "node:string_decoder";
      const dec = new StringDecoder("utf8");
      let buf = "";
      const seen = [];
      process.stdin.on("data", (chunk) => {
        buf += dec.write(chunk);
        let idx;
        while ((idx = buf.indexOf("\\n")) !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          const msg = JSON.parse(line);
          seen.push(msg.id);
          if (msg.method === "catalog") {
            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { host: "h-" + seen.join(","), models: [], friends: [], groups: [] }
              }) + "\\n");
            }, 25);
          } else if (msg.params?.prompt === "corrupt") {
            process.stdout.write("not-json-at-all\\n");
          } else if (msg.method === "ask") {
            process.stderr.write("fatal 🚀 crash\\n");
            process.exit(1);
          }
        }
      });
    `);

    const client = createTomoClient({
      cwd: dir,
      command: [process.execPath, scriptPath],
    });

    const [c1, c2] = await Promise.all([client.catalog(), client.catalog()]);
    expect(c1.host).toBe("h-1");
    expect(c2.host).toBe("h-1,2");

    const pAsk = client.ask({ target: "max", prompt: "boom", requestId: "req-1" });
    const pQueuedCatalog = client.catalog();

    const [errAsk, errQueued] = await Promise.all([
      pAsk.catch((e: unknown) => e),
      pQueuedCatalog.catch((e: unknown) => e),
    ]);
    expect(errAsk).toBeInstanceOf(TomoError);
    expect((errAsk as TomoError).code).toBe("uncertain");
    expect((errAsk as TomoError).message).toContain("fatal 🚀 crash");
    expect(errQueued).toBeInstanceOf(TomoError);
    expect((errQueued as TomoError).code).toBe("unavailable");
    await client.close();

    // Corrupt stdout on mutating call -> uncertain
    const corruptClient = createTomoClient({
      cwd: dir,
      command: [process.execPath, scriptPath],
    });
    const corruptErr = await corruptClient
      .ask({ target: "max", prompt: "corrupt", requestId: "req-corrupt" })
      .catch((e: unknown) => e);
    expect((corruptErr as TomoError).code).toBe("uncertain");
    await corruptClient.close();
  });
});
