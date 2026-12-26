# Slack

Pair one Slack app for one workspace and one owner to turn Slack into your headquarters. The Slack app acts as a chat bridge: the local GetTomo daemon connects over [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/), dispatches requests to teammates and team leaders on your runtime, and posts summaries back to headquarters. It needs outbound internet access and a running runtime host. No public callback URL is required. See the [glossary](../GLOSSARY.md).

## Guided pairing

Run `gettomo setup` first, or create your teammates and team from the [quick start](quick-start.md), then run `gettomo slack setup` in your trusted project directory:

```sh
gettomo slack setup
```

1. Select **Auto-create GetTomo app from CLI**. When `https://api.slack.com/apps` opens, scroll to **Your App Configuration Tokens**, click **Generate Token**, pick your workspace, and paste the `xoxe.xoxp-...` token into the masked prompt. GetTomo creates the Slack app via `apps.manifest.create`, generates the Socket Mode `xapp-...` token automatically, and detects your `U...` Slack member ID.
2. When the app's **OAuth & Permissions** page opens, click **Install to Workspace**, copy the Bot User OAuth Token `xoxb-...`, and paste it into the masked prompt.
3. Press Enter to accept `@engineering` as your DM default and confirm starting `gettomo daemon` so the chat bridge can reply right away. Setup verifies the credentials and sends a welcome DM.
4. To use GetTomo in channels later, invite the app with `/invite @GetTomo` and run `gettomo slack bind '#channel' @engineering` or rerun `gettomo slack setup`. If you already created a Slack app, choose **Use existing app tokens or create manually in browser** on step 1 instead.

For scripts, export `SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN`, then run `gettomo slack setup --yes --owner U0123456789 --dm @engineering --bind '#engineering=@engineering'`. Use `--replace` to replace an existing chat bridge pairing.

## Manual connect

