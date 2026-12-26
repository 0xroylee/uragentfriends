import { SlackAdapter } from "@chat-adapter/slack";
import type { ThreadContextMessage } from "@gettomo/core";
import { ConsoleLogger } from "chat";
import { clearTimeout as cancel, setTimeout as schedule } from "node:timers";

import type { DmState, RenderedActivityCard } from "./activity-control.ts";
import { DeliveryPrecheckError, record } from "./bot-api.ts";
import { isPairingCodeDmText } from "./pairing-code.ts";
import { formatChat } from "./format.ts";
import { sanitizeThreadContext, STOP_ACTION_ID } from "./turn-ux.ts";

const slackApiUrl = "https://slack.com/api/";
const slackStampPattern = /^\d{1,16}\.\d{1,9}$/;
const slackRequestTimeout = 8000;

function slackStopBlocks(formattedText: string, stopMessageId: number): readonly SlackBlock[] {
  return [
    { type: "section", text: { type: "mrkdwn", text: formattedText } },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: STOP_ACTION_ID,
          value: String(stopMessageId),
          text: { type: "plain_text", text: "Stop" },
          style: "danger",
        },
      ],
    },
  ];
}

export function compareSlackStamp(a: string, b: string): number {
  if (!slackStampPattern.test(a) || !slackStampPattern.test(b)) return 0;
  const [aSec = "0", aFrac = ""] = a.split(".");
  const [bSec = "0", bFrac = ""] = b.split(".");
  const secDiff = BigInt(aSec) - BigInt(bSec);
  if (secDiff !== 0n) return secDiff < 0n ? -1 : 1;
  const fracDiff = BigInt(aFrac.padEnd(9, "0")) - BigInt(bFrac.padEnd(9, "0"));
  return fracDiff < 0n ? -1 : fracDiff > 0n ? 1 : 0;
}

const label = (text: string) => ({ type: "plain_text" as const, text });

export interface Tokens {
  botToken: string;
  appToken: string;
}
export interface DiscordDelivery {
  threadRoot?: string;
  verify: () => Promise<boolean>;
}
export type SlashAck = (response?: {
  response_type: "ephemeral" | "in_channel";
  text: string;
}) => Promise<void>;
type SlashListener = (body: Record<string, unknown>, ack: SlashAck) => Promise<void>;
export interface PostedMessage {
  channel: string;
  stamp: string;
  app?: string | undefined;
}
export interface SlackBlock {
  readonly type: string;
  readonly [key: string]: unknown;
}

export type SlackIdentity =
  | { readonly username: string; readonly iconUrl: string; readonly iconEmoji?: never }
  | { readonly username: string; readonly iconEmoji: string; readonly iconUrl?: never };

const authorship = (identity?: SlackIdentity) =>
  !identity
    ? {}
    : typeof identity.iconUrl === "string"
      ? { username: identity.username, icon_url: identity.iconUrl }
      : { username: identity.username, icon_emoji: identity.iconEmoji };

function missingScope(error: unknown, scope: string): "confirmed" | "ambiguous" | false {
  const detail = record(error);
  const data = record(detail["data"]);
  if (detail["code"] !== "slack_webapi_platform_error" || data["error"] !== "missing_scope")
    return false;
  const needed = data["needed"];
  if (needed === undefined || needed === "") return "ambiguous";
  return typeof needed === "string" && needed.split(",").some((item) => item.trim() === scope)
    ? "confirmed"
    : false;
}

