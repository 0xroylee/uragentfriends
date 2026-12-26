import { Effect } from "effect";
import {
  AgentRuntime,
  FriendRegistry,
  FriendsError,
  HostEnv,
  readTarget,
  nameProblem,
  type Ledger,
  type RunQueue,
} from "@gettomo/core";
import { sdkSpacePrefix } from "@gettomo/platform";
import { inspectTelegramUpdates, listDiscordChannels, listSlackChannels } from "./discover.ts";
import { identify } from "./bot-api.ts";
import { openStore, readableBinding, type Network, validTime, validActivity } from "./state.ts";
import type { Tokens, Transport } from "./socket.ts";

export type Execute = <A>(
  program: Effect.Effect<
    A,
    FriendsError,
    AgentRuntime | Ledger | HostEnv | FriendRegistry | RunQueue
  >,
) => Promise<A>;
export const socket = async (tokens: Tokens): Promise<Transport> =>
  (await import("./socket.ts")).createSocket(tokens);

interface Options {
  network: Network;
  transport?: Transport | undefined;
  expectedRevision?: string | undefined;
  chat?: { pairing: string; authorized: () => boolean } | undefined;
  inspect?: boolean | undefined;
  replace?: { owner: string; bot: string } | undefined;
  args: readonly string[];
  owner: string | undefined;
  dm: string | undefined;
  share: boolean;
  space?: boolean | undefined;
  friend: string | undefined;
  activity: string | undefined;
  env: Readonly<Record<string, string | undefined>>;
}
const invalid = (message: string): never => {
  throw new FriendsError({ code: "usage", message });
};
const remote = async <T>(work: () => Promise<T>) => {
  try {
    return await work();
  } catch {
    throw new FriendsError({
      code: "unavailable",
      message: "Slack request failed. Check tokens, permissions and connectivity.",
    });
  }
};
async function checkTarget(execute: Execute, target: string) {
  await execute(readTarget(target, "usage"));
}
async function checkDmTarget(execute: Execute, target: string, allowClear = false) {
  const message = allowClear
    ? "Choose an existing Friend, @group, or off for --dm."
    : "Choose an existing Friend or @group for --dm.";
  try {
    await checkTarget(execute, target);
  } catch (error) {
    if (error instanceof FriendsError && ["not-found", "invalid", "usage"].includes(error.code))
      throw new FriendsError({ code: error.code, message });
    throw error;
  }
}
const commonCommands = {
  status: { argc: 1, options: [] },
  unbind: { argc: 2, options: [] },
  suggestions: { argc: 2, options: [] },
  briefing: { argc: 2, options: ["--space"] },
} as const;

export const CHANNEL_COMMANDS = {
  slack: {
    ...commonCommands,
    connect: { argc: 1, options: ["--owner", "--dm"] },
    disconnect: { argc: 1, options: [] },
    bind: { argc: 3, options: ["--share-results"] },
    approvals: { argc: 2, options: [] },
  },
  telegram: {
    ...commonCommands,
    connect: { argc: 1, options: ["--owner", "--dm"] },
    disconnect: { argc: 1, options: [] },
    bind: { argc: 3, options: [] },
  },
  discord: {
    ...commonCommands,
    connect: { argc: 1, options: ["--owner", "--dm", "--friend"] },
    disconnect: { argc: 1, options: ["--friend"] },
    bind: { argc: 3, options: ["--share-results", "--activity"] },
  },
} as const;

export const currentBriefingSpace = Effect.gen(function* () {
  const { cwd } = yield* HostEnv;
  const selected = yield* AgentRuntime;
  const host = yield* selected.host();
  if (!host)
    return yield* new FriendsError({
      code: "unavailable",
      message: "Cannot identify the Space runtime host.",
    });
  const prefix = yield* Effect.try({
    try: () => sdkSpacePrefix(cwd, selected.name, host),
    catch: () =>
      new FriendsError({ code: "blocked", message: "Cannot resolve the Space checkout." }),
  });
  return { prefix, host };
});

