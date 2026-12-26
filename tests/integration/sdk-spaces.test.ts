import { Database } from "bun:sqlite";
import { afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  bot,
  branch,
  type CreateTomoClientOptions,
  createTomoClient,
  goal,
  type Operation,
  parallel,
  preset,
  runtime,
  sequence,
  type Space,
  space,
  status,
} from "../../packages/sdk/src/index.ts";
import { bin, buildCli, sandbox } from "./cli-sandbox.ts";

const model = "codex/gpt-6.2-sol";
const reviewer = bot({ name: "reviewer", model, preset: preset.manager });
const awaitFault = { permission: "permission", pending: "timeout" } as const;
const deliveryFault = {
  beforeDelivery: "uncertain-before",
  afterDelivery: "uncertain-after",
} as const;
const errorCode = {
  conflict: "conflict",
  notFound: "not-found",
  uncertain: "uncertain",
  unavailable: "unavailable",
} as const;
const inspectFault = { unavailable: "unavailable" } as const;
const link = (target: string, agent: string) => ["link", target, "--agent", agent];
const sandboxes: ReturnType<typeof sandbox>[] = [];
const spaces: Space[] = [];

beforeAll(buildCli);

function fixture(scenario?: Parameters<typeof sandbox>[0]) {
  const sb = sandbox(scenario);
  sandboxes.push(sb);
  const options = {
    cwd: sb.dir,
    runtime: runtime.scripted,
    command: [process.execPath, bin],
    env: sb.env({}),
  } satisfies CreateTomoClientOptions;
  return { sb, options };
}

async function open(options: CreateTomoClientOptions) {
  const client = await space(options);
  spaces.push(client);
  return client;
}

afterEach(async () => {
  try {
    await Promise.all(spaces.splice(0).map((client) => client.close()));
  } finally {
    for (const sb of sandboxes.splice(0)) rmSync(sb.dir, { recursive: true, force: true });
  }
});

test("Space creates preset and custom Bots on first use in a fresh home and rejects a changed role", async () => {
  const { sb, options } = fixture();
  const client = await open(options);
  const catalog = createTomoClient(options);
  try {
    const role = "You check fixture balances and report every discrepancy.";
    const auditor = bot({ name: "auditor", model, role, description: "Fixture auditor" });
    const planning = client.thread({ id: "planning", bot: reviewer });
    const auditing = client.thread({ id: "audit", bot: auditor });
    expect((await catalog.catalog()).friends).toEqual([]);
    expect(await client.briefing()).toMatchObject({ completed: [], failed: [], open: [] });

    const plan = await planning.ask({ requestId: "plan", prompt: "List fixture suites." });
    const audit = await auditing.ask({ requestId: "audit", prompt: "Audit fixture balances." });
    expect(plan).toMatchObject({ status: status.completed, result: "Done: List fixture suites." });
    expect(audit).toMatchObject({
      status: status.completed,
      result: "Done: Audit fixture balances.",
    });
    expect((await catalog.catalog()).friends).toMatchObject([
      { name: auditor.name, model, preset: preset.custom, description: auditor.description },
      { name: reviewer.name, model, preset: preset.manager },
    ]);
    expect(sb.state().messages).toHaveLength(2);
    expect(sb.state().messages[1]?.prompt).toContain(role);

    const replacementRole = "Replacement role must never reach the runtime.";
    const changed = client.thread({
      id: auditing.id,
      bot: bot({
        name: auditor.name,
        model,
        description: auditor.description,
        role: replacementRole,
      }),
    });
    await expect(
      changed.ask({ requestId: "follow", prompt: "Audit the next fixture." }),
    ).rejects.toMatchObject({
      code: errorCode.conflict,
      message: expect.not.stringContaining(replacementRole),
    });
    expect(sb.state().messages).toHaveLength(2);
    const follow = await auditing.ask({ requestId: "follow", prompt: "Audit the next fixture." });
    expect(follow.report.task.agentId).toBe(audit.report.task.agentId);
    expect(follow.status).toBe(status.completed);
  } finally {
    await catalog.close();
  }
}, 20_000);

