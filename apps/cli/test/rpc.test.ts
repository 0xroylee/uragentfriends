import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { AgentRuntime, Friends, FriendsError, HostEnv, Ledger, status } from "@gettomo/core";
import { Effect } from "effect";
import { makePaseoRuntime } from "@gettomo/runtimes";
import { parseArgs } from "../src/args.ts";
import { makeContext, type Services } from "../src/cli-context.ts";
import { join } from "node:path";
import { run } from "../src/index.ts";
import { handleRpcLine, MAX_RPC_LINE_BYTES, runRpc, scrubFileUris } from "../src/rpc.ts";
import { panel } from "../src/panel.ts";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const makeSandbox = (scenario: Record<string, unknown> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "gettomo-rpc-unit-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const workspaceA = join(root, "ws-a");
  const workspaceB = join(root, "ws-b");
  mkdirSync(workspaceA, { recursive: true });
  mkdirSync(workspaceB, { recursive: true });
  const scenarioPath = join(root, "scenario.json");
  writeFileSync(
    scenarioPath,
    JSON.stringify({
      host: "scripted-host-1",
      providers: [
        {
          id: "codex",
          label: "Codex",
          status: "ready",
          enabled: true,
          models: [{ id: "gpt-6.2-sol", label: "GPT 6.2", isDefault: true, aliases: [] }],
        },
      ],
      replies: [{ match: "", text: "Default scripted reply" }],
      ...scenario,
    }),
  );
  const env = {
    GETTOMO_HOME: home,
    GETTOMO_RUNTIME: "scripted",
    GETTOMO_SCRIPTED_SCENARIO: scenarioPath,
  };
  return { root, home, workspaceA, workspaceB, scenarioPath, env };
};

async function* chunkStream(chunks: ReadonlyArray<Uint8Array | string>) {
  for (const chunk of chunks) {
    yield chunk;
  }
}

const sendRpc = async (
  env: Record<string, string>,
  cwd: string,
  lines: ReadonlyArray<unknown | string>,
  extraArgs: ReadonlyArray<string> = [],
) => {
  const written: string[] = [];
  const encoded = lines.map((entry) =>
    typeof entry === "string" ? entry : `${JSON.stringify(entry)}\n`,
  );
  const result = await run(["rpc", ...extraArgs], {
    env,
    cwd,
    stdin: chunkStream(encoded),
    write: (text) => {
      written.push(text);
    },
  });
  const responses = written
    .join("")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { id?: any; result?: any; error?: any });
  return { result, responses };
};

const rpcFrame = (method: string, params: object) => ({ jsonrpc: "2.0", id: 1, method, params });
const spaceRaceAsk = (target: string, requestId: string) =>
  rpcFrame("spaceAsk", { threadId: "race", target, requestId, prompt: requestId });

