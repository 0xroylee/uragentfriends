# gettomo

<p align="center">
  <img src="brand/logo/icon-128.png" alt="GetTomo" width="100" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo">npm</a> · <a href="#install">install</a> · <a href="#ai-setup">ai setup</a> · <a name="quick-start" href="docs/quick-start.md">quick start</a> · <a href="docs/README.md">docs</a> · <a href="#milestones">milestones</a>
</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/gettomo"><img src="https://img.shields.io/npm/v/gettomo?label=npm&labelColor=333333&color=666666" alt="npm version" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/bun-%E2%89%A51.4.4-666666?labelColor=333333" alt="Bun 1.4.4 or newer" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-666666?labelColor=333333" alt="MIT License" /></a>
  <a href="https://github.com/0xroylee/gettomo/stargazers"><img src="https://img.shields.io/github/stars/0xroylee/gettomo?style=flat&labelColor=333333&color=666666&logo=github" alt="GitHub stars" /></a>
  <a href="https://github.com/0xroylee/gettomo/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/0xroylee/gettomo/ci.yml?branch=develop&label=CI&labelColor=333333&color=666666" alt="CI on develop" /></a>
</p>

---

[![GetTomo: your coding teammates in one thread. Watch the 44-second demo.](brand/applications/gettomo-readme.png)](https://raw.githubusercontent.com/0xroylee/gettomo/develop/brand/demo/GetTomo.mp4)

[44-second demo · 100+ sessions. One Headquarters.](brand/demo/README.md) · [supported runtimes](docs/terminal-runtimes.md) · [glossary](GLOSSARY.md)

**bridge your local coding teammates to a chat headquarters in Slack, Discord, and Telegram.**

- <a name="slack"></a><a name="telegram-and-discord"></a>**one chat headquarters with teammate avatars.** Pair [Slack](docs/slack.md) and [Discord](docs/bots.md#discord) with live `pair <CODE>` DM verification or [Telegram](docs/bots.md#telegram) with `/start`, bind channels with `@GetTomo bind`, and read Slack replies under each teammate's name and avatar via `gettomo set <name> avatar`.
- **native `/` commands and instant views.** DM [`/tomo inbox`](docs/sessions.md#what-needs-you) to see blockers and replies to collect by project. Type `/` in Slack, Discord, or Telegram for zero-token `/whats-going-on`, `/daily-review`, `/team`, `/tasks`, and `/tomo help`, using underscores on Telegram, or add custom read-only `$ARGUMENTS` templates in `commands.yaml`.
- <a name="coordinate-a-group"></a><a name="find-and-continue-a-session"></a>**assign a `@team` leader to manage sessions.** Give `@engineering` one prompt from headquarters so leader `alex` delegates across teammates, coordinates parallel sessions, and synthesizes one report, or DM `suggest <topic>`, `link #12`, and `resume #12` to move between terminal and chat. [teams →](docs/groups.md) · [sessions →](docs/sessions.md)
- <a name="keep-watch-after-closing-the-terminal"></a><a name="queue-a-group-run"></a><a name="queue-work-explicitly"></a>**keep the local chat bridge connected across projects.** Run `gettomo daemon start` in any project folder to switch active headquarters routing automatically and advance queued team runs while your runtime coordinates live sessions. [background daemon →](docs/coordinator.md)
- <a name="share-project-notes"></a><a name="how-it-works"></a><a name="other-execution-hosts"></a>**local roles, memory, and isolated worktree delivery.** Give each teammate a model, role, and memory locally. Paseo follows its own tool permission mode; on terminal runtimes such as Orca, Herdr, and Rex, sessions stay read-only unless you pass local `--edit` for an isolated Git worktree and previewed PR delivery. [local data →](docs/configuration.md) · [terminal runtimes →](docs/terminal-runtimes.md)

---

## install

you need [Bun](https://bun.sh) 1.4.4 or newer and npm. <a name="install-a-local-release" href="docs/release.md">local builds</a> · [upgrading from Agent Friends](docs/release.md#upgrade-and-roll-back)

### <a name="ai-setup"></a>copy one prompt to your AI agent

click the copy button on the block below and paste it into Claude Code, Codex, Cursor, Windsurf or Paseo inside your project:

```text
Read https://raw.githubusercontent.com/0xroylee/gettomo/v0.3.8/docs/agent-setup.md and follow it to set up GetTomo for this project.
```

### or set up from your terminal

start [Paseo](https://paseo.sh) and sign in to a provider, or [choose a terminal runtime](docs/terminal-runtimes.md#choose-a-host), then run:

```bash
npm install -g gettomo@latest
gettomo setup
gettomo ask @engineering "Have max inspect the repository root and summarize the stack and test commands. Inspect files only; do not run commands."
```

when Paseo is running locally, `gettomo setup` selects it automatically, asks only for your provider and model, and creates the `@engineering` starter team on a fresh home with `alex` as leader and `max` as teammate. existing homes keep their current team, so substitute the team or teammate names printed by `setup`; each `ask` turn uses your provider quota. connect headquarters in chat anytime with `gettomo slack setup`, `gettomo telegram setup` or `gettomo discord setup`. [quick start →](docs/quick-start.md) · [AI agent setup →](docs/agent-setup.md)

## how it works and data boundaries

![From Headquarters in Slack, Telegram, or Discord, Alex leads @engineering and assigns Max and Luna separate local sessions. Alex sends one summary back to chat.](brand/applications/gettomo-diagram.png)

**how do headquarters, teams, and sessions fit together?** From your paired chat, send `@engineering: Why does login redirect to /home?` In this example, Alex asks Max to trace the redirect and Luna to review the login screen. They work in parallel on your machine. Alex brings both findings back to **Headquarters** in one reply.

The starter team includes Alex and Max. This example [adds Luna](docs/groups.md). You can also message a teammate directly with `max: Which test failed?`

[Choose one runtime](docs/terminal-runtimes.md#choose-a-host) for your local sessions. Paseo is the default. Orca, Herdr, and Rex are also supported. The CLI and local files keep the names `group`, `--lead`, and `friends/` for compatibility. See the [glossary](GLOSSARY.md).

**teammate vs model vs runtime vs chat bridge.** Calling every layer a "bot" blurs four separate choices:

| Layer | Canonical term | Examples | What it is |
| --- | --- | --- | --- |
| Chat connection | **Chat bridge** | Slack app, Discord bot, Telegram bot | Connects **headquarters** in chat to GetTomo on your machine. |
| Middle management | **Teammate**, **team**, **leader** | `alex`, `max`, `@engineering` | Named profiles with roles and private memory that split work and synthesize results for **headquarters**. |
| LLM brain | **Model** | Grok, Claude, Codex | The provider and model powering a teammate, not a separate bot app. |
| Session coordinator | **Runtime** | Paseo, Orca, Herdr, Rex, T3 Code | The local host that launches, coordinates, and supervises live **sessions** on your machine. |

**where does my data go?** GetTomo runs no hosted backend or relay of its own and writes local state as POSIX `0600` files, including SQLite databases holding plaintext bot tokens. Only the services you connect see traffic: your model provider receives prompts and local context, your chat app sees prompts, status updates, and replies in DMs or shared channels while status-only channels omit agent replies, and `gettomo deliver` talks to GitHub. GetTomo adds no filesystem sandbox of its own. See [permissions and privacy](docs/configuration.md#what-is-not-protected).

## docs

[TypeScript SDK usage](packages/sdk/README.md)

[all guides](docs/README.md) · [glossary](GLOSSARY.md) · [quick start](docs/quick-start.md) · <a name="find-the-right-friend" href="docs/sessions.md#find-the-right-friend">suggestions</a> · [session reuse](docs/sessions.md) · [teams](docs/groups.md) · [scheduling](docs/coordinator.md#queue-work-explicitly) · [configuration](docs/configuration.md) · <a name="what-is-not-protected" href="docs/configuration.md#what-is-not-protected">permissions and privacy</a> · [Slack](docs/slack.md) · [Telegram](docs/bots.md#telegram) · [Discord](docs/bots.md#discord) · [GitHub delivery](docs/terminal-runtimes.md#deliver-edits-as-a-pull-request) · [changelog](CHANGELOG.md)

## milestones

track progress on [GitHub milestones](https://github.com/0xroylee/gettomo/milestones) and see shipped releases in [CHANGELOG.md](CHANGELOG.md).

- [x] [**v0.3.0**](https://github.com/0xroylee/gettomo/milestone/1). [released](https://github.com/0xroylee/gettomo/releases/tag/v0.3.0). headless CLI across Paseo, Orca, Herdr and Rex, isolated worktree edits, verified PR delivery, group queues, Slack/Telegram/Discord bridges and per-Friend Discord identities. [#45](https://github.com/0xroylee/gettomo/issues/45) · [#48](https://github.com/0xroylee/gettomo/issues/48)
- [ ] [**v0.4.0**](https://github.com/0xroylee/gettomo/milestone/2). headless `gettomo mcp` server for personal agents, bounded multi-bot group discussion and proactive thread triage. [#49](https://github.com/0xroylee/gettomo/issues/49) · [#50](https://github.com/0xroylee/gettomo/issues/50)
- [ ] [**v0.5.0**](https://github.com/0xroylee/gettomo/milestone/3). token-budgeted context assembly, automatic session summarization, `MEMORY.md` compaction and compact cross-runtime handoff packets. [#51](https://github.com/0xroylee/gettomo/issues/51)
- [ ] [**v0.6.0**](https://github.com/0xroylee/gettomo/milestone/4). bounded `@group` edit/review/check/fix loop in isolated worktrees, `gettomo bench` multi-model benchmarking and Meta-Optimizer profile and note upgrade proposals. [#52](https://github.com/0xroylee/gettomo/issues/52) · [#53](https://github.com/0xroylee/gettomo/issues/53)
- [ ] [**v1.0.0**](https://github.com/0xroylee/gettomo/milestone/5). public `@gettomo/sdk` TypeScript package, stable headless ingress and runtime controller contracts and versioned SQLite migrations. [#54](https://github.com/0xroylee/gettomo/issues/54)

## thanks

thanks to the [contributors](https://github.com/0xroylee/gettomo/graphs/contributors) and everyone who tests GetTomo in their own projects. [report an issue →](https://github.com/0xroylee/gettomo/issues/new/choose)

## agent instructions

read [AGENTS.md](AGENTS.md) before editing and [CONTRIBUTING.md](CONTRIBUTING.md) before opening an issue or pull request.

## development

```bash
git clone https://github.com/0xroylee/gettomo.git
cd gettomo
bun install --frozen-lockfile
bun run build

bun run test     # unit tests
bun run check    # fast local checks (check:release runs full e2e)
```

[development](docs/development.md) · [architecture](docs/architecture.md) · [testing](docs/testing.md) · [brand kit](brand/README.md)

## license

[MIT](LICENSE). Bundled webfonts in [brand/fonts](brand/fonts/) retain their SIL Open Font License 1.1 notices.
