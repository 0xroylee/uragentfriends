# @gettomo/sdk

Zero-dependency TypeScript client and stateless messenger helpers for driving [GetTomo](https://github.com/0xroylee/gettomo) sessions across Paseo, Orca, Herdr, and Rex over one persistent `gettomo rpc` stdio pipe.

Runs on Node.js 20+ and Bun 1.4.4+ with `gettomo` installed on `PATH`.

The published npm package `@gettomo/sdk@0.1.0` provides the [legacy client and messenger helpers](#legacy-client). The Space and workflow APIs below require matching CLI and SDK builds from this checkout.

## Run a Space workflow

A Space pins a checkout, runtime and host within a GetTomo home. Pass a trusted `cwd`, runtime and `hostId` when opening it. Use the same options when reconnecting. Bot definitions are reusable across Spaces. Define a Bot with `preset.manager`, `preset.engineer`, or a custom `role`, plus a model and optional description. The first ask ensures its configuration. A conflicting saved definition raises a `TomoError`.

Run this TypeScript example from the trusted checkout with `TOMO_HOST_ID` set to the runtime host ID, `TOMO_MODEL` set to a ready model ID and `TOMO_RUN_ID` set to a durable ID for this review. Use a new run ID for a new review. Pass another Space to `reviewTests` to use a different checkout or host.

```ts
import {
  bot, branch, goal, parallel, preset, runtime, sequence, space, status,
  type Bot, type Operation, type Space,
} from "@gettomo/sdk";

function reviewTests(reviewSpace: Space, runId: string, reviewer: Bot) {
  const group = reviewSpace.threadGroup({ id: runId });
  const unit = group.thread({ id: "unit", bot: reviewer });
  const integration = group.thread({ id: "integration", bot: reviewer });

  return sequence(
    parallel(
      () => unit.ask({ requestId: "review", prompt: "Review unit test coverage." }),
      () => integration.ask({ requestId: "review", prompt: "Review integration test coverage." }),
    ),
    branch(
      (reviews: readonly Operation[]) => reviews.every((review) => review.status === status.completed),
      async (reviews) => [
        ...reviews,
        await unit.ask({
          requestId: "summary",
          prompt: `Summarize both reviews:\n${reviews.map((review) => review.result).join("\n")}`,
        }),
      ],
      (reviews) => reviews,
    ),
  );
}

const { TOMO_HOST_ID: hostId, TOMO_MODEL: model, TOMO_RUN_ID: runId } = process.env;
if (!hostId || !model || !runId) throw new Error("Set TOMO_HOST_ID, TOMO_MODEL, and TOMO_RUN_ID.");

const workspace = await space({ cwd: process.cwd(), runtime: runtime.paseo, hostId });
try {
  const reviewer = bot({ name: "test-reviewer", model, preset: preset.manager });
  const run = reviewTests(workspace, runId, reviewer);
  const tracker = goal({ objective: "Review test coverage", externalId: runId });
  for (const operation of await run()) tracker.track(operation);
  console.log(tracker.progress.counts);
} finally {
  await workspace.close();
}
```

`space.thread({ id, bot })` creates a standalone Thread. A Thread Group gives each Thread its own history, including when both Threads use the same Bot. Creating Threads and composing a workflow sends no prompts. Calling the composed function starts the work. `parallel` passes the same inputs to concurrent steps and returns their outputs in declaration order. `sequence` passes each resolved value to the next step. `branch` evaluates its condition at execution time and runs one callback.

### Collect, recover and report

- `thread.ask({ requestId, prompt, wait?, timeoutMs? })` sends a read-only turn. Use `wait: false` to get the operation before collection. An `Operation` has a numeric `id`, a typed `status`, a nullable `result`, and the `TomoTurnReport` in `report`.
- Persist the Space connection, group ID if present, Thread ID, Bot definition, request ID, exact prompt and returned operation ID per step. Reopen the same Space after a restart. If the operation ID was lost, repeat the original ask against the same Thread. A new turn on that Thread uses a new request ID.
- Keep completed steps and collect pending ones with `space.resume({ operationId, wait?, timeoutMs? })`. Collection can reconcile an uncertain delivery and sends no prompt. Run the summary when both reviews reach `status.completed` and use its original request ID on retry.
- Use `status.needsAttention`, `operation.report.error`, `operation.report.task.error` and rejected `TomoError` codes to render blockers and dispatch problems. Route permission decisions to the verified owner through the runtime. `space.history(operationId)` reads recorded conversation turns.
- `space.briefing()` reads recorded open work and the past 24 hours of completed and failed turns in the Space. For the paired Slack owner's daily Space briefing, run `gettomo slack briefing 09:00 --space` from the checkout with the intended runtime selected. See the [Slack guide](https://github.com/0xroylee/gettomo/blob/develop/docs/slack.md).

The app owns workflow conditions, durable tracker state, retries and the UI. The optional `goal({ objective, externalId? })` tracks the latest operation update per ID in memory for one Space and derives counts by status. Restore it from your app's saved updates after a restart.

## Legacy client

```ts
import {
  createTomoClient,
  extractTurnAnswer,
  renderTurnChecklist,
  sanitizeThreadContext,
  splitMessage,
} from "@gettomo/sdk";

const tomo = createTomoClient({ cwd: process.cwd() });
try {
  const catalog = await tomo.catalog();
  void catalog;

  let turn = await tomo.ask({
    target: "@engineering",
    prompt: "Have max summarize the test scripts in package.json.",
    requestId: "msg-101",
    threadContext: sanitizeThreadContext([
      { author: "owner", ts: "1700000000", text: "Checking CI commands." },
    ]),
    wait: false,
  });

  console.log(renderTurnChecklist(turn));

  turn = await tomo.resume({
    taskId: turn.task.id,
    wait: true,
    timeoutMs: 120_000,
  });

  for (const chunk of splitMessage(extractTurnAnswer(turn), 2000)) {
    console.log(chunk);
  }
} finally {
  await tomo.close();
}
```

## Client methods

- `catalog()`: list active host ID, ready models, teammates, and `@teams`.
- `ask(params)`: start a read-only turn with idempotent `requestId` and optional `threadContext`.
- `resume(params)`: omit `prompt` to collect or advance a turn; pass `prompt` and `requestId` to continue the session.
- `thread(taskId)`: read structured conversation turns, worker reports, and synthesis.
- `stop(taskId)`: cancel unsent `@team` assignments on an active turn.
- `close()` / `[Symbol.asyncDispose]()`: drain queued calls and close the `gettomo rpc` worker.

`[Symbol.asyncDispose]` is attached at runtime when `Symbol.asyncDispose` exists. Published ES2022 declarations expose `close(): Promise<void>`, so strict `lib: ["ES2022"]` consumers need no additional lib flags.