test("Space isolates repeated request IDs, operations, and briefings by checkout and host", async () => {
  const { sb, options } = fixture({ host: "east" });
  const { options: westOptions } = fixture({ host: "west" });
  const otherCheckout = join(sb.dir, "other-checkout");
  mkdirSync(otherCheckout);
  const east = await open({ ...options, hostId: "east" });
  const sameHost = await open({ ...options, cwd: otherCheckout, hostId: "east" });
  const sameCheckout = await open({
    ...westOptions,
    cwd: options.cwd,
    home: sb.home,
    hostId: "west",
  });
  const ask = { requestId: "shared", prompt: "Review the cedar migration." };
  const thread = (client: Space) => client.thread({ id: "review", bot: reviewer });
  const first = await thread(east).ask(ask);
  // The CLI can still start its own conversation with the same topic, Bot, and caller request ID.
  const cli = sb.json<{ task: { id: number; agentId: string } }>([
    "ask",
    reviewer.name,
    ask.prompt,
    "--request-id",
    ask.requestId,
    "--reuse",
  ]);
  expect(cli.task.agentId).not.toBe(first.report.task.agentId);
  const other = await thread(sameHost).ask(ask);
  const remote = await thread(sameCheckout).ask(ask);
  expect(new Set([first.id, other.id, remote.id, cli.task.id]).size).toBe(4);
  expect([first.status, other.status, remote.status]).toEqual(Array(3).fill(status.completed));

  for (const [client, own, foreign] of [
    [east, first, [other.id, remote.id, cli.task.id]],
    [sameHost, other, [first.id]],
    [sameCheckout, remote, [first.id]],
  ] as const) {
    expect((await thread(client).ask(ask)).id).toBe(own.id);
    expect((await client.history(own.id)).turns.map((turn) => turn.taskId)).toEqual([own.id]);
    const briefing = await client.briefing();
    expect(briefing.completed.map((entry) => entry.id)).toEqual([own.id]);
    expect(briefing).toMatchObject({ failed: [], open: [], unreadable: [] });
    for (const operationId of foreign) {
      await expect(client.history(operationId)).rejects.toMatchObject({ code: errorCode.notFound });
      await expect(client.resume({ operationId })).rejects.toMatchObject({
        code: errorCode.notFound,
      });
    }
  }
}, 20_000);

test("CLI links and resumes ordinary sessions while Space retains its own agent", async () => {
  const { sb, options } = fixture();
  const client = await open(options);
  const thread = client.thread({ id: "isolated", bot: reviewer });
  const first = await thread.ask({ requestId: "first", prompt: "Review cedar migration." });
  const { agentId } = first.report.task;
  const conflictExit = 5;
  for (const args of [
    link(reviewer.name, agentId),
    link(String(first.id), agentId),
    ["resume", String(first.id), "Continue outside the Space."],
  ]) {
    expect(sb.json(args, conflictExit)).toMatchObject({ error: { code: errorCode.conflict } });
  }
  expect(sb.state().messages).toHaveLength(1);

  const cli = sb.json<{ task: { agentId: string } }>(["ask", reviewer.name, "Review CLI."]);
  const attached = sb.json<{ task: { id: number } }>(link(reviewer.name, cli.task.agentId));
  const collect = ["resume", String(attached.task.id)];
  expect(sb.json(collect)).toMatchObject({ task: { status: status.completed } });
  expect(sb.json([...collect, "Continue CLI."])).toMatchObject({
    task: { agentId: cli.task.agentId, status: status.completed },
  });
  const next = await thread.ask({ requestId: "next", prompt: "Continue the review." });
  expect(next.report.task.agentId).toBe(agentId);
  expect((await client.history(first.id)).turns.map((turn) => turn.taskId)).toEqual([
    first.id,
    next.id,
  ]);
  expect(sb.state().messages.map((message) => message.agent_id)).toEqual([
    agentId,
    cli.task.agentId,
    cli.task.agentId,
    agentId,
  ]);
}, 20_000);

