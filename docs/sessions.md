# Find and continue a session

## From headquarters in chat

In a connected [Slack](slack.md#continue-existing-work), [Telegram, or Discord](bots.md#continue-a-conversation) headquarters DM, send `suggest login redirect` to find the session that investigated the bug. If GetTomo suggests Max's task #12, send `resume #12 Which test failed?` as a new DM. Reply in the thread to continue. Use the task number from your own suggestion.

## What needs you

Send `/tomo inbox` as a new DM to your primary GetTomo bot in Slack, Discord or Telegram. The paired owner sees a **Needs you** card across projects on the connected runtime host, including sessions they haven't followed.

```text
Needs you (2)
Project · payments
#12 [max] · Resolve permission in the runtime.
Project · storefront
#19 [alex] · Collect reply with gettomo resume 19.
```

Choose **Refresh** to check again. Resolved items disappear and longer lists have page controls. The card includes permission requests, errors, blocked work, uncertain deliveries and replies awaiting collection. **Recent results** shows the latest completed turns from the past 24 hours separately.

The lists show project folder names, task numbers and teammates for verified GetTomo session links. Sessions with no project information appear under **Unknown project**. Use `gettomo inbox --all` locally to check live sessions you haven't linked. Use `/tomo activity` to manage your watchlist. A custom `/inbox` command still runs its configured prompt.

### Review one task

**View details** sends excerpts of the original request, current task and available reply to your chat provider. They may contain private project information, even for a task started locally. Open details only in a DM you trust. The card shows teammate-reported checks when available. GetTomo does not run tests from the card.

| Action | What happens |
| --- | --- |
| **Collect reply** | Saves just the selected, delivered turn's completed response. A team plan may still need `gettomo resume <id>` locally to start assignments or synthesis. |
| **Review changes** | For a completed editable session, lists up to five filenames from the verified worktree, excluding ignored new files and private delivery exclusions. For a full local preview use `gettomo deliver preview <id> --check "bun run check"` with your project's check command. |
| **Request revision** | Shows how to send a new top-level DM such as `resume #19 Include a regression test`. Editable sessions require a local `gettomo resume 19 "Include a regression test" --edit`. Only sending that follow-up starts a new turn. |
| Permission or failure | Review permissions in your runtime. Inspect errors locally with `gettomo task <id>` before deciding whether to retry. |

Buttons expire after 30 minutes or a bridge restart. If a turn changed or a collection could not be confirmed, reopen the inbox and check **Recent results**. Inbox buttons never dispatch work, approve tools, publish changes or change your watchlist.

## From a terminal

Run these commands where the session started. `gettomo sessions` lists local links offline. Use the live view to see current status.

```sh
gettomo sessions --live
gettomo sessions --search "login"
gettomo inbox --all
gettomo inbox --watch --json
```

Live views show the active host's visible sessions, including ones you have not linked. Use `--all` to include other directories on that host. Search looks at titles, paths, models, teammate names, agent IDs, status, and the last five local task prompts. No transcript or memory file is fetched for search. The inbox lists pending permissions, failed work, delivery questions, and replies to collect. Answer permissions in Paseo.

`--watch` keeps the command running in the foreground. It polls every five seconds, prints only changed snapshots, and stops on Ctrl+C or a connection error. With `--json` each line is a complete snapshot.

To use a session you found, copy its agent ID into `gettomo link max --agent <id>`, then run `gettomo resume <task>` once to collect its current reply.

For a new request, let GetTomo decide whether to continue related work.

```sh
gettomo ask max "Investigate the login redirect" --reuse --request-id login-1
gettomo ask max "Test the login redirect" --reuse --request-id login-2
gettomo ask @engineering "Review the checkout timeout" --reuse
```

`ask --reuse` looks for a completed local ask in this directory on this host, with the same teammate or team leader and model. At least two topic words must match. A unique, idle match continues that session. A miss starts fresh. A weak match, tie, or busy session stops the send. Use plain `ask` to start fresh or `resume <id>` to choose explicitly. Retry with the same request ID and flags to keep the original choice.

Team asks stay with the team leader. Personal sessions, delegated work, Slack threads, and scheduled jobs stay separate. To search the team's assigned **teammates** instead, preview a route before sending.

```sh
gettomo route @engineering "Check the login redirect"
gettomo route @engineering "Check the login redirect" --send --request-id login-redirect-1
```

The first command previews the matching teammate session and shows the words that matched. The second evaluates the current matches again and sends only to a uniquely matched, ready session. To pin a particular choice, use `gettomo resume <task> "<prompt>"` instead. Reuse the same request ID when retrying a send.

Routing checks linked sessions in the current directory. Give a teammate name to search that teammate's work, or a `@team` to search its teammates. Team leader conversations are excluded to avoid triggering new delegations. Session topics rank first, followed by matching terms in each teammate's description. Weak, tied, or visibly busy matches stop the send. A route miss never starts a new session.

GetTomo checks the receipt's message ID against the latest complete Paseo turn before recording a reply or dispatching assignments. If another client has advanced the session, the timeline is incomplete, or an older in-flight prompt has no matching ID, collection stops with exit 5. Inspect the session in Paseo before retrying. The task stays unsettled and no prompt is resent. Paseo checks and message delivery are separate operations. If another client starts work in that gap, Paseo queues the prompt. Avoid using two clients to drive a session at the same time. A manually attached session has no original GetTomo prompt, so its initial read is a snapshot. You cannot move a team task to another session or repair a task by taking over a session that another task already tracks. Subsequent follow-ups use message IDs.

## <a name="find-the-right-friend"></a>Find the right teammate

```sh
gettomo suggest "Investigate the login redirect"
gettomo suggest @engineering "Refactor the parser"
gettomo briefing
```

Suggestions are read-only. GetTomo looks for a unique session with at least two distinct topic matches in the current directory on this host. If a matching session is busy or the evidence is weak or tied, inspect the task or refine your prompt. With no matching session, GetTomo compares descriptions, then looks for role keywords from the `manager` and `engineer` presets. Use `--description` when creating a teammate to describe specialties. An optional `@team` limits the search to its teammates.

The briefing works offline. It reports open turns from this GetTomo home and completions and failures recorded in the last 24 hours. Parent IDs connect team work and follow-ups. A completed leader turn can still have open teammates. Use `--json` for the full list, or [request a daily Slack DM](slack.md#suggestions-and-daily-briefings).
