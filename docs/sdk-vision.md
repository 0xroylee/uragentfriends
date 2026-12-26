# Embedding GetTomo in a TypeScript app

Today, the [shipped TypeScript SDK](../packages/sdk/README.md) drives a workspace through `gettomo rpc`. Use `catalog`, `ask`, `resume`, `thread`, and `stop` with an installed `gettomo` CLI and a running runtime host. The Space and workflow APIs in the test review example are proposed and illustrative.

## Proposed SDK model

- A **Space** pairs a checkout with a specific runtime host. Each Space scopes its Threads, operations, request IDs, and briefings. Spaces can share reusable Bot definitions and use the checkout's [existing project notes](configuration.md#share-project-notes).
- A **Bot** is a reusable preset or custom role with a model and optional memory. Alex is an example Bot name.
- A **Thread** is one Bot working in one Space with independent history. The runtime owns the underlying sessions.
- A **Thread Group** collects Threads for a workflow. A group can include two Threads for the same Bot. Route work by Thread ID and step ID, so each result lands in the right branch.
- A **Goal** is an optional objective with an optional external reference, such as an issue URL. Link operations to it and derive progress from their statuses.

Keep today's `client.thread(taskId)` conversation aggregate, including worker reports and synthesis. Existing leader-led groups keep their delegation behavior.

## Proposed example: review test coverage

This workflow inventories tests, reviews unit and integration coverage in parallel, then summarizes both reviews. The app supplies `reviewModel`, a durable `runId`, and a Space. Pass a different Space to reuse the workflow, for example one configured with another checkout and a specific `runtime.paseo` host.

```ts
const reviewer = sdk.bot({ name: "alex", preset: preset.manager, model: reviewModel });

async function reviewTests(space: Space, runId: string) {
  const group = await space.threadGroup({ id: runId });
  const planning = await group.thread({ id: "planning", bot: reviewer });
  const unit = await group.thread({ id: "unit", bot: reviewer });
  const integration = await group.thread({ id: "integration", bot: reviewer });
  const ask = (thread: typeof planning, stepId: string, prompt: string) =>
    thread.ask({ requestId: `${runId}:${thread.id}:${stepId}`, prompt });

  return sequence(
    () => ask(planning, "inventory", "List the project's test suites."),
    branch(inventory => inventory.status === status.completed, sequence(
      parallel(
        inventory => ask(unit, "review", `Find gaps in unit coverage: ${inventory.result}`),
        inventory => ask(integration, "review", `Can tests be cut without losing coverage? ${inventory.result}`),
      ),
      branch(reviews => reviews.every(review => review.status === status.completed),
        reviews => ask(planning, "summary", `Summarize the findings: ${reviews.map(r => r.result).join("\n")}`),
        reviews => reviews),
    ), inventory => inventory),
  );
}

const run = await reviewTests(space, runId);
const update = await run();
```

The app executes the lazy workflow and owns its conditions. `sequence` passes each result to the next step, `parallel` gives each step the same input, and `branch` runs the selected callback. Creating Threads and composing steps sends no prompts. SDK calls return typed updates with operation IDs, status, and results or blockers. The app uses them to drive its UI and tracker and manages any custom schedules. The runtime handles blockers that it can resolve, and a verified owner handles decisions that require approval.

An individual operation can be resumed after the app exits. Save its operation ID and reopen the same Space to resume it. If the app exits before receiving the ID, reuse the original request ID to recover the operation. Keep completed steps, resume pending ones, and start the summary when both reviews are complete.

## Slack

**Use the shipped bridge.** Run `gettomo setup` in the trusted checkout with the runtime host running. Pair an installed Slack app using its Socket Mode app token, bot token, and verified owner member ID. Start the bridge during setup or with `gettomo bridge start`. See the [Slack pairing guide](slack.md).

```sh
gettomo slack setup
gettomo slack briefing 09:00
gettomo slack status
```

Today, run `gettomo briefing` locally or DM `briefing` for a home-wide summary. The scheduled DM uses the same scope and runs on the bridge host's clock. Run `gettomo slack briefing off` to disable it. The proposal reuses the bridge scheduler for a daily briefing per Space. An app can combine Space briefings for its own view.

**Use your existing Slack bot with today's SDK.** Handle events in its existing listener. Verify the Slack workspace and sender against the configured owner, then look up the binding by workspace, channel, and root thread timestamp. Pin the SDK client to that binding's checkout and host. Serialize turns within the Slack thread and persist each event's chosen target or prior task ID before dispatch, so a redelivery uses the same route and prompt.

```ts
// Inside the existing handler, after verification and loading its durable job.
const requestId = `slack:${job.workspaceId}:${job.channelId}:${job.messageTs}`;
const turn = job.priorTaskId === undefined
  ? await client.ask({ target: job.target, prompt: job.text, requestId, wait: false })
  : await client.resume({ taskId: job.priorTaskId, prompt: job.text, requestId, wait: false });
await saveTaskId(job, turn.task.id);
```

The bot stores the returned task ID for the bound thread and collects progress with `client.resume({ taskId })`. A later message uses a new request ID and continues from the bound task. The bot renders the returned status in Slack and directs the verified owner to the runtime for permission decisions.