test("suggest and route skip a Space even when a CLI session matches the same topic", async () => {
  const { sb, options } = fixture();
  const client = await open(options);
  const prompt = "cedar migration";
  await client.thread({ id: "cedar", bot: reviewer }).ask({ requestId: "first", prompt });
  const route = ["route", reviewer.name, prompt];
  const suggest = ["suggest", prompt];
  expect(sb.json(suggest)).toMatchObject({ taskId: null });
  expect(sb.json(route)).toMatchObject({ decision: "none", candidates: [] });

  const { task } = sb.json<{ task: { id: number; agentId: string } }>([
    "ask",
    reviewer.name,
    prompt,
  ]);
  expect(sb.json(suggest)).toMatchObject({ decision: "session", taskId: task.id });
  expect(sb.json(route)).toMatchObject({ decision: "reuse", match: { taskId: task.id } });
  expect(sb.json([...route, "--send"])).toMatchObject({
    task: { parentId: task.id, agentId: task.agentId, status: status.completed },
  });
}, 20_000);

test("Space deduplicates concurrent retries and preserves history through reconnect and visibility changes", async () => {
  const { sb, options } = fixture();
  const firstClient = await open(options);
  const threadOptions = { id: "continuation", bot: reviewer };
  const firstAsk = { requestId: "first", prompt: "Read the schema." };
  const root = await firstClient.thread(threadOptions).ask(firstAsk);
  expect(root.status).toBe(status.completed);
  await firstClient.close();

  const client = await open(options);
  const peer = await open(options);
  const thread = client.thread(threadOptions);
  const nextAsk = { requestId: "next", prompt: "Check the indexes." };
  sb.setScenario({ delayMs: 200 });
  const [next, duplicate] = await Promise.all([
    thread.ask(nextAsk),
    peer.thread(threadOptions).ask(nextAsk),
  ]);
  expect(duplicate.id).toBe(next.id);
  expect(next.id).not.toBe(root.id);
  expect(await client.resume({ operationId: next.id })).toMatchObject({
    id: next.id,
    status: status.completed,
    result: "Done: Check the indexes.",
  });
  expect(await thread.ask(firstAsk)).toMatchObject({
    id: root.id,
    status: status.completed,
    result: root.result,
  });
  await expect(
    thread.ask({ ...firstAsk, prompt: "Change the original request." }),
  ).rejects.toMatchObject({ code: errorCode.conflict });
  const agentId = root.report.task.agentId;
  expect(sb.state().messages.map((message) => message.agent_id)).toEqual([agentId, agentId]);
  expect((await client.history(next.id)).turns.map((turn) => turn.taskId)).toEqual([
    root.id,
    next.id,
  ]);

  const finalAsk = { requestId: "final", prompt: "Summarize the schema findings." };
  const outside = join(sb.dir, "other-checkout");
  mkdirSync(outside);
  sb.setScenario({ sessions: [{ id: agentId, cwd: outside }] });
  await expect(client.history(next.id)).rejects.toMatchObject({ code: errorCode.conflict });
  await expect(client.resume({ operationId: next.id })).rejects.toMatchObject({
    code: errorCode.conflict,
  });
  await expect(thread.ask(finalAsk)).rejects.toMatchObject({ code: errorCode.conflict });
  expect(sb.state().messages).toHaveLength(2);

  sb.setScenario({});
  const final = await thread.ask(finalAsk);
  expect(final.report.task.agentId).toBe(agentId);
  expect(final.report.task.parentId).toBe(next.id);
  expect(final.status).toBe(status.completed);
  expect((await client.history(root.id)).turns.map((turn) => turn.taskId)).toEqual([
    root.id,
    next.id,
    final.id,
  ]);
}, 20_000);

const recoveryEntry = { replay: "replay", collect: "collect" } as const;
const receiptPhase = { sending: "sending", delivered: "delivered" } as const;

