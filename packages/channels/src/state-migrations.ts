import type { Database } from "bun:sqlite";
import { nameProblem } from "@gettomo/core";
import { taskLinkReference, validStoredCommand } from "./commands.ts";
import {
  type Binding,
  type ChatTurn,
  type DiscordMessage,
  type DiscordThread,
  type Identity,
  type Message,
  type Network,
  type Pairing,
  type Reply,
  digest,
  discordChannel,
  discordId,
  discordIntent,
  discordRevision,
  readableBinding,
  readableSlackIdentity,
  readableSuggestions,
  readableThread,
  validDay,
  validTarget,
  validTime,
} from "./state-types.ts";

const schema = `
CREATE TABLE pairing(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL, team TEXT NOT NULL,bot TEXT NOT NULL,
 owner TEXT NOT NULL,botToken TEXT NOT NULL,appToken TEXT NOT NULL,dm TEXT,notify TEXT,
 since INTEGER NOT NULL DEFAULT 0,cursor INTEGER NOT NULL DEFAULT 0,heartbeat INTEGER NOT NULL DEFAULT 0,problem TEXT
) STRICT;
CREATE TABLE bindings(channel TEXT PRIMARY KEY,target TEXT NOT NULL,share INTEGER NOT NULL,revision TEXT NOT NULL) STRICT;
CREATE TABLE messages(
 id INTEGER PRIMARY KEY, pairing TEXT NOT NULL, channel TEXT NOT NULL, stamp TEXT NOT NULL,root TEXT NOT NULL,
 target TEXT NOT NULL, revision TEXT NOT NULL,prompt TEXT NOT NULL,task INTEGER,previous INTEGER,
 state TEXT NOT NULL DEFAULT 'queued',due INTEGER NOT NULL DEFAULT 0,
 UNIQUE(pairing,channel,stamp)
) STRICT;
CREATE INDEX conversation ON messages(pairing,channel,root,id);
CREATE INDEX pending ON messages(pairing,due) WHERE state IN ('queued','waiting','attention');
PRAGMA user_version=1;`;

const slackStamp = /^\d{1,16}\.\d{1,9}$/;
const slackIngressStamp = /^(?:\d{1,16}\.\d{1,9}|native:[a-f0-9]{64})$/;
const slackChannel = /^[DCG][A-Z0-9]+$/;
const counter = (value: number) => Number.isSafeInteger(value) && value >= 0;
const positiveId = (value: number) => counter(value) && value > 0;
const validSlackMigrationAnchor = (
  command: string | null,
  dm: boolean,
  target: string,
  anchor: string | null,
) => {
  if (anchor === null) return true;
  if (!dm || !command) return false;
  if (command.startsWith("native-prompt:")) return slackStamp.test(anchor);
  const ref = taskLinkReference(command);
  if (!ref) return false;
  try {
    const parsed: unknown = JSON.parse(anchor);
    return (
      Array.isArray(parsed) &&
      parsed.length === 7 &&
      parsed[0] === ref.id &&
      typeof parsed[1] === "string" &&
      parsed[1].length > 0 &&
      typeof parsed[2] === "string" &&
      parsed[2].length > 0 &&
      typeof parsed[3] === "string" &&
      !nameProblem("friend", parsed[3]) &&
      typeof parsed[4] === "string" &&
      validTarget(parsed[4]) &&
      parsed[4] === target &&
      typeof parsed[5] === "string" &&
      parsed[5].length > 0 &&
      typeof parsed[6] === "string" &&
      parsed[6].length > 0
    );
  } catch {
    return false;
  }
};

const telegramChannel = /^(?:D[1-9]\d{0,19}|C-[1-9]\d{0,18})$/;

