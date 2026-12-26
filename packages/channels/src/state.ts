import { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { isSdkSpacePrefix, nameProblem } from "@gettomo/core";
import { createPrivateDatabaseFile, openExistingDatabase } from "@gettomo/platform";
import {
  enableSpaceBriefings,
  latestChannelVersion,
  migrateChannelStore,
} from "./state-migrations.ts";
import {
  type Activity,
  type Binding,
  type ChatTurn,
  type DiscordIdentityOrigin,
  type DiscordMessage,
  type DiscordReplyRoute,
  type DiscordThread,
  type Identity,
  type Message,
  type Network,
  type Pairing,
  type Reply,
  type SlackTurn,
  channelAccess,
  digest,
  discordChannel,
  discordId,
  discordIntent,
  discordRevision,
  pathFor,
  readableBinding,
  readableSlackIdentity,
  readableSuggestions,
  readableThread,
  validActivity,
  validDay,
  validTarget,
  validThread,
  validTime,
} from "./state-types.ts";

export {
  type Activity,
  type Binding,
  type ChatTurn,
  type DiscordReplyRoute,
  type DiscordThread,
  type Message,
  type Network,
  type Pairing,
  type SlackTurn,
  channelAccess,
  discordId,
  pathFor,
  readableBinding,
  readableSuggestions,
  readableThread,
  validActivity,
  validTarget,
  validThread,
  validTime,
};

const damagedPreferences = (p: Pairing) =>
  [
    p.dm !== null && !validTarget(p.dm) ? "dm" : null,
    !readableSuggestions(p.suggestions) ? "suggestions" : null,
    p.briefing !== null && !validTime(p.briefing) ? "briefing" : null,
    p.lastBriefing !== null && !validDay(p.lastBriefing) ? "lastBriefing" : null,
  ].flatMap((name) => (name ? [name] : []));

const readablePrimary = (p: Pairing, origin: DiscordIdentityOrigin | null) =>
  !!origin &&
  discordRevision(p.id) &&
  discordId(p.bot) &&
  discordId(p.owner) &&
  p.bot !== p.owner &&
  p.team === p.bot &&
  origin.id === p.id &&
  origin.bot === p.bot &&
  origin.owner === p.owner;

const readableCredential = (p: Pairing) => /^[A-Za-z0-9_.-]+$/.test(p.botToken);

const asPairing = (parent: Pairing, row: Identity): Pairing => ({
  ...parent,
  ...row,
  team: row.bot,
  dm: row.friend,
  notify: null,
  suggestions: 0,
  briefing: null,
  lastBriefing: null,
});

const sameReply = (source: Reply, row: Reply) =>
  source.pairing === row.pairing && source.channel === row.channel && source.root === row.root;

export function openStore(home: string, network: Network = "slack", inspect = false) {
  const path = pathFor(home, network);
  if (!inspect) createPrivateDatabaseFile(path);
  const stat = inspect
    ? lstatSync(path, { bigint: false, throwIfNoEntry: false })
    : lstatSync(path, { bigint: false, throwIfNoEntry: true });
  const secure = (file: NonNullable<typeof stat>) =>
    file.isFile() &&
    (file.mode & 0o077) === 0 &&
    (network !== "discord" || ((file.mode & 0o600) === 0o600 && file.nlink === 1));
  if (stat && !secure(stat)) throw new Error("Insecure " + network + " store");
  const assertFile = () => {
    if (!stat) return;
    const now = lstatSync(path);
    if (now.dev !== stat.dev || now.ino !== stat.ino || !secure(now))
      throw new Error(network + " store replaced or insecure");
  };
  let db = stat ? openExistingDatabase(path, inspect) : new Database(":memory:", { strict: true });
  try {
    assertFile();
    db.exec("PRAGMA busy_timeout=3000;");
    const latest = latestChannelVersion(network);
    const storedVersion = db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()!.user_version;
    // Inspect older stores with their migrations applied to a private SQLite snapshot.
    if (inspect && stat && storedVersion !== latest) {
      const snapshot = Database.deserialize(db.serialize());
      db.close();
      db = snapshot;
    }
    if (!inspect) db.exec("PRAGMA secure_delete=ON;");
    if (!inspect || storedVersion !== latest) migrateChannelStore(db, network);
    const savedPairing = (): Pairing | null => {
      if (
        !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='space_briefings'").get()
      )
        return db.query<Pairing, []>("SELECT * FROM pairing").get();
      // Read the home and Space settings in one snapshot, even during a switch.
      const row = db
        .query<Pairing & { scope: string | null; time: string | null; day: string | null }, []>(
          `SELECT p.*,s.scope,s.time,s.lastBriefing AS day FROM pairing p
         LEFT JOIN space_briefings s ON s.pairing=p.id AND s.time IS NOT NULL`,
        )
        .get();
      if (!row) return null;
      const { scope, time, day, ...p } = row;
      if (time === null) return p;
      if (
        !scope ||
        !isSdkSpacePrefix(scope) ||
        p.briefing !== null ||
        (p.lastBriefing !== null && !validDay(p.lastBriefing))
      )
        throw new Error("Unreadable briefing preferences");
      return { ...p, briefingSpace: scope, briefing: time, lastBriefing: day };
    };
    const damagedDM = (p: Pairing) => {
      const saved = savedPairing();
      return (
        p.friend === undefined && saved?.id === p.id && damagedPreferences(saved).includes("dm")
      );
    };
    const primaryOrigin = () =>
      db
        .query<DiscordIdentityOrigin, []>(
          "SELECT * FROM discord_identity_origins WHERE parent IS NULL",
        )
        .get();
    const damagedPairing = () => {
      assertFile();
      const p = savedPairing();
      if (network === "slack") return !!p && !readableSlackIdentity(p);
      if (network === "telegram")
        return (
          !!p &&
          (!/^\d+:[A-Za-z0-9_-]+$/.test(p.botToken) ||
            !discordId(p.bot) ||
            p.team !== p.bot ||
            !discordId(p.owner) ||
            p.bot === p.owner)
        );
      const origin = primaryOrigin();
      return p ? !readablePrimary(p, origin) || !readableCredential(p) : !!origin;
    };
    const rememberDiscordIdentity = (
      id: string,
      bot: string,
      owner: string,
      parent: string | null = null,
      friend: string | null = null,
    ) =>
      db.run("INSERT INTO discord_identity_origins VALUES(?,?,?,?,?)", [
        id,
        bot,
        owner,
        parent,
        friend,
      ]);
    const routingPairing = () => {
      assertFile();
      const p = savedPairing();
      if (network === "discord" && p && !readablePrimary(p, primaryOrigin())) return null;
      const damaged = p ? damagedPreferences(p) : [];
      if (!p || !damaged.length) return p;
      if (network !== "discord" && damaged.some((preference) => preference !== "dm"))
        throw new Error("Unreadable " + network + " preferences");
      return {
        ...p,
        dm: damaged.includes("dm") ? null : p.dm,
        briefing:
          damaged.includes("briefing") || damaged.includes("lastBriefing") ? null : p.briefing,
        lastBriefing: damaged.includes("lastBriefing") ? null : p.lastBriefing,
      };
    };
    const current = () => {
      const p = routingPairing();
      return network === "discord" && p && !readableCredential(p) ? null : p;
    };
    const setBriefing = (p: Pairing, time: string | null, scope?: string) =>
      db
        .transaction(() => {
          const saved = savedPairing();
          if (
            saved?.id !== p.id ||
            saved.briefing !== p.briefing ||
            saved.briefingSpace !== p.briefingSpace
          )
            return false;
          if (damagedPreferences(saved).some((key) => key === "briefing" || key === "lastBriefing"))
            throw new Error("Unreadable briefing preferences");
          if (scope) enableSpaceBriefings(db);
          db.run("UPDATE pairing SET briefing=? WHERE id=?", [scope ? null : time, p.id]);
          if (scope) {
            db.run(
              `INSERT INTO space_briefings(pairing,scope,time) VALUES(?,?,?)
            ON CONFLICT(pairing,scope) DO UPDATE SET time=excluded.time`,
              [p.id, scope, time],
            );
            if (damagedPreferences(savedPairing()!).includes("lastBriefing"))
              throw new Error("Unreadable Space delivery date");
          }
          return true;
        })
        .immediate();
    const identities = () =>
      network === "discord"
        ? db.query<Identity, []>("SELECT * FROM identities ORDER BY bot").all()
        : [];
    const knownFriendIdentity = (bot: string, friend: string | null = null) =>
      !!db
        .query(
          `SELECT 1 FROM identities WHERE bot=? OR friend=?
         UNION ALL
         SELECT 1 FROM discord_identity_origins WHERE parent IS NOT NULL AND (bot=? OR friend=?)
         LIMIT 1`,
        )
        .get(bot, friend, bot, friend);
    const readableIdentity = (row: Identity, p: Pairing) =>
      discordId(row.bot) &&
      row.bot !== p.bot &&
      row.bot !== p.owner &&
      row.pairing === p.id &&
      row.id !== p.id &&
      discordRevision(row.id) &&
      !nameProblem("friend", row.friend) &&
      /^[A-Za-z0-9_.-]+$/.test(row.botToken) &&
      Number.isSafeInteger(row.heartbeat) &&
      row.heartbeat >= 0 &&
      !!db
        .query(
          "SELECT 1 FROM discord_identity_origins WHERE id=? AND bot=? AND owner=? AND parent=? AND friend=?",
        )
        .get(row.id, row.bot, p.owner, p.id, row.friend);
    const paired = (p: Pairing) => {
      const parent = p.friend === undefined ? current() : routingPairing();
      if (!parent) return undefined;
      if (network === "discord" && p.team !== p.bot) return undefined;
      if (p.friend === undefined)
        return parent.id === p.id &&
          (network !== "discord" ||
            (p.bot === parent.bot && p.botToken === parent.botToken && p.owner === parent.owner))
          ? parent
          : undefined;
      const row = db.query<Identity, [string]>("SELECT * FROM identities WHERE bot=?").get(p.bot);
      if (
        !row ||
        !readableIdentity(row, parent) ||
        row.id !== p.id ||
        row.friend !== p.friend ||
        row.botToken !== p.botToken ||
        parent.owner !== p.owner
      )
        return undefined;
      return asPairing(parent, row);
    };
    const friends = (parent: Pairing) =>
      identities()
        .filter((row) => readableIdentity(row, parent))
        .map((row) => asPairing(parent, row));
    const thread = (root: string) =>
      network === "discord"
        ? db.query<DiscordThread, [string]>("SELECT * FROM discord_threads WHERE root=?").get(root)
        : null;
    const binding = (channel: string) =>
      db.query<Binding, [string]>("SELECT * FROM bindings WHERE channel=?").get(channel);
    const turn = (message: number) =>
      db.query<ChatTurn, [number]>("SELECT * FROM chat_turns WHERE message=?").get(message);
    const taskStopped = (pairing: string, task?: number) =>
      !!db
        .query(`SELECT 1 FROM messages m LEFT JOIN chat_turns t ON t.message=m.id
        WHERE m.pairing=? AND (m.state='stopped' OR t.stop_requested=1)
        AND (? IS NULL OR m.task=?) LIMIT 1`)
        .get(pairing, task ?? null, task ?? null);
    const slackTurn = turn;
    const slackTaskStopped = taskStopped;
    const predecessor = (p: Pairing, m: Message) =>
      db
        .query<Message, [string, string, string, number]>(
          "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? AND id<? ORDER BY id DESC LIMIT 1",
        )
        .get(p.id, m.channel, m.root, m.id);
    // Called in the enqueue transaction. An orphan intent still reserves its ID.
    const nextDiscordMessageId = () => {
      let id = db
        .query<{ next: number }, []>("SELECT COALESCE(MAX(id),0)+1 AS next FROM messages")
        .get()!.next;
      const reserved = db.query("SELECT 1 FROM discord_intents WHERE message=?");
      while (Number.isSafeInteger(id) && reserved.get(id)) id++;
      if (!Number.isSafeInteger(id)) throw new Error("Discord message ID exhausted");
      return id;
    };
    const rememberDiscordIntent = (id: number, replace = false) => {
      const row = db.query<DiscordMessage, [number]>("SELECT * FROM messages WHERE id=?").get(id);
      if (!row) throw new Error("Missing Discord message");
      db.run(
        replace
          ? "UPDATE discord_intents SET envelope=?2,prompt=?3 WHERE message=?1"
          : "INSERT INTO discord_intents VALUES(?,?,?)",
        [id, discordIntent(row.pairing, row), digest(row.prompt)],
      );
    };
    const readableEnvelope = (p: Pairing, m: Message) => {
      const intent = db
        .query<{ envelope: string; prompt: string }, [number]>(
          "SELECT envelope,prompt FROM discord_intents WHERE message=?",
        )
        .get(m.id);
      if (
        !intent ||
        intent.envelope !== discordIntent(p.id, m) ||
        ((m.state === "queued" || m.state === "posting") && intent.prompt !== digest(m.prompt))
      )
        return false;
      const route = thread(m.root);
      const dm = m.channel.startsWith("D");
      const currentBinding = binding("C" + m.channel.slice(1));
      return !(
        !discordChannel(m.channel) ||
        !discordId(m.stamp) ||
        !discordId(m.root) ||
        !discordRevision(m.revision) ||
        ![
          "queued",
          "posting",
          "waiting",
          "attention",
          "done",
          "blocked",
          "stopped",
          "info",
          "linked",
        ].includes(m.state) ||
        (m.anchor !== null && !m.command) ||
        (m.state === "posting" && (m.previous !== null || m.task !== null || !m.command)) ||
        (m.stamp === m.root) !== (m.previous === null) ||
        (m.task !== null && (!Number.isSafeInteger(m.task) || m.task < 1)) ||
        (["waiting", "attention", "done"].includes(m.state) && m.task === null) ||
        (["queued", "linked"].includes(m.state) && m.task !== null) ||
        (m.target !== "" && !validTarget(m.target)) ||
        (p.friend !== undefined &&
          (m.target !== p.friend || (m.command !== null && !(dm && m.command === "new")))) ||
        (currentBinding && (dm || !readableBinding(currentBinding))) ||
        (dm && (m.revision !== p.id || !!thread(m.channel.slice(1)))) ||
        (m.discord_dm !== null &&
          (!dm || m.discord_via === "legacy" || m.discord_dm !== m.channel.slice(1))) ||
        (m.discord_chat != null &&
          (dm ||
            m.discord_thread === 1 ||
            !discordId(m.discord_chat) ||
            !discordId(m.discord_guild))) ||
        (m.discord_guild != null &&
          (dm || !discordId(m.discord_guild) || (!!route && m.discord_guild !== route.guild))) ||
        (m.discord_via === "implicit" && (!dm || p.friend !== undefined)) ||
        (p.friend === undefined &&
          currentBinding?.revision === m.revision &&
          currentBinding.target !== m.target &&
          !m.command?.startsWith("slash-prompt:") &&
          m.command !== "channel-address" &&
          m.command !== "channel-override") ||
        (route &&
          currentBinding?.revision === m.revision &&
          route.activity !== currentBinding.activity) ||
        (m.command !== null &&
          !dm &&
          m.command !== "channel-address" &&
          m.command !== "channel-override" &&
          !m.command.startsWith("slash:") &&
          !m.command.startsWith("slash-prompt:") &&
          !m.command.startsWith("view:")) ||
        (m.discord_thread === 1
          ? !route || !validThread(route, m, p)
          : m.discord_thread !== 0 || !!route) ||
        (m.state === "queued" && !m.command && !m.prompt.trim())
      );
    };
    const reply = (p: Pairing, channel: string, stamp: string) =>
      db
        .query<Reply, [string, string, string]>(
          "SELECT * FROM replies WHERE pairing=? AND channel=? AND stamp=?",
        )
        .get(p.id, channel, stamp);
    const readableReplyRoot = (p: Pairing, row: Reply) => {
      const route = thread(row.root);
      const threadChannel = route && row.channel === "C" + route.root;
      if (threadChannel && (!readableThread(route) || row.pairing !== route.pairing)) return false;
      const first = threadChannel
        ? db
            .query<Message, [string, string, string, string]>(
              "SELECT * FROM messages WHERE pairing=? AND channel=? AND stamp=? AND root=?",
            )
            .get(row.pairing, route.channel, row.root, row.root)
        : db
            .query<Message, [string, string, string, string]>(
              "SELECT * FROM messages WHERE pairing=? AND (CASE WHEN discord_chat IS NOT NULL THEN 'C'||discord_chat ELSE channel END)=? AND stamp=? AND root=?",
            )
            .get(row.pairing, row.channel, row.root, row.root);
      return !!first && readableEnvelope(p, first);
    };
    const replyOrigin = (stamp: string) =>
      db.query<Reply, [string]>("SELECT * FROM discord_reply_origins WHERE stamp=?").get(stamp);
    const recordDiscordReply = (p: Pairing, channel: string, stamp: string, root: string) =>
      db
        .transaction(() => {
          if (!paired(p)) return;
          db.run("INSERT OR IGNORE INTO discord_reply_origins VALUES(?,?,?,?)", [
            stamp,
            p.id,
            channel,
            root,
          ]);
          db.run("INSERT OR IGNORE INTO replies VALUES(?,?,?,?)", [p.id, channel, stamp, root]);
        })
        .immediate();
    const unreadableReplyWitness = (row: Reply) => {
      const origin = replyOrigin(row.stamp);
      if (origin && !sameReply(origin, row)) return true;
      // Pre-upgrade replies lack an original-delivery record. Retain the route
      // evidence accepted with every earlier reply, even if its turn is damaged.
      return !!db
        .query(
          `SELECT 1 FROM messages WHERE discord_ref=? AND (
          discord_via='inbound' OR pairing<>? OR root<>? OR
          CASE
            WHEN discord_thread=1 THEN 'C'||root
            WHEN discord_chat IS NOT NULL THEN 'C'||discord_chat
            ELSE channel
          END <>?
        ) LIMIT 1`,
        )
        .get(row.stamp, row.pairing, row.root, row.channel);
    };
    const readableReply = (p: Pairing, row: Reply) =>
      discordChannel(row.channel) &&
      discordId(row.stamp) &&
      discordId(row.root) &&
      !unreadableReplyWitness(row) &&
      readableReplyRoot(p, row) &&
      !db
        .query(
          "SELECT 1 FROM discord_reply_conflicts WHERE pairing=? AND channel=? AND stamp=? AND root=?",
        )
        .get(row.pairing, row.channel, row.stamp, row.root);
    const recordReplyConflict = (row: Reply) =>
      db.run("INSERT OR IGNORE INTO discord_reply_conflicts VALUES(?,?,?,?)", [
        row.pairing,
        row.channel,
        row.stamp,
        row.root,
      ]);
    const readableMessage = (p: Pairing, m: Message) => {
      const earlier =
        m.previous === null
          ? []
          : db
              .query<Message, [string, string, string, number]>(
                "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? AND id<? ORDER BY id",
              )
              .all(p.id, m.channel, m.root, m.id);
      const seen = new Set<string>();
      let previous: Message | undefined;
      for (const row of [...earlier, m]) {
        if (
          !readableEnvelope(p, row) ||
          row.previous !== (previous?.id ?? null) ||
          row.revision !== m.revision ||
          row.target !== m.target ||
          row.command !== m.command ||
          row.anchor !== m.anchor ||
          row.discord_thread !== m.discord_thread ||
          (row.discord_chat ?? null) !== (m.discord_chat ?? null) ||
          (row.discord_guild ?? null) !== (m.discord_guild ?? null)
        )
          return false;
        const via = row.discord_via;
        const ref = row.discord_ref;
        if (via === "reply" || via === "embedded" || via === "inbound") {
          if (!previous || !discordId(ref)) return false;
          const channel =
            row.discord_thread === 1
              ? "C" + row.root
              : row.discord_chat != null
                ? "C" + row.discord_chat
                : row.channel;
          const mapping = reply(p, channel, ref);
          if (via === "inbound") {
            if (mapping || !seen.has(ref)) return false;
          } else if (mapping) {
            if (mapping.root !== row.root || !readableReply(p, mapping)) return false;
          } else if (
            via !== "embedded" ||
            !!replyOrigin(ref) ||
            db
              .query(
                "SELECT 1 FROM discord_reply_conflicts WHERE pairing=? AND channel=? AND stamp=?",
              )
              .get(p.id, channel, ref)
          )
            return false;
        } else if (
          ref !== null ||
          (via === "legacy" &&
            previous &&
            db
              .query(
                `SELECT 1 FROM discord_reply_conflicts AS conflict
            JOIN replies USING(pairing,channel,stamp,root)
            WHERE conflict.pairing=? AND conflict.channel=? AND conflict.root=?`,
              )
              .get(p.id, row.channel, row.root)) ||
          (via !== "legacy" &&
            (previous
              ? (via !== "thread" || row.discord_thread !== 1) &&
                (via !== "chat-thread" || !discordId(row.discord_chat)) &&
                (via !== "dm-continue" || !row.channel.startsWith("D"))
              : via !== "direct" && via !== "implicit"))
        )
          return false;
        seen.add(row.stamp);
        previous = row;
      }
      return true;
    };
    const discordRoute = (p: Pairing, m: Message) => {
      if (!readableMessage(p, m)) return { state: "damaged" as const, share: false };
      const pairedNow = paired(p);
      const bound = m.channel.startsWith("C") ? binding(m.channel) : null;
      const access = channelAccess(network, p, m.channel, bound, m.revision);
      if (!pairedNow || !access) return { state: "revoked" as const, share: false };
      if (
        !readableSuggestions(pairedNow.suggestions) &&
        ((m.discord_via === "implicit" && m.state === "queued") ||
          (p.friend === undefined && m.discord_via === "dm-continue" && m.state === "queued") ||
          (m.previous !== null &&
            db
              .query(
                "SELECT 1 FROM messages WHERE pairing=? AND channel=? AND stamp=? AND discord_via='implicit' AND state='queued'",
              )
              .get(p.id, m.channel, m.root)))
      )
        return { state: "damaged" as const, share: false };
      return {
        state: "active" as const,
        share: access.share,
      };
    };
    const requestStop = (
      pairing: string,
      channel: string,
      row: Message,
      cardStamp: string,
      cardApp: string | null = null,
      cardChannel: string | null = null,
    ) => {
      const activeTurn = turn(row.id);
      if (
        !activeTurn ||
        activeTurn.card_state !== "active" ||
        activeTurn.card_stamp !== cardStamp ||
        (cardApp !== null && activeTurn.card_app !== cardApp) ||
        (cardChannel !== null && (activeTurn.card_channel ?? channel) !== cardChannel) ||
        activeTurn.stop_requested !== 0 ||
        activeTurn.final_state !== null
      )
        return false;
      db.run("UPDATE chat_turns SET stop_requested=1 WHERE message=? AND stop_requested=0", [
        row.id,
      ]);
      db.run("UPDATE messages SET due=0 WHERE id=? AND pairing=?", [row.id, pairing]);
      const parent = network === "discord" ? routingPairing() : current();
      const ownerPairing =
        parent?.id === pairing
          ? parent
          : network === "discord" && parent
            ? friends(parent).find((candidate) => candidate.id === pairing)
            : undefined;
      const activeParents = new Set<number>([row.id]);
      for (const candidate of db
        .query<Message, [string, string, string, number]>(
          "SELECT * FROM messages WHERE pairing=? AND channel=? AND root=? AND id>? ORDER BY id",
        )
        .all(pairing, channel, row.root, row.id)) {
        if (
          candidate.previous === null ||
          !activeParents.has(candidate.previous) ||
          candidate.state !== "queued" ||
          candidate.revision !== row.revision ||
          candidate.target !== row.target ||
          candidate.command !== row.command ||
          candidate.anchor !== row.anchor ||
          (network === "discord" &&
            (!ownerPairing || discordRoute(ownerPairing, candidate).state !== "active"))
        )
          continue;
        db.run("UPDATE messages SET state='stopped',prompt='' WHERE id=? AND pairing=?", [
          candidate.id,
          pairing,
        ]);
        activeParents.add(candidate.id);
      }
      return true;
    };
    const forgetDiscordMessages = (p: Pairing) => {
      const healthyReplies = db
        .query<Reply, [string]>("SELECT * FROM replies WHERE pairing=?")
        .all(p.id)
        .filter((row) => readableReply(p, row));
      const healthyMessages = db
        .query<Message, [string]>("SELECT * FROM messages WHERE pairing=?")
        .all(p.id)
        .filter((m) => discordRoute(p, m).state !== "damaged");
      for (const row of healthyReplies) {
        db.run("DELETE FROM replies WHERE pairing=? AND channel=? AND stamp=?", [
          row.pairing,
          row.channel,
          row.stamp,
        ]);
        db.run("DELETE FROM discord_reply_origins WHERE stamp=?", [row.stamp]);
      }
      for (const row of healthyMessages) {
        db.run("DELETE FROM chat_turns WHERE message=?", [row.id]);
        db.run("DELETE FROM discord_updates WHERE message=?", [row.stamp]);
        db.run("DELETE FROM discord_intents WHERE message=?", [row.id]);
        db.run("DELETE FROM messages WHERE id=?", [row.id]);
      }
      const routes = db
        .query<DiscordThread, [string]>(
          `SELECT * FROM discord_threads AS t WHERE pairing=?
          AND NOT EXISTS (SELECT 1 FROM messages WHERE root=t.root)
          AND NOT EXISTS (SELECT 1 FROM replies WHERE root=t.root)`,
        )
        .all(p.id);
      for (const route of routes)
        if (readableThread(route)) db.run("DELETE FROM discord_threads WHERE root=?", [route.root]);
    };
    const forgetFriend = (p: Pairing) => {
      forgetDiscordMessages(p);
      db.run("DELETE FROM identities WHERE id=?", [p.id]);
      db.run("DELETE FROM discord_identity_origins WHERE id=?", [p.id]);
    };
    const forget = () =>
      db
        .transaction(() => {
          if (network === "discord") {
            if (damagedPairing()) throw new Error("Unreadable Discord pairing. Repair discord.db.");
            const p = current();
            if (p) {
              for (const friend of friends(p)) forgetFriend(friend);
              forgetDiscordMessages(p);
              db.run("DELETE FROM discord_identity_origins WHERE id=? AND parent IS NULL", [p.id]);
            }
            for (const row of db.query<Binding, []>("SELECT * FROM bindings").all())
              if (readableBinding(row))
                db.run("DELETE FROM bindings WHERE channel=?", [row.channel]);
            db.exec("DELETE FROM pairing; DELETE FROM notices;");
            return;
          }
          db.exec("DELETE FROM chat_turns;");
          if (network !== "slack") db.exec("DELETE FROM replies; DELETE FROM polling;");
          // Drop all prompts, routes and credentials. Keep only enough to reject
          // retries even if a new pairing would use a different task scope.
          db.exec(`INSERT OR IGNORE INTO retired SELECT p.team,m.channel,m.stamp
        FROM pairing p JOIN messages m ON m.pairing=p.id;
        DELETE FROM pairing; DELETE FROM bindings; DELETE FROM messages; DELETE FROM cards; DELETE FROM notices;`);
        })
        .immediate();
    const status = () => {
      const p = current();
      const routing = network === "discord" ? routingPairing() : p;
      const pairings = new Map(
        [...(p ? [p] : []), ...(routing ? friends(routing) : [])].map((item) => [item.id, item]),
      );
      const friendStatus = identities().map((row) => {
        const healthy = routing && readableIdentity(row, routing);
        return {
          bot: discordId(row.bot) ? row.bot : null,
          friend: !nameProblem("friend", row.friend) ? row.friend : null,
          active: !!healthy && row.heartbeat > Date.now() - 30000,
          problem: healthy ? row.problem : "Unreadable Friend pairing. Repair discord.db.",
        };
      });
      if (network === "discord")
        for (const row of db
          .query<DiscordIdentityOrigin, []>(
            `SELECT * FROM discord_identity_origins AS origin WHERE parent IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM identities WHERE id=origin.id OR bot=origin.bot)`,
          )
          .all()) {
          friendStatus.push({
            bot: discordId(row.bot) ? row.bot : null,
            friend: row.friend && !nameProblem("friend", row.friend) ? row.friend : null,
            active: false,
            problem: "Unreadable Friend pairing. Repair discord.db.",
          });
        }
      const damagedItems =
        network === "discord"
          ? db
              .query<DiscordMessage, []>("SELECT * FROM messages ORDER BY id")
              .all()
              .filter((row) => {
                const pairing = pairings.get(row.pairing);
                return !pairing || discordRoute(pairing, row).state === "damaged";
              })
              .map((row) => ({ id: row.id, stamp: discordId(row.stamp) ? row.stamp : null }))
          : [];
      const threadRows =
        network === "discord"
          ? db.query<DiscordThread, []>("SELECT * FROM discord_threads ORDER BY root").all()
          : [];
      const threads = threadRows
        .filter((row) => row.state === "blocked" || !readableThread(row))
        .map(({ root }) => (discordId(root) ? root : null));
      const saved = savedPairing();
      const discord =
        network === "discord"
          ? {
              friends: friendStatus,
              damagedItems,
              blockedDMs: db
                .query<{ stamp: string }, []>(
                  "SELECT stamp FROM messages WHERE discord_dm_blocked=1 AND state IN ('queued','waiting','attention') ORDER BY id",
                )
                .all()
                .map(({ stamp }) => (discordId(stamp) ? stamp : null)),
              failedDMDeliveries: db
                .query<{ stamp: string }, []>(
                  "SELECT stamp FROM messages WHERE discord_dm_delivery_failed=1 ORDER BY id",
                )
                .all()
                .map(({ stamp }) => (discordId(stamp) ? stamp : null)),
              threads,
              damagedThreads: threadRows.filter((row) => !readableThread(row)).length,
              damagedReplies: db
                .query<Reply, []>(`SELECT * FROM replies UNION
                  SELECT pairing,channel,stamp,root FROM discord_reply_origins AS origin
                  WHERE NOT EXISTS (SELECT 1 FROM replies WHERE stamp=origin.stamp)
                  ORDER BY channel,stamp`)
                .all()
                .filter((row) => {
                  const pairing = pairings.get(row.pairing);
                  return (
                    !pairing ||
                    !reply(pairing, row.channel, row.stamp) ||
                    !readableReply(pairing, row)
                  );
                })
                .map((row) => ({
                  channel: discordChannel(row.channel) ? row.channel : null,
                  stamp: discordId(row.stamp) ? row.stamp : null,
                })),
            }
          : {};
      const damage = {
        damagedPairing: damagedPairing(),
        damaged: db
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM messages WHERE state='damaged'",
          )
          .get()!.count,
        damagedBindings: db
          .query<Binding, []>("SELECT * FROM bindings ORDER BY channel")
          .all()
          .filter((row) => !readableBinding(row, network))
          .map((row) =>
            network === "discord" && !discordChannel(row.channel) ? null : row.channel,
          ),
        damagedPreferences: saved ? damagedPreferences(saved) : [],
      };
      const bindings = routing
        ? db
            .query<Binding, []>(
              network === "discord"
                ? "SELECT * FROM bindings ORDER BY channel"
                : "SELECT channel,target,share FROM bindings ORDER BY channel",
            )
            .all()
            .filter((row) => network !== "discord" || readableBinding(row))
            .map(({ channel, target, share, activity }) =>
              activity && target.startsWith("@")
                ? { channel, target, share, activity }
                : { channel, target, share },
            )
        : [];
      if (!p)
        return {
          configured: false as const,
          active: false,
          ...(routing ? { bindings } : {}),
          ...discord,
          ...damage,
        };
      return {
        configured: true as const,
        active: p.heartbeat > Date.now() - 30000,
        team: p.team,
        bot: p.bot,
        owner: p.owner,
        dm: p.dm,
        ...(network === "slack" ? {} : { notify: p.notify }),
        approvals: p.approvals === 1,
        suggestions: p.suggestions === 1,
        briefing: p.briefing,
        ...(p.briefing && p.briefingSpace ? { briefingScope: "space" as const } : {}),
        bindings,
        problem: p.problem,
        ...discord,
        ...damage,
      };
    };
    return {
      network,
      db,
      current,
      setBriefing,
      routingPairing,
      damagedPairing,
      damagedDM,
      rememberDiscordIdentity,
      nextDiscordMessageId,
      rememberDiscordIntent,
      knownFriendIdentity,
      paired,
      friends,
      thread,
      predecessor,
      readableMessage,
      discordRoute,
      reply,
      replyOrigin,
      readableReply,
      recordDiscordReply,
      recordReplyConflict,
      binding,
      turn,
      taskStopped,
      requestStop,
      slackTurn,
      slackTaskStopped,
      forget,
      forgetFriend,
      status,
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
export type Store = ReturnType<typeof openStore>;