for (const [entry, phase] of [
  [recoveryEntry.replay, receiptPhase.sending],
  [recoveryEntry.collect, status.uncertain],
  [recoveryEntry.collect, receiptPhase.delivered],
] as const) {
  test(`Space recovers a ${phase} follow-up across reconnect through ${entry}`, async () => {
    const { sb, options } = fixture();
    const client = await open(options);
    const address = { id: "follow-up-recovery", bot: reviewer };
    const thread = client.thread(address);
    const root = await thread.ask({ requestId: "root", prompt: "Review the schema." });
    const ask = { requestId: "follow-up", prompt: "Review the indexes." };
    sb.setScenario({ faults: { send: deliveryFault.afterDelivery } });
    const uncertain = await thread.ask(ask);
    expect(uncertain.status).toBe(status.uncertain);
    await client.close();
    expect(sb.json(link(String(uncertain.id), root.report.task.agentId), 5)).toMatchObject({
      error: { code: errorCode.conflict },
    });
    expect(sb.json(["resume", String(uncertain.id)], 5)).toMatchObject({
      error: { code: errorCode.uncertain },
    });

    const reconnected = await open(options);
    const recoveredThread = reconnected.thread(address);
    const collect = () => reconnected.resume({ operationId: uncertain.id, wait: false });
    const replay = () => recoveredThread.ask({ ...ask, wait: false });
    const retry = entry === recoveryEntry.replay ? replay : collect;
    const alternate = entry === recoveryEntry.replay ? collect : replay;
    sb.setScenario({ faults: { await: awaitFault.pending } });
    expect(await retry()).toMatchObject({
      id: uncertain.id,
      status: status.uncertain,
      result: null,
    });
    if (phase === status.uncertain) {
      sb.setScenario({ awaitDelayMs: 30_000 });
      expect(await reconnected.resume({ operationId: uncertain.id, timeoutMs: 100 })).toMatchObject(
        {
          id: uncertain.id,
          status: status.uncertain,
          result: null,
        },
      );
      sb.setScenario({ faults: { inspect: inspectFault.unavailable } });
      await expect(reconnected.resume({ operationId: uncertain.id })).rejects.toMatchObject({
        code: errorCode.unavailable,
      });
      const outside = join(sb.dir, "outside");
      mkdirSync(outside);
      sb.setScenario({ sessions: [{ id: root.report.task.agentId, cwd: outside }] });
      await expect(reconnected.resume({ operationId: uncertain.id })).rejects.toMatchObject({
        code: errorCode.conflict,
      });
    }

    using ledger = new Database(join(sb.home, "friends.db"));
    // Model an interruption immediately before the sender settles its receipt, or
    // immediately after settlement and before the task advances.
    if (phase !== status.uncertain) {
      ledger.run("UPDATE receipts SET status=? WHERE task_id=?", [phase, uncertain.id]);
      ledger.run("UPDATE tasks SET status=?, error=NULL WHERE id=?", [
        status.dispatching,
        uncertain.id,
      ]);
    }
    sb.setScenario({});
    const recovered = {
      id: uncertain.id,
      status: status.completed,
      result: "Done: Review the indexes.",
    };
    const collected =
      entry === recoveryEntry.replay
        ? await retry()
        : await reconnected.resume({ operationId: uncertain.id });
    expect(collected).toMatchObject(recovered);
    expect(await alternate()).toMatchObject(recovered);
    expect(
      await recoveredThread.ask({ requestId: "root", prompt: "Review the schema." }),
    ).toMatchObject({ id: root.id, status: status.completed, result: root.result });
    expect(sb.state().messages).toHaveLength(2);
    const next = await recoveredThread.ask({ requestId: "next", prompt: "Summarize the review." });
    expect(next.report.task).toMatchObject({
      agentId: root.report.task.agentId,
      parentId: uncertain.id,
      status: status.completed,
    });
    expect(sb.state().messages.map((message) => message.agent_id)).toEqual(
      Array(3).fill(root.report.task.agentId),
    );
  });
}