function validateBaseTables(
  db: Database,
  expectedTables: Map<string, readonly string[]>,
  optionalTables: Map<string, readonly string[]> = new Map(),
) {
  const tables = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .map((row) => row.name);
  for (const name of tables) {
    if (!expectedTables.has(name) && !optionalTables.has(name))
      throw new Error("Invalid channel schema tables");
  }
  for (const [table, expectedCols] of expectedTables) {
    if (!tables.includes(table)) throw new Error("Missing channel table " + table);
    const cols = db
      .query<{ name: string }, []>("PRAGMA table_info(" + table + ")")
      .all()
      .map((row) => row.name);
    if (cols.length !== expectedCols.length || cols.some((col, i) => col !== expectedCols[i]))
      throw new Error("Invalid channel table " + table);
  }
  for (const [table, expectedCols] of optionalTables) {
    if (!tables.includes(table)) continue;
    const cols = db
      .query<{ name: string }, []>("PRAGMA table_info(" + table + ")")
      .all()
      .map((row) => row.name);
    if (cols.length !== expectedCols.length || cols.some((col, i) => col !== expectedCols[i]))
      throw new Error("Invalid channel table " + table);
  }
}

const validLinkOnlyAnchor = (
  command: string | null,
  dm: boolean,
  target: string,
  anchor: string | null,
) =>
  anchor === null ||
  (!command?.startsWith("native-prompt:") &&
    validSlackMigrationAnchor(command, dm, target, anchor));

function validNetworkPairing(network: Network, p: Pairing, version: number): boolean {
  if (network === "slack") {
    return (
      readableSlackIdentity(p) &&
      (p.notify === null || /^[CG][A-Z0-9]+$/.test(p.notify)) &&
      (version < 3 || readableSuggestions(p.approvals))
    );
  }
  const tokenPattern = network === "telegram" ? /^\d+:[A-Za-z0-9_-]+$/ : /^[A-Za-z0-9_.-]+$/;
  return (
    tokenPattern.test(p.botToken) &&
    discordId(p.bot) &&
    p.team === p.bot &&
    discordId(p.owner) &&
    p.bot !== p.owner &&
    p.notify === null &&
    (version < 3 || p.approvals === 0)
  );
}

