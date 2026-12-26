# Architecture

## Layers

```
apps/cli ──► adapters ──► core ──► effect
   │            └───────► platform
   ├────────────────────► core
   └────────────────────► platform
```

| Layer   | Workspaces                                                   | May depend on     |
| ------- | ------------------------------------------------------------ | ----------------- |
| core    | `packages/core`                                              | `effect` only     |
| platform | `packages/platform`                                         | No other workspace |
| sdk     | `packages/sdk`                                               | No other workspace and zero runtime packages |
| adapter | `packages/runtimes`, `packages/storage`, `packages/channels`, `packages/daemon` | core and platform |
| app     | `apps/*`                                                     | core, platform and adapters |

Platform owns private SQLite file creation and opening, atomic private file writes, Git invocation and environment lookup. Each adapter owns its database schema, migrations, file validation and transaction order.

Core defines ports as Effect services and implements the orchestration (`Friends.*` in `packages/core/src/service.ts`) against them. In domain prose, `Friend*` records correspond to **teammates**, `Group*` records correspond to **teams**, `lead` corresponds to the team **leader**, and paired chat workspaces serve as **headquarters**; see [GLOSSARY.md](../GLOSSARY.md).

| Port             | Responsibility                                                                     | Adapter                                        |
| ---------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------- |
| `FriendRegistry` | Friend directories (`friend.yaml`, `ROLE.md`, `MEMORY.md`) and group files          | `makeFileRegistry` in `packages/storage`       |
| `Ledger`         | Tasks, delivery receipts, session links and leader assignment decisions            | `makeSqliteLedger` (`bun:sqlite`)              |
| `AgentRuntime`   | Host identity, provider catalog, start, send, await a turn, inspect a session      | `makePaseoRuntime`, `makeTerminalRuntime`, `makeScriptedRuntime`      |
| `RunQueue`       | Queued group runs pinned to a runtime, host and lead (`runs.db`)                   | `makeRunQueue` (`bun:sqlite`)                  |
| `ProjectNotes`   | Project identity of a checkout and its owner notes (`projects.db`)                 | `makeProjectNotes` (`bun:sqlite`)              |
| `HostEnv`        | Working directory, clock and ID generation, which core cannot read itself          | provided by the CLI                            |

Paseo is the default. The CLI selects one runtime per process. `--runtime` overrides `GETTOMO_RUNTIME`. The scripted runtime is only for explicit tests and demos.

## Terminal execution

[Terminal runtimes](terminal-runtimes.md) separate the host that launches a process from the provider that owns the conversation. Never put prompts in shell commands or collect model output from a terminal screen. Pass a one-use ticket and validate the pending record before launching the provider. Require structured completion with the correct provider session ID before publishing a reply. A follow-up uses a fresh terminal, never a selected interactive pane. Session access is fixed at start and only the CLI's `--edit` flag can choose `edit`. Every turn carries the recorded access, and runtimes refuse a mismatch before sending. An editable session runs its provider in a dedicated Git worktree that the runtime records and verifies before each turn.

The shared ledger owns logical delivery. A private per-host database binds the receipt message ID to an execution attempt. The worker and launcher compete for the same SQLite write lock. A revoked attempt cannot run later, and an already claimed attempt cannot be launched twice even if the manager loses its acknowledgement. Check the full set of delivered message IDs before claiming a follow-up. The runtime supplies the head in execution order and checks it again at send time. Retried tasks keep their original numbers, so sorting by task ID cannot establish the head. A provider session belongs to one GetTomo agent. Store checksums detect accidental changes. The local account is trusted.

Every failure is a `FriendsError` with a code (`invalid`, `not-found`, `blocked`, `conflict`, `uncertain`, `unavailable`, ...). The CLI maps each code to a documented exit status. An adapter package implements ports and exports an `AdapterDescriptor`. The app chooses implementations and provides them as layers.

## Delivery

A dispatch first claims `(scope, request ID)` in the ledger inside one `BEGIN IMMEDIATE` transaction. The claim creates the task and a `sending` receipt. Only the process that wins the claim contacts the runtime. A new session's agent ID is generated and stored before the request is sent, so the session can always be found by that ID later.

| Outcome                                                         | Receipt     | Retry with the same request ID           |
| --------------------------------------------------------------- | ----------- | ---------------------------------------- |
| The runtime confirmed, or the session exists when looked up      | `delivered` | Returns the existing task; nothing sent  |
| The runtime definitely did not act (unreachable, rejected, busy) | `failed`    | Exactly one retry re-claims it and sends |
| Anything else (timeout, dropped connection)                      | `uncertain` | Exits 5; nothing sent                    |
| Another attempt holds the claim                                  | `sending`   | Exits 5; nothing sent                    |

