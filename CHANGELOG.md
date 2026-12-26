# Changelog

## [Unreleased]

### Added

- Added [SDK Spaces and workflows](packages/sdk/README.md) for read-only Bot threads, restart-safe operations, scoped briefings and app-owned orchestration with matching CLI and SDK builds. Slack daily briefings can opt in to Space scope. (#54)
- Added [private inbox cards](docs/sessions.md#what-needs-you) to Slack, Telegram and Discord. The paired owner can inspect task details, collect an existing reply without starting team work, review recent worktree changes and prepare a revision request.
- Added [`gettomo mcp`](docs/mcp.md) for personal agents to discover teammates, inspect sessions and team runs, dispatch read-only work, collect replies and preview delivery over stdio. (#49)
- Added structured MCP results, recovery guidance, a reusable [GetTomo skill](skills/gettomo/SKILL.md) and an opt-in live Codex evaluation. MCP returns the original client request ID for safe retries and reports the whole team’s answer. (#49)
- Documented the [Focus-Shield design](docs/focus-shield.md) for notifications, opt-in channel participation and a single round of peer review. (#50)

## [0.3.8] - 2026-12-25

### Added

- Added persistent `gettomo rpc [--host-id <id>]` stdio NDJSON JSON-RPC 2.0 worker (`catalog`, `ask`, `resume`, `thread`, `stop`) with single-workspace session visibility, SQLite workspace provenance, durable host pinning, deadline-bounded resets, and output redaction, alongside the zero-dependency `@gettomo/sdk` TypeScript client and messenger helpers for Node 20+ and Bun 1.4.4+. (#107)

### Changed

- Slimmed `@gettomo/daemon` to the local chat bridge listener (`gettomo bridge`, with `gettomo daemon` kept as a compatibility alias), removed scheduled job and stall-timer features that belong in runtimes, preserved cached live blockers across transient refresh failures, and updated `GLOSSARY.md` and docs to distinguish headquarters, chat bridge, teammates, models, and runtimes. (#104, #105)

## [0.3.7] - 2026-12-25

### Added

- Automatically continue the active DM conversation for normal unquoted follow-up messages on Telegram and Discord (primary and dedicated teammate bots), with explicit fresh-session commands (`new: <request>`, `/new`), standalone control commands and target overrides, and safe refusal without silent forking on stopped, blocked, or damaged turns. (#97)
- Shared core `Target` resolution and recorded `Plan` projections, plus indexed `friends.db` v2 task ledger migration with stored task origin, verified retry lineage, and byte-preserving refusal of foreign or unsupported database schemas. (#91)
- Added `@gettomo/platform` workspace sharing local SQLite setup/WAL/busy retry, Git execution with location env scrubbing, atomic private file writes, and `GETTOMO_*`/`FRIENDS_*` environment lookup across adapters and the CLI. (#96)

### Changed

- Introduced Headquarters terminology (`GLOSSARY.md`), refreshed the GetTomo demo and English/Chinese diagrams, and aligned README and topic docs while preserving `friends/` and `groups/` compatibility. (#83)
- Modularized `packages/core/src/service.ts` into focused domain modules (`roster`, `dispatch`, `plans`, `threads`, `service`), `packages/channels/src/{state,bridge,bots}.ts` into focused ingress/output/migration/checklist modules, and `apps/cli/src/cli.ts` into context and command-group modules without changing public exports or CLI behavior. (#98, #100, #101)

### Fixed

- Surface failed, unclaimed terminal handoffs in the originating workspace's default `gettomo panel --json` output with task ID and inspection hint, harden unclaimed handoff integrity, and clear entries once the same request succeeds on retry. (#89, #99)

## [0.3.6] - 2026-12-25

### Added

- Added optional `@winkfold/avatars` bot avatars and team-wide style selection via `avatarStyle` in `config.yaml`, `gettomo setup --avatar-style`, `gettomo create --avatar`, and `gettomo set <name> avatar winkfold[:<pack|pack/id>]`, while keeping built-in anime avatars as the default. (#93)
- Extended `test:discord:live` and `test:telegram:live` to verify Turn UX Stop button cards, terminal card edits clearing Stop controls, and `👀` phase reactions with soft fallback when reaction permissions are restricted. (#94)

### Changed

- Documented Discord and Telegram anywhere-mentions, target overrides, status reactions, live checklists with **Stop**, prior-message context, the `Add Reactions` permission for bots invited before 0.3.5, and the automatic `discord.db` and `telegram.db` upgrade in `docs/bots.md`. (#88)
- Upgraded GitHub Actions across `ci.yml`, `core-isolation.yml`, and `release-e2e.yml` to Node 24 releases and enforced minimum Node 24 action majors in architecture tests. (#92)

### Fixed

- Unified channel turn storage on `chat_turns` in `slack.db` v7, preserved stopped Slack thread reply links and checklist routing across upgrades and restarts, and preserved chat redaction in core prompts. (#90)

## [0.3.5] - 2026-12-25

### Added

- Unified channel Turn UX across Slack, Discord, and Telegram behind `packages/channels/src/turn-ux.ts`, including one `TURN_REACTION` map resolving Slack shortcodes, Discord Unicode emojis, and Telegram's 73-emoji `ReactionTypeEmoji` whitelist. (#85)
- Added anywhere-mention detection outside backtick code spans on Discord (primary and `--friend` bots) and outside backticks plus UTF-16 `code` and `pre` entities on Telegram, alongside prose-safe bound-channel target overrides (`max:`, `@engineering:`) and non-privileged prior human reply/thread context (`<= 20` messages, `<= 8 KB`, in memory only). (#85)
- Added live in-place edited checklist cards with red owner-only **Stop** buttons on Discord (`INTERACTION_CREATE` type `3` on primary and `--friend` bots) and Telegram (`callback_query` with `InaccessibleMessage` and expired-query handling), plus Discord parent-bound human guild thread summoning with type-21 starter unwrapping. (#85)

### Changed

- Defaulted channel `@group` turns to synthesized final answers across Slack, Discord, and Telegram, deferred Discord `"GetTomo task"` thread creation until `@group` target overrides resolve, added `ADD_REACTIONS` (`64`) to `DISCORD_PRIMARY_PERMISSIONS` with `275ms` reaction bucket spacing and empty-body header guards, and added atomic byte-preserving pre-migration validation for `discord.db` (`v13`) and `telegram.db` (`v6`). (#85)

## [0.3.4] - 2026-12-25

### Added

- Added Slack anywhere-mention detection outside backticks and mid-thread summoning (`conversations.replies` paginated history up to the newest 20 human messages within 8 KB as untrusted JSON background context, degrading to prompt-only on readback failure). (#81)
- Added bound-channel target overrides (`max:`, `@engineering:`) without misfiring on prose colons such as `TypeError: ...`, pinning the chosen target to the thread. (#81)
- Added `reactions:write` to `docs/slack-manifest.yaml` (with automatic `missing_scope` fallback) for `:eyes:` to `:white_check_mark:`, `:octagonal_sign:`, or `:warning:` status reactions on Slack channel prompts. (#81)
- Added live in-place Slack thread checklist cards with an owner-only **Stop** button that synchronously cancels queued follow-ups before ACK, cancels unsent group assignments, revokes or suppresses DM approvals and `#notify` alerts for stopped turns, and allows explicit `@GetTomo` re-summons in the same thread. (#81)
- Added an MIT `LICENSE` and refreshed `README.md` and `README.zh-CN.md`. (#80)

### Changed

- Defaulted Slack channel `@group` turns to synthesized final answers posted under the lead's Slack identity, verified channel privacy before runtime dispatch with retry on transient lookup failures and rebind checks after history readback, retried rate-limited terminal checklist edits without reposting answers, and added atomic pre-v6 validation to `slack.db` migration (`user_version = 6`). (#81)

## [0.3.3] - 2026-12-24

### Added

- Added Slack per-Friend avatars and display names via `chat:write.customize` in `docs/slack-manifest.yaml`, pinned `128x128` PNG defaults for `alex`, `max`, and `luna`, preset emoji fallbacks, `gettomo set <name> avatar <https-url|:emoji:|off>` in `friend.yaml`, and automatic plain `GetTomo` fallback on `missing_scope` for older Slack installs. (#78)
- Added two-word in-chat channel binding (`@GetTomo bind`, `/tomo bind`, `bind status`, `unbind`, and `channels`) across Slack, Discord, and Telegram with arrival-order serialization, private unbound channel hints, and shared replies by default on Slack and Discord while keeping Telegram status-only. (#78)
- Added automatic project-folder switching on `gettomo daemon start` with active `Project:` visibility in `daemon status` and DM `/whats-going-on`. (#78)
- Added one-time `pair <CODE>` live DM owner detection on Slack Socket Mode and Discord Gateway during guided `Step 1/4` to `Step 4/4` channel setup. (#78)
- Added Claude-style TTY formatting, `--color auto|always|never`, and the Dango terminal color theme with control-sequence sanitization. (#78)

### Changed

- Added plain-language descriptions across interactive setup prompts and DM default options, split Slack setup into three paths, and appended a one-line status-only completion hint with the final task ID on Slack channels with `share = 0`. (#78)

## [0.3.2] - 2026-12-23

### Added

- Added flexible `/` slash commands across Slack, Discord, and Telegram with five zero-token instant views, `whats-going-on`, `daily-review`, `team`, `tasks`, and `help`, plus optional `0600` `$GETTOMO_HOME/commands.yaml` overrides and custom read-only `$ARGUMENTS` prompt templates. (#75)
- Added automatic `/` command menu registration on Discord via Application Commands and Gateway `INTERACTION_CREATE` and on Telegram via `setMyCommands`, alongside Slack Socket Mode `slash_commands`, `/tomo <command>`, and updated `docs/slack-manifest.yaml` scopes. (#75)

### Changed

- Added case-insensitive `@name:` and `name:` DM addressing, automatic `@engineering` fallback when `dm` is unset, fuzzy `"Did you mean ...?"` target suggestions, and in-place live DM status updates with safe Slack `mrkdwn` formatting and clean relative `` `path:line` `` file references. (#75)
- Shortened the copyable AI onboarding prompt in `README.md` and `README.zh-CN.md` to a single-line version-pinned pointer. (#74)

## [0.3.1] - 2026-12-23

### Added

- Added guided `gettomo setup` with a 2-prompt provider and model picker when Paseo is running locally, runtime probing across Paseo, Orca, Herdr, and Rex, starter `@engineering` team creation, and `0600` atomic `config.yaml` persistence with exit-4 protection on damaged stores. (#65, #71)
- Added guided `gettomo <slack|discord|telegram> setup` wizards with automatic Slack app creation via `SLACK_CONFIG_TOKEN` and `apps.manifest.create`, clipboard manifest fallback, Telegram `/start` owner discovery, channel status bindings, best-effort welcome DMs, and opt-in background daemon startup. (#65, #68, #71)
- Added the version-pinned AI onboarding prompt in `README.md` and `README.zh-CN.md` backed by `docs/agent-setup.md` for consent-gated installation, existing-team preservation, Git-conditional project notes, and JSON-verified test turns. (#71, #72)

### Changed

- Parallelized `Release E2E` integration tests across four balanced matrix shards via `scripts/integration-shards.ts` and pinned global npm install examples to `gettomo@latest`. (#66, #70)

### Fixed

- Fixed `settings.interactivity.is_enabled` in `docs/slack-manifest.yaml` and `SLACK_APP_MANIFEST_YAML` with manifest schema validation tests, redacted local paths from `gettomo panel --json` config errors, enforced Socket Mode host verification, and kept Telegram group bindings status-only. (#65, #67)

## [0.3.1-beta.3] - 2026-12-23

### Added

- Added automatic Slack app creation to `gettomo slack setup` via `SLACK_CONFIG_TOKEN`, calling `apps.manifest.create` with `generate_app_token: true` to mint the Socket Mode `xapp-...` token and `auth.test` to detect the human `U...` owner ID. (#71)
- Added `docs/agent-setup.md` and one-click copyable AI onboarding prompts in `README.md` and `README.zh-CN.md` so coding agents can install GetTomo, tailor Friends and project notes to a repository, and verify end-to-end coordination. (#71)

### Changed

- Simplified interactive `gettomo setup` to a 2-prompt flow that auto-selects Paseo when reachable, asks only for provider and model, and creates the `@engineering` starter team immediately. (#71)
- Defaulted channel setup DM routing to `@engineering`, skipped empty channel-binding loops on newly created bots, and offered immediate background daemon startup after pairing. (#71)
- Parallelized `Release E2E` integration suites across four balanced matrix shards via `scripts/integration-shards.ts`. (#70)

## [0.3.1-beta.2] - 2026-12-23

### Fixed

- Fixed `settings.interactivity.is_enabled` in `docs/slack-manifest.yaml` and `SLACK_APP_MANIFEST_YAML`, and added Slack manifest schema key and scope validation tests. (#67)
- Updated `gettomo slack setup` to copy the Slack manifest YAML directly to the clipboard with a terminal print fallback and open `https://api.slack.com/apps?new_app=1` so Slack's workspace picker is never skipped. (#68)

### Changed

- Pinned global npm install examples in the READMEs, release guides, and packaged CLI README to `gettomo@latest`. (#66)

## [0.3.1-beta] - 2026-12-23

### Added

- Added `gettomo setup` and `gettomo <slack|discord|telegram> setup` with interactive terminal prompts, provider and model pickers, runtime probing, starter team creation, channel discovery, welcome DM verification, and opt-in background daemon startup.
- Persisted default runtime settings in `config.yaml` with `0600` atomic writes, precedence checks, and exit-4 protection against overwriting damaged state.

### Fixed

- Sanitized home config failures in `gettomo panel --json`, enforced Socket Mode host checks in Slack verification, and kept Telegram group bindings status-only even on legacy records.

## [0.3.0] - 2026-12-23

### Added

- Publish verified tag builds to GitHub Releases and optionally to npm through Trusted Publishing.
- Connect a Discord bot as a Friend with `gettomo discord connect --friend <name>`. Public team tasks use native Discord threads with `--activity summary|detailed`. Trusted channels can opt in to full replies with `--share-results`. (#44, #55)
- Inspect workspaces, threads, and agents across runtimes with `gettomo panel --json`. (#46)
- Added a Photon-style channel coverage plan (`test:channels:plan`), standalone loopback suites (`test:slack:e2e`, `test:telegram:e2e`, `test:discord:e2e`, `test:channels:e2e`), and opt-in live smokes (`test:slack:live`, `test:telegram:live`, `test:discord:live`). The Discord smoke covers Gateway resume. (#58, #59)
- Added tiered Paseo live smoke tests (`test:live:smoke`), a live plan gate (`test:live:plan`), and ready-model selection for the fast tier. Out-of-band agent and workspace cleanup fails closed, with `test:live:sweep` for recovery. (#60)

### Changed

- Archived the Paseo UI plugin and kept the CLI headless. (#47)
- Updated the Dango identity, published a bilingual README, and expanded the operational guides. (#41, #42)
- Moved the full integration suite to the release check and ran it on release tags. (#46, #56)

## [0.2.0] - 2026-12-22

### Added

- Publish pull requests with `gettomo deliver`. (#36)

### Changed

- Rebranded the CLI as GetTomo and published `gettomo` on npm. The default home is `~/.gettomo`, with automatic reuse of an existing `~/.agent-friends` home. (#36, #38)

## [0.1.0] - 2026-12-21

### Added

- Released the local `friends` coordinator CLI with Paseo integration and a SQLite ledger. (#4, #6)
- Added parallel delegation and result synthesis. (#14)
- Added Slack Socket Mode, interactive approval cards, and session continuity in Slack DMs. (#10, #16, #18)
- Added routing suggestions and private daily briefings. (#20)
- Added Telegram and Discord bot channels and support for Orca, Herdr, and Rex terminal runtimes. (#24, #26)
- Run terminal edits in isolated Git worktrees with `--edit`. (#31)