const unverifiedTurn = { beforeSend: "before send", mismatchedId: "mismatched ID" } as const;
for (const condition of Object.values(unverifiedTurn)) {
  test(`Space preserves follow-up uncertainty across reconnect with ${condition}`, async () => {
    const { sb, options } = fixture();
    const client = await open(options);
    const address = { id: "unverified-follow-up", bot: reviewer };
    const thread = client.thread(address);
    const root = await thread.ask({ requestId: "root", prompt: "Review the schema." });
    const ask = { requestId: "follow-up", prompt: "Review the indexes." };
    const beforeSend = condition === unverifiedTurn.beforeSend;
    sb.setScenario({
      faults: { send: beforeSend ? deliveryFault.beforeDelivery : deliveryFault.afterDelivery },
    });
    const uncertain = await thread.ask(ask);
    expect(uncertain.status).toBe(status.uncertain);
    await client.close();

    const { agentId } = root.report.task;
    using runtimeState = new Database(`${sb.scenarioPath}.state.db`);
    using ledger = new Database(join(sb.home, "friends.db"));
    const readReceipt = ledger.query<{ status: string; messageId: string }, [number]>(
      "SELECT status, message_id AS messageId FROM receipts WHERE task_id=?",
    );
    const original = readReceipt.get(uncertain.id);
    expect(original).toMatchObject({ status: status.uncertain });
    if (!beforeSend) {
      runtimeState.run("UPDATE messages SET message_id=? WHERE message_id=?", [
        "another-client-turn",
        original!.messageId,
      ]);
    }
    sb.setScenario({});
    const reconnected = await open(options);
    const reconnectedThread = reconnected.thread(address);
    const next = { requestId: "next", prompt: "Summarize the review." };
    const expected = { id: uncertain.id, status: status.uncertain, result: null };
    expect(await reconnected.resume({ operationId: uncertain.id, timeoutMs: 250 })).toMatchObject(
      expected,
    );
    expect(await reconnectedThread.ask({ ...ask, wait: false })).toMatchObject(expected);
    await expect(reconnectedThread.ask(next)).rejects.toMatchObject({ code: errorCode.conflict });
    const foreign = sb.json<{ task: { agentId: string } }>([
      "ask",
      reviewer.name,
      "Separate session.",
    ]);
    for (const candidate of [agentId, foreign.task.agentId])
      expect(sb.json(link(String(uncertain.id), candidate), 5)).toMatchObject({
        error: { code: errorCode.conflict },
      });
    expect(readReceipt.get(uncertain.id)).toEqual(original);
    expect(sb.state().messages.filter((message) => message.agent_id === agentId)).toHaveLength(
      beforeSend ? 1 : 2,
    );
    if (!beforeSend) {
      runtimeState.run("UPDATE messages SET message_id=? WHERE message_id=?", [
        original!.messageId,
        "another-client-turn",
      ]);
      expect(await reconnected.resume({ operationId: uncertain.id })).toMatchObject({
        id: uncertain.id,
        status: status.completed,
        result: "Done: Review the indexes.",
      });
      expect((await reconnectedThread.ask(next)).report.task).toMatchObject({
        agentId,
        parentId: uncertain.id,
        status: status.completed,
      });
    }
  });
}

test("Space collects a lost acknowledgement and preserves an unconfirmed request across reconnect", async () => {
  const { sb, options } = fixture();
  const client = await open(options);
  const address = { id: "recover", bot: reviewer };
  const ask = { requestId: "recover", prompt: "Review recovery logs." };
  const undeliveredAddress = { id: "undelivered", bot: reviewer };
  sb.setScenario({ faults: { start: deliveryFault.beforeDelivery } });
  const unconfirmed = await client.thread(undeliveredAddress).ask(ask);
  expect(unconfirmed).toMatchObject({ status: status.uncertain, result: null });

  sb.setScenario({ faults: { start: deliveryFault.afterDelivery } });
  expect(sb.state().messages).toEqual([]);
  const delivered = await client.thread(address).ask({ ...ask, wait: false });
  expect(delivered.status).toBe(status.running);
  expect(sb.state().messages).toHaveLength(1);
  await client.close();

  sb.setScenario({});
  const reconnected = await open(options);
  const recovered = await reconnected.thread(address).ask(ask);
  expect(recovered).toMatchObject({
    id: delivered.id,
    status: status.completed,
    result: "Done: Review recovery logs.",
  });
  expect(await reconnected.resume({ operationId: delivered.id })).toMatchObject({
    id: recovered.id,
    status: recovered.status,
    result: recovered.result,
  });
  expect(await reconnected.thread(undeliveredAddress).ask(ask)).toMatchObject({
    id: unconfirmed.id,
    status: status.uncertain,
  });
  expect(await reconnected.briefing()).toMatchObject({
    completed: [{ id: recovered.id }],
    open: [{ id: unconfirmed.id, status: status.uncertain }],
  });
  expect(sb.state().messages).toHaveLength(1);
}, 20_000);