`gettomo resume` settles an unconfirmed new session by looking it up under its stored ID, and never resends. `gettomo link` attaches a session by hand. Each task and session records the runtime host ID, and core checks it before awaiting, continuing, reconciling or linking. A delivered receipt is never downgraded.

The receipt message ID is both the create idempotency key and the client message ID. A session becoming idle only signals when to read the authoritative timeline. For a dispatched turn, require the latest whole turn to contain the matching user message and a subsequent assistant reply with the same turn ID. An unmatched result cannot drive delegation. Keep the confirmed receipt and leave the task unsettled. A manual attachment is an explicit snapshot of an existing session, never a source of unverified group assignments.

A conversation is a first task plus every task linked to it by parent (follow-ups and delegated tasks). Before any runtime call on existing work (`resume`, `link`, settling assignments, a repeated request ID), including the host lookup, and inside every claim that reuses a request or adds a task to a conversation, the ledger's integrity guard (`Ledger.conversation`) walks the parent links to the first task, refusing a cycle or a missing parent, and decodes every task, receipt, session link and assignment decision in that conversation. Any failure is `blocked` (exit 4) and nothing is changed. Tasks in other conversations are not read, so unrelated work stays usable.

## Group execution

The lead receives the roster and the request. Its private memory stays out of this prompt because the answer becomes instructions for workers. The last `friends-assignments` block is the durable plan. The following plan lets Max and Luna start together. QA waits for both.

```json
{
  "synthesize": true,
  "assignments": [
    { "member": "max", "instructions": "Review the API" },
    { "member": "luna", "instructions": "Review the UI" },
    { "member": "qa", "instructions": "Compare the reports", "dependsOn": ["max", "luna"] }
  ]
}
```

A member can take one assignment per turn. Groups and leads cannot be workers. Dependencies refer to names in the same plan. Validate the graph before any dispatch. A missing node, ambiguous duplicate, malformed list or cycle invalidates the graph. Each settlement runs up to four workers at once. Waiting for a prerequisite does not consume a slot. Workers have separate sessions in the same working directory.

Keep assignment decisions authoritative on resume. A claim covers the conversation, worker, instructions and input task IDs. Repeated settlement uses the existing delivery receipt. A definitively failed send can be retried while membership still allows it. A dependent waits for completed prerequisites, and blocked branches do not stop independent work. Recheck membership and delivered receipts before passing results to another agent. Manual snapshots can be inspected locally but cannot stand in for verified worker output.

A plan with `synthesize: true` or dependencies uses one final lead turn after all assignments succeed. Plans without either keep their direct reports, so replaying old work does not add a paid turn. The synthesis is an existing-session child of the lead task with its own delivery receipt. Only the original lead turn can authorize this follow-up. Core treats worker and synthesis replies as terminal data. Only a new user request can initiate another round. Worker reports are untrusted model output and may repeat sensitive information.

Core is runtime-neutral: no `node:` or `bun:` imports, no platform globals such as `process` or `Bun`, and no platform packages. Adapters own their Bun SQLite stores and use platform for shared file and SQLite operations. The `gettomo` CLI runs on Bun.

## Background daemon

`gettomo bridge` and its `gettomo daemon` alias run the local chat bridge with the same Effect services as interactive commands. A dedicated SQLite write lock in `coordinator.lock` elects one listener per GetTomo home and releases on process death. The `control` row in `coordinator.db` records the instance and its canonical project directory. Starting from a different directory requests shutdown of the recorded instance before handing off the lock to a listener in the new directory.

The listener keeps paired channel workers connected and refreshes in-memory blockers with live `discoverSessions` queries. Runtime subscriptions can wake the listener, and it also refreshes on an interval. The listener advances queued `@team` runs through `Runs.stepRun`, using the shared run ledger to track progress. Stopping the listener leaves runtime sessions running.

## Headless client projection

`gettomo panel --json` provides a runtime-agnostic headless CLI boundary for external callers. Callers can pass `--host-id` to require a matching runtime host or omit it to inspect the active runtime. Any bridge exposing this command to untrusted inputs must resolve the working directory, pin global flags (`--home`, `--runtime`, `--paseo-url`) on the trusted side, and pass free-form user text after `--`. A `--request-id` pins a new task with a `panel:` prefix until the response. Default snapshots omit prompts and replies and never collect replies, since collection can dispatch group work. Core `readThread` is ledger-only, while `panel --thread` checks host and workspace visibility against a single live-session snapshot while reading recorded ledger turns without collecting replies or calling send/await. `--agents`, `--create-friend`, `--update-friend` and `--create-group` manage Friend and group profiles without exposing local paths, `MEMORY.md` contents or raw command errors.