async function configure(options: Options, execute: Execute) {
  const { owner, dm, share, env, args, friend, activity } = options;
  const { network } = options;
  const [action, channel, target] = args;
  const commands: Readonly<Record<string, { argc: number; options: readonly string[] }>> =
    CHANNEL_COMMANDS[network];
  const command = action && Object.hasOwn(commands, action) ? commands[action] : undefined;
  if (
    !command ||
    args.length !== command.argc ||
    (owner !== undefined && !command.options.includes("--owner")) ||
    (dm !== undefined && !command.options.includes("--dm")) ||
    (share && !command.options.includes("--share-results")) ||
    (options.space && !command.options.includes("--space")) ||
    (friend !== undefined &&
      (!command.options.includes("--friend") ||
        !!nameProblem("friend", friend) ||
        owner !== undefined ||
        dm !== undefined)) ||
    (activity !== undefined &&
      (!command.options.includes("--activity") ||
        !target?.startsWith("@") ||
        !validActivity(activity)))
  )
    return invalid("See gettomo " + network + " --help.");
  const home = await execute(FriendRegistry.use((reg) => Effect.succeed(reg.home)));
  const store = openStore(home, network, action === "status" && options.inspect);
  const { db, current, status } = store;
  try {
    if (action === "status") return status();
    const primary = current();
    const reductionOnly =
      network === "discord" && !primary && (action === "unbind" || (action === "bind" && !share));
    const p = friend !== undefined || reductionOnly ? store.routingPairing() : primary;
    if (store.damagedPairing() && !((friend !== undefined || reductionOnly) && p)) {
      if (action === "bind") throw damaged(network);
      return invalid(pairingProblem(network));
    }
    if (friend !== undefined) {
      if (!p) return invalid("Connect the primary Discord bot first.");
      if (action === "disconnect") {
        db.transaction(() => {
          if (store.routingPairing()?.id !== p.id) invalid("Discord pairing changed. Try again.");
          const identity = store.friends(p).find((row) => row.friend === friend);
          if (!identity) return invalid("No readable Discord pairing for " + friend + ".");
          store.forgetFriend(identity);
        }).immediate();
        return status();
      }
      await checkTarget(execute, friend);
      const token = env["DISCORD_BOT_TOKEN"];
      if (!token || !/^[A-Za-z0-9_.-]+$/.test(token))
        return invalid("Set DISCORD_BOT_TOKEN to the Friend bot's token before connecting.");
      const me = await identify("discord", token).catch(() => null);
      if (!me || me.id === p.owner || me.id === p.bot)
        return invalid("Choose a separate, verified Discord bot for this Friend.");
      db.transaction(() => {
        if (store.routingPairing()?.id !== p.id) invalid("Discord pairing changed. Try again.");
        if (store.knownFriendIdentity(me.id, friend))
          return invalid("This bot or Friend already has a saved pairing. Inspect Discord status.");
        const identityId = crypto.randomUUID();
        db.run("INSERT INTO identities(bot,friend,id,pairing,botToken) VALUES(?,?,?,?,?)", [
          me.id,
          friend,
          identityId,
          p.id,
          token,
        ]);
        store.rememberDiscordIdentity(identityId, me.id, p.owner, p.id, friend);
      }).immediate();
      return status();
    }
    if (action === "disconnect") {
      store.forget();
      return status();
    }
    if (action === "connect") {
      if (p && !options.replace)
        return invalid("Disconnect " + network + " before changing the pairing.");
      const replace = () => {
        const latest = current();
        if (!options.replace && !latest) return;
        if (
          !options.replace ||
          !latest ||
          latest.id !== p?.id ||
          latest.owner !== options.replace.owner ||
          latest.bot !== options.replace.bot
        )
          throw new FriendsError({ code: "conflict", message: "Pairing changed. Try again." });
        store.forget();
      };
      if (network !== "slack") {
        if (!owner || !/^[1-9]\d{0,19}$/.test(owner))
          return invalid("Use --owner with your numeric user ID.");
        const variable = network === "telegram" ? "TELEGRAM_BOT_TOKEN" : "DISCORD_BOT_TOKEN";
        const token = env[variable];
        if (
          !token ||
          !(network === "telegram" ? /^\d+:[A-Za-z0-9_-]+$/ : /^[A-Za-z0-9_.-]+$/).test(token)
        )
          return invalid("Set " + variable + " before connecting.");
        if (dm !== undefined) await checkDmTarget(execute, dm);
        const me = await identify(network, token).catch(() => null);
        if (!me || me.id === owner)
          return invalid(
            "Verify the bot token, owner ID and connection. Telegram requires an unused webhook.",
          );
        db.transaction(() => {
          if (store.damagedPairing())
            return invalid("Unreadable Discord pairing. Repair discord.db.");

          if (network === "discord" && store.knownFriendIdentity(me.id))
            return invalid(
              "This Discord bot already has a saved Friend pairing. Inspect Discord status.",
            );
          replace();
          const pairingId = crypto.randomUUID();
          db.run(
            "INSERT INTO pairing(singleton,id,team,bot,owner,botToken,appToken,dm,since) VALUES(1,?,?,?,?,?,?,?,?)",
            [pairingId, me.id, me.id, owner, token, "", dm ?? null, Math.floor(Date.now() / 1000)],
          );
          if (network === "discord") store.rememberDiscordIdentity(pairingId, me.id, owner);
        }).immediate();
        return status();
      }
      if (!owner || !/^U[A-Z0-9]+$/.test(owner))
        return invalid("Use --owner with your Slack member ID (U...).");
      const botToken = env["SLACK_BOT_TOKEN"],
        appToken = env["SLACK_APP_TOKEN"];
      if (!botToken?.startsWith("xoxb-") || !appToken?.startsWith("xapp-"))
        return invalid("Set SLACK_BOT_TOKEN and SLACK_APP_TOKEN in the environment.");
      if (dm !== undefined) await checkDmTarget(execute, dm);
      const { team, bot } = await remote(async () => {
        const client = await socket({ botToken, appToken });
        const identity = await client.identity();
        await client.verifyApp(appToken);
        return identity;
      });
      if (bot === owner) return invalid("Choose a human owner.");
      db.transaction(() => {
        replace();
        db.run(
          "INSERT INTO pairing(singleton,id,team,bot,owner,botToken,appToken,dm) VALUES(1,?,?,?,?,?,?,?)",
          [crypto.randomUUID(), team, bot, owner, botToken, appToken, dm ?? null],
        );
      }).immediate();
      return status();
    }
    if (!p || !channel) return invalid("Connect " + network + " first.");
    if (action === "briefing") {
      if (!validTime(channel) && (channel !== "off" || options.space))
        return invalid("Use gettomo " + network + " briefing HH:MM [--space] or off.");
      const scope = options.space ? await execute(currentBriefingSpace) : null;
      if (!store.setBriefing(p, channel === "off" ? null : channel, scope?.prefix))
        throw new FriendsError({
          code: "conflict",
          message: "Briefing schedule changed. Try again.",
        });
      return status();
    }
    if (action === "suggestions") {
      if (channel !== "on" && channel !== "off")
        return invalid("Use gettomo slack suggestions on|off.");
      db.run("UPDATE pairing SET suggestions=? WHERE id=?", [Number(channel === "on"), p.id]);
      return status();
    }
    if (action === "approvals") {
      if (channel !== "on" && channel !== "off")
        return invalid("Use gettomo slack approvals on|off.");
      db.transaction(() => {
        db.run("UPDATE pairing SET approvals=? WHERE id=?", [Number(channel === "on"), p.id]);
        if (channel === "off")
          db.run(
            "UPDATE cards SET state='revoked' WHERE pairing=? AND state IN ('issuing','pending','allow','deny','acting')",
            [p.id],
          );
      }).immediate();
      return status();
    }
    if (target && !reductionOnly) await checkTarget(execute, target);
    const id =
      network !== "slack"
        ? (network === "telegram" ? /^-[1-9]\d{0,18}$/ : /^[1-9]\d{0,19}$/).test(channel)
          ? "C" + channel
          : invalid("Choose a numeric group or channel ID.")
        : action === "unbind" && /^[CG][A-Z0-9]+$/.test(channel)
          ? channel
          : await remote(async () => {
              const client = options.transport ?? (await socket(p));
              return client.channel(channel);
            });
    if (!id) return invalid("Invite the bot to a non-shared channel and use its '#name' or ID.");
    db.transaction(() => {
      const existing =
        action === "bind" || options.chat || options.expectedRevision !== undefined
          ? store.binding(id)
          : undefined;
      if (options.expectedRevision !== undefined && existing?.revision !== options.expectedRevision)
        return invalid("Channel binding changed. Try again.");
      if (options.chat) {
        if (existing && !readableBinding(existing, network))
          return invalid("Repair this channel's unreadable binding locally.");
        if (store.damagedPairing()) throw damaged(network);
        if (p.id !== options.chat.pairing || !options.chat.authorized())
          return invalid("Pairing changed. Try again.");
      }
      if (existing && !readableBinding(existing, network)) throw unreadableBindings(network);
      if (action === "bind" && !reductionOnly && store.damagedPairing()) throw damaged(network);
      const pairing = reductionOnly ? store.routingPairing() : current();
      if (pairing?.id !== p.id) invalid("Pairing changed. Try again.");
      if (action === "unbind") db.run("DELETE FROM bindings WHERE channel=?", [id]);
      else if (reductionOnly) {
        if (
          !existing ||
          existing.target !== target ||
          (activity !== undefined && activity !== existing.activity)
        )
          return invalid(
            "Only result sharing can be turned off on an existing binding until the primary Discord credential is repaired.",
          );
        db.run("UPDATE bindings SET share=0,revision=? WHERE channel=? AND share=1", [
          crypto.randomUUID(),
          id,
        ]);
      } else if (target && network === "discord")
        db.run(
          `INSERT INTO bindings(channel,target,share,revision,activity) VALUES(?,?,?,?,?) ON CONFLICT(channel)
          DO UPDATE SET target=excluded.target,share=excluded.share,revision=excluded.revision,activity=excluded.activity
          WHERE target<>excluded.target OR share<>excluded.share OR activity<>excluded.activity`,
          [id, target, Number(share), crypto.randomUUID(), activity ?? "detailed"],
        );
      else if (target)
        db.run(
          `INSERT INTO bindings VALUES(?,?,?,?) ON CONFLICT(channel)
          DO UPDATE SET target=excluded.target,share=excluded.share,revision=excluded.revision
          WHERE target<>excluded.target OR share<>excluded.share`,
          [id, target, Number(share), crypto.randomUUID()],
        );
      else invalid("Choose a Friend or @group.");
    }).immediate();
    return status();
  } finally {
    store.close();
  }
}
const channelError = (network: Network, error: unknown) =>
  error instanceof FriendsError
    ? error
    : new FriendsError({
        code: "blocked",
        message: "Cannot use " + network + ".db. Check its contents and owner-only permissions.",
      });

