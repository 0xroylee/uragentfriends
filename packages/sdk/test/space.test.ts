import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rpcMethod } from "../src/choices.ts";
import { bot, preset, runtime, space, status } from "../src/index.ts";

const host = "space-test-host";
const spaceId = `space:${"a".repeat(32)}:`;
const worker = `
  const { existsSync, writeFileSync } = require("node:fs");
  const { createInterface } = require("node:readline");
  const method = ${JSON.stringify(rpcMethod)};
  const status = ${JSON.stringify(status)};
  const host = ${JSON.stringify(host)};
  const scope = ${JSON.stringify(spaceId + "b".repeat(32))};
  const pid = String(process.pid);
  const task = (id, taskStatus, result = null) =>
    ({ task: { id, status: taskStatus, result, requestScope: scope } });
  const waitFor = async (marker) => {
    for (let i = 0; i < 200; i++) {
      if (existsSync(marker)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw Error("Missing " + marker);
  };
  const handle = async ({ method: name, params }) => {
    if (name === method.catalog) return { host };
    if (name === method.spaceBriefing) {
      if (Object.keys(params).length !== 0) throw Error("Unexpected briefing parameters");
      return {
        pid,
        cwd: process.cwd(),
        home: process.env.GETTOMO_HOME,
        runtime: process.env.GETTOMO_RUNTIME,
      };
    }
    if (name === method.ensureBot) return { name: params.name };
    if (name === method.spaceResume) return task(params.taskId, status.completed, pid);
    if (name !== method.spaceAsk) throw Error("Unexpected method " + name);
    const { threadId, groupId, requestId, target } = params;
    if (groupId !== "review" || target !== "alex") throw Error("Unexpected thread route");
    if (requestId === "control") return task(1, status.completed, pid);
    if (requestId === "first") {
      writeFileSync(threadId + ".started", "");
      await waitFor(threadId + ".peer");
      writeFileSync(threadId + ".finished", "");
      throw Error("Delivery outcome unavailable");
    }
    if (requestId === "peer") {
      if (!process.argv.includes(host)) throw Error("Spare host was not pinned");
      await waitFor(params.prompt + ".started");
      writeFileSync(params.prompt + ".peer", "");
      return task(2, status.completed, pid);
    }
    if (!existsSync(threadId + ".finished")) throw Error("Ask overtook the previous turn");
    if (params.wait !== false) throw Error("Expected dispatch without waiting");
    return task(3, status.running);
  };
  (async () => {
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line);
      const response = { jsonrpc: "2.0", id: request.id };
      try {
        response.result = await handle(request);
      } catch (error) {
        response.error = { code: -32006, message: error.message };
      }
      process.stdout.write(JSON.stringify(response) + "\\n");
    }
  })();
`;

test.each(["inherited", "explicit"])(
  "keeps the %s environment pinned across concurrent Space briefings",
  async (source) => {
    const cwd = process.cwd();
    const command = [process.execPath, "-e", worker, "--"] as const;
    const env: Record<string, string | undefined> = source === "inherited" ? process.env : {};
    const keys = ["GETTOMO_HOME", "GETTOMO_RUNTIME"] as const;
    const previous = keys.map((key) => [key, env[key]] as const);
    const open = () => space({ cwd, command, env: source === "inherited" ? undefined : env });
    try {
      Object.assign(env, { GETTOMO_HOME: "original", GETTOMO_RUNTIME: runtime.scripted });
      const scoped = await open();
      try {
        const expected = { cwd, home: "original", runtime: runtime.scripted };
        const control = await scoped.briefing();
        expect(control).toMatchObject(expected);
        Object.assign(env, { GETTOMO_HOME: "other", GETTOMO_RUNTIME: runtime.paseo });
        const [primary, spare] = await Promise.all([scoped.briefing(), scoped.briefing()]);
        expect(primary).toEqual(control);
        expect(spare).not.toEqual(control);
        expect(spare).toMatchObject(expected);
      } finally {
        await scoped.close();
      }
      const next = await open();
      try {
        expect(await next.briefing()).toMatchObject({ home: "other", runtime: runtime.paseo });
      } finally {
        await next.close();
      }
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete env[key];
        else env[key] = value;
      }
    }
  },
);

test.each(["unit", "integration"])(
  "serializes repeated %s handles through failure while a same-Bot peer completes",
  async (failedThread) => {
    const cwd = mkdtempSync(join(tmpdir(), "gettomo-space-"));
    const scoped = await space({
      cwd,
      command: [process.execPath, "-e", worker, "--"],
      runtime: runtime.scripted,
    }).catch((error: unknown) => {
      rmSync(cwd, { recursive: true, force: true });
      throw error;
    });
    try {
      const reviewer = bot({ name: "alex", model: "review-model", preset: preset.manager });
      const createThread = (id: string) =>
        scoped.threadGroup({ id: "review" }).thread({
          id,
          bot: reviewer,
        });
      const thread = createThread(failedThread);
      const peer = createThread(failedThread === "unit" ? "integration" : "unit");
      const control = await thread.ask({ requestId: "control", prompt: "Control" });
      expect(control.status).toBe(status.completed);
      expect(control.spaceId).toBe(spaceId);

      const outcomes = await Promise.allSettled([
        thread.ask({ requestId: "first", prompt: "First turn" }),
        createThread(thread.id).ask({ requestId: "retry", prompt: "Retry", wait: false }),
        peer.ask({ requestId: "peer", prompt: thread.id }),
      ]);
      expect(outcomes).toMatchObject([
        { status: "rejected", reason: { message: "Delivery outcome unavailable" } },
        { status: "fulfilled", value: { id: 3, status: status.running } },
        {
          status: "fulfilled",
          value: { id: 2, status: status.completed, spaceId: control.spaceId },
        },
      ]);
      expect(outcomes[2]).not.toMatchObject({ value: { result: control.result } });
      const collected = await scoped.resume({ operationId: 3 });
      expect(collected).toMatchObject({
        id: 3,
        spaceId: control.spaceId,
        status: status.completed,
        result: control.result,
      });

      const closed = scoped.close();
      expect(scoped.close()).toBe(closed);
      await closed;
      await expect(thread.ask({ requestId: "closed", prompt: "Closed" })).rejects.toMatchObject({
        code: "unavailable",
      });
    } finally {
      await scoped.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test("requires a role for a custom Bot", () => {
  const input = { name: "alex", model: "review-model" };
  expect(() => bot({ ...input, preset: preset.custom } as never)).toThrow();
  expect(bot({ ...input, role: "Review changes" })).toEqual({ ...input, role: "Review changes" });
});