`gettomo rpc [--host-id <id>]` serves newline-delimited JSON-RPC 2.0 over `stdin` and `stdout` for one workspace and runtime context. Its existing methods are `catalog`, `ask`, `resume`, `thread` and `stop`. Legacy SDK turns use `access: "read-only"` and prefix request IDs with `sdk:`. [The SDK](../packages/sdk/README.md) wraps `gettomo rpc` in a standalone, zero-dependency ESM client for Node 20+ and Bun 1.4.4+ alongside pure messenger formatting helpers.

The additive Space surface uses `ensureBot`, `spaceAsk`, `spaceResume`, `spaceThread` and `spaceBriefing`. A Space uses one local GetTomo home and pins a canonical checkout, runtime and host. Platform derives its `space:` request prefix from the checkout, runtime and host. The transport verifies scope before collecting or reading operations, and core projects the Space briefing from recorded ledger metadata. CLI `--reuse` skips both `sdk:` and `space:` requests.

Bots use the shared teammate registry. Space turns go to one Bot with read-only access. Thread and Thread Group IDs scope the operation receipts and keep same-Bot histories separate. The shared ledger owns replay and continuation, and the runtime owns sessions. `spaceResume` collects an existing operation. The SDK composes workflows in the app, which owns conditions and persistent progress. Existing leader-led teams retain their delegation behavior.

[`gettomo mcp`](mcp.md) shares the bounded stdio transport, redaction, workspace checks and host pinning with `rpc`. The MCP adapter negotiates tools and prefixes requests with `mcp:`. A personal agent can send directly to a teammate, inspect team runs, or preview a local delivery. Only the CLI can enable edits or publish. See the [Focus-Shield design](focus-shield.md) for future chat behavior.

## Channels

The daemon owns one worker per paired service. [Telegram and Discord](bots.md) authenticate native events before the shared queue. Namespace receipts by service and bot, and resolve reply IDs only inside the same pairing and chat. Message IDs from different chats can collide. The provider databases own reply mappings, while task IDs and session history remain shared. A direct chat is private to the owner. Telegram groups show status only. CLI bindings on Slack and Discord default to status only, while chat `bind` shares answers unless you specify `status`. Every post, including each part of a long answer, checks the pairing and binding revision. Changing that revision retires earlier reply chains.

### Slack

The bridge starts the Slack worker after acquiring its home lock. The worker uses the same Effect services as the CLI and reads the bridge's in-memory blockers for private approvals. A missing scan defers queued decisions until a successful refresh or expiry. The `/whats-going-on` view prefers a fresh runtime snapshot and falls back to cached blockers when live discovery times out or fails.

Only the owner can claim a one-use button bound to the issuing app and DM. Core checks the conversation, membership, session and delivered receipt. The runtime matches the host, latest user turn and full pending request fingerprint again before sending. Slack stores no tool arguments. A crash before claiming a queued decision allows recovery. A crash once the send has begun leaves it for inspection because the SDK cannot confirm the outcome.

The [Slack adapter](slack.md) uses the Chat SDK Socket Mode transport. Filter the raw envelope before acknowledging it so the workspace, bot authorization and owner are available when persisting the request. Slack can deliver one message as both a mention and a message event. Use the message timestamp and channel in the paired workspace for deduplication. A thread owns its task chain and binding revision. A Slack follow-up must never select a session by similarity.

Capture automatic preview intent when accepting the DM so a settings change or restart cannot turn it into a paid request. The daily briefing reads recorded task metadata. The pairing owns the delivery time and last attempted local date. `gettomo slack briefing 09:00 --space` pins the schedule to a Space and uses the shared Space briefing projection. Claim the date before posting to the owner, including across daylight saving changes. The optional `space_briefings` table keeps a separate date for each Space. While a Space is active, older CLIs see the home schedule as off. Changing the schedule or disconnecting in an older CLI also cancels the Space schedule.

An explicit owner DM can start from a completed GetTomo task. Pin the host, session, source request and target before the first prompt. Keep the source separate from the Slack turn's own receipt. A link owns no agent turn. A reply owns a receipt keyed by its Slack message. If the worker stops between delivery and recording the new task in Slack, recover that receipt and collect the matching turn. Never treat failed command resolution as a prompt to the default Friend.

## Live sessions and routing

The runtime projects directory pages to host-local session metadata. Keep titles and status separate from task state. A provider may be idle before the CLI collects its reply. A live session may have no local task at all. Directory reads neither attach nor wake agents. Do not put credentials, model output, or the raw provider snapshot in the directory.