function validateChannelMigrationState(db: Database, network: Network, version: number) {
  const expectedTables = new Map<string, readonly string[]>([
    [
      "pairing",
      [
        "singleton",
        "id",
        "team",
        "bot",
        "owner",
        "botToken",
        "appToken",
        "dm",
        "notify",
        "since",
        "cursor",
        "heartbeat",
        "problem",
        ...(version >= 3 ? ["approvals"] : []),
        ...(version >= 5 ? ["suggestions", "briefing", "lastBriefing"] : []),
      ],
    ],
    [
      "bindings",
      [
        "channel",
        "target",
        "share",
        "revision",
        ...(network === "discord" && version >= 6 ? ["activity"] : []),
      ],
    ],
    [
      "messages",
      [
        "id",
        "pairing",
        "channel",
        "stamp",
        "root",
        "target",
        "revision",
        "prompt",
        "task",
        "previous",
        "state",
        "due",
        ...(version >= 4 ? ["command", "anchor"] : []),
        ...(network === "discord" && version >= 6 ? ["discord_thread"] : []),
        ...(network === "discord" && version >= 8
          ? ["discord_via", "discord_ref", "discord_dm"]
          : []),
        ...(network === "discord" && version >= 9 ? ["discord_dm_blocked"] : []),
        ...(network === "discord" && version >= 10 ? ["discord_dm_delivery_failed"] : []),
      ],
    ],
    ...(version >= 2 ? ([["retired", ["team", "channel", "stamp"]]] as const) : []),
    ...(version >= 3
      ? ([
          ["notices", ["pairing", "task", "at", "channel"]],
          [
            "cards",
            [
              "token",
              "pairing",
              "host",
              "agent",
              "task",
              "request",
              "fingerprint",
              "expires",
              "channel",
              "stamp",
              "app",
              "state",
            ],
          ],
        ] as const)
      : []),
    ...(network === "slack" && version >= 6
      ? ([
          [
            "slack_turns",
            [
              "message",
              "mid_thread",
              "stop_requested",
              "card_state",
              "card_stamp",
              "card_app",
              "card_digest",
              "card_updated",
              "final_state",
              "reaction",
            ],
          ],
        ] as const)
      : []),
    ...(network === "discord" && version >= 6
      ? ([
          ["identities", ["bot", "friend", "id", "pairing", "botToken", "heartbeat", "problem"]],
          ["discord_events", ["stamp"]],
          [
            "discord_threads",
            ["root", "pairing", "channel", "guild", "revision", "activity", "state"],
          ],
          ["discord_updates", ["message", "event"]],
        ] as const)
      : []),
    ...(network === "discord" && version >= 7
      ? ([["discord_reply_conflicts", ["pairing", "channel", "stamp", "root"]]] as const)
      : []),
    ...(network === "discord" && version >= 9
      ? ([["discord_reply_origins", ["stamp", "pairing", "channel", "root"]]] as const)
      : []),
    ...(network === "discord" && version >= 11
      ? ([["discord_identity_origins", ["id", "bot", "owner", "parent", "friend"]]] as const)
      : []),
    ...(network === "discord" && version >= 12
      ? ([["discord_intents", ["message", "envelope", "prompt"]]] as const)
      : []),
  ]);
  const optionalTables =
    network === "slack"
      ? new Map<string, readonly string[]>()
      : new Map<string, readonly string[]>([
          ["replies", ["pairing", "channel", "stamp", "root"]],
          ["polling", ["bot", "offset"]],
        ]);
  validateBaseTables(db, expectedTables, optionalTables);

  const pairings = db.query<Pairing & { singleton: number }, []>("SELECT * FROM pairing").all();
  const p = pairings[0];
  if (
    pairings.length > 1 ||
    (p &&
      (p.singleton !== 1 ||
        !discordRevision(p.id) ||
        !validNetworkPairing(network, p, version) ||
        (p.dm !== null && !validTarget(p.dm)) ||
        !counter(p.since) ||
        !counter(p.cursor) ||
        !counter(p.heartbeat) ||
        (version >= 5 &&
          (!readableSuggestions(p.suggestions) ||
            (p.briefing !== null && !validTime(p.briefing)) ||
            (p.lastBriefing !== null && !validDay(p.lastBriefing))))))
  )
    throw new Error("Invalid " + network + " pairing");

  if (
    db
      .query<Binding, []>("SELECT * FROM bindings")
      .all()
      .some(
        (row) =>
          !readableBinding(
            network === "discord" && version < 6 ? { ...row, activity: "detailed" } : row,
            network,
          ),
      )
  )
    throw new Error("Invalid " + network + " binding");

  const validPairings = new Set<string>(p ? [p.id] : []);
  if (network === "discord" && version >= 6) {
    for (const row of db.query<Identity, []>("SELECT * FROM identities").all()) {
      if (
        !p ||
        !discordId(row.bot) ||
        row.bot === p.bot ||
        row.bot === p.owner ||
        row.pairing !== p.id ||
        row.id === p.id ||
        !discordRevision(row.id) ||
        nameProblem("friend", row.friend) !== null ||
        !/^[A-Za-z0-9_.-]+$/.test(row.botToken) ||
        !counter(row.heartbeat)
      )
        throw new Error("Invalid discord friend identity");
      validPairings.add(row.id);
    }
    if (
      db
        .query<DiscordThread, []>("SELECT * FROM discord_threads")
        .all()
        .some(
          (row) => row.pairing !== p?.id || !discordRevision(row.revision) || !readableThread(row),
        )
    )
      throw new Error("Invalid discord thread");
  }

  const slackTurns =
    network === "slack" && version >= 6
      ? new Map(
          db
            .query<ChatTurn, []>("SELECT * FROM slack_turns")
            .all()
            .map((row) => [row.message, row]),
        )
      : null;
  if (slackTurns) {
    for (const row of slackTurns.values()) {
      if (
        !positiveId(row.message) ||
        (row.mid_thread !== 0 && row.mid_thread !== 1) ||
        (row.stop_requested !== 0 && row.stop_requested !== 1) ||
        (row.card_state !== null &&
          !["posting", "active", "final", "ambiguous"].includes(row.card_state)) ||
        (row.card_stamp === null
          ? row.card_digest !== null || row.card_state === "active" || row.card_state === "final"
          : !slackStamp.test(row.card_stamp) ||
            (row.card_state !== "active" && row.card_state !== "final")) ||
        !counter(row.card_updated) ||
        (row.final_state !== null && !["posting", "sent", "ambiguous"].includes(row.final_state))
      )
        throw new Error("Invalid slack turn record");
    }
  }

  const intents =
    network === "discord" && version >= 12
      ? new Map(
          db
            .query<{ message: number; envelope: string; prompt: string }, []>(
              "SELECT * FROM discord_intents",
            )
            .all()
            .map((row) => [row.message, row]),
        )
      : null;

  const validChannel = (channel: string) =>
    network === "slack"
      ? slackChannel.test(channel)
      : network === "telegram"
        ? telegramChannel.test(channel)
        : discordChannel(channel);
  const validStamp = (stamp: string) =>
    network === "slack" ? slackIngressStamp.test(stamp) : discordId(stamp);
  const validAnchor = network === "slack" ? validSlackMigrationAnchor : validLinkOnlyAnchor;
  const allowChannelOverride =
    (network === "slack" && version >= 6) ||
    (network === "telegram" && version >= 5) ||
    (network === "discord" && version >= 12);
  const allowStopped = network === "slack" && version >= 6;
  const allowedStates = [
    "queued",
    "waiting",
    "attention",
    "done",
    "blocked",
    "info",
    "linked",
    "posting",
    ...(network === "slack" ? ["following"] : []),
    ...(allowStopped ? ["stopped"] : []),
  ];
  const nullTaskStates = ["queued", "linked", ...(network === "slack" ? ["following"] : [])];

  const messages = db
    .query<DiscordMessage & { due: number }, []>("SELECT * FROM messages ORDER BY id")
    .all();
  const seenMessages = new Set<number>();
  const lastByThread = new Map<string, Message>();
  for (const row of messages) {
    seenMessages.add(row.id);
    const dm = row.channel.startsWith("D");
    const key = row.pairing + ":" + row.channel + ":" + row.root;
    const previous = lastByThread.get(key);
    const command = row.command ?? null;
    const anchor = row.anchor ?? null;
    const turnRow = slackTurns?.get(row.id);
    const midThread = turnRow?.mid_thread === 1;
    const validMidThread =
      !dm &&
      row.previous === null &&
      row.root !== row.stamp &&
      (command === null || command === "channel-address" || command === "channel-override");
    const priorStopped =
      allowStopped &&
      previous !== undefined &&
      (previous.state === "stopped" || slackTurns?.get(previous.id)?.stop_requested === 1);
    if (
      !validPairings.has(row.pairing) ||
      !positiveId(row.id) ||
      !validChannel(row.channel) ||
      !validStamp(row.stamp) ||
      !validStamp(row.root) ||
      (dm ? row.revision !== row.pairing : !discordRevision(row.revision)) ||
      (!(dm && row.target === "") && !validTarget(row.target)) ||
      (!allowChannelOverride &&
        (command === "channel-address" || command === "channel-override")) ||
      (!validStoredCommand(command, dm, network) &&
        !/^view:(whats-going-on|daily-review|team|tasks|help)$/.test(command ?? "")) ||
      !validAnchor(command, dm, row.target, anchor) ||
      !counter(row.due) ||
      !allowedStates.includes(row.state) ||
      (row.task !== null && !positiveId(row.task)) ||
      (["waiting", "attention", "done"].includes(row.state) && row.task === null) ||
      (nullTaskStates.includes(row.state) && row.task !== null) ||
      (midThread && !validMidThread) ||
      (row.previous === null
        ? (!midThread && row.root !== row.stamp) || (previous !== undefined && !priorStopped)
        : row.root === row.stamp ||
          (priorStopped && (row.state !== "stopped" || row.task !== null || row.prompt !== "")) ||
          previous?.id !== row.previous ||
          previous.revision !== row.revision ||
          previous.target !== row.target ||
          (previous.command ?? null) !== command ||
          (previous.anchor ?? null) !== anchor)
    )
      throw new Error("Invalid " + network + " message");
    if (intents) {
      const intent = intents.get(row.id);
      if (
        !intent ||
        intent.envelope !== discordIntent(row.pairing, row) ||
        ((row.state === "queued" || row.state === "posting") &&
          intent.prompt !== digest(row.prompt))
      )
        throw new Error("Invalid discord intent");
    }
    lastByThread.set(key, row);
  }

  if (slackTurns && [...slackTurns.keys()].some((id) => !seenMessages.has(id)))
    throw new Error("Invalid slack turn message reference");

  if (
    network === "slack" &&
    version >= 2 &&
    db
      .query<{ team: string; channel: string; stamp: string }, []>("SELECT * FROM retired")
      .all()
      .some(
        (row) =>
          !/^\S+$/.test(row.team) ||
          !slackChannel.test(row.channel) ||
          !slackIngressStamp.test(row.stamp),
      )
  )
    throw new Error("Invalid slack replay record");

  if (version >= 3) {
    if (network === "slack") {
      if (
        db
          .query<{ pairing: string; task: number; at: number; channel: string }, []>(
            "SELECT * FROM notices",
          )
          .all()
          .some(
            (row) =>
              row.pairing !== p?.id ||
              !positiveId(row.task) ||
              !counter(row.at) ||
              !slackChannel.test(row.channel),
          )
      )
        throw new Error("Invalid slack notice");
      const cards = db
        .query<
          {
            pairing: string;
            token: string;
            host: string;
            agent: string;
            task: number;
            request: string;
            fingerprint: string;
            expires: number;
            channel: string | null;
            stamp: string | null;
            app: string | null;
            state: string;
          },
          []
        >("SELECT * FROM cards")
        .all();
      if (
        cards.some(
          (row) =>
            row.pairing !== p?.id ||
            !discordRevision(row.token) ||
            !row.host ||
            !row.agent ||
            !positiveId(row.task) ||
            !row.request ||
            !row.fingerprint ||
            !positiveId(row.expires) ||
            ![
              "issuing",
              "pending",
              "allow",
              "deny",
              "acting",
              "closed",
              "expired",
              "revoked",
            ].includes(row.state) ||
            (row.channel === null
              ? row.stamp !== null ||
                row.app !== null ||
                !["issuing", "revoked"].includes(row.state)
              : !/^D[A-Z0-9]+$/.test(row.channel) ||
                row.stamp === null ||
                !slackStamp.test(row.stamp) ||
                !row.app ||
                row.state === "issuing"),
        )
      )
        throw new Error("Invalid slack approval card");
    } else if (db.query("SELECT 1 FROM cards LIMIT 1").get()) {
      throw new Error("Invalid " + network + " approval card");
    }
  }

  if (network !== "slack") {
    if (
      db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='replies'").get() &&
      db
        .query<Reply, []>("SELECT * FROM replies")
        .all()
        .some(
          (row) =>
            !validPairings.has(row.pairing) ||
            !validChannel(row.channel) ||
            !discordId(row.stamp) ||
            !discordId(row.root),
        )
    )
      throw new Error("Invalid " + network + " reply");
    if (
      network === "telegram" &&
      db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='polling'").get() &&
      db
        .query<{ bot: string; offset: number }, []>("SELECT * FROM polling")
        .all()
        .some((row) => !discordId(row.bot) || !counter(row.offset))
    )
      throw new Error("Invalid telegram polling cursor");
  }
}