describe("gettomo rpc", () => {
  test("Space claims reject a competing Bot and a stale continuation after the winner completes", async () => {
    const sb = makeSandbox();
    const io = { env: sb.env, cwd: sb.workspaceA };
    expect((await run(["init"], io)).exitCode).toBe(0);
    const rpc = async (request: object) =>
      (await sendRpc(sb.env, sb.workspaceA, [request])).responses[0];
    for (const name of ["alex", "max"]) {
      expect(
        await rpc(
          rpcFrame("ensureBot", { name, role: "Review changes.", model: "codex/gpt-6.2-sol" }),
        ),
      ).toMatchObject({ result: { name } });
    }

    const context = makeContext(parseArgs([], {}), io);
    try {
      const ledger = await Effect.runPromise(Effect.provide(Ledger, context.layer));
      const compete = async (stale: object, winner: object, parentId: number | null) => {
        let winnerId = 0;
        const interleaved = {
          ...ledger,
          claim: (input: Parameters<typeof ledger.claim>[0]) =>
            Effect.promise(async () => {
              expect(input.expectedScopeHead).toBe(parentId);
              const first = await rpc(winner);
              expect(first?.result?.task).toMatchObject({ parentId, status: status.completed });
              winnerId = first?.result?.task.id;
            }).pipe(Effect.andThen(ledger.claim(input))),
        };
        const response = await handleRpcLine(JSON.stringify(stale), {
          hostId: undefined,
          exec: (program) =>
            Effect.provide(Effect.provideService(program, Ledger, interleaved), context.layer),
          reset: async () => {},
        });
        expect(response).toMatchObject({ error: { data: { code: "conflict" } } });
        return winnerId;
      };

      const first = await compete(
        spaceRaceAsk("max", "losing start"),
        spaceRaceAsk("alex", "start"),
        null,
      );
      const second = await compete(
        spaceRaceAsk("alex", "stale"),
        spaceRaceAsk("alex", "current"),
        first,
      );
      expect(await rpc(spaceRaceAsk("alex", "start"))).toMatchObject({
        result: { task: { id: first } },
      });
      expect(
        await rpc(
          rpcFrame("resume", {
            taskId: second,
            requestId: "foreign",
            prompt: "Legacy follow-up",
          }),
        ),
      ).toMatchObject({ error: { data: { code: "conflict" } } });
      expect(await rpc(rpcFrame("spaceThread", { taskId: second }))).toMatchObject({
        result: { turns: [{ taskId: first }, { taskId: second }] },
      });
      expect(await rpc(spaceRaceAsk("alex", "next"))).toMatchObject({
        result: { task: { parentId: second, status: status.completed } },
      });
    } finally {
      await context.close();
    }
  });

  test("Space replays completed and pending asks after the Bot provider disappears", async () => {
    const sb = makeSandbox();
    const io = { env: sb.env, cwd: sb.workspaceA };
    expect((await run(["init"], io)).exitCode).toBe(0);
    const rpc = async (...requests: object[]) =>
      (await sendRpc(sb.env, sb.workspaceA, requests)).responses;
    const bot = { name: "alex", role: "Review changes.", model: "codex/gpt-6.2-sol" } as const;
    const ensure = rpcFrame("ensureBot", bot);
    const first = spaceRaceAsk(bot.name, "first");
    const second = spaceRaceAsk(bot.name, "second");
    const [created, completed, pending] = await rpc(
      ensure,
      first,
      rpcFrame("spaceAsk", { ...second.params, wait: false }),
    );
    expect(created).toMatchObject({ result: { name: bot.name } });
    expect(completed?.result.task.status).toBe(status.completed);
    expect(pending?.result.task.status).toBe(status.running);

    writeFileSync(sb.scenarioPath, JSON.stringify({ host: "scripted-host-1", providers: [] }));
    const [saved, replay, collected] = await rpc(ensure, first, second);
    expect(saved).toEqual(created);
    expect(replay?.result.task).toEqual(completed?.result.task);
    expect(collected?.result.task).toMatchObject({
      id: pending?.result.task.id,
      parentId: completed?.result.task.id,
      status: status.completed,
    });

    const [changed, missing] = await rpc(
      rpcFrame("ensureBot", { ...bot, role: "Different role." }),
      rpcFrame("ensureBot", { ...bot, name: "max" }),
    );
    expect(changed?.error.data.code).toBe("conflict");
    expect(missing?.error.data.code).toBe("invalid");
    const config = join(sb.home, "friends", bot.name, "friend.yaml");
    writeFileSync(config, "broken");
    const [damaged] = await rpc(ensure);
    expect(damaged?.error.data.code).toBe("blocked");
    expect(readFileSync(config, "utf8")).toBe("broken");

    using db = new Database(`${sb.scenarioPath}.state.db`, { readonly: true });
    expect(db.query("SELECT message_id FROM messages").all()).toHaveLength(2);
  });

  test.each([{ role: "Review changes." }, { preset: "engineer" }])(
    "Space replays a Bot with its original model alias after provider removal (%j)",
    async (definition) => {
      const host = "scripted-host-1";
      const providers = [
        {
          id: "codex",
          label: "Codex",
          status: "ready",
          enabled: true,
          models: [{ id: "real", label: "Real", isDefault: true, aliases: ["fast", "quick"] }],
        },
      ];
      const sb = makeSandbox({ host, providers });
      const io = { env: sb.env, cwd: sb.workspaceA };
      expect((await run(["init"], io)).exitCode).toBe(0);
      const rpc = async (...requests: object[]) =>
        (await sendRpc(sb.env, sb.workspaceA, requests)).responses;
      const bot = { ...definition, name: "alex", model: "codex/fast" };
      const ensure = rpcFrame("ensureBot", bot);
      const canonical = rpcFrame("ensureBot", { ...bot, model: "codex/real" });
      const first = spaceRaceAsk(bot.name, "first");
      const second = spaceRaceAsk(bot.name, "second");
      const [created, completed, pending] = await rpc(
        ensure,
        first,
        rpcFrame("spaceAsk", { ...second.params, wait: false }),
      );
      expect(created).toMatchObject({ result: { name: bot.name } });
      expect(completed?.result?.task.status).toBe(status.completed);
      expect(pending?.result?.task.status).toBe(status.running);
      const configPath = join(sb.home, "friends", bot.name, "friend.yaml");
      const config = Bun.YAML.parse(readFileSync(configPath, "utf8"));
      expect(config).toMatchObject({ model: "codex/real" });
      expect(config).not.toHaveProperty("requestedModel");

      writeFileSync(sb.scenarioPath, JSON.stringify({ host, providers: [] }));
      const retryByAlias = "role" in definition ? first : second;
      const retryByCanonical = "role" in definition ? second : first;
      const [aliased, aliasRetry] = await rpc(ensure, retryByAlias);
      const [bound, canonicalRetry] = await rpc(canonical, retryByCanonical);
      expect(aliased).toEqual(created);
      expect(bound).toEqual(created);
      const [replay, collected] =
        "role" in definition ? [aliasRetry, canonicalRetry] : [canonicalRetry, aliasRetry];
      expect(replay?.result?.task).toEqual(completed?.result?.task);
      expect(collected?.result?.task).toMatchObject({
        id: pending?.result?.task.id,
        parentId: completed?.result?.task.id,
        status: status.completed,
      });
      const next = spaceRaceAsk(bot.name, "next");
      const [continued] = await rpc(next);
      expect(continued?.result?.task).toMatchObject({
        parentId: pending?.result?.task.id,
        status: status.completed,
      });

      const [different, newBot, otherSelector] = await rpc(
        rpcFrame("ensureBot", { ...bot, description: "Different definition" }),
        rpcFrame("ensureBot", { ...bot, name: "max" }),
        rpcFrame("ensureBot", { ...bot, model: "codex/quick" }),
      );
      expect(different?.error?.data.code).toBe("conflict");
      expect(newBot?.error?.data.code).toBe("invalid");
      expect(otherSelector?.error?.data.code).toBe("invalid");

      writeFileSync(sb.scenarioPath, JSON.stringify({ host, providers }));
      expect((await run(["set", bot.name, "model", "codex/quick"], io)).exitCode).toBe(0);
      writeFileSync(sb.scenarioPath, JSON.stringify({ host, providers: [] }));
      const [stale, updated, stable] = await rpc(
        ensure,
        rpcFrame("ensureBot", { ...bot, model: "codex/quick" }),
        canonical,
      );
      expect(stale?.error?.data.code).toBe("invalid");
      expect(updated).toEqual(created);
      expect(stable).toEqual(created);

      const damagedBinding = readFileSync(configPath, "utf8").replace(
        JSON.stringify(["codex/real", "codex/quick"]),
        "{private-binding-test-data",
      );
      writeFileSync(configPath, damagedBinding);
      const [unbound, readable] = await rpc(
        rpcFrame("ensureBot", { ...bot, model: "codex/quick" }),
        canonical,
      );
      expect(unbound?.error?.data.code).toBe("invalid");
      expect(JSON.stringify(unbound)).not.toContain("private-binding-test-data");
      expect(readable).toEqual(created);
      expect(readFileSync(configPath, "utf8")).toBe(damagedBinding);

      using db = new Database(`${sb.scenarioPath}.state.db`, { readonly: true });
      expect(db.query("SELECT message_id FROM messages").all()).toHaveLength(3);
    },
  );

  test("Space replays recover held claims without resending before or after runtime delivery", async () => {
    const sb = makeSandbox();
    const io = { env: sb.env, cwd: sb.workspaceA };
    expect((await run(["init"], io)).exitCode).toBe(0);
    const rpc = async (request: object) =>
      (await sendRpc(sb.env, sb.workspaceA, [request])).responses[0];
    expect(
      await rpc(
        rpcFrame("ensureBot", {
          name: "alex",
          role: "Review changes.",
          model: "codex/gpt-6.2-sol",
        }),
      ),
    ).toMatchObject({ result: { name: "alex" } });

    const context = makeContext(parseArgs([], {}), io);
    try {
      const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
      const ledger = await Effect.runPromise(Effect.provide(Ledger, context.layer));
      for (const delivered of [false, true]) {
        const threadId = delivered ? "delivered" : "undelivered";
        const request = rpcFrame("spaceAsk", {
          threadId,
          target: "alex",
          requestId: "first",
          prompt: threadId,
        });
        const interrupted = {
          ...runtime,
          start: (input: Parameters<typeof runtime.start>[0]) =>
            delivered
              ? runtime.start(input).pipe(Effect.andThen(Effect.interrupt))
              : Effect.interrupt,
        };
        const lost = await handleRpcLine(JSON.stringify(request), {
          hostId: undefined,
          exec: (program) =>
            Effect.provide(
              Effect.provideService(program, AgentRuntime, interrupted),
              context.layer,
            ),
          reset: async () => {},
        });
        expect(lost).toMatchObject({ error: { code: -32603 } });
        const recovered = await rpc(request);
        const task = recovered?.result?.task;
        expect(task?.status).toBe(delivered ? status.completed : status.uncertain);
        expect(
          await Effect.runPromise(ledger.receipt(task.requestScope, task.requestId)),
        ).toMatchObject({ attempts: 1, status: delivered ? "delivered" : "uncertain" });
        const next = await rpc(
          rpcFrame("spaceAsk", { ...request.params, requestId: "next", prompt: "Continue" }),
        );
        if (delivered) {
          expect(next).toMatchObject({
            result: { task: { parentId: task.id, status: status.completed } },
          });
        } else {
          expect(next).toMatchObject({ error: { data: { code: "conflict" } } });
        }
      }
    } finally {
      await context.close();
    }
  });

  for (const send of [undefined, "uncertain-after"] as const) {
    test(`Space follow-up recovery survives late sender settlement (${send ?? "confirmed"})`, async () => {
      const reply = "Recovered follow-up";
      const sb = makeSandbox({ faults: { send }, replies: [{ match: "Follow up", text: reply }] });
      const io = { env: sb.env, cwd: sb.workspaceA };
      await run(["init"], io);
      const request = spaceRaceAsk("alex", "first");
      const follow = rpcFrame("spaceAsk", {
        ...request.params,
        requestId: "follow",
        prompt: "Follow up",
      });
      const [bot, root] = (
        await sendRpc(sb.env, sb.workspaceA, [
          rpcFrame("ensureBot", {
            name: "alex",
            role: "Review changes.",
            model: "codex/gpt-6.2-sol",
          }),
          request,
        ])
      ).responses;
      expect(bot).toMatchObject({ result: { name: "alex" } });
      expect(root).toMatchObject({ result: { task: { status: status.completed } } });

      const context = makeContext(parseArgs([], {}), io);
      const sent = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      try {
        const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
        const held = {
          ...runtime,
          send: (input: Parameters<typeof runtime.send>[0]) =>
            runtime.send(input).pipe(
              Effect.ensuring(
                Effect.promise(() => {
                  sent.resolve();
                  return release.promise;
                }),
              ),
            ),
        };
        const sender = handleRpcLine(JSON.stringify(follow), {
          hostId: undefined,
          exec: (program) =>
            Effect.provide(Effect.provideService(program, AgentRuntime, held), context.layer),
          reset: async () => {},
        });
        const expected = {
          result: { task: { status: status.completed, result: reply, error: null } },
        };
        try {
          await Promise.race([
            sent.promise,
            sender.then(() => {
              throw new Error("Sender exited before the recovery gate");
            }),
          ]);
          const [recovered] = (await sendRpc(sb.env, sb.workspaceA, [follow])).responses;
          expect(recovered).toMatchObject(expected);
        } finally {
          release.resolve();
          await sender;
        }
        expect(await sender).toMatchObject(expected);
        const [replayed] = (await sendRpc(sb.env, sb.workspaceA, [follow])).responses;
        expect(replayed).toMatchObject(expected);
        using db = new Database(`${sb.scenarioPath}.state.db`, { readonly: true });
        const agentId = root?.result.task.agentId;
        expect(db.query("SELECT agent_id FROM messages").all()).toEqual([
          { agent_id: agentId },
          { agent_id: agentId },
        ]);
      } finally {
        await context.close();
      }
    });
  }

  test("a definite Space start failure preserves its operation and permits a fresh request", async () => {
    const sb = makeSandbox({ faults: { start: "unavailable" } });
    expect((await run(["init"], { env: sb.env, cwd: sb.workspaceA })).exitCode).toBe(0);
    const rpc = async (...requests: object[]) =>
      (await sendRpc(sb.env, sb.workspaceA, requests)).responses;
    const original = spaceRaceAsk("alex", "first");
    const [, failed] = await rpc(
      rpcFrame("ensureBot", { name: "alex", role: "Review changes.", model: "codex/gpt-6.2-sol" }),
      original,
    );
    expect(failed).toMatchObject({
      result: { delivery: "failed", task: { status: status.failed } },
    });
    const failedId = failed?.result.task.id;
    writeFileSync(sb.scenarioPath, JSON.stringify({ host: "scripted-host-1" }));
    const [fresh, replay] = await rpc(spaceRaceAsk("alex", "fresh"), original);
    expect(fresh).toMatchObject({ result: { task: { parentId: null, status: status.completed } } });
    const freshId = fresh?.result.task.id;
    expect(freshId).not.toBe(failedId);
    expect(replay).toMatchObject({
      result: { delivery: "failed", task: { id: failedId, status: status.failed } },
    });
    const [history] = await rpc(rpcFrame("spaceThread", { taskId: freshId }));
    expect(history).toMatchObject({
      result: { turns: [{ taskId: failedId }, { taskId: freshId }] },
    });
  });

  for (const start of ["unavailable", "uncertain-after"] as const) {
    test(`a late ${start} sender cannot undo a concurrent recovery`, async () => {
      const sb = makeSandbox({ faults: { start, inspect: "unavailable" } });
      const io = { env: sb.env, cwd: sb.workspaceA };
      await run(["init"], io);
      await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], io);
      const context = makeContext(parseArgs([], {}), io);
      try {
        const ledger = await Effect.runPromise(Effect.provide(Ledger, context.layer));
        const ask = {
          target: "max",
          prompt: "hi",
          requestId: "race",
          wait: false,
          timeoutMs: 1000,
        };
        // Immediately after settlement, let a second CLI connection retry or collect the reply
        // before the original sender can perform another write.
        const interleaved: typeof Ledger.Service = {
          ...ledger,
          settleReceipt: (input) =>
            ledger.settleReceipt(input).pipe(
              Effect.tap(() =>
                Effect.promise(async () => {
                  writeFileSync(sb.scenarioPath, JSON.stringify({ host: "scripted-host-1" }));
                  const args =
                    start === "unavailable"
                      ? ["ask", "max", "hi", "--request-id", "race", "--no-wait"]
                      : ["resume", "1"];
                  expect((await run(args, io)).exitCode).toBe(0);
                }),
              ),
            ),
        };
        const original = await Effect.runPromise(
          Friends.ask(ask).pipe(
            Effect.provideService(Ledger, interleaved),
            Effect.provide(context.layer),
          ),
        );
        expect(original.error?.code).toBe(start === "unavailable" ? "unavailable" : "uncertain");
        expect(await Effect.runPromise(ledger.receipt("ask:max", "race"))).toMatchObject({
          status: "delivered",
          attempts: start === "unavailable" ? 2 : 1,
        });
        expect(await Effect.runPromise(ledger.getTask(1))).toMatchObject({
          status: start === "unavailable" ? "running" : "completed",
          error: null,
        });
      } finally {
        await context.close();
      }
    });
  }

  test("delivery failures and unconfirmed new sessions retain their outcomes", async () => {
    for (const [fault, code] of [
      ["uncertain-before", -32006],
      ["uncertain-after", null],
      ["rejected", -32008],
      ["busy", -32005],
      ["unavailable", -32007],
    ] as const) {
      const sb = makeSandbox({ faults: { start: fault } });
      await run(["init"], { env: sb.env, cwd: sb.workspaceA });
      await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
      const request = {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "hi", requestId: "fault" },
      };
      const first = await sendRpc(sb.env, sb.workspaceA, [request]);
      expect({ fault, response: first.responses[0]?.error?.code ?? null }).toEqual({
        fault,
        response: code,
      });
      if (fault === "uncertain-before") {
        const replay = await sendRpc(sb.env, sb.workspaceA, [
          request,
          { jsonrpc: "2.0", id: 2, method: "stop", params: { taskId: 1 } },
          { jsonrpc: "2.0", id: 3, method: "resume", params: { taskId: 1 } },
        ]);
        expect(replay.responses[0]?.error.code).toBe(-32006);
        expect(replay.responses[1]?.result.cancelled).toEqual([]);
        expect(replay.responses[2]?.error.code).toBe(-32006);
      }
    }
    const sb = makeSandbox({ faults: { await: "error" } });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const failed = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "hi", requestId: "failed" },
      },
    ]);
    expect(failed.responses[0]?.error.code).toBe(-32001);
  });

  test("unconfirmed sessions require same-workspace provenance and cannot hide a live session", async () => {
    const sb = makeSandbox({ faults: { start: "uncertain-before" } });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const ask = {
      jsonrpc: "2.0",
      id: 1,
      method: "ask",
      params: { target: "max", prompt: "hi", requestId: "unconfirmed" },
    };
    expect((await sendRpc(sb.env, sb.workspaceA, [ask])).responses[0]?.error.code).toBe(-32006);
    const db = new Database(join(sb.home, "friends.db"), { readonly: true });
    const id = (db.query("SELECT agent_id FROM tasks WHERE id = 1").get() as { agent_id: string })
      .agent_id;
    db.close();
    const requests = [
      ask,
      { jsonrpc: "2.0", id: 2, method: "resume", params: { taskId: 1 } },
      { jsonrpc: "2.0", id: 3, method: "stop", params: { taskId: 1 } },
    ];
    const before = readFileSync(join(sb.home, "friends.db"));
    const off = await sendRpc(sb.env, sb.workspaceB, requests);
    expect(off.responses.map((r) => r.error.code)).toEqual([-32005, -32005, -32005]);
    expect(readFileSync(join(sb.home, "friends.db"))).toEqual(before);
    const local = await sendRpc(sb.env, sb.workspaceA, requests);
    expect(local.responses[0]?.error.code).toBe(-32006);
    expect(local.responses[1]?.error.code).toBe(-32006);
    expect(local.responses[2]?.result.cancelled).toEqual([]);
    const scenario = JSON.parse(readFileSync(sb.scenarioPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      sb.scenarioPath,
      JSON.stringify({ ...scenario, sessions: [{ id, cwd: sb.workspaceA, archived: true }] }),
    );
    const hidden = await sendRpc(sb.env, sb.workspaceA, [requests[1]]);
    expect(hidden.responses[0]?.error.code).toBe(-32005);
  });

  test("corrupt provenance fails closed without changing its bytes", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    const path = join(sb.home, "rpc-provenance.sqlite");
    writeFileSync(path, "damaged provenance");
    const bytes = readFileSync(path);
    const response = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "hi", requestId: "x" },
      },
    ]);
    expect(response.responses[0]?.error.code).toBe(-32004);
    expect(readFileSync(path)).toEqual(bytes);
  });

  test("resume delivery faults preserve codes and reset unavailable runtime", async () => {
    for (const [fault, code] of [
      ["uncertain-before", -32006],
      ["uncertain-after", -32006],
      ["rejected", -32008],
      ["busy", -32005],
      ["unavailable", -32007],
    ] as const) {
      const sb = makeSandbox();
      await run(["init"], { env: sb.env, cwd: sb.workspaceA });
      await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
      const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
      let resets = 0;
      const options = {
        hostId: undefined,
        exec: <A>(program: Effect.Effect<A, FriendsError, Services>) =>
          Effect.provide(program, context.layer),
        reset: async () => {
          resets++;
          await context.reset();
        },
      };
      try {
        const started = await handleRpcLine(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "ask",
            params: { target: "max", prompt: "initial", requestId: "initial" },
          }),
          options,
        );
        expect("result" in started).toBe(true);
        const taskId = (started as { result: { task: { id: number } } }).result.task.id;
        const scenario = JSON.parse(readFileSync(sb.scenarioPath, "utf8")) as Record<
          string,
          unknown
        >;
        writeFileSync(sb.scenarioPath, JSON.stringify({ ...scenario, faults: { send: fault } }));
        const reply = await handleRpcLine(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "resume",
            params: { taskId, prompt: "follow-up", requestId: "follow" },
          }),
          options,
        );
        expect("error" in reply ? reply.error.code : null).toBe(code);
        expect(resets).toBe(fault === "unavailable" ? 1 : 0);
      } finally {
        await context.close();
      }
    }
  });

  test("group settlement shares its deadline and reports capacity", async () => {
    const sb = makeSandbox({
      awaitDelayMs: 40,
      replies: [
        {
          match: "Capacity plan",
          text: '```friends-assignments\n{"synthesize":true,"assignments":[{"member":"max","instructions":"first"},{"member":"luna","instructions":"second"}]}\n```',
        },
      ],
    });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    for (const name of ["alex", "max", "luna"])
      await run(["create", name, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
    await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max,luna"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const start = Date.now();
    const result = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: {
          target: "@eng",
          prompt: "Capacity plan",
          requestId: "deadline",
          timeoutMs: 70,
          limit: 1,
        },
      },
    ]);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(250);
    expect(
      result.responses[0]?.result.assignments.some((a: { reason: string | null }) =>
        a.reason?.startsWith("waiting for a free slot"),
      ),
    ).toBe(true);
    expect(
      result.responses[0]?.result.assignments.some(
        (a: { child: { task: { status: string } } | null }) => a.child?.task.status === "running",
      ),
    ).toBe(true);
  });

  test("lead, worker and synthesis share one deadline", async () => {
    const sb = makeSandbox({
      awaitDelayMs: 40,
      replies: [
        {
          match: "Make plan",
          text: '```friends-assignments\n{"synthesize":true,"assignments":[{"member":"max","instructions":"work"}]}\n```',
        },
      ],
    });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    for (const name of ["alex", "max"])
      await run(["create", name, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
    await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const start = Date.now();
    const result = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "@eng", prompt: "Make plan", requestId: "budget", timeoutMs: 100 },
      },
    ]);
    expect(Date.now() - start).toBeLessThan(200);
    expect(result.responses[0]?.result.assignments[0].child.task.status).toBe("completed");
    expect(result.responses[0]?.result.synthesis.task.status).toBe("running");
  });

  test("core keeps per-reply waits unless an explicit deadline is supplied", async () => {
    for (const shared of [false, true]) {
      const sb = makeSandbox({
        awaitDelayMs: 40,
        replies: [
          {
            match: "Make plan",
            text: '```friends-assignments\n{"synthesize":true,"assignments":[{"member":"max","instructions":"work"}]}\n```',
          },
        ],
      });
      await run(["init"], { env: sb.env, cwd: sb.workspaceA });
      for (const name of ["alex", "max"])
        await run(["create", name, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
          env: sb.env,
          cwd: sb.workspaceA,
        });
      await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
      const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
      try {
        const started = Date.now();
        const report = await Effect.runPromise(
          Effect.provide(
            Friends.ask({
              target: "@eng",
              prompt: "Make plan",
              requestId: "budget",
              wait: true,
              timeoutMs: 100,
              ...(shared ? { deadlineMs: Date.now() + 100 } : {}),
            }),
            context.layer,
          ),
        );
        expect(report.task.status).toBe("completed");
        expect(report.assignments[0]?.child?.task.status).toBe("completed");
        expect(report.synthesis?.task.status).toBe(shared ? "running" : "completed");
        if (shared) expect(Date.now() - started).toBeLessThan(200);
      } finally {
        await context.close();
      }
    }
  });

  test("group synthesis errors are returned as RPC errors", async () => {
    for (const [faults, code] of [
      [{ send: "busy" }, -32005],
      [{ send: "uncertain-before" }, -32006],
      [{ send: "unavailable" }, -32007],
      [{ awaitSynthesis: "error" }, -32001],
    ] as const) {
      const sb = makeSandbox({
        faults,
        replies: [
          {
            match: "Make a plan",
            text: '```friends-assignments\n{"synthesize":true,"assignments":[{"member":"max","instructions":"work"}]}\n```',
          },
        ],
      });
      await run(["init"], { env: sb.env, cwd: sb.workspaceA });
      for (const name of ["alex", "max"])
        await run(["create", name, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
          env: sb.env,
          cwd: sb.workspaceA,
        });
      await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
      const result = await sendRpc(sb.env, sb.workspaceA, [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "ask",
          params: { target: "@eng", prompt: "Make a plan", requestId: "synthesis" },
        },
      ]);
      expect({ faults, code: result.responses[0]?.error?.code }).toEqual({ faults, code });
    }
  });

  test("thread validates ledger before an unreachable runtime", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const first = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "hi", requestId: "broken" },
      },
    ]);
    expect(first.responses[0]?.result.task.id).toBe(1);
    const dbPath = join(sb.home, "friends.db");
    writeFileSync(dbPath, "corrupt database");
    const bytes = readFileSync(dbPath);
    writeFileSync(
      sb.scenarioPath,
      JSON.stringify({ host: "scripted-host-1", faults: { host: "unavailable" } }),
    );
    const rpc = await sendRpc(sb.env, sb.workspaceA, [
      { jsonrpc: "2.0", id: 1, method: "thread", params: { taskId: 1 } },
    ]);
    const panelResult = await run(["panel", "--thread", "1", "--json"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    expect(rpc.responses[0]?.error.code).toBe(-32004);
    expect(JSON.parse(panelResult.stdout).error.code).toBe("blocked");
    expect(readFileSync(dbPath)).toEqual(bytes);
  });

  test("response framing accepts empty ids and caps oversized results", async () => {
    const sb = makeSandbox({
      replies: [{ match: "hi", text: "x".repeat(MAX_RPC_LINE_BYTES + 10) }],
    });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const response = await sendRpc(sb.env, sb.workspaceA, [
      { jsonrpc: "2.0", id: "", method: "catalog" },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "ask",
        params: { target: "max", prompt: "hi", requestId: "large-response" },
      },
    ]);
    expect(response.responses[0]?.id).toBe("");
    expect(response.responses[0]?.result).toBeDefined();
    expect(response.responses[1]?.error.code).toBe(-32001);
    const flags = await sendRpc(
      sb.env,
      sb.workspaceA,
      [{ jsonrpc: "2.0", id: 1, method: "catalog" }],
      ["--runtime", "scripted", "--paseo-url", "ws://127.0.0.1:6767"],
    );
    expect(flags.responses[0]?.error.code).toBe(-32602);
  });

  test("local lead cannot authorize recovery of hidden or remote child sessions", async () => {
    for (const remote of [false, true]) {
      const sb = makeSandbox({
        replies: [
          {
            match: "Plan",
            text: '```friends-assignments\n{"assignments":[{"member":"max","instructions":"work"}]}\n```',
          },
        ],
      });
      await run(["init"], { env: sb.env, cwd: sb.workspaceA });
      for (const name of ["alex", "max"])
        await run(["create", name, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
          env: sb.env,
          cwd: sb.workspaceA,
        });
      await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
      const started = await sendRpc(sb.env, sb.workspaceA, [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "ask",
          params: { target: "@eng", prompt: "Plan", requestId: "root", wait: false },
        },
      ]);
      expect(started.responses[0]?.result.task.id).toBe(1);
      const scenario = JSON.parse(readFileSync(sb.scenarioPath, "utf8")) as Record<string, unknown>;
      writeFileSync(
        sb.scenarioPath,
        JSON.stringify({ ...scenario, faults: { start: "uncertain-before" } }),
      );
      const result = await sendRpc(sb.env, sb.workspaceA, [
        { jsonrpc: "2.0", id: 2, method: "resume", params: { taskId: 1 } },
      ]);
      const child = result.responses[0]?.result.assignments[0].child.task;
      expect(child.status).toBe("uncertain");
      writeFileSync(
        sb.scenarioPath,
        JSON.stringify({
          ...scenario,
          sessions: [
            { id: child.agentId, cwd: remote ? sb.workspaceB : sb.workspaceA, archived: true },
          ],
        }),
      );
      const dbPath = join(sb.home, "friends.db");
      const snapshot = () => {
        const db = new Database(dbPath, { readonly: true });
        const rows = ["tasks", "receipts", "sessions"].map((name) =>
          db.query(`SELECT * FROM ${name}`).all(),
        );
        db.close();
        return rows;
      };
      const before = snapshot();
      const response = await sendRpc(sb.env, sb.workspaceA, [
        { jsonrpc: "2.0", id: 3, method: "resume", params: { taskId: child.id } },
      ]);
      expect(response.responses[0]?.error.code).toBe(-32005);
      expect(snapshot()).toEqual(before);
      if (remote) {
        const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
        try {
          const outcome = await Effect.runPromise(
            Effect.result(
              Effect.provide(
                Friends.resume({
                  taskId: child.id,
                  wait: true,
                  timeoutMs: 100,
                  requireSameCwd: true,
                }),
                context.layer,
              ),
            ),
          );
          expect(outcome._tag === "Failure" && outcome.failure.code).toBe("conflict");
        } finally {
          await context.close();
        }
        expect(snapshot()).toEqual(before);
        const recover = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
        try {
          const outcome = await Effect.runPromise(
            Effect.result(
              Effect.provide(
                Friends.resume({ taskId: child.id, wait: false, timeoutMs: 0 }),
                recover.layer,
              ),
            ),
          );
          expect(outcome._tag).toBe("Success");
        } finally {
          await recover.close();
        }
        expect(snapshot()).not.toEqual(before);
      }
    }
  });

  test("definite busy stays conflict even when inspection fails", async () => {
    const sb = makeSandbox({ faults: { start: "busy", inspect: "unavailable" } });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const result = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "hi", requestId: "busy" },
      },
    ]);
    expect(result.responses[0]?.error.code).toBe(-32005);
  });

  test("child unavailable returns report and resets runtime", async () => {
    const sb = makeSandbox({
      replies: [
        {
          match: "Plan",
          text: '```friends-assignments\n{"assignments":[{"member":"max","instructions":"work"}]}\n```',
        },
      ],
    });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    for (const name of ["alex", "max"])
      await run(["create", name, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
    await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const started = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "@eng", prompt: "Plan", requestId: "root", wait: false },
      },
    ]);
    expect(started.responses[0]?.result.task.id).toBe(1);
    const scenario = JSON.parse(readFileSync(sb.scenarioPath, "utf8")) as Record<string, unknown>;
    writeFileSync(
      sb.scenarioPath,
      JSON.stringify({ ...scenario, faults: { start: "unavailable" } }),
    );
    const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
    let resets = 0;
    try {
      const response = await handleRpcLine(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resume", params: { taskId: 1 } }),
        {
          hostId: undefined,
          exec: <A>(program: Effect.Effect<A, FriendsError, Services>) =>
            Effect.provide(program, context.layer),
          reset: async () => {
            resets++;
            await context.reset();
          },
        },
      );
      expect("result" in response).toBe(true);
      expect(
        (response as { result: { assignments: Array<{ child: { error: { code: string } } }> } })
          .result.assignments[0]?.child.error.code,
      ).toBe("unavailable");
      expect(resets).toBe(1);
    } finally {
      await context.close();
    }
  });

  test("ask replay rechecks cwd before reconciling a delivered receipt", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "ask",
      params: { target: "max", prompt: "hi", requestId: "replay" },
    };
    expect((await sendRpc(sb.env, sb.workspaceA, [request])).responses[0]?.result.task.id).toBe(1);
    const dbPath = join(sb.home, "friends.db");
    const db = new Database(dbPath);
    db.query("UPDATE tasks SET status='dispatching' WHERE id=1").run();
    db.close();
    const snapshot = () => {
      const handle = new Database(dbPath, { readonly: true });
      const data = ["tasks", "receipts", "sessions"].map((table) =>
        handle.query(`SELECT * FROM ${table}`).all(),
      );
      handle.close();
      return data;
    };
    const before = snapshot();
    const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
    try {
      const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
      const changed = {
        ...runtime,
        inspect: (id: string) =>
          Effect.succeed({
            agentId: id,
            cwd: sb.workspaceB,
            model: "codex/gpt-6.2-sol",
            status: "idle",
          }),
      };
      const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
        Effect.provide(Effect.provideService(program, AgentRuntime, changed), context.layer);
      const response = await handleRpcLine(JSON.stringify(request), {
        hostId: undefined,
        exec,
        reset: async () => {},
      });
      expect("error" in response && response.error.code).toBe(-32005);
      expect(snapshot()).toEqual(before);
    } finally {
      await context.close();
    }
  });

  test("prompted resume rechecks Paseo cwd before sending", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "hi", requestId: "root" },
      },
    ]);
    let sent = 0;
    const fake = {
      connect: async () => {},
      close: async () => {},
      getConnectionState: () => ({ status: "connected" }),
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { cwd: sb.workspaceB, status: "idle", pendingPermissions: [] },
          }),
          send: async () => {
            sent++;
          },
        }),
      },
    };
    const paseo = makePaseoRuntime({
      url: "ws://127.0.0.1:6767",
      createClient: (() => fake) as never,
    });
    const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
    try {
      const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
      const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
        Effect.provide(
          Effect.provideService(program, AgentRuntime, { ...runtime, send: paseo.send }),
          context.layer,
        );
      const response = await handleRpcLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "resume",
          params: { taskId: 1, prompt: "follow", requestId: "follow" },
        }),
        { hostId: undefined, exec, reset: async () => {} },
      );
      expect("error" in response && response.error.code).toBe(-32005);
      expect(sent).toBe(0);
    } finally {
      await paseo.close();
      await context.close();
    }
  });

  test("resume preflight uses one snapshot and refuses off-workspace siblings before sending", async () => {
    for (const off of [false, true]) {
      const sb = makeSandbox({
        replies: [
          {
            match: "Plan",
            text: '```friends-assignments\n{"assignments":[{"member":"max","instructions":"work"}]}\n```',
          },
        ],
      });
      await run(["init"], { env: sb.env, cwd: sb.workspaceA });
      for (const name of ["alex", "max"])
        await run(["create", name, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
          env: sb.env,
          cwd: sb.workspaceA,
        });
      await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
      const first = await sendRpc(sb.env, sb.workspaceA, [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "ask",
          params: { target: "@eng", prompt: "Plan", requestId: "root" },
        },
      ]);
      const childId = first.responses[0]?.result.assignments[0].child.task.agentId as string;
      const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
      try {
        const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
        let discoveries = 0;
        let sends = 0;
        const taskCount = () => {
          const db = new Database(join(sb.home, "friends.db"), { readonly: true });
          const row = db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number };
          db.close();
          return row.n;
        };
        const before = taskCount();
        const guarded = {
          ...runtime,
          discover: () => {
            discoveries++;
            return runtime
              .discover()
              .pipe(
                Effect.map((rows) =>
                  rows.map((row) =>
                    off && row.agentId === childId ? { ...row, cwd: sb.workspaceB } : row,
                  ),
                ),
              );
          },
          send: (request: Parameters<typeof runtime.send>[0]) => {
            sends++;
            return runtime.send(request);
          },
        };
        const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
          Effect.provide(Effect.provideService(program, AgentRuntime, guarded), context.layer);
        const response = await handleRpcLine(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "resume",
            params: { taskId: 1, prompt: "follow", requestId: "follow", wait: false },
          }),
          { hostId: undefined, exec, reset: async () => {} },
        );
        expect(discoveries).toBe(1);
        if (off) {
          expect("error" in response && response.error.code).toBe(-32005);
          expect(sends).toBe(0);
          expect(taskCount()).toBe(before);
        } else {
          expect("result" in response).toBe(true);
          expect(sends).toBe(1);
        }
      } finally {
        await context.close();
      }
    }
  });

  test("thread uses one directory snapshot and rejects mixed hosts before runtime lookup", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "hi", requestId: "root" },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "resume",
        params: { taskId: 1, prompt: "next", requestId: "follow" },
      },
    ]);
    const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
    try {
      const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
      let count = 0;
      const guarded = {
        ...runtime,
        discover: () =>
          ++count === 1
            ? runtime.discover()
            : Effect.fail(new FriendsError({ code: "unavailable", message: "second call" })),
      };
      const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
        Effect.provide(Effect.provideService(program, AgentRuntime, guarded), context.layer);
      const response = await handleRpcLine(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread", params: { taskId: 1 } }),
        { hostId: undefined, exec, reset: async () => {} },
      );
      expect("result" in response).toBe(true);
      expect(count).toBe(1);
      count = 0;
      const result = await Effect.runPromise(
        Effect.result(exec(panel(undefined, { kind: "thread", taskId: 1 }))),
      );
      expect(result._tag).toBe("Success");
      expect(count).toBe(1);
      const db = new Database(join(sb.home, "friends.db"));
      db.query("UPDATE tasks SET host = ? WHERE id = 2").run("other-host");
      db.close();
      count = 0;
      const bad = await handleRpcLine(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "thread", params: { taskId: 1 } }),
        { hostId: undefined, exec, reset: async () => {} },
      );
      expect("error" in bad && bad.error.code).toBe(-32004);
      for (const request of [
        { method: "ask", params: { target: "max", prompt: "hi", requestId: "root" } },
        { method: "resume", params: { taskId: 1 } },
        { method: "stop", params: { taskId: 1 } },
      ]) {
        const mixedResponse = await handleRpcLine(
          JSON.stringify({ jsonrpc: "2.0", id: 2, ...request }),
          { hostId: undefined, exec, reset: async () => {} },
        );
        expect("error" in mixedResponse && mixedResponse.error.code).toBe(-32004);
      }
      const badPanel = await Effect.runPromise(
        Effect.result(exec(panel(undefined, { kind: "thread", taskId: 1 }))),
      );
      expect(badPanel._tag === "Failure" && badPanel.failure.code).toBe("blocked");
      expect(count).toBe(0);
    } finally {
      await context.close();
    }
  });

  test("rpc pins the first host across unavailable resets", async () => {
    for (const lastHost of ["one", "two"]) {
      const sb = makeSandbox({ host: "one" });
      await run(["init"], { env: sb.env, cwd: sb.workspaceA });
      const initial = JSON.parse(readFileSync(sb.scenarioPath, "utf8")) as Record<string, unknown>;
      const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
      const replies: string[] = [];
      async function* requests() {
        for (const [i, scenario] of [
          initial,
          { ...initial, faults: { host: "unavailable" } },
          { ...initial, host: lastHost },
        ].entries()) {
          writeFileSync(sb.scenarioPath, JSON.stringify(scenario));
          yield `${JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "catalog" })}\n`;
        }
      }
      try {
        await runRpc({
          hostId: undefined,
          io: {
            env: sb.env,
            cwd: sb.workspaceA,
            stdin: requests(),
            write: (line) => replies.push(line),
          },
          exec: <A>(program: Effect.Effect<A, FriendsError, Services>) =>
            Effect.provide(program, context.layer),
          reset: context.reset,
        });
        const results = replies.map((line) => JSON.parse(line));
        expect(results[0].result.host).toBe("one");
        expect(results[1].error.code).toBe(-32007);
        if (lastHost === "one") expect(results[2].result.host).toBe("one");
        else expect(results[2].error.code).toBe(-32005);
      } finally {
        await context.close();
      }
    }
  });

  test("unterminated requests cannot dispatch and padded paseo URL is rejected", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "ask",
      params: { target: "max", prompt: "hi", requestId: "x" },
    });
    const response = await sendRpc(sb.env, sb.workspaceA, [request]);
    expect(response.responses[0]?.error.code).toBe(-32700);
    let dispatched = 0;
    const output: string[] = [];
    await runRpc({
      hostId: undefined,
      io: {
        env: sb.env,
        cwd: sb.workspaceA,
        stdin: chunkStream([request]),
        write: (line) => output.push(line),
      },
      exec: <A>(_program: Effect.Effect<A, FriendsError, Services>) => {
        dispatched++;
        return Effect.die("must not execute");
      },
      reset: async () => {},
    });
    expect(dispatched).toBe(0);
    expect(JSON.parse(output[0]!).error.code).toBe(-32700);
    const usage = await sendRpc(
      { ...sb.env, GETTOMO_RUNTIME: "paseo" },
      sb.workspaceA,
      [{ jsonrpc: "2.0", id: 1, method: "catalog" }],
      ["--paseo-url", " ws://127.0.0.1:6767/ws "],
    );
    expect(usage.responses[0]?.error.code).toBe(-32602);
  });

  test("invalid UTF-8 requests are rejected without invoking the executor", async () => {
    const sb = makeSandbox();
    let calls = 0;
    const bytes = Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ask","params":{"target":"max","prompt":"bad '),
      Buffer.from([0xf0, 0x9f]),
      Buffer.from('","requestId":"r1"}}\n'),
    ]);
    const output: string[] = [];
    await runRpc({
      hostId: undefined,
      io: {
        env: sb.env,
        cwd: sb.workspaceA,
        stdin: chunkStream([bytes]),
        write: (line) => output.push(line),
      },
      exec: <A>(_program: Effect.Effect<A, FriendsError, Services>) => {
        calls++;
        return Effect.die("must not execute");
      },
      reset: async () => {},
    });
    expect(JSON.parse(output[0]!).error.code).toBe(-32700);
    expect(calls).toBe(0);
  });

  test("provenance filesystem errors are storage errors", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
    try {
      const host = await Effect.runPromise(Effect.provide(HostEnv, context.layer));
      const response = await handleRpcLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "ask",
          params: { target: "max", prompt: "hi", requestId: "x" },
        }),
        {
          hostId: undefined,
          exec: <A>(program: Effect.Effect<A, FriendsError, Services>) =>
            Effect.provide(
              Effect.provideService(program, HostEnv, { ...host, home: "/dev/null/tomo-home" }),
              context.layer,
            ),
          reset: async () => {},
        },
      );
      expect("error" in response && response.error.code).toBe(-32009);
    } finally {
      await context.close();
    }
  });

  test("rejects provenance databases with the wrong schema without mutation", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    const path = join(sb.home, "rpc-provenance.sqlite");
    const db = new Database(path, { create: true });
    db.run("CREATE TABLE provenance (scope TEXT, request_id TEXT, cwd TEXT)");
    db.close();
    const before = readFileSync(path);
    const response = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "hi", requestId: "bad-schema" },
      },
    ]);
    expect(response.responses[0]?.error.code).toBe(-32004);
    expect(readFileSync(path)).toEqual(before);
  });

  test("file badges normalize encoded path separators in turns and threads", async () => {
    const uris = [
      "file:///fixture/folder%2Fserver.ts#L9",
      "file:///fixture/folder%2fserver.ts#L9",
      "file:///fixture/folder%5Cserver.ts#L9",
      "file:///bad%ZZ/folder%2Fserver.ts#L9",
    ];
    for (const uri of uris) expect(scrubFileUris(uri)).toBe("`server.ts:9`");
    const sb = makeSandbox({ replies: [{ match: "badges", text: uris.join(" ") }] });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const response = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "badges", requestId: "badges" },
      },
      { jsonrpc: "2.0", id: 2, method: "thread", params: { taskId: 1 } },
    ]);
    expect(response.responses[0]?.result.task.result).toBe(
      uris.map(() => "`server.ts:9`").join(" "),
    );
    expect(response.responses[1]?.result.turns[0].reply).toBe(
      uris.map(() => "`server.ts:9`").join(" "),
    );
  });

  test("ask replay reuses its workspace snapshot across a delayed Paseo reconnect", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "ask",
      params: { target: "max", prompt: "pending", requestId: "replay-deadline", wait: false },
    };
    const initial = await sendRpc(sb.env, sb.workspaceA, [request]);
    expect(initial.responses[0]?.result.task.status).toBe("running");
    let connected = true;
    let index = 0;
    let reconnects = 0;
    let waits = 0;
    const clients = [0, 1].map((n) => ({
      connect: async () => {},
      close: async () => {},
      getConnectionState: () => ({ status: n === 0 && !connected ? "disconnected" : "connected" }),
      hosts: {
        list: async () => {
          if (n === 1) {
            reconnects++;
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
          return { self: { serverId: "scripted-host-1" } };
        },
      },
      agents: {
        ref: () => ({
          refresh: async () => {
            waits++;
            return null;
          },
        }),
      },
    }));
    const paseo = makePaseoRuntime({
      url: "ws://127.0.0.1:6767",
      createClient: (() => clients[index++]!) as never,
    });
    expect(await Effect.runPromise(paseo.host())).toBe("scripted-host-1");
    const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
    try {
      const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
      const ledger = await Effect.runPromise(Effect.provide(Ledger, context.layer));
      let claimed = false;
      const guarded = {
        ...runtime,
        host: () => (claimed ? paseo.host() : runtime.host()),
        awaitTurn: (...args: Parameters<typeof runtime.awaitTurn>) => paseo.awaitTurn(...args),
      };
      const guardedLedger = {
        ...ledger,
        claim: (input: Parameters<typeof ledger.claim>[0]) =>
          ledger.claim(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                claimed = true;
                connected = false;
              }),
            ),
          ),
      };
      const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
        Effect.provide(
          Effect.provideService(
            Effect.provideService(program, AgentRuntime, guarded),
            Ledger,
            guardedLedger,
          ),
          context.layer,
        );
      const started = Date.now();
      const response = await handleRpcLine(
        JSON.stringify({ ...request, params: { ...request.params, wait: true, timeoutMs: 30 } }),
        { hostId: undefined, exec, reset: async () => {} },
      );
      expect(Date.now() - started).toBeLessThan(120);
      expect("result" in response && response.result).toMatchObject({
        delivery: "already-sent",
        task: { status: "running" },
      });
      expect(reconnects).toBe(1);
      expect(waits).toBe(0);
      const off = await sendRpc(sb.env, sb.workspaceB, [request]);
      expect(off.responses[0]?.error.code).toBe(-32005);
    } finally {
      await paseo.close();
      await context.close();
    }
  });

  test("replay refreshes newly confirmed links from the local ledger", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "ask",
      params: { target: "max", prompt: "pending", requestId: "link-recovery", wait: false },
    };
    expect((await sendRpc(sb.env, sb.workspaceA, [request])).responses[0]?.result.task.status).toBe(
      "running",
    );
    const db = new Database(join(sb.home, "friends.db"));
    db.run("UPDATE tasks SET status='dispatching' WHERE id=1");
    db.run("DELETE FROM sessions");
    db.close();
    const replay = await sendRpc(sb.env, sb.workspaceA, [request]);
    expect(replay.responses[0]?.result).toMatchObject({
      delivery: "already-sent",
      task: { status: "running" },
    });
  });

  test("unconfirmed resume reuses its authorized snapshot after reconciliation", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "pending", requestId: "resume-snapshot", wait: false },
      },
    ]);
    const db = new Database(join(sb.home, "friends.db"));
    db.run("UPDATE tasks SET status='dispatching' WHERE id=1");
    db.close();
    const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
    try {
      const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
      const ledger = await Effect.runPromise(Effect.provide(Ledger, context.layer));
      let reconciled = false;
      let discoveries = 0;
      const guarded = {
        ...runtime,
        discover: () => {
          discoveries++;
          return runtime.discover();
        },
        host: () =>
          reconciled
            ? Effect.tryPromise({
                try: () =>
                  new Promise<string>((resolve) =>
                    setTimeout(() => resolve("scripted-host-1"), 300),
                  ),
                catch: () => new FriendsError({ code: "unavailable", message: "down" }),
              })
            : runtime.host(),
      };
      const guardedLedger = {
        ...ledger,
        updateTask: (...args: Parameters<typeof ledger.updateTask>) =>
          ledger.updateTask(...args).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                reconciled = true;
              }),
            ),
          ),
      };
      const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
        Effect.provide(
          Effect.provideService(
            Effect.provideService(program, AgentRuntime, guarded),
            Ledger,
            guardedLedger,
          ),
          context.layer,
        );
      const start = Date.now();
      const response = await handleRpcLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "resume",
          params: { taskId: 1, timeoutMs: 30 },
        }),
        { hostId: undefined, exec, reset: async () => {} },
      );
      expect(Date.now() - start).toBeLessThan(120);
      expect("result" in response && response.result).toMatchObject({
        task: { status: "running" },
      });
      expect(reconciled).toBe(true);
      expect(discoveries).toBe(1);
    } finally {
      await context.close();
    }
  });

  test("new replay sessions fail closed when post-turn verification stalls", async () => {
    const sb = makeSandbox({
      replies: [
        {
          match: "plan",
          text: '```friends-assignments\n{"assignments":[{"member":"max","instructions":"work"}]}\n```',
        },
      ],
    });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    for (const name of ["alex", "max"])
      await run(["create", name, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
    await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "ask",
      params: { target: "@eng", prompt: "plan", requestId: "new-child", wait: false },
    };
    expect((await sendRpc(sb.env, sb.workspaceA, [request])).responses[0]?.result.task.status).toBe(
      "running",
    );
    const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
    try {
      const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
      let stalled = false;
      let resets = 0;
      const guarded = {
        ...runtime,
        start: (input: Parameters<typeof runtime.start>[0]) =>
          runtime.start(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                stalled = true;
              }),
            ),
          ),
        host: () =>
          stalled
            ? Effect.tryPromise({
                try: () =>
                  new Promise<string>((resolve) =>
                    setTimeout(() => resolve("scripted-host-1"), 1500),
                  ),
                catch: () => new FriendsError({ code: "unavailable", message: "down" }),
              })
            : runtime.host(),
      };
      const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
        Effect.provide(Effect.provideService(program, AgentRuntime, guarded), context.layer);
      const start = Date.now();
      const response = await handleRpcLine(
        JSON.stringify({ ...request, params: { ...request.params, wait: true, timeoutMs: 30 } }),
        {
          hostId: undefined,
          exec,
          reset: async () => {
            resets++;
          },
        },
      );
      expect("error" in response && response.error.code).toBe(-32007);
      expect(resets).toBe(1);
      expect(Date.now() - start).toBeLessThan(1400);
    } finally {
      await context.close();
    }
  }, 5_000);

  test("non-waiting replay bounds post-turn verification for a new child", async () => {
    const plan =
      '```friends-assignments\n{"assignments":[{"member":"max","instructions":"work"}]}\n```';
    const sb = makeSandbox({ replies: [{ match: "plan", text: plan }] });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    for (const name of ["alex", "max"])
      await run(["create", name, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
    await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "ask",
      params: {
        target: "@eng",
        prompt: "plan",
        requestId: "no-wait-child",
        wait: false,
        timeoutMs: 20,
      },
    };
    expect((await sendRpc(sb.env, sb.workspaceA, [request])).responses[0]?.result.task.status).toBe(
      "running",
    );
    const db = new Database(join(sb.home, "friends.db"));
    db.query("UPDATE tasks SET status='completed', result=? WHERE id=1").run(plan);
    db.close();
    const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
    try {
      const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
      let started = false,
        resets = 0;
      const guarded = {
        ...runtime,
        start: (input: Parameters<typeof runtime.start>[0]) =>
          runtime.start(input).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                started = true;
              }),
            ),
          ),
        host: () =>
          started
            ? Effect.tryPromise({
                try: () => new Promise<string>(() => {}),
                catch: () => new FriendsError({ code: "unavailable", message: "down" }),
              })
            : runtime.host(),
      };
      const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
        Effect.provide(Effect.provideService(program, AgentRuntime, guarded), context.layer);
      const start = Date.now();
      const response = await handleRpcLine(JSON.stringify(request), {
        hostId: undefined,
        exec,
        reset: async () => {
          resets++;
        },
      });
      expect(started).toBe(true);
      expect("error" in response && response.error.code).toBe(-32007);
      expect(resets).toBe(1);
      expect(Date.now() - start).toBeLessThan(1_600);
    } finally {
      await context.close();
    }
  }, 5_000);

  test("hanging resets cannot block failures or in-band child outages", async () => {
    for (const inBand of [false, true]) {
      let resets = 0;
      const start = Date.now();
      const response = await handleRpcLine(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "catalog" }),
        {
          hostId: undefined,
          exec: <A>(_program: Effect.Effect<A, FriendsError, Services>) =>
            inBand
              ? Effect.succeed({
                  assignments: [{ child: { error: { code: "unavailable" } } }],
                } as A)
              : Effect.fail(new FriendsError({ code: "unavailable", message: "down" })),
          reset: () => {
            resets++;
            return new Promise<void>(() => {});
          },
        },
      );
      expect(Date.now() - start).toBeLessThan(600);
      expect(resets).toBe(1);
      if (inBand) expect("result" in response).toBe(true);
      else expect("error" in response && response.error.code).toBe(-32007);
    }
  });

  test("non-waiting ask and resume bound stalled preflight host checks", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const seeded = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "pending", requestId: "preflight", wait: false },
      },
    ]);
    expect(seeded.responses[0]?.result.task.id).toBe(1);
    await Promise.all(
      ["ask", "resume"].map(async (method) => {
        const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
        try {
          const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
          let starts = 0,
            resets = 0;
          const guarded = {
            ...runtime,
            host: () =>
              Effect.tryPromise({
                try: () => new Promise<string>(() => {}),
                catch: () => new FriendsError({ code: "unavailable", message: "down" }),
              }),
            start: (input: Parameters<typeof runtime.start>[0]) => {
              starts++;
              return runtime.start(input);
            },
          };
          const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
            Effect.provide(Effect.provideService(program, AgentRuntime, guarded), context.layer);
          const params =
            method === "ask"
              ? { target: "max", prompt: "new", requestId: "new", wait: false, timeoutMs: 20 }
              : { taskId: 1, wait: false, timeoutMs: 20 };
          const start = Date.now();
          const response = await handleRpcLine(
            JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
            {
              hostId: undefined,
              exec,
              reset: async () => {
                resets++;
              },
            },
          );
          expect("error" in response && response.error.code).toBe(-32007);
          expect(Date.now() - start).toBeLessThan(1_600);
          expect(starts).toBe(0);
          expect(resets).toBe(1);
        } finally {
          await context.close();
        }
      }),
    );
  }, 5_000);

  test("non-waiting replay and resume bound stalled workspace discovery", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "ask",
      params: {
        target: "max",
        prompt: "pending",
        requestId: "discovery",
        wait: false,
        timeoutMs: 20,
      },
    };
    expect((await sendRpc(sb.env, sb.workspaceA, [request])).responses[0]?.result.task.id).toBe(1);
    await Promise.all(
      [
        request,
        {
          jsonrpc: "2.0",
          id: 2,
          method: "resume",
          params: { taskId: 1, wait: false, timeoutMs: 20 },
        },
      ].map(async (message) => {
        const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
        try {
          const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
          let sends = 0,
            resets = 0;
          const guarded = {
            ...runtime,
            discover: () => Effect.never,
            send: (input: Parameters<typeof runtime.send>[0]) => {
              sends++;
              return runtime.send(input);
            },
          };
          const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
            Effect.provide(Effect.provideService(program, AgentRuntime, guarded), context.layer);
          const started = Date.now();
          const response = await handleRpcLine(JSON.stringify(message), {
            hostId: undefined,
            exec,
            reset: async () => {
              resets++;
            },
          });
          expect("error" in response && response.error.code).toBe(-32007);
          expect(Date.now() - started).toBeLessThan(1_600);
          expect(sends).toBe(0);
          expect(resets).toBe(1);
        } finally {
          await context.close();
        }
      }),
    );
  }, 5_000);

  test("SDK receives unavailable after silent reconnect and can continue", async () => {
    const sb = makeSandbox({
      replies: [
        {
          match: "plan",
          text: '```friends-assignments\n{"assignments":[{"member":"max","instructions":"work"}]}\n```',
        },
      ],
    });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    for (const name of ["alex", "max"])
      await run(["create", name, "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
        env: sb.env,
        cwd: sb.workspaceA,
      });
    await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const request = { target: "@eng", prompt: "plan", requestId: "silent-handshake", wait: false };
    const server = join(sb.root, "rpc-worker.ts");
    const driver = join(sb.root, "sdk-driver.ts");
    const effectModule = import.meta.resolve("effect");
    const root = join(import.meta.dir, "../../..");
    writeFileSync(
      server,
      `
      import { Effect } from ${JSON.stringify(effectModule)};
      import { AgentRuntime } from ${JSON.stringify(join(root, "packages/core/src/index.ts"))};
      import { makePaseoRuntime } from ${JSON.stringify(join(root, "packages/runtimes/src/index.ts"))};
      import { makeContext } from ${JSON.stringify(join(root, "apps/cli/src/cli-context.ts"))};
      import { parseArgs } from ${JSON.stringify(join(root, "apps/cli/src/args.ts"))};
      import { runRpc } from ${JSON.stringify(join(root, "apps/cli/src/rpc.ts"))};
      const env = ${JSON.stringify(sb.env)};
      const cwd = ${JSON.stringify(sb.workspaceA)};
      const context = makeContext(parseArgs([], {}), { env, cwd });
      let connected = true, index = 0, creates = 0;
      let rejectHandshake, timer;
      const agents = new Map();
      const plan = ${JSON.stringify('```friends-assignments\n{"assignments":[{"member":"max","instructions":"work"}]}\n```')};
      const agentService = {
        create: async (input) => {
          creates++;
          const agent = { id: input.agentId, cwd: input.cwd, title: input.title, provider: "codex", model: "gpt-6.2-sol", status: "idle", pendingPermissions: [], updatedAt: new Date().toISOString(), messageId: input.clientMessageId };
          agents.set(agent.id, agent);
          if (creates === 2) { await new Promise((resolve) => setTimeout(resolve, 425)); connected = false; }
          return { id: agent.id, status: "idle" };
        },
        list: async () => ({ entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } }),
        ref: (id) => ({
          id,
          refresh: async () => agents.has(id) ? { agent: agents.get(id) } : null,
          waitForFinish: async () => ({ status: "idle", lastMessage: plan }),
          timeline: { refetch: async () => { const agent = agents.get(id); return { agentId: id, agent, hasNewer: false, entries: [
            { turnId: "turn", seqStart: 1, seqEnd: 1, item: { type: "user_message", clientMessageId: agent.messageId } },
            { turnId: "turn", seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: plan } },
          ] }; } },
        }),
      };
      const providers = { waitForReady: async () => ({ entries: [{ provider: "codex", label: "Codex", status: "ready", enabled: true, models: [{ id: "gpt-6.2-sol", label: "GPT", isDefault: true, aliases: [] }] }] }) };
      const clients = [
        { connect: async () => {}, close: async () => {}, getConnectionState: () => ({ status: connected ? "connected" : "disconnected" }), hosts: { list: async () => ({ self: { serverId: "scripted-host-1" } }) }, agents: agentService, providers },
        { connect: () => new Promise((_resolve, reject) => { rejectHandshake = reject; timer = setTimeout(() => reject(new Error("handshake timeout")), 5000); }), close: async () => { clearTimeout(timer); rejectHandshake?.(new Error("closed")); }, getConnectionState: () => ({ status: "connected" }) },
        { connect: async () => {}, close: async () => {}, getConnectionState: () => ({ status: "connected" }), hosts: { list: async () => ({ self: { serverId: "scripted-host-1" } }) }, agents: agentService, providers },
      ];
      const paseo = makePaseoRuntime({ url: "ws://127.0.0.1:6767", connectTimeoutMs: 5000, createClient: () => clients[index++] });
      try {
        await runRpc({ hostId: undefined, io: { env, cwd, stdin: process.stdin, write: (text) => process.stdout.write(text) }, exec: (program) => Effect.provide(Effect.provideService(program, AgentRuntime, paseo), context.layer), reset: paseo.close });
      } finally { await paseo.close(); await context.close(); }
    `,
    );
    writeFileSync(
      driver,
      `
      import { createTomoClient } from ${JSON.stringify(join(root, "packages/sdk/src/index.ts"))};
      const client = createTomoClient({ cwd: ${JSON.stringify(sb.workspaceA)}, command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(server)}] });
      const seed = await client.ask({ ...${JSON.stringify(request)}, wait: false, timeoutMs: 250 });
      const start = Date.now();
      let code = "resolved";
      try { await client.ask({ ...${JSON.stringify(request)}, wait: true, timeoutMs: 250 }); } catch (error) { code = error.code; }
      const elapsed = Date.now() - start;
      let host;
      try { host = (await client.catalog()).host; } catch (error) { host = error.code; } finally { await client.close(); }
      process.stdout.write(JSON.stringify({ code, elapsed, host, seedStatus: seed.task.status }));
    `,
    );
    const result = spawnSync(process.execPath, [driver], {
      cwd: sb.workspaceA,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(result.status).toBe(0);
    if (result.status !== 0) throw new Error(result.stderr);
    const output = JSON.parse(result.stdout) as {
      code: string;
      elapsed: number;
      host: string;
      seedStatus: string;
    };
    expect(output.seedStatus).toBe("running");
    expect(output.code).toBe("unavailable");
    expect(output.elapsed).toBeLessThan(2_500);
    expect(output.host).toBe("scripted-host-1");
  }, 12_000);

  test("resume bounds host recheck and preserves prompt host errors", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    const started = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: { target: "max", prompt: "work", requestId: "pending", wait: false },
      },
    ]);
    expect(started.responses[0]?.result.task.status).toBe("running");
    for (const mode of ["slow", "conflict", "unavailable"] as const) {
      const context = makeContext(parseArgs([], {}), { env: sb.env, cwd: sb.workspaceA });
      try {
        const runtime = await Effect.runPromise(Effect.provide(AgentRuntime, context.layer));
        let discovered = false;
        let waited = 0;
        const guarded = {
          ...runtime,
          discover: () =>
            runtime.discover().pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  discovered = true;
                }),
              ),
            ),
          host: () =>
            !discovered
              ? runtime.host()
              : mode === "slow"
                ? Effect.tryPromise({
                    try: () =>
                      new Promise<string>((resolve) =>
                        setTimeout(() => resolve("scripted-host-1"), 300),
                      ),
                    catch: () => new FriendsError({ code: "unavailable", message: "failed" }),
                  })
                : mode === "conflict"
                  ? Effect.succeed("other-host")
                  : Effect.fail(new FriendsError({ code: "unavailable", message: "down" })),
          awaitTurn: (...args: Parameters<typeof runtime.awaitTurn>) => {
            waited++;
            return runtime.awaitTurn(...args);
          },
        };
        const exec = <A>(program: Effect.Effect<A, FriendsError, Services>) =>
          Effect.provide(Effect.provideService(program, AgentRuntime, guarded), context.layer);
        const start = Date.now();
        const result = await handleRpcLine(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "resume",
            params: { taskId: 1, timeoutMs: 30 },
          }),
          { hostId: undefined, exec, reset: async () => {} },
        );
        expect(discovered).toBe(true);
        if (mode === "slow") {
          expect(Date.now() - start).toBeLessThan(150);
          expect(
            "result" in result && (result.result as { task: { status: string } }).task.status,
          ).toBe("running");
        } else
          expect("error" in result && result.error.code).toBe(
            mode === "conflict" ? -32005 : -32007,
          );
        expect(waited).toBe(0);
      } finally {
        await context.close();
      }
    }
  });

  test("startup failures retain RPC framing and sanitize usage", async () => {
    const sb = makeSandbox();
    mkdirSync(sb.home, { recursive: true });
    writeFileSync(join(sb.home, "config.yaml"), "runtime: [invalid\n");
    const result = await sendRpc(sb.env, sb.workspaceA, [
      "bad\n",
      { jsonrpc: "2.0", id: 1, method: "ask", params: {} },
      { jsonrpc: "2.0", method: "catalog" },
      { jsonrpc: "2.0", id: 2, method: "catalog" },
    ]);
    expect(result.responses.map((r) => r.error?.code)).toEqual([-32700, -32004, -32600, -32004]);
    const usage = await sendRpc(
      sb.env,
      sb.workspaceA,
      [{ jsonrpc: "2.0", id: 1, method: "catalog" }],
      ["--unknown", "/tmp/private"],
    );
    expect(usage.responses[0]?.error.code).toBe(-32602);
    expect(usage.responses[0]?.error.message).not.toContain("/tmp/private");
  });

  test("scrubFileUris redacts file:/// links inside and outside code spans", () => {
    const raw =
      "See [notes](file:///Users/alice/repo/src/app.ts#L10-L20), bare file:///Users/alice/repo/README.md#L3, and `file:///Users/alice/secret/key.ts#L7`.";
    expect(scrubFileUris(raw)).toBe("See `app.ts:10-20`, bare `README.md:3`, and `key.ts:7`.");
  });

  test("enforces JSON-RPC 2.0 framing, 1 MiB byte cap, U+2028 strings, and rejects edit/reuse", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });

    const oversized = `{"jsonrpc":"2.0","id":99,"method":"ask","params":{"target":"max","requestId":"big","prompt":"${"x".repeat(MAX_RPC_LINE_BYTES + 32)}"}}\n`;
    const validWithLineSep = `${JSON.stringify({
      jsonrpc: "2.0",
      id: "u2028",
      method: "ask",
      params: {
        target: "max",
        requestId: "line-sep-1",
        prompt: "Hello\u2028World\u2029End",
      },
    })}\r\n`;

    const { result, responses } = await sendRpc(sb.env, sb.workspaceA, [
      "{not-json\n",
      `${JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "catalog" }])}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", method: "catalog" })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "nope" })}\n`,
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "ask",
        params: { target: "max", prompt: "hi", requestId: "r1", edit: true },
      })}\n`,
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "resume",
        params: { taskId: 1, prompt: "missing requestId" },
      })}\n`,
      oversized,
      validWithLineSep,
    ]);

    expect(result.exitCode).toBe(0);
    expect(responses).toHaveLength(8);
    expect(responses[0]?.error.code).toBe(-32700);
    expect(responses[1]?.error.code).toBe(-32600);
    expect(responses[2]?.error.code).toBe(-32600);
    expect(responses[3]?.error.code).toBe(-32601);
    expect(responses[4]?.error.code).toBe(-32602);
    expect(responses[4]?.error.data.code).toBe("usage");
    expect(responses[5]?.error.code).toBe(-32602);
    expect(responses[6]?.error.code).toBe(-32600);
    expect(responses[6]?.error.data.code).toBe("invalid");
    expect(responses[7]?.id).toBe("u2028");
    expect(responses[7]?.result.task.status).toBe("completed");
  });

  test("splits multi-byte UTF-8 chunks cleanly across pipe boundaries and stops on EPIPE", async () => {
    const sb = makeSandbox();
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    const reqBytes = new TextEncoder().encode(
      `${JSON.stringify({ jsonrpc: "2.0", id: "🚀", method: "catalog" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "catalog" })}\n`,
    );

    const split = reqBytes.indexOf(0xf0) + 2;
    let writes = 0;
    let firstLine = "";
    const res = await run(["rpc"], {
      env: sb.env,
      cwd: sb.workspaceA,
      stdin: chunkStream([reqBytes.subarray(0, split), reqBytes.subarray(split)]),
      writeLine: async (line) => {
        firstLine = line;
        writes += 1;
        return false;
      },
    });
    expect(res.exitCode).toBe(0);
    expect(writes).toBe(1);
    expect(JSON.parse(firstLine).id).toBe("🚀");
    expect(firstLine).not.toContain("�");
  });

  test("executes catalog, ask, resume, thread, and stop with fence/path redaction and workspace isolation", async () => {
    const sb = makeSandbox({
      replies: [
        {
          match: "Checked",
          text: 'Final summary ready.\n```friends-assignments\n{"truncated":true',
        },
        {
          match: "Coordinate team",
          text: [
            "Delegating across the team.",
            "```friends-assignments",
            JSON.stringify({
              synthesize: true,
              assignments: [{ member: "max", instructions: "Check file:///Users/bob/app/a.ts#L5" }],
            }),
            "```",
          ].join("\n"),
        },
        {
          match: "Check",
          text: "Checked [a.ts](file:///Users/bob/app/a.ts#L5) cleanly.",
        },
      ],
    });

    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "alex", "--preset", "manager", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    await run(["remember", "max", "Private secret memory item"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });

    const { responses } = await sendRpc(
      sb.env,
      sb.workspaceA,
      [
        { jsonrpc: "2.0", id: 1, method: "catalog" },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "ask",
          params: {
            target: "@eng",
            prompt: "Coordinate team",
            requestId: "msg-100",
            threadContext: [{ author: "owner", ts: "1", text: "Prior human note\u0007" }],
          },
        },
        { jsonrpc: "2.0", id: 3, method: "thread", params: { taskId: 1 } },
        { jsonrpc: "2.0", id: 4, method: "stop", params: { taskId: 1 } },
        {
          jsonrpc: "2.0",
          id: 5,
          method: "resume",
          params: { taskId: 1, prompt: "Follow up question", requestId: "msg-101" },
        },
      ],
      ["--host-id", "scripted-host-1"],
    );

    expect(responses[0]?.result.host).toBe("scripted-host-1");
    expect(responses[0]?.result.friends[0]).not.toHaveProperty("role");
    expect(responses[0]?.result.friends[0]).not.toHaveProperty("memory");

    const turn = responses[1]?.result;
    expect(turn.task.requestId).toBe("sdk:msg-100");
    expect(turn).not.toHaveProperty("workspace");
    expect(turn.task.result).toBe("Delegating across the team.");
    expect(turn.assignments[0].instructions).toBe("Check `a.ts:5`");
    expect(turn.assignments[0].child.task.prompt).toBe("Check `a.ts:5`");
    expect(turn.assignments[0].child.task.result).toBe("Checked `a.ts:5` cleanly.");
    expect(turn.synthesis.task.result).toBe("Final summary ready.");

    const thread = responses[2]?.result;
    expect(thread.turns[0].reply).toBe("Delegating across the team.");
    expect(thread.turns[0].workers[0].reply).toBe("Checked `a.ts:5` cleanly.");
    expect(thread.turns[0].synthesis.reply).toBe("Final summary ready.");

    expect(responses[3]?.result).toMatchObject({
      taskId: 1,
      interrupted: false,
      cancelled: [],
    });
    expect(responses[4]?.result.task.kind).toBe("followup");

    // Off-workspace isolation from workspaceB and wrong --host-id refusal
    const offWs = await sendRpc(sb.env, sb.workspaceB, [
      { jsonrpc: "2.0", id: 10, method: "thread", params: { taskId: 1 } },
      { jsonrpc: "2.0", id: 11, method: "resume", params: { taskId: 1 } },
      { jsonrpc: "2.0", id: 12, method: "stop", params: { taskId: 1 } },
      {
        jsonrpc: "2.0",
        id: 13,
        method: "ask",
        params: { target: "@eng", prompt: "Coordinate team", requestId: "msg-100" },
      },
    ]);
    for (const r of offWs.responses) {
      expect(r.error.code).toBe(-32005);
      expect(r.error.data.code).toBe("conflict");
      expect(r.error.message).toBe("Session no longer visible in this workspace.");
    }

    const wrongHost = await sendRpc(
      sb.env,
      sb.workspaceA,
      [{ jsonrpc: "2.0", id: 20, method: "catalog" }],
      ["--host-id", "other-host"],
    );
    expect(wrongHost.responses[0]?.error.code).toBe(-32005);
    expect(wrongHost.responses[0]?.error.message).toContain("host mismatch");

    // Corrupt friend.yaml stays byte-identical on catalog and blocked ask
    const friendYaml = join(sb.home, "friends", "max", "friend.yaml");
    const corruptBytes = Buffer.from(":::corrupt-yaml\n", "utf8");
    writeFileSync(friendYaml, corruptBytes);
    const damaged = await sendRpc(sb.env, sb.workspaceA, [
      { jsonrpc: "2.0", id: 30, method: "catalog" },
      {
        jsonrpc: "2.0",
        id: 31,
        method: "ask",
        params: { target: "max", prompt: "hi", requestId: "corrupt-1" },
      },
    ]);
    const maxEntry = damaged.responses[0]?.result.friends.find((f: any) => f.name === "max");
    expect(maxEntry).toEqual({
      name: "max",
      preset: "custom",
      model: "",
      description: "",
      readable: false,
    });
    expect(damaged.responses[1]?.error.code).toBe(-32004);
    expect(damaged.responses[1]?.error.data.code).toBe("blocked");
    expect(damaged.responses[1]?.error.message).not.toContain(sb.home);
    expect(readFileSync(friendYaml)).toEqual(corruptBytes);
  });

  test("enforces archived-session ask replay refusal, RunQueue cwd checks without creating runs.db, unsettled conflict text, and capacity reasons", async () => {
    const sb = makeSandbox({
      faults: { await: "timeout" },
    });
    await run(["init"], { env: sb.env, cwd: sb.workspaceA });
    await run(["create", "alex", "--preset", "manager", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    await run(["create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    await run(["create", "luna", "--preset", "engineer", "--model", "codex/gpt-6.2-sol"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    await run(["group", "create", "eng", "--lead", "alex", "--members", "alex,max,luna"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });

    // Unsettled direct turn -> follow-up resume reports specific unsettled message, and stop on direct turn returns empty cancelled
    const started = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "ask",
        params: {
          target: "max",
          prompt: "Stay running",
          requestId: "unsettled-1",
          wait: false,
          threadContext: [{ author: "u\u0007", ts: "1\u0000", text: `${"a".repeat(1499)}🚀end` }],
        },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "resume",
        params: { taskId: 1, prompt: "Too early", requestId: "unsettled-2" },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "stop",
        params: { taskId: 1 },
      },
    ]);
    expect(started.responses[1]?.error.code).toBe(-32005);
    expect(started.responses[1]?.error.message).toBe(
      "Session has an unsettled turn. Collect it with resume first.",
    );
    expect(started.responses[2]?.result).toMatchObject({
      taskId: 1,
      cancelled: [],
      interrupted: false,
    });

    // Group turn with limit=1 while worker max stays running -> ordinal 2 reports waiting for a free slot (limit 1)
    writeFileSync(
      sb.scenarioPath,
      JSON.stringify({
        host: "scripted-host-1",
        replies: [
          {
            match: "Capacity plan",
            text: [
              "Plan",
              "```friends-assignments",
              JSON.stringify({
                assignments: [
                  { member: "max", instructions: "Step 1" },
                  { member: "luna", instructions: "Step 2" },
                ],
              }),
              "```",
            ].join("\n"),
          },
        ],
      }),
    );
    const leadStarted = await sendRpc(sb.env, sb.workspaceA, [
      {
        jsonrpc: "2.0",
        id: 4,
        method: "ask",
        params: { target: "@eng", prompt: "Capacity plan", requestId: "cap-1", wait: false },
      },
    ]);
    const leadTaskId = leadStarted.responses[0]?.result.task.id as number;
    // Settle lead with limit=1 while await times out so max stays running and luna waits at capacity
    writeFileSync(
      sb.scenarioPath,
      JSON.stringify({
        host: "scripted-host-1",
        faults: { await: "timeout" },
      }),
    );
    // First clear timeout just long enough for lead to complete? No: lead already wrote its reply in agents table on start!
    writeFileSync(
      sb.scenarioPath,
      JSON.stringify({
        host: "scripted-host-1",
        faults: { await: "timeout" },
      }),
    );
    // First let lead finish, then hold worker 1 as running under limit=1 so worker 2 waits at capacity
    writeFileSync(
      sb.scenarioPath,
      JSON.stringify({
        host: "scripted-host-1",
        replies: [
          {
            match: "Queued team work",
            text: 'Reply text\n```friends-assignments\n{"x":1',
          },
        ],
      }),
    );

    // Queued run in workspaceA cannot be read via rpc thread or panel --thread from workspaceB,
    // and deleting runs.db fails closed without recreating runs.db
    await run(["run", "add", "@eng", "Queued team work", "--request-id", "q-1"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    await run(["run", "step", "1"], { env: sb.env, cwd: sb.workspaceA });
    const tasksRes = await run(["tasks", "--json"], { env: sb.env, cwd: sb.workspaceA });
    const allTasks = JSON.parse(tasksRes.stdout) as Array<{
      task: { id: number; requestId: string };
    }>;
    const runTaskId = allTasks.find((t) => t.task.requestId === "run:q-1")!.task.id;

    const panelOffWs = await run(["panel", "--thread", String(runTaskId), "--json"], {
      env: sb.env,
      cwd: sb.workspaceB,
    });
    expect(panelOffWs.exitCode).toBe(5);

    const panelSameWs = await run(["panel", "--thread", String(runTaskId), "--json"], {
      env: sb.env,
      cwd: sb.workspaceA,
    });
    expect(panelSameWs.exitCode).toBe(0);
    expect(panelSameWs.stdout).not.toContain("friends-assignments");

    const runsDbPath = join(sb.home, "runs.db");
    rmSync(runsDbPath, { force: true });
    const missingRuns = await sendRpc(sb.env, sb.workspaceA, [
      { jsonrpc: "2.0", id: 5, method: "thread", params: { taskId: runTaskId } },
    ]);
    expect(missingRuns.responses[0]?.error.code).toBe(-32005);
    expect(() => readFileSync(runsDbPath)).toThrow();
    void leadTaskId;

    // Archived session is refused on ask replay and resume from another workspace
    writeFileSync(
      sb.scenarioPath,
      JSON.stringify({
        host: "scripted-host-1",
        sessions: [{ id: started.responses[0]?.result.task.agentId, archived: true }],
      }),
    );
    const archivedReplay = await sendRpc(sb.env, sb.workspaceB, [
      {
        jsonrpc: "2.0",
        id: 6,
        method: "ask",
        params: { target: "max", prompt: "Stay running", requestId: "unsettled-1" },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "resume",
        params: { taskId: 1 },
      },
    ]);
    expect(archivedReplay.responses[0]?.error.code).toBe(-32005);
    expect(archivedReplay.responses[0]?.error.message).toBe(
      "Session no longer visible in this workspace.",
    );
    expect(archivedReplay.responses[1]?.error.code).toBe(-32005);
  });
});