export const configureChannel = (options: Options, execute: Execute) =>
  Effect.tryPromise({
    try: () => configure(options, execute),
    catch: (error) => channelError(options.network, error),
  });

async function withStore<T>(
  network: Network,
  execute: Execute,
  work: (store: ReturnType<typeof openStore>) => T,
) {
  try {
    const home = await execute(FriendRegistry.use((reg) => Effect.succeed(reg.home)));
    const store = openStore(home, network);
    try {
      return work(store);
    } finally {
      store.close();
    }
  } catch (error) {
    throw channelError(network, error);
  }
}

const pairingProblem = (network: Network) =>
  network === "discord"
    ? "Unreadable Discord pairing. Repair discord.db."
    : "Unreadable " + network + " pairing. Repair " + network + ".db.";

const damaged = (network: Network) =>
  new FriendsError({
    code: "blocked",
    message: pairingProblem(network),
  });

const unreadableBindings = (network: Network) =>
  new FriendsError({
    code: "blocked",
    message: "Unreadable " + network + " binding. Repair " + network + ".db.",
  });

export const setChannelDmDefault = (
  network: Network,
  dm: string | null | { readonly target: string },
  execute: Execute,
) =>
  Effect.tryPromise({
    try: async () => {
      const target = dm === null || dm === "off" ? null : typeof dm === "string" ? dm : dm.target;
      if (target !== null) await checkDmTarget(execute, target, true);
      return withStore(network, execute, (store) =>
        store.db
          .transaction(() => {
            const status = store.status();
            if (status.damagedPairing || status.damagedPreferences.includes("dm"))
              throw damaged(network);
            if (status.damagedBindings.length) throw unreadableBindings(network);
            const p = store.current();
            if (!p) return invalid("Connect " + network + " first.");
            store.db.run("UPDATE pairing SET dm=? WHERE id=?", [target, p.id]);
            return store.status();
          })
          .immediate(),
      );
    },
    catch: (error) => channelError(network, error),
  });

export const pairingTokensDiffer = (network: Network, env: Options["env"], execute: Execute) =>
  withStore(network, execute, (store) => {
    const p = store.current();
    if (!p) return false;
    const bot = env[network.toUpperCase() + "_BOT_TOKEN"];
    const app = network === "slack" ? env["SLACK_APP_TOKEN"] : undefined;
    return (!!bot && bot !== p.botToken) || (!!app && app !== p.appToken);
  });

export async function discoverPairedChannels(network: Network, execute: Execute) {
  const p = await withStore(network, execute, (store) => store.current());
  if (!p) return [];
  if (network === "slack")
    return (await listSlackChannels(p)).map(({ id, name }) => ({ id, label: "#" + name }));
  if (network === "discord")
    return (await listDiscordChannels(p.botToken)).map(({ id, name, guildName }) => ({
      id,
      label: guildName + " / #" + name,
    }));
  if (p.heartbeat > Date.now() - 30000) return [];
  return (await inspectTelegramUpdates(p.botToken)).chats.map(({ id, title }) => ({
    id,
    label: title,
  }));
}