const chatTurnsSchema = `
CREATE TABLE chat_turns(
  message INTEGER PRIMARY KEY,
  mid_thread INTEGER NOT NULL DEFAULT 0 CHECK(mid_thread IN (0, 1)),
  stop_requested INTEGER NOT NULL DEFAULT 0 CHECK(stop_requested IN (0, 1)),
  card_state TEXT CHECK(card_state IN ('posting', 'active', 'final', 'ambiguous')),
  card_channel TEXT,
  card_stamp TEXT,
  card_app TEXT,
  card_digest TEXT,
  card_updated INTEGER NOT NULL DEFAULT 0,
  final_state TEXT CHECK(final_state IN ('posting', 'sent', 'ambiguous')),
  reaction TEXT,
  CHECK((card_stamp IS NOT NULL) = (card_state IN ('active', 'final'))),
  CHECK(card_digest IS NULL OR card_stamp IS NOT NULL)
) STRICT;
CREATE INDEX chat_cards ON chat_turns(card_stamp) WHERE card_stamp IS NOT NULL;`;

export const latestChannelVersion = (network: Network) =>
  network === "discord" ? 13 : network === "slack" ? 7 : 6;

// Install only on first use, after migration. Previous CLIs accept the current
// version and write pairing.briefing even for "off". Honor those writes too.
export function enableSpaceBriefings(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS space_briefings(
      pairing TEXT NOT NULL, scope TEXT NOT NULL, time TEXT, lastBriefing TEXT,
      PRIMARY KEY(pairing,scope)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS active_space_briefing
      ON space_briefings(pairing) WHERE time IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS reset_space_briefing AFTER UPDATE OF briefing ON pairing
      BEGIN UPDATE space_briefings SET time=NULL WHERE pairing=OLD.id AND time IS NOT NULL; END;
    CREATE TRIGGER IF NOT EXISTS forget_space_briefings AFTER DELETE ON pairing
      BEGIN DELETE FROM space_briefings WHERE pairing=OLD.id; END;`);
}

export function migrateChannelStore(db: Database, network: Network) {
  const latest = latestChannelVersion(network);
  db.transaction(() => {
    const version = db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get()?.user_version;
    if (version === 0 && !db.query("SELECT name FROM sqlite_master WHERE type='table'").get())
      db.exec(schema);
    else if (!version || version < 1 || version > latest)
      throw new Error("Unknown " + network + " store");
    else if (version < latest) validateChannelMigrationState(db, network, version);
    if (version === 0 || version === 1)
      db.exec(`
        CREATE TABLE retired(team TEXT NOT NULL, channel TEXT NOT NULL, stamp TEXT NOT NULL,
          PRIMARY KEY(team,channel,stamp)) STRICT;
        PRAGMA user_version=2;`);
    if (version < 3)
      db.exec(`
        ALTER TABLE pairing ADD COLUMN approvals INTEGER NOT NULL DEFAULT 0 CHECK(approvals IN(0,1));
        CREATE TABLE notices(pairing TEXT NOT NULL,task INTEGER NOT NULL,at INTEGER NOT NULL,channel TEXT NOT NULL,
          PRIMARY KEY(pairing,task)) STRICT;
        CREATE TABLE cards(
          token TEXT PRIMARY KEY,pairing TEXT NOT NULL,host TEXT NOT NULL,agent TEXT NOT NULL,
          task INTEGER NOT NULL,request TEXT NOT NULL,fingerprint TEXT NOT NULL,expires INTEGER NOT NULL,
          channel TEXT,stamp TEXT,app TEXT,state TEXT NOT NULL,
          UNIQUE(pairing,task,request)
        ) STRICT;
        CREATE INDEX cards_state ON cards(state);
        PRAGMA user_version=3;`);
    if (version < 4)
      db.exec(`
          ALTER TABLE messages ADD COLUMN command TEXT;
          ALTER TABLE messages ADD COLUMN anchor TEXT;
          PRAGMA user_version=4;`);
    if (version < 5)
      db.exec(`
        ALTER TABLE pairing ADD COLUMN suggestions INTEGER NOT NULL DEFAULT 0 CHECK(suggestions IN(0,1));
        ALTER TABLE pairing ADD COLUMN briefing TEXT;
        ALTER TABLE pairing ADD COLUMN lastBriefing TEXT;
        PRAGMA user_version=5;`);
    if (network === "slack" && version < 6)
      db.exec(`
        CREATE TABLE slack_turns(
          message INTEGER PRIMARY KEY,
          mid_thread INTEGER NOT NULL DEFAULT 0 CHECK(mid_thread IN (0, 1)),
          stop_requested INTEGER NOT NULL DEFAULT 0 CHECK(stop_requested IN (0, 1)),
          card_state TEXT CHECK(card_state IN ('posting', 'active', 'final', 'ambiguous')),
          card_stamp TEXT,
          card_app TEXT,
          card_digest TEXT,
          card_updated INTEGER NOT NULL DEFAULT 0,
          final_state TEXT CHECK(final_state IN ('posting', 'sent', 'ambiguous')),
          reaction TEXT,
          CHECK((card_stamp IS NOT NULL) = (card_state IN ('active', 'final'))),
          CHECK(card_digest IS NULL OR card_stamp IS NOT NULL)
        ) STRICT;
        CREATE INDEX slack_cards ON slack_turns(card_stamp) WHERE card_stamp IS NOT NULL;
        PRAGMA user_version=6;`);
    if (network === "slack" && version < 7)
      db.exec(`
        DROP INDEX IF EXISTS slack_cards;
        ALTER TABLE slack_turns RENAME TO chat_turns;
        ALTER TABLE chat_turns ADD COLUMN card_channel TEXT;
        CREATE INDEX chat_cards ON chat_turns(card_stamp) WHERE card_stamp IS NOT NULL;
        PRAGMA user_version=7;`);
    if (network !== "slack")
      db.exec(`
        CREATE TABLE IF NOT EXISTS replies(pairing TEXT,channel TEXT,stamp TEXT,root TEXT,PRIMARY KEY(pairing,channel,stamp)) STRICT;
        CREATE TABLE IF NOT EXISTS polling(bot TEXT PRIMARY KEY,offset INTEGER NOT NULL) STRICT;`);
    if (network === "telegram" && version < 6)
      db.exec(`${chatTurnsSchema}\nPRAGMA user_version=6;`);
    if (network === "discord" && version < 6)
      db.exec(`
        ALTER TABLE bindings ADD COLUMN activity TEXT NOT NULL DEFAULT 'detailed'
          CHECK(activity IN ('summary','detailed'));
        ALTER TABLE messages ADD COLUMN discord_thread INTEGER NOT NULL DEFAULT 0
          CHECK(discord_thread IN (0,1));
        CREATE TABLE identities(
          bot TEXT PRIMARY KEY,friend TEXT NOT NULL UNIQUE,id TEXT NOT NULL UNIQUE,pairing TEXT NOT NULL,
          botToken TEXT NOT NULL,heartbeat INTEGER NOT NULL DEFAULT 0,problem TEXT
        ) STRICT;
        CREATE TABLE discord_events(stamp TEXT PRIMARY KEY) STRICT;
        INSERT OR IGNORE INTO discord_events SELECT stamp FROM messages;
        INSERT OR IGNORE INTO discord_events SELECT stamp FROM retired;
        CREATE TABLE discord_threads(
          root TEXT PRIMARY KEY,pairing TEXT NOT NULL,channel TEXT NOT NULL,guild TEXT NOT NULL,
          revision TEXT NOT NULL,activity TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending'
        ) STRICT;
        CREATE TABLE discord_updates(message TEXT NOT NULL, event TEXT NOT NULL,
          PRIMARY KEY(message,event)) STRICT;
        PRAGMA user_version=6;`);
    if (network === "discord" && version < 7)
      db.exec(`CREATE TABLE discord_reply_conflicts(
          pairing TEXT NOT NULL, channel TEXT NOT NULL, stamp TEXT NOT NULL, root TEXT NOT NULL,
          PRIMARY KEY(pairing,channel,stamp,root)
        ) STRICT;
        PRAGMA user_version=7;`);
    if (network === "discord" && version < 8)
      db.exec(`
          ALTER TABLE messages ADD COLUMN discord_via TEXT NOT NULL DEFAULT 'legacy';
          ALTER TABLE messages ADD COLUMN discord_ref TEXT;
          ALTER TABLE messages ADD COLUMN discord_dm TEXT;
          PRAGMA user_version=8;`);
    if (network === "discord" && version < 9)
      db.exec(`
          CREATE TABLE discord_reply_origins(
            stamp TEXT PRIMARY KEY, pairing TEXT NOT NULL, channel TEXT NOT NULL, root TEXT NOT NULL
          ) STRICT;
          CREATE INDEX discord_references ON messages(discord_ref) WHERE discord_ref IS NOT NULL;
          ALTER TABLE messages ADD COLUMN discord_dm_blocked INTEGER NOT NULL DEFAULT 0
            CHECK(discord_dm_blocked IN (0,1));
          PRAGMA user_version=9;`);
    if (network === "discord" && version < 10)
      db.exec(`
          ALTER TABLE messages ADD COLUMN discord_dm_delivery_failed INTEGER NOT NULL DEFAULT 0
            CHECK(discord_dm_delivery_failed IN (0,1));
          UPDATE messages SET discord_dm_delivery_failed=1, discord_dm_blocked=0
            WHERE discord_dm_blocked=1 AND state IN ('done','info','linked','blocked');
          PRAGMA user_version=10;`);
    if (network === "discord" && version < 11)
      db.exec(`
          CREATE TABLE discord_identity_origins(
            id TEXT PRIMARY KEY, bot TEXT NOT NULL, owner TEXT NOT NULL, parent TEXT, friend TEXT,
            CHECK((parent IS NULL) = (friend IS NULL))
          ) STRICT;
          CREATE UNIQUE INDEX discord_primary_origin ON discord_identity_origins((1)) WHERE parent IS NULL;
          INSERT INTO discord_identity_origins SELECT id,bot,owner,NULL,NULL FROM pairing;
          INSERT OR IGNORE INTO discord_identity_origins
            SELECT i.id,i.bot,p.owner,i.pairing,i.friend FROM identities i JOIN pairing p ON i.pairing=p.id;
          PRAGMA user_version=11;`);
    if (network === "discord" && version < 12) {
      db.exec(`CREATE TABLE discord_intents(
          message INTEGER PRIMARY KEY, envelope TEXT NOT NULL, prompt TEXT NOT NULL
        ) STRICT;`);
      for (const row of db.query<DiscordMessage, []>("SELECT * FROM messages").all())
        db.run("INSERT INTO discord_intents VALUES(?,?,?)", [
          row.id,
          discordIntent(row.pairing, row),
          digest(row.prompt),
        ]);
      db.exec("PRAGMA user_version=12;");
    }
    if (network === "discord" && version < 13) {
      db.exec(`
          ALTER TABLE messages ADD COLUMN discord_chat TEXT;
          ALTER TABLE messages ADD COLUMN discord_guild TEXT;
          ${chatTurnsSchema}
          PRAGMA user_version=13;`);
    }
  }).immediate();
}
