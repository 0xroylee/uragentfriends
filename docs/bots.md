# Telegram and Discord

Pair a dedicated Telegram or Discord bot with your numeric owner ID to use that chat app as headquarters. Each bot token configures a chat bridge between headquarters and your local GetTomo daemon, separate from your teammates, models, and runtime. Discord also supports optional separate bot accounts for individual teammates via `--friend` under the same owner. An owner can start work in the directory where the GetTomo daemon runs. These requests can run local tools and consume provider credits. Keep bot tokens in your shell's secret store and out of chat, shell history, and the repository. See the [glossary](../GLOSSARY.md).

## Guided pairing

After running `gettomo setup` or creating teammates from the [quick start](quick-start.md), pair Telegram or Discord interactively from your trusted project directory:

```sh
gettomo telegram setup
gettomo discord setup
gettomo daemon start
```

- **Telegram via `gettomo telegram setup`.** Create a bot with `@BotFather` using `/newbot`, paste the token into the masked prompt, open the printed `https://t.me/<bot>` link and press **Start**, then pick your discovered numeric user ID or enter it manually and check any Telegram group chats the bot has joined.
- **Discord via `gettomo discord setup`.** Create an app and bot in the [Discord Developer Portal](https://discord.com/developers/applications), paste the bot token into the masked prompt, open the generated OAuth2 invite URL with `View Channel`, `Send Messages`, `Read Message History`, `Add Reactions`, `Create Public Threads`, and `Send Messages in Threads` to add the bot to your server, enter your numeric Discord user ID after enabling **User Settings → Advanced → Developer Mode**, and select server text channels to bind.
- **Scripted one-liner.** Export `TELEGRAM_BOT_TOKEN` or `DISCORD_BOT_TOKEN` and pass `--yes --owner <id>` with repeatable status-only `--bind <channel>=<target>`, for example `gettomo telegram setup --yes --owner 123456789 --dm @engineering --bind '-1001234567890=@engineering'`. Add `--replace` to replace an existing pairing.

## Telegram

Create a dedicated bot with [BotFather](https://core.telegram.org/bots/features#botfather). Set `TELEGRAM_BOT_TOKEN` in the environment for the connect command. Use your numeric Telegram user ID, not a username. Start a private conversation with the bot first.

```sh
gettomo telegram connect --owner 123456789 --dm max
gettomo telegram status
gettomo telegram bind -1001234567890 @engineering
```

The last command is optional. Invite the bot to your Telegram group chat and use its negative chat ID. Mention `@YourBot` anywhere in a message to start a request, for example `the login page fails again @YourBot`. See [requests in channels and groups](#requests-in-channels-and-groups). The adapter uses [long polling](https://core.telegram.org/bots/api#getupdates). It refuses a bot with a configured webhook. Stop any other poller first. A fresh pairing ignores messages dated before setup.

## Discord

Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications). Set `DISCORD_BOT_TOKEN` in the environment for connect. Enable Developer Mode in Discord to copy your own user ID and a channel ID. Invite the bot with View Channel, Send Messages, Read Message History, and Add Reactions for that channel.

```sh
gettomo discord connect --owner 123456789012345678 --dm max
gettomo discord status
gettomo discord bind 234567890123456789 @engineering
```

The adapter uses the [Gateway](https://docs.discord.com/developers/events/gateway) and bot REST API. It requests direct and guild message events. Select the bot from Discord's mention menu anywhere in a message to start a channel request. Mention the bot again on a channel reply if Discord omits message content. Outgoing messages suppress mention notifications.

### <a name="give-a-friend-its-own-discord-account"></a>Give a teammate its own Discord account

Connect the primary chat bridge bot first. Create and invite a separate Discord application and bot for the teammate. Give it View Channel, Send Messages, Read Message History, and Add Reactions in the channels where the owner will mention it. Load that bot's token as `DISCORD_BOT_TOKEN` for this command; the CLI flag remains `--friend`.

```sh
gettomo discord connect --friend max
gettomo discord status
```

Select the teammate's bot from Discord's mention menu in a bound channel. The request goes to that teammate, and the reply comes from its bot account. A teammate's bot always sends work to its own teammate, even when the message starts with another name. Reply to that account's message to continue the same session. A private DM to the teammate's bot goes directly to that teammate. Use the primary bot's DM in headquarters for cross-session commands such as `link #12`.

### Team task threads

Bind the channel to a `@team` and mention the primary GetTomo bot. Give the primary bot Create Public Threads and Send Messages in Threads in addition to its channel permissions. Use a server text channel that supports creating a thread from a message.

```sh
gettomo discord bind 234567890123456789 @engineering --activity detailed
```

GetTomo opens a thread named `GetTomo task` on your request and keeps one [checklist](#live-checklist-and-stop) in it, edited as the team leader assigns work, teammates finish, and prerequisites hand off. Mention the primary bot in a new message inside the thread or reply to a message GetTomo recognizes as part of that task. Include a real mention in your reply if Discord omits the content. Detailed activity lists every teammate as the work moves. Use `--activity summary` to show only the leader while the turn runs and list the teammates when it ends. The activity setting appears in `gettomo discord status`.

To share the team's final answer, add `--share-results` to the team binding. Everyone who can see the thread can read the shared answer. Assignment instructions, individual teammate replies, and tool output are excluded from status updates. If the thread cannot be created or verified, GetTomo blocks the turn. Check `gettomo discord status` for the affected thread before submitting a fresh request.

### Show answers in a trusted Discord channel

Discord bindings created from the CLI show task status by default. To include Max's answers in a channel, replace the example ID with the channel ID and run the following command.

```sh
gettomo discord bind 234567890123456789 max --share-results
gettomo discord status
```

Check for `share results` next to the channel in status output. Start a fresh message by selecting the bot from Discord's mention menu. Only the paired owner can send work. **Everyone who can read the channel can see the answers**, which may include private project details. A dedicated teammate Discord account can share its answer only when the binding explicitly shares results for that same teammate. Discord delivers long answers in multiple replies with mention notifications suppressed.

To return to status only, run `gettomo discord bind 234567890123456789 max`. Changing the binding invalidates older reply chains. Use a new mention after changing it. Already posted messages remain visible.

## Requests in channels and groups

This section covers bound Discord channels and Telegram groups. Slack channels behave the same way, see [Slack](slack.md).

### Mention the bot anywhere

Put the bot mention at the start, middle or end of the message. GetTomo removes the mention and sends the rest as the request. A mention inside backticks or Telegram code formatting is treated as text, so you can paste a snippet that contains one. `bind`, `unbind` and `channels` work only when the message starts with the mention.

### Pick another teammate for one request

Start the request with a name and a colon to override the channel's bound target, for example `@YourBot max: check the flaky test` or `@YourBot @engineering: plan the fix`. A colon later in a sentence, such as `TypeError: undefined`, leaves the target alone. Replies in that conversation keep the chosen target. On Discord, a group override in a Friend's channel opens a `GetTomo task` thread, and a Friend override in a group channel replies in the channel. An unknown name gets a `No teammate or team named` reply, and no work starts.

### Status reactions

GetTomo reacts to your request while it works and again when it settles.

| State | Discord | Telegram |
| --- | --- | --- |
| Working | 👀 | 👀 |
| Done | ✅ | 👍 |
| Needs attention or blocked | ⚠️ | ⚡ |
| Stopped | 🛑 | 👎 |

Telegram accepts only a fixed set of reaction emoji, so some states use the closest allowed one. Reactions are best effort. A bot invited to Discord before version 0.3.5 lacks Add Reactions. Grant it to the bot's role in **Server Settings → Roles** to see reactions. Requests work without it. A Telegram group that restricts reactions also skips them.

### Live checklist and Stop

A request that takes longer than a moment gets a checklist reply. GetTomo edits that one message as work moves: the lead, each teammate with its prerequisites, and the final summary. The checklist shows only names, task numbers and states. Prompts, instructions and results stay out of it.

The checklist has a red **Stop** button that only the paired owner can use. Anyone else who clicks it gets a private refusal on Discord or a short notice on Telegram, and nothing changes. Stop does the following:

- cancels teammates that have not started
- drops replies you queued behind that request
- detaches work already running in the runtime, which you can inspect with `gettomo task <id>`
- ends the conversation and swaps the reaction to the stopped one

Stop no longer applies once the final reply starts posting. Each Discord Friend bot handles Stop on its own checklists. After Stop, plain replies in that conversation are ignored. Mention the bot again to start a fresh request in the same place.

When the request settles, GetTomo removes the button and posts one final reply. Telegram groups get a status summary and never the answer. A Discord channel gets the answer only when the binding [shares results](#show-answers-in-a-trusted-discord-channel). Group requests in channels ask the lead for a final summary of the teammates' work.

### Use earlier messages as context

Mention the bot partway through a conversation to give GetTomo the messages before it as background.

- **Telegram:** Reply to a teammate's message and mention the bot. GetTomo includes that message.
- **Discord:** Mention the bot inside an active public or private thread under a bound channel. GetTomo works in that thread without opening another one and includes the thread's starting message and recent messages. You can also reply to a teammate's message in a bound channel and mention the bot. Archived and locked threads are ignored.

GetTomo keeps up to the newest 20 messages from people, within 8 KB, and leaves out bot messages. It marks them as untrusted background, sends them with the first prompt only and does not save them. Discord hides the text of messages that do not mention the bot unless the app has the Message Content intent, which GetTomo does not request. The background may therefore contain only messages that mention the bot.

## Continue a conversation

Start `gettomo daemon start` in your trusted project directory. An already running daemon picks up new pairings. Each chat bridge accepts messages only from its configured owner. The optional `--dm` names the default teammate or `@team`. In a headquarters DM, send `max: investigate the login issue` or `@engineering: plan the fix`. Normal follow-up DMs continue your current conversation automatically. Start a fresh session explicitly with `new: <request>`, `/new <request>`, or bare `/new` before your next message. Replying directly to an earlier bot message continues that specific session. An unrelated reply does not start work.

Send `tasks`, `sessions`, `status #12`, `suggest login redirect`, or `briefing` as a fresh DM. To move work from another channel, send `link #12` and reply to its confirmation, or send `resume #12 check the fix`. Use a completed task on the same host. A link sends no prompt. It continues the session with its current history, including work done elsewhere. Discord team continuations in the bot's verified DM include the leader's final report after successful assignments. DM results may include private project context. Telegram group chats show status only. Discord channels can [opt into full answers](#show-answers-in-a-trusted-discord-channel). Handle permissions in the configured runtime.

Both services support `suggestions on|off` and `briefing HH:MM|off` with the same [owner DM behavior](slack.md#suggestions-and-daily-briefings). Settings are independent. For example, `gettomo telegram briefing 09:00` enables the daily Telegram briefing in headquarters. The bot needs an existing private chat. No schedule is enabled automatically.

Add `--space` to send a daily briefing for SDK work in the checkout and runtime host selected when you set the schedule. The bridge sends it while running for that Space.

Use `gettomo discord unbind 234567890123456789` or `gettomo telegram unbind -1001234567890` to retire a binding. Use `gettomo discord disconnect --friend max` to remove a teammate Discord pairing. `gettomo discord disconnect` removes the primary pairing and its readable teammate pairings and queued work. Use `gettomo telegram disconnect` to remove its bot pairing and queue. Revoke compromised tokens at the provider. Existing tasks and sessions remain available.

## Delivery and recovery

Treat `telegram.db` and `discord.db` in the GetTomo home as secrets. They contain plaintext credentials, pending prompts, and thread links in owner-only files. Version 0.3.5 upgrades both files the first time GetTomo opens them. If a file fails the pre-upgrade check, GetTomo leaves it byte for byte unchanged and refuses to open it. Telegram persists each update offset with the accepted message. Discord can resume an interrupted Gateway session in process and remembers accepted messages across restarts. Messages sent during downtime can be missed. Outgoing posts are best effort. Check local tasks before resubmitting a request. If a store is unreadable, stop the GetTomo daemon, preserve the file, and repair it before reconnecting. Discord status identifies unreadable teammate pairings, messages, reply links, bindings, and preferences that need repair. Healthy teammates can continue while a damaged briefing preference disables scheduled briefings. If the primary bot's suggestions setting needs repair, use an explicit teammate or `@team` name in new DMs.

If GetTomo cannot verify the owner's Discord DM, status identifies the deferred request. GetTomo retains it for retry while processing eligible server requests. A failed reply delivery appears separately, and its task remains available in GetTomo.

If a Discord pairing disagrees with its saved identity, GetTomo pauses that pairing and retains its queued requests. An unreadable primary credential pauses only the primary bot while the saved routing identity remains valid. You can still inspect or remove bindings, or turn off result sharing by rebinding a readable channel to the same target without `--share-results`. Queued work with inconsistent request or delivery records stays blocked until repaired. Check `gettomo discord status` for the affected pairing or request.

## Chat commands

Send [`/tomo inbox`](sessions.md#what-needs-you) as a new owner DM to the primary bot to see blockers and replies to collect by project. On Discord choose `/tomo` and enter `inbox` in the arguments field. On Telegram you can also use `/tomo@YourBot inbox`. **View details** shares request and reply excerpts with that chat service. Use **Collect reply** to save a ready response or **Recent results** to review completed work.

Use `/whats-going-on`, `/daily-review`, `/team`, `/tasks`, or `/help` for instant views in headquarters. Telegram's menu uses underscores, for example `/daily_review` or `/daily_review@YourBot`. Discord registers native commands on the primary bot. Discord native channel responses are private to the owner unless the binding shares results. Telegram group chats only show status and task metadata.

Start a new DM with `engineering: <request>`, `@engineering: <request>`, or `max: <request>` to pick a team or teammate. With no configured DM target, GetTomo prefers `@engineering`, then a sole team or teammate, and asks you to pick if the target is ambiguous. Reply to the bot's updated DM to continue.

Create `$GETTOMO_HOME/commands.yaml` to change menu descriptions, disable entries, or add read-only commands. On POSIX, keep this file private with mode `0600`. Changes apply when you invoke a command. The native menus refresh when the bot connects.

```yaml
daily-review:
  description: Review today's work
tasks:
  enabled: false
review-api:
  description: Review the API
  target: '@engineering'
  prompt: Review the API for $ARGUMENTS
```

Run `/tomo review-api authentication` or select the custom entry. The full argument text replaces `$ARGUMENTS`. If the template has no placeholder, GetTomo appends any arguments. Repair invalid settings locally before setup.

## Bind from chat

Mention the primary bot with `bind` or use `/tomo bind` in the Discord channel or Telegram group chat. GetTomo uses your DM default or the team's default target. Discord shares replies with everyone who can read the channel. Add `status` for status-only updates. Telegram group bindings always show status only. Use `unbind` after the mention to disconnect the channel or Telegram group chat. These confirmations go to the owner privately.

Mention the primary bot with `channels` in a channel or Telegram group chat, or send `channels` in its DM, to see available channels and saved bindings privately. Send `bind <channel> [target] [status|share]` or `unbind <channel>`. Use a Discord channel mention, name, or numeric ID, or a Telegram group chat's negative numeric ID.

Chat `bind` and `unbind` run once on receipt, so send the command again if the daemon stops before confirming.
