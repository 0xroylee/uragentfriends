import { createHash } from "node:crypto";
import { join } from "node:path";
import { nameProblem } from "@gettomo/core";
import type { Tokens } from "./socket.ts";

export type Network = "slack" | "telegram" | "discord";
export const pathFor = (home: string, network: Network = "slack") => join(home, network + ".db");

export const validTime = (time: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(time);

export const validDay = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0, 10) === value;
};

export interface Pairing extends Tokens {
  id: string;
  team: string;
  bot: string;
  owner: string;
  dm: string | null;
  notify: string | null;
  approvals: number;
  suggestions: number;
  briefing: string | null;
  lastBriefing: string | null;
  briefingSpace?: string;
  since: number;
  cursor: number;
  heartbeat: number;
  problem: string | null;
  friend?: string;
}
export interface Binding {
  channel: string;
  target: string;
  share: number;
  revision: string;
  activity?: Activity;
}
export type Activity = "summary" | "detailed";
export const validActivity = (activity: unknown): activity is Activity =>
  activity === "summary" || activity === "detailed";
export const discordId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,19}$/.test(value);
export const discordChannel = (channel: string) => /^[CD][1-9]\d{0,19}$/.test(channel);
export const discordRevision = (value: string) =>
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const validTarget = (target: string) =>
  target.startsWith("@") ? !nameProblem("group", target.slice(1)) : !nameProblem("friend", target);
export const readableBinding = (row: Binding, network: Network = "discord") => {
  const channel =
    network === "slack"
      ? /^[CG][A-Z0-9]+$/.test(row.channel)
      : network === "telegram"
        ? /^C-[1-9]\d{0,18}$/.test(row.channel)
        : row.channel.startsWith("C") && discordId(row.channel.slice(1));
  return (
    channel &&
    discordRevision(row.revision) &&
    validTarget(row.target) &&
    (network === "telegram" ? row.share === 0 : row.share === 0 || row.share === 1) &&
    (network !== "discord" || validActivity(row.activity))
  );
};
export function channelAccess(
  network: Network,
  p: Pairing,
  channel: string,
  binding: Binding | null,
  revision?: string,
) {
  if (channel.startsWith("D"))
    return revision === undefined || revision === p.id ? { revision: p.id, share: true } : null;
  if (
    !binding ||
    !readableBinding(binding, network) ||
    (revision !== undefined && binding.revision !== revision)
  )
    return null;
  return {
    revision: binding.revision,
    binding,
    share:
      network !== "telegram" &&
      binding.share === 1 &&
      (p.friend === undefined || binding.target === p.friend),
  };
}
export const readableSuggestions = (value: number) => value === 0 || value === 1;

export interface Identity {
  bot: string;
  friend: string;
  id: string;
  pairing: string;
  botToken: string;
  heartbeat: number;
  problem: string | null;
}
export interface DiscordIdentityOrigin {
  id: string;
  bot: string;
  owner: string;
  parent: string | null;
  friend: string | null;
}

export interface DiscordThread {
  pairing: string;
  root: string;
  channel: string;
  guild: string;
  revision: string;
  activity: Activity;
  state: "pending" | "ready" | "blocked";
}
export const readableThread = (row: DiscordThread) =>
  discordId(row.root) &&
  row.channel.startsWith("C") &&
  discordId(row.channel.slice(1)) &&
  discordId(row.guild) &&
  validActivity(row.activity) &&
  ["pending", "ready", "blocked"].includes(row.state);
export interface Message {
  id: number;
  channel: string;
  stamp: string;
  root: string;
  target: string;
  revision: string;
  prompt: string;
  task: number | null;
  previous: number | null;
  command: string | null;
  anchor: string | null;
  state: string;
  discord_thread?: number;
  discord_via?: string;
  discord_ref?: string | null;
  discord_dm?: string | null;
  discord_chat?: string | null;
  discord_guild?: string | null;
}
export interface DiscordReplyRoute {
  root: string;
  via: "inbound" | "reply" | "embedded";
}
export interface ChatTurn {
  message: number;
  mid_thread: number;
  stop_requested: number;
  card_state: "posting" | "active" | "final" | "ambiguous" | null;
  card_channel?: string | null;
  card_stamp: string | null;
  card_app: string | null;
  card_digest: string | null;
  card_updated: number;
  final_state: "posting" | "sent" | "ambiguous" | null;
  reaction: string | null;
}
export type SlackTurn = ChatTurn;
export interface DiscordMessage extends Message {
  pairing: string;
}
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const discordIntent = (pairing: string, row: Message) =>
  digest(
    JSON.stringify([
      pairing,
      row.channel,
      row.stamp,
      row.root,
      row.revision,
      row.previous,
      row.command,
      row.command === null ||
      row.command === "address" ||
      row.command === "channel-address" ||
      row.command === "channel-override" ||
      row.command.startsWith("slash-prompt:")
        ? row.target
        : null,
      row.discord_thread,
      row.discord_ref,
      row.discord_dm,
      row.discord_via,
      ...(row.discord_chat != null || row.discord_guild != null
        ? [row.discord_chat ?? null, row.discord_guild ?? null]
        : []),
    ]),
  );
export interface Reply {
  pairing: string;
  channel: string;
  stamp: string;
  root: string;
}

export function validThread(t: DiscordThread, m: Message, p: Pairing) {
  return (
    t.pairing === p.id &&
    t.root === m.root &&
    t.channel === m.channel &&
    t.revision === m.revision &&
    m.target.startsWith("@") &&
    p.friend === undefined &&
    readableThread(t)
  );
}

export const readableSlackIdentity = (p: Pairing) =>
  p.botToken.startsWith("xoxb-") &&
  p.appToken.startsWith("xapp-") &&
  /^\S+$/.test(p.bot) &&
  /^\S+$/.test(p.team) &&
  /^U[A-Z0-9]+$/.test(p.owner) &&
  p.bot !== p.owner;