for (const paused of ["unit", "integration"] as const) {
  test(`Space resumes a review with its ${paused} branch paused and runs one summary`, async () => {
    const { sb, options } = fixture();
    const client = await open(options);
    const runId = "release";
    const group = client.threadGroup({ id: runId });
    const planThread = group.thread({ id: "plan", bot: reviewer });
    const unit = group.thread({ id: "unit", bot: reviewer });
    const integration = group.thread({ id: "integration", bot: reviewer });
    const ask = { requestId: "review", prompt: "List review findings." };
    const tracker = goal({ objective: "Review fixture coverage" });
    const start = sequence(
      () => planThread.ask({ requestId: "plan", prompt: "List test suites." }),
      parallel(
        (plan: Operation) =>
          unit.ask({
            ...ask,
            prompt: `Review unit coverage after: ${plan.result}`,
            wait: paused !== unit.id,
          }),
        (plan: Operation) =>
          integration.ask({
            ...ask,
            prompt: `Review integration coverage after: ${plan.result}`,
            wait: paused !== integration.id,
          }),
      ),
    );
    expect((await client.briefing()).completed).toEqual([]);
    const reviews = await start();
    const pendingIndex = paused === "unit" ? 0 : 1;
    const pending = reviews[pendingIndex];
    const complete = reviews[pendingIndex === 0 ? 1 : 0];
    expect(pending.status).toBe(status.running);
    expect(complete.status).toBe(status.completed);
    expect(pending.report.task.agentId).not.toBe(complete.report.task.agentId);
    expect((await client.briefing()).open).toMatchObject([
      { id: pending.id, status: status.running },
    ]);
    await client.close();

    const reconnected = await open(options);
    const restoredGroup = reconnected.threadGroup({ id: runId });
    const pausedThread = restoredGroup.thread({ id: paused, bot: reviewer });
    const finish = sequence(
      (results: readonly Operation[]) => results,
      branch(
        (results: readonly Operation[]) =>
          results.every((review) => review.status === status.completed),
        (results) =>
          restoredGroup.thread({ id: planThread.id, bot: reviewer }).ask({
            requestId: "summary",
            prompt: `Summarize reviews: ${results.map((review) => review.result).join(" | ")}`,
          }),
        () => null,
      ),
    );
    sb.setScenario({ faults: { await: awaitFault.permission } });
    const waiting = await reconnected.resume({ operationId: pending.id });
    expect(waiting).toMatchObject({ id: pending.id, status: status.needsAttention, result: null });
    expect(waiting.report.task.error).not.toBeNull();
    await expect(
      pausedThread.ask({ requestId: "ahead", prompt: "Continue the paused review." }),
    ).rejects.toMatchObject({ code: errorCode.conflict });
    expect(await finish([complete, waiting])).toBeNull();
    for (const operation of [complete, waiting]) tracker.track(operation);
    expect(tracker.progress.counts[status.needsAttention]).toBe(1);
    expect(sb.state().messages).toHaveLength(3);

    sb.setScenario({});
    const settled = await reconnected.resume({ operationId: pending.id });
    expect(settled).toMatchObject({ id: pending.id, status: status.completed });
    expect(await reconnected.resume({ operationId: complete.id })).toMatchObject({
      id: complete.id,
      status: status.completed,
      result: complete.result,
    });
    tracker.track(settled);
    expect(tracker.progress.counts[status.completed]).toBe(2);
    expect(tracker.progress.counts[status.needsAttention]).toBe(0);
    expect(sb.state().messages).toHaveLength(3);

    const ordered = pendingIndex === 0 ? [settled, complete] : [complete, settled];
    const summary = await finish(ordered);
    expect(summary).toMatchObject({ status: status.completed });
    expect(await finish(ordered)).toMatchObject({ id: summary?.id });
    const { messages } = sb.state();
    expect(messages).toHaveLength(4);
    expect(messages[3]?.agent_id).toBe(messages[0]?.agent_id);
    expect(messages[3]?.prompt).toContain("Review unit coverage");
    expect(messages[3]?.prompt).toContain("Review integration coverage");
    expect((await reconnected.briefing()).open).toEqual([]);

    const address = { id: unit.id, bot: reviewer };
    const separate = await reconnected.threadGroup({ id: "another-run" }).thread(address).ask(ask);
    const standalone = await reconnected.thread(address).ask(ask);
    expect(
      new Set([separate, standalone, ...reviews].map((op) => op.report.task.agentId)).size,
    ).toBe(4);
    for (const operation of [separate, standalone, ...reviews]) {
      const history = await reconnected.history(operation.id);
      expect(history.turns.map((turn) => turn.taskId)).toEqual([operation.id]);
    }
  }, 20_000);
}