export interface Transport {
  listChannels?(): Promise<readonly { id: string; name: string }[]>;
  identity(): Promise<{ team: string; bot: string }>;
  verifyApp(token: string): Promise<void>;
  channel(name: string): Promise<string | null>;
  listen(
    receive: (body: Record<string, unknown>) => void,
    action: (body: Record<string, unknown>) => void,
    slash?: SlashListener,
  ): Promise<void>;
  card(
    owner: string,
    token: string,
    text: string,
  ): Promise<{ channel: string; stamp: string; app: string }>;
  resolveCard(channel: string, stamp: string, text: string): Promise<void>;
  direct(owner: string, text: string, authorized?: () => boolean): Promise<void>;
  post(
    channel: string,
    text: string,
    authorized: () => boolean,
    thread?: string,
    discordDelivery?: DiscordDelivery,
    formatted?: boolean,
    identity?: SlackIdentity,
    stopMessageId?: number | null,
  ): Promise<void | PostedMessage>;
  edit?(
    channel: string,
    stamp: string,
    text: string,
    authorized: () => boolean,
    formatted?: boolean,
    stopMessageId?: number | null,
  ): Promise<boolean>;
  react?(
    channel: string,
    stamp: string,
    add: string | null,
    remove: string | null,
    authorized: () => boolean,
  ): Promise<void>;
  ephemeral?(
    channel: string,
    user: string,
    text: string,
    authorized: () => boolean,
    thread?: string,
    formatted?: boolean,
    identity?: SlackIdentity,
  ): Promise<void>;
  channelPrivate?(channel: string): Promise<boolean>;
  channelAccessState?(channel: string): Promise<"private" | "non-private" | "error">;
  threadReplies?(
    channel: string,
    root: string,
    beforeStamp: string,
    owner: string,
    bot: string,
  ): Promise<readonly ThreadContextMessage[]>;
  ownerDmState?(owner: string, channel: string): Promise<DmState>;
  postActivity?(
    channel: string,
    card: RenderedActivityCard,
    authorized: () => boolean,
  ): Promise<string | undefined>;
  editActivity?(
    channel: string,
    stamp: string,
    card: RenderedActivityCard,
    authorized: () => boolean,
  ): Promise<boolean>;
  ownerDmChannel?(owner: string): Promise<string | null>;
  disconnect(): Promise<void>;
}