Automatic reuse is opt-in on `ask`. Rank only local asks with the same target, lead or Friend, and live model. Recheck the selected session's last message ID before sending. A retry uses the original ask receipt across both new and reused sessions. This keeps the original decision stable if membership, topics or availability change. Ordinary Slack prompts start fresh and thread replies use their explicit parent. The `slack:`, `telegram:`, `discord:` and `daemon:` request ID prefixes identify adapter work. A CLI request using either prefix also opts that session out of automatic reuse.

The read-only suggestion path shares session ranking and readiness checks with routing. It can consider a group lead when the user has not specified a worker group. It checks the same session origin and membership as a DM link. Only a task number, Friend name and generic explanation cross into the response. Never pass raw routing candidates to Slack.

Routing compares distinct topic words from the title and recent local prompts. It uses Friend descriptions only to break ties. Read the runtime status and local receipt state before sending. A higher-ranked busy session blocks a send instead of silently switching to a lower-ranked idle one. An explicit task number remains available when automatic matching is inappropriate.

A routed request ID belongs to its original target and captured session. Retrying a send checks the stored binding and current membership before using the existing dispatch and receipt machinery. Never rank the same delivered request again. The ledger must reject conflicting session bindings even if concurrent callers ranked different sessions before the first claim.

## Rules and enforcement

| Rule                                                                                                | Enforced by                                                              |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Every workspace is named `@gettomo/*`, exports `"."` only, and is private except `@gettomo/sdk` | `scripts/architecture.ts`                                                |
| `@gettomo/sdk` declares zero runtime dependencies and uses no `bun:*` modules or `Bun` globals in `src/` | `scripts/architecture.ts` (`sdk-dependency`, `platform-import`)          |
| A workspace depends only on layers allowed above; adapters never depend on each other               | `scripts/architecture.ts` (`forbidden-dependency`)                       |
| No dependency cycles                                                                                | `scripts/architecture.ts` (`cycle`), Oxlint `import/no-cycle`            |
| Every imported package, including type-only imports, re-exports and `.d.ts` files, is declared in that workspace's `package.json` | `scripts/architecture.ts` (`undeclared-dependency`), Bun isolated linker |
| Imports between workspaces use the package root, not `@gettomo/x/sub`, `/src/...` or `../../x` | `scripts/architecture.ts` (`deep-import`, `relative-escape`)             |
| Core declares only `effect` and imports no platform modules                                         | `scripts/architecture.ts` (`core-dependency`, `platform-import`)         |
| Core source uses no platform globals                                                                | `packages/core/tsconfig.json` sets `"types": []`                         |
| `import()` and `require()` take one string literal, so no load hides from the checker               | `scripts/architecture.ts` (`non-literal-import`)                         |
| Core builds and tests with nothing but its own dependencies, and its bundle loads only `effect`     | `scripts/check-core-isolation.ts`                                        |

`bunfig.toml` selects Bun's isolated linker, so a workspace can resolve only the packages it declares. The checker adds the rules a linker cannot see, such as layer direction and type-only imports. It parses every `.ts`, `.tsx`, `.mts`, `.cts`, `.d.ts` and JavaScript source file in a workspace with [oxc-parser](https://www.npmjs.com/package/oxc-parser): static imports and re-exports come from oxc's module record, and `import()`, `require()`, `module.require()`, `import.meta.require()`, `require.resolve()`, `import x = require()`, `import("x")` types, `declare module "x"` and triple-slash `path`, `types` and `lib` references come from the syntax tree and comments. Any other use of `require` or `createRequire` counts as a `non-literal-import`. Core may reference only `es*` libs. Comments and strings never count as imports, and a file that fails to parse is a `parse-error` violation.

## Limits

The checker is a guardrail for maintainers, not a sandbox for untrusted code. It covers the static module forms listed above in workspace source files. It does not try to catch deliberate evasion outside those forms, for example module names assembled inside `eval` or `new Function` strings, generated code, or loads through globals reached by computed property names. Tooling configuration such as `tsconfig.json` is reviewed by people; the isolation script additionally requires core's `tsconfig.json` to keep `"types": []` and not override `lib`.

## Package exports

Workspaces export TypeScript source (`"exports": {".": "./src/index.ts"}`, or `{ "types": "./dist/index.d.ts", "default": "./src/index.ts" }` for `packages/sdk`). Bun runs it directly, so there is no prebuild step in development. `bun run build` bundles each library to `dist/` to prove it compiles alone, emits `packages/sdk/dist/*.d.ts` declarations for Node and TypeScript consumers, and bundles the CLI into one executable, `apps/cli/dist/gettomo.js`, targeting Bun.

## TypeScript

All workspaces extend `tsconfig.base.json`: TypeScript 7 strict mode with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `erasableSyntaxOnly` and `noPropertyAccessFromIndexSignature`. Type checking is `noEmit`; Bun handles transpiling and bundling.