1. Create your teammates and team using the [quick start](quick-start.md). Choose a project directory you trust. Slack requests run with the same project access and provider costs as local asks.
2. In [Your Apps](https://api.slack.com/apps), choose **Create New App** → **From a manifest**. Select your workspace, paste [slack-manifest.yaml](slack-manifest.yaml), review the scopes, and install the app. Use a dedicated app. Another Socket Mode consumer could receive events meant for this machine.
3. Under **Basic Information** create an app-level token with `connections:write`. Under **OAuth & Permissions** find the bot user OAuth token. In Slack, copy your own member ID from your profile. The ID you configure can run local sessions. Check it carefully.
4. Put the two tokens in your environment for the connect command only. For example, in Bash or Zsh, use a subshell so they expire from the shell environment after pairing. Replace `U0123456789` with your member ID.

```sh
(
  printf 'App token (xapp-): '
  read -rs SLACK_APP_TOKEN
  printf '\nBot token (xoxb-): '
  read -rs SLACK_BOT_TOKEN
  printf '\n'
  export SLACK_APP_TOKEN SLACK_BOT_TOKEN
  gettomo slack connect --owner U0123456789 --dm alex
)
```

Invite the app to each channel you want to use. From the project directory, start the local chat bridge with `gettomo bridge start`. The `gettomo daemon` command also works as an alias. Restart an older GetTomo build with `gettomo bridge stop` followed by `gettomo bridge start`. The current build detects pairing changes automatically.

```sh
gettomo bridge start
gettomo slack bind '#engineering' @engineering
gettomo slack bind '#design' max
gettomo slack status
```

Use a quoted channel name or its ID. Connect checks the bot identity and app token. Status shows the workspace, bot, owner, routes, and worker heartbeat. A recent heartbeat means the local worker initialized, without guaranteeing current network connectivity.

## Send work

| Where | Example | What happens |
| --- | --- | --- |
| DM | `max: Investigate the login issue` | Starts a session with teammate Max |
| DM | `@engineering: Investigate the login issue` | The team leader delegates across teammates and summarizes |
| DM | `Summarize the tests` | Uses the optional `--dm` default |
| Bound channel | `Can @GetTomo check the login flow?` | Starts work with the bound teammate or team |
| Bound channel | `@GetTomo max: Investigate the login issue` | Overrides the bound target with Max for that thread |
| Existing channel thread | `@GetTomo summarize the error above` | Joins the thread with up to 20 prior human replies as untrusted context |
| Reply in an active thread | `Now check the regression tests` | Waits for the prior turn and continues its session |

In a bound channel, GetTomo reacts on the request with `:eyes:` while active, `:white_check_mark:` when completed, `:octagonal_sign:` when stopped, and `:warning:` when needing attention or blocked, posts a live checklist card in the thread, edits that checklist in place as a team leader delegates to teammates, and posts the synthesized answer under the leader's Slack identity. Click **Stop** on an active checklist card to cancel unsent teammates, silence queued replies and pending DM approval cards for that turn, and end that thread chain. Mention `@GetTomo` again in the same thread to start a fresh turn. Individual teammate results remain available with `gettomo task <id>`. The Slack worker continues after a permission pause clears.

Each ordinary top-level prompt starts fresh. Replies follow the original teammate or team leader across restarts. The worker processes distinct replies in arrival order. Changing a binding invalidates old threads. Start a new thread after a change. A blocked turn needs local inspection. Use `gettomo task <id>` for details and `gettomo resume <id>` for uncertain deliveries.

## Suggestions and daily briefings

DM `suggest investigate login redirect` for a session or teammate recommendation. Use `suggest @engineering investigate login redirect` to restrict the search to a team's teammates. Suggestions use the [local ranking rules](sessions.md#find-the-right-friend) in the directory where the daemon started. Start a new DM with the suggested `resume #12 <prompt>` or `max: <prompt>` to send work.

DM `briefing` for open turns and outcomes from the past 24 hours across the entire GetTomo home. It lists at most six entries per section with IDs, status, and teammate names. Prompts, replies, paths, and session IDs stay out of these summaries.

Both automatic options start off. Enable them independently on your computer.

```sh
gettomo slack suggestions on
gettomo slack briefing 09:00
gettomo slack status
```

Suggestions mode previews unaddressed top-level DMs instead of sending them to the default target. Explicit targets, thread replies, and channel mentions keep their usual behavior. Run `gettomo slack suggestions off` to restore the default.

The daily DM goes only to the paired owner in headquarters. It uses 24-hour time on the daemon host. The first check at or after the selected time sends today's briefing, even if you enable it late. The daemon skips missed days and records an attempt before sending, so a connection failure can lose a briefing. Restarting or changing the time does not repeat today's attempt. Run `gettomo slack briefing off` to disable it.

From the checkout you want to follow, use `--space` to schedule a briefing scoped to that Space.

```sh
gettomo slack briefing 09:00 --space
```

## Continue existing work

Send [`/tomo inbox`](sessions.md#what-needs-you) in a new owner DM to see blockers and replies to collect by project. **View details** shares request and reply excerpts with Slack. Use **Collect reply** to save a ready response or **Recent results** to review completed work.

Send a new message in the app DM as the paired owner. Use the GetTomo task number, including the `#`.

| DM | Effect |
| --- | --- |
| `tasks` | Show up to 15 recent tasks with their teammate and status. |
| `sessions` | Show up to 15 visible linked sessions on this Paseo host, with the latest task number and live status. |
| `status #12` | Check the local task and its delivery receipt. |
| `link #12` | Connect this thread without sending work or copying history. Reply in the thread to continue. |
| `resume #12 Check the fix` | Send one follow-up and continue in the same thread. |

Lists and status replies omit prompts, results, session IDs, and project paths. A teammate's response to a follow-up can include private context. Only link sessions you trust this Slack workspace to receive. A task number selects the existing session at its current point. Later work from the CLI or Paseo remains part of its context.

Use a completed task with a confirmed delivery on the connected host. For an untracked Paseo session, first run `gettomo link max --agent <id>` locally, then `gettomo resume <task-number>` to collect its current reply. If the session is busy or needs attention, resolve it first, then start a new DM command.

The commands apply only to top-level owner DMs. In a linked thread, a reply such as `status #12` is a prompt for the teammate. To send a command as a literal top-level prompt, use an explicit prefix such as `max: tasks`. A channel mention cannot link an existing task.

## <a name="group-runs"></a>Team runs

Owner DMs in headquarters can follow and control [queued team runs](groups.md#queue-a-group-run).

| DM | Effect |
| --- | --- |
| `runs` | Show up to 15 recent runs with their team and state. |
| `run #3` | Show the run and its assignments. For an unfinished run, post one more reply in the same thread when it completes or stops. |
| `cancel run #3` | Cancel a queued run, or every unsent assignment of a running one. Sent work keeps running. |
| `cancel run #3 qa` | Cancel one unsent assignment. |
| `retry run #3 max` | Replace a definitely failed assignment. A repeat returns the same attempt. |
| `retry run #3 max to luna` | Reassign it to another capable teammate. |

GetTomo checks a followed run about every 2 seconds. It retries the final reply only if Slack definitely refused it, for example with a rate limit. When a post is cut off and the outcome is unknown, it is not sent again, so that reply can be missing but is never duplicated. A retry DM uses its Slack message as the request ID, so a redelivered DM returns the same attempt. Slack advances a run with the same `--limit` as the CLI.

Replies show states, teammates, and task numbers only, never prompts, notes, or results. Team work stays read-only, so no message can grant edits or publish anything. These commands act only as new top-level DMs; in a thread they do nothing. They are available in Slack only. Telegram and Discord treat the same text as a prompt.

## Permissions

Answer permissions in Paseo by default. To receive buttons for eligible tool requests, check **Interactivity & Shortcuts → Interactivity** in your [Slack app settings](https://docs.slack.dev/interactivity/handling-user-interaction/), then run `gettomo slack approvals on`. Use `gettomo slack status` to verify. This applies to active GetTomo turns on the connected Paseo host, including those started outside Slack. A linked session alone does not authorize a decision.

Only the paired owner's DM receives **Approve once** and **Deny**. The card names the teammate, task, and tool. It omits arguments. Review the exact operation in Paseo before approving. A tool can run commands with your local privileges. Questions, plans, custom provider choices, and multiple simultaneous requests stay in Paseo.

The first valid click wins. Buttons expire after ten minutes. Run `gettomo slack approvals off` to revoke outstanding buttons. This cannot undo a decision already sent. Check Paseo for the result, especially if Slack still shows old buttons after a restart. Delivery is never retried after an uncertain send.

## Visibility and access

The manifest requests channel and private-group read access for resolving names and checking membership. Message history scopes deliver unmentioned thread replies and DMs. Slack can send other channel messages to the app. The worker filters them before storage. It ignores other authors, bot messages, edits, external shared channels, and unrelated threads. Only invite the app to channels where this access is appropriate.

The `chat:write.customize` bot scope lets Slack show each teammate's name and avatar on their replies and status updates, and `reactions:write` lets GetTomo mark channel requests with status reactions. Update the manifest and reinstall an existing Slack app in the workspace to grant new scopes. GetTomo automatically degrades without failing when either scope is missing. Use `gettomo set <name> avatar <https-url|:emoji:|winkfold[:<style>]|off>` to customize a teammate's avatar, or `gettomo setup --avatar-style winkfold:<style>` to switch the team default. Use `off` to return to the team style, built-in image, or preset emoji.

DMs include results. Channels bound from the CLI get teammate names, task IDs, and status by default. To publish replies to everyone in a trusted channel use `gettomo slack bind '#design' max --share-results`. Results can include code, private memory, and secrets. Each update uses up to three posts in a DM or one post in a channel. Each post holds up to 3,500 characters before escaping. If the reply is longer, use the listed `gettomo task <id>` commands to read it locally.

On completion in a status-only channel, GetTomo shows the command to read the result locally with `gettomo task <id>` and suggests `/tomo bind share` if you want future replies posted in the channel. For a team with a final synthesis, the command points to the synthesis task.

## Recovery and removal

```sh
gettomo slack unbind '#design'
gettomo slack disconnect
```

Disconnect deletes the local credentials, queued prompts, bindings, and thread mappings. The database retains workspace IDs, channel IDs, and message timestamps to reject duplicate deliveries after reconnecting. Existing GetTomo tasks and Paseo sessions stay in place. Work already in progress can finish. Revoke tokens in Slack to invalidate other copies.

Treat `$GETTOMO_HOME/slack.db`, which defaults to `~/.gettomo/slack.db` on a new installation, as a secret. It stores plaintext tokens in an owner-only SQLite file, plus routing, pending prompts, and delivery state. Programs running as you can read it. Keep it out of source control and unprotected backups. A damaged or insecure file blocks Slack. If a thread link is damaged, the worker preserves the affected record, flags it in `gettomo slack status`, and continues serving other threads. Stop the GetTomo daemon and preserve a copy for recovery before repair.

The worker stores accepted messages before acknowledgment. The task ledger deduplicates repeated requests. Outgoing Slack posts are best effort. A crash or network failure after a local state change can lose a notification. Check `gettomo tasks` before submitting work again. Messages sent while the daemon is offline can be missed.

## Chat commands

Install the updated Slack manifest and grant `im:write` to verify the owner's bot DM. The manifest adds the native `/whats-going-on`, `/daily-review`, `/team`, `/tasks`, and `/tomo` menu entries. Use `/tomo help` to see enabled commands. Views appear privately in shared channels unless the binding shares results. Custom native commands need a DM or a bound channel and return their answer privately unless the binding shares results.

Use `$GETTOMO_HOME/commands.yaml` to override descriptions, disable built-ins, and define read-only prompt commands. See the [command settings example](bots.md#chat-commands). Run a custom command with `/tomo <command> [args]` or type `/<command> [args]` in a DM. Start a new DM with `engineering:` or `@engineering:` to address a team, or `max:` to address a teammate. GetTomo updates your DM status message when the answer is ready. Reply in the same thread to continue.

## Bind from Slack

In a trusted channel, send `@GetTomo bind` or `/tomo bind` to connect it to your DM default or the team's default target. Everyone in that channel can read replies. Use `@GetTomo bind status` for status-only updates, `@GetTomo bind max status` to choose a teammate, or `@GetTomo unbind` to disconnect it. GetTomo confirms these changes privately.

Send `@GetTomo channels` in a channel or `channels` in your GetTomo DM to see available channels and bindings privately. Use `bind #engineering [target] [status|share]` or `unbind #engineering`. A channel mention or ID also works.

Chat `bind` and `unbind` run once on receipt, so send the command again if the daemon stops before confirming.

## Use GetTomo from an existing Slack app

Use `gettomo slack setup`, `gettomo bridge start`, and `gettomo slack status` for the built-in bridge. To connect a Slack app you already operate to the SDK, call the [example handler](../examples/slack.ts) from that app's existing listener. Each Slack app keeps its own event consumer.

```ts
import { bot, preset, runtime, space } from "@gettomo/sdk";
import { createSlackHandler } from "./slack.ts";

const project = await space({ cwd: projectDir, runtime: runtime.paseo, hostId });
const handleMessage = createSlackHandler(
  verifiedOwnerDm,
  project,
  bot({ name: "alex", model: reviewModel, preset: preset.manager }),
  postOnce,
);
// Pass each normalized, queued Slack message to handleMessage.
// Call await project.close() when the app shuts down.
```

Have your listener verify Slack delivery using its existing Socket Mode connection or request signature checks. At startup, use the bot token's `auth.test` workspace and bot user IDs, the human owner's verified member ID, and the one-to-one DM channel returned by `conversations.open` for that owner. Supply these values as `verifiedOwnerDm`. When normalizing events, set `isPrivateDm` only for a private one-to-one DM and `isHumanMessage` only for an ordinary human message. Drop shared events, bot events, and message subtypes such as edits in your listener. The example checks the workspace, sender, and exact DM channel before sending a prompt. If you copy the example into an app, import its SDK symbols from `@gettomo/sdk`.

Persist accepted messages in the listener's existing queue and process turns in order within a Slack thread. The example uses workspace, channel, and root timestamp as the Space thread ID, plus the message timestamp for a distinct request ID per turn. Retry the same message against the same checkout, host, and Bot after an interrupted SDK call. The request ID recovers the existing operation, and a follow-up uses the original root timestamp with a new message timestamp. If a turn is still running, retry that queued turn before dispatching the next message in the thread.

Implement `postOnce(key, reply)` with your app's durable delivery records and `chat.postMessage`. Use the supplied delivery key to skip an already sent reply. Record an attempt before sending and reconcile uncertain sends before retrying so a crash after Slack receives a post does not duplicate it. The example shares a bounded plain-text result only in the verified owner DM. Keep the returned operation ID for local inspection, and resolve permission requests in the connected runtime.