// Keep Slack's envelope until the owner, workspace and Slack Connect checks
// pass. The generic Chat message path acknowledges before durable ingestion.
export class SlackSocket extends SlackAdapter implements Transport {
  private receive?: (body: Record<string, unknown>) => void;
  private slash?: SlashListener | undefined;
  private action?: (body: Record<string, unknown>) => void;
  private customizeUnsupported = false;
  private reactionsUnsupported = false;
  constructor(tokens: Tokens) {
    super({
      appToken: tokens.appToken,
      botToken: tokens.botToken,
      mode: "socket",
      apiUrl: slackApiUrl,
      logger: new ConsoleLogger("silent"),
      webClientOptions: {
        timeout: slackRequestTimeout,
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
      },
    });
  }
  async identity() {
    const { team_id: team, user_id: bot, bot_id } = await this.webClient.auth.test();
    if (!team || !bot || !bot_id) throw new Error("Expected Slack bot");
    return { team, bot };
  }
  async verifyApp(token: string) {
    await this.openSocketUrl(token);
  }
  async openSocketUrl(token: string, signal?: AbortSignal): Promise<string> {
    const deadline = AbortSignal.timeout(8000);
    const response = await fetch((this.slackApiUrl ?? slackApiUrl) + "apps.connections.open", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!response.ok) throw new Error("Expected Socket Mode URL");
    const body = await response.json();
    if (
      !body ||
      typeof body !== "object" ||
      !("ok" in body) ||
      body.ok !== true ||
      !("url" in body) ||
      typeof body.url !== "string"
    )
      throw new Error("Expected Socket Mode URL");
    const apiOrigin = new URL(this.slackApiUrl ?? slackApiUrl);
    const socketUrl = new URL(body.url);
    const slackHost = socketUrl.hostname.endsWith(".slack.com");
    const loopback = apiOrigin.protocol === "http:" && apiOrigin.hostname === "127.0.0.1";
    const valid = loopback
      ? ["ws:", "wss:"].includes(socketUrl.protocol) &&
        (socketUrl.hostname === "127.0.0.1" || slackHost)
      : socketUrl.protocol === "wss:" && slackHost;
    if (!valid) throw new Error("Expected Slack Socket Mode URL");
    return body.url;
  }
  private async *memberChannels() {
    let cursor = "";
    do {
      const page = await this.webClient.conversations.list({
        cursor,
        types: "public_channel,private_channel",
        exclude_archived: true,
        limit: 200,
      });
      for (const item of page.channels ?? []) {
        if (
          item.id &&
          item.name &&
          item.is_member === true &&
          !item.is_archived &&
          !item.is_ext_shared &&
          !item.is_shared
        ) {
          yield { id: item.id, name: item.name, isPrivate: item.is_private === true };
        }
      }
      cursor = page.response_metadata?.next_cursor ?? "";
    } while (cursor);
  }
  async listChannels() {
    const channels = [];
    for await (const channel of this.memberChannels()) channels.push(channel);
    return channels.toSorted((a, b) => a.name.localeCompare(b.name));
  }
  async channel(name: string) {
    for await (const item of this.memberChannels()) {
      if (item.id === name || "#" + item.name === name) return item.id;
    }
    return null;
  }
  async listen(
    receive: (body: Record<string, unknown>) => void,
    action: (body: Record<string, unknown>) => void,
    slash?: SlashListener,
  ) {
    this.receive = receive;
    this.action = action;
    this.slash = slash;
    await this.startSocketMode();
  }
  protected override async routeSocketEvent(
    body: Record<string, unknown>,
    type: string,
    ack: SlashAck,
  ) {
    if (type === "slash_commands" && this.slash) return this.slash(body, ack);
    if (type === "events_api") {
      const { channel, text, thread_ts } = record(body["event"]);
      // Leave pairing envelopes for Socket Mode to redeliver to the setup listener.
      if (
        typeof channel === "string" &&
        /^D[A-Z0-9]+$/.test(channel) &&
        thread_ts === undefined &&
        typeof text === "string" &&
        isPairingCodeDmText(text)
      )
        return;
      this.receive?.(body);
    }
    if (type === "interactive") this.action?.(body);
    await ack();
  }
  async card(owner: string, token: string, text: string) {
    const { postMessage: send } = this.webClient.chat;
    const result = await send({
      channel: owner,
      text,
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
      blocks: [
        { type: "section", text: label(text) },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              action_id: "friends_allow",
              value: token,
              text: label("Approve once"),
              style: "primary",
              confirm: {
                title: label("Allow this tool once?"),
                text: label(
                  "Check the exact request locally first. This can run a tool on your computer.",
                ),
                confirm: label("Approve once"),
                deny: label("Cancel"),
              },
            },
            {
              type: "button",
              action_id: "friends_deny",
              value: token,
              text: label("Deny"),
              style: "danger",
            },
          ],
        },
      ],
    });
    const app = result.message?.app_id ?? result.message?.bot_profile?.app_id;
    if (!result.channel?.startsWith("D") || !result.ts || !app)
      throw new Error("Unverified Slack card");
    return { channel: result.channel, stamp: result.ts, app };
  }
  async resolveCard(channel: string, stamp: string, text: string) {
    await this.webClient.chat.update({ channel, ts: stamp, text, blocks: [] });
  }
  async direct(owner: string, text: string, authorized?: () => boolean) {
    if (!/^U[A-Z0-9]+$/.test(owner)) throw new Error("Unverified DM recipient");
    const { postMessage: send } = this.webClient.chat;
    if (authorized && !authorized()) return;
    await send({
      channel: owner,
      text,
      mrkdwn: false,
      parse: "none",
      unfurl_links: false,
      unfurl_media: false,
    });
  }
  private activityPayload(card: RenderedActivityCard) {
    return {
      text: card.text,
      mrkdwn: false,
      blocks: [
        { type: "section" as const, text: { type: "plain_text" as const, text: card.text } },
        ...card.rows.map((row) => ({
          type: "actions" as const,
          elements: row.map(({ label: title, token }) => ({
            type: "button" as const,
            text: label(title),
            action_id: token,
            value: token,
          })),
        })),
      ],
    };
  }
  async postActivity(channel: string, card: RenderedActivityCard, authorized: () => boolean) {
    if (!authorized()) return;
    const { postMessage: send } = this.webClient.chat;
    const posted = await send({
      channel,
      ...this.activityPayload(card),
      unfurl_links: false,
      unfurl_media: false,
    });
    return posted.channel === channel ? posted.ts : undefined;
  }
  async editActivity(
    channel: string,
    stamp: string,
    card: RenderedActivityCard,
    authorized: () => boolean,
  ) {
    if (!authorized()) return false;
    await this.webClient.chat.update({ channel, ts: stamp, ...this.activityPayload(card) });
    return true;
  }
  private readonly ownerDms = new Map<string, Promise<{ id: string } | "non-match" | "error">>();
  private ownerDm(owner: string) {
    const cached = this.ownerDms.get(owner);
    if (cached) return cached;
    const lookup = this.webClient.conversations
      .open({ users: owner, prevent_creation: true })
      .then(({ channel }) => {
        const id = channel?.id;
        return id && /^D[A-Z0-9]+$/.test(id) ? { id } : ("non-match" as const);
      })
      .catch((error): "non-match" | "error" => {
        const reason = record(record(error)["data"])["error"];
        return reason === "user_not_found" ||
          reason === "cannot_dm_bot" ||
          reason === "channel_not_found"
          ? "non-match"
          : "error";
      })
      .then((result) => {
        if (typeof result === "string") this.ownerDms.delete(owner);
        return result;
      });
    this.ownerDms.set(owner, lookup);
    return lookup;
  }
  async ownerDmChannel(owner: string) {
    const result = await this.ownerDm(owner);
    return typeof result === "string" ? null : result.id;
  }
  async ownerDmState(owner: string, channel: string): Promise<DmState> {
    if (!/^D[A-Z0-9]+$/.test(channel)) return "non-match";
    const result = await this.ownerDm(owner);
    if (typeof result === "string") return result;
    return result.id === channel ? "match" : "non-match";
  }
  async channelPrivate(channel: string) {
    if (channel.startsWith("D")) return true;
    const { channel: info } = await this.webClient.conversations.info({ channel });
    return info?.is_member === true && !info.is_archived && !info.is_shared && !info.is_ext_shared;
  }
  async channelAccessState(channel: string): Promise<"private" | "non-private" | "error"> {
    if (channel.startsWith("D")) return "private";
    try {
      const { channel: info } = await this.webClient.conversations.info({ channel });
      return info?.is_member === true && !info.is_archived && !info.is_shared && !info.is_ext_shared
        ? "private"
        : "non-private";
    } catch (error) {
      const detail = record(error);
      const reason = record(detail["data"])["error"];
      if (
        detail["code"] === "slack_webapi_platform_error" &&
        typeof reason === "string" &&
        [
          "channel_not_found",
          "not_in_channel",
          "is_archived",
          "method_not_supported_for_channel_type",
        ].includes(reason)
      )
        return "non-private";
      return "error";
    }
  }
  async threadReplies(
    channel: string,
    root: string,
    beforeStamp: string,
    owner: string,
    bot: string,
  ): Promise<readonly ThreadContextMessage[]> {
    const botToken = new RegExp(
      "<@!?" + bot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:\\|[^<>]*)?>",
      "g",
    );
    let timedOut = false;
    let timer: ReturnType<typeof schedule> | undefined;
    const expired = new Promise<null>((resolve) => {
      timer = schedule(() => {
        timedOut = true;
        resolve(null);
      }, slackRequestTimeout);
    });
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let recent: ThreadContextMessage[] = [];
    try {
      for (;;) {
        const response = await Promise.race([
          this.webClient.conversations
            .replies({
              channel,
              ts: root,
              latest: beforeStamp,
              inclusive: false,
              limit: 100,
              ...(cursor ? { cursor } : {}),
            })
            .catch(() => null),
          expired,
        ]);
        if (!response?.messages || timedOut) return [];
        const messages = new Map(recent.map((message) => [message.ts, message]));
        for (const item of response.messages) {
          if (
            typeof item.ts !== "string" ||
            !slackStampPattern.test(item.ts) ||
            compareSlackStamp(item.ts, beforeStamp) >= 0 ||
            typeof item.user !== "string" ||
            !/^U[A-Z0-9]+$/.test(item.user) ||
            item.user === bot ||
            item.bot_id ||
            item.app_id ||
            item.bot_profile ||
            record(item)["subtype"] ||
            typeof item.text !== "string"
          )
            continue;
          messages.set(item.ts, {
            author: item.user === owner ? "owner" : "participant:" + item.user,
            ts: item.ts,
            text: item.text,
          });
        }
        recent = sanitizeThreadContext(
          [...messages.values()].toSorted((a, b) => compareSlackStamp(a.ts, b.ts)),
          botToken,
        );
        cursor = response.response_metadata?.next_cursor?.trim();
        if (!cursor) {
          if (response.has_more) return [];
          break;
        }
        if (cursors.has(cursor)) return [];
        cursors.add(cursor);
      }
    } finally {
      if (timer) cancel(timer);
    }
    if (timedOut) return [];
    return recent;
  }
  private async sendWithIdentity<A>(
    send: (identity?: SlackIdentity) => Promise<A>,
    authorized: () => boolean,
    identity?: SlackIdentity,
  ) {
    if (!identity || this.customizeUnsupported) return send();
    try {
      return await send(identity);
    } catch (error) {
      const missing = missingScope(error, "chat:write.customize");
      if (!missing) throw error;
      if (missing === "confirmed") this.customizeUnsupported = true;
      if (!authorized()) return undefined;
      const result = await send();
      this.customizeUnsupported = true;
      return result;
    }
  }
  async post(
    channel: string,
    text: string,
    authorized: () => boolean,
    thread?: string,
    _delivery?: DiscordDelivery,
    formatted = false,
    identity?: SlackIdentity,
    stopMessageId?: number | null,
  ) {
    const access = await this.channelAccessState(channel);
    if (access === "error") throw new DeliveryPrecheckError("transient");
    if (access === "non-private") throw new Error("Channel no longer private to workspace");
    // The owner may have revoked sharing while Slack checked membership.
    if (!authorized()) return undefined;
    const { postMessage: send } = this.webClient.chat;
    const rendered = formatted ? text : formatChat(text, "slack");
    const blocks =
      typeof stopMessageId === "number" ? slackStopBlocks(rendered, stopMessageId) : undefined;
    const payload = {
      channel,
      ...(thread ? { thread_ts: thread } : {}),
      text: rendered,
      ...(blocks?.length ? { blocks: [...blocks] } : {}),
      unfurl_links: false,
      unfurl_media: false,
    };
    const result = await this.sendWithIdentity(
      (author) => send({ ...payload, ...authorship(author) }),
      authorized,
      identity,
    );
    const app = result?.message?.app_id ?? result?.message?.bot_profile?.app_id;
    return result?.channel && result.ts
      ? {
          channel: result.channel,
          stamp: result.ts,
          ...(typeof app === "string" && app ? { app } : {}),
        }
      : undefined;
  }
  async edit(
    channel: string,
    stamp: string,
    text: string,
    authorized: () => boolean,
    formatted = false,
    stopMessageId?: number | null,
  ) {
    if (!channel.startsWith("D")) {
      const access = await this.channelAccessState(channel);
      if (access === "error") throw new Error("Could not verify Slack channel");
      if (access === "non-private") return false;
    }
    if (!authorized()) return false;
    const rendered = formatted ? text : formatChat(text, "slack");
    const blocks =
      typeof stopMessageId === "number" ? slackStopBlocks(rendered, stopMessageId) : [];
    const result = await this.webClient.chat.update({
      channel,
      ts: stamp,
      text: rendered,
      blocks: [...blocks],
    });
    return result.ok === true;
  }
  async react(
    channel: string,
    stamp: string,
    add: string | null,
    remove: string | null,
    authorized: () => boolean,
  ) {
    if (
      this.reactionsUnsupported ||
      channel.startsWith("D") ||
      !slackStampPattern.test(stamp) ||
      !authorized()
    )
      return;
    if ((await this.channelAccessState(channel)) !== "private" || !authorized()) return;
    const handleError = (error: unknown) => {
      if (missingScope(error, "reactions:write")) this.reactionsUnsupported = true;
    };
    if (remove && remove !== add)
      await this.webClient.reactions
        .remove({ channel, timestamp: stamp, name: remove })
        .catch(handleError);
    if (this.reactionsUnsupported || !add || !authorized()) return;
    await this.webClient.reactions.add({ channel, timestamp: stamp, name: add }).catch(handleError);
  }
  async ephemeral(
    channel: string,
    user: string,
    text: string,
    authorized: () => boolean,
    thread?: string,
    formatted = false,
    identity?: SlackIdentity,
  ) {
    if ((await this.channelAccessState(channel)) !== "private") return;
    if (!authorized()) return;
    const payload = {
      channel,
      user,
      text: formatted ? text : formatChat(text, "slack"),
      ...(thread ? { thread_ts: thread } : {}),
    };
    await this.sendWithIdentity(
      (author) => this.webClient.chat.postEphemeral({ ...payload, ...authorship(author) }),
      authorized,
      identity,
    );
  }
}

export const createSocket = (tokens: Tokens): Transport => new SlackSocket(tokens);
