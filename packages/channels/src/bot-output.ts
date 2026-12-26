import type { DmState, RenderedActivityCard } from "./activity-control.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { formatChat, splitChat } from "./format.ts";
import type { ThreadContextMessage } from "@gettomo/core";
import type { Pairing, Store } from "./state.ts";
import type { DiscordDelivery, SlackIdentity } from "./socket.ts";
import {
  type api,
  type Data,
  record,
  numeric,
  snowflake,
  BotRequestError,
  DiscordDMUnavailable,
  discordDMRetryMs,
} from "./bot-api.ts";
import { stopCustomId, sanitizeThreadContext } from "./turn-ux.ts";
import { within } from "./worker.ts";
import { escapeRegExp } from "./bot-ingress.ts";

export function markActive(s: Store, p: Pairing) {
  if (!s.paired(p)) return;
  const table = p.friend === undefined ? "pairing" : "identities";
  s.db.run("UPDATE " + table + " SET heartbeat=?,problem=NULL WHERE id=?", [Date.now(), p.id]);
}

class DiscordNonDm extends DiscordDMUnavailable {}

export async function verifyDiscordOwnerDm(
  s: Pick<Store, "binding" | "thread">,
  p: Pick<Pairing, "friend">,
  chat: string,
  resolve: () => Promise<string>,
  guild?: string,
  context?: unknown,
  type?: unknown,
): Promise<DmState> {
  if (
    guild ||
    (context !== undefined && context !== 1) ||
    s.binding("C" + chat) ||
    s.thread(chat) ||
    p.friend !== undefined ||
    (type !== undefined && type !== 1)
  )
    return "non-match";
  try {
    return (await resolve()) === chat ? "match" : "non-match";
  } catch (error) {
    return error instanceof DiscordNonDm ? "non-match" : "error";
  }
}

export function discordDM(call: ReturnType<typeof api>, owner: string) {
  let channel: Promise<string> | undefined;
  let verified: string | undefined;
  let retryAt = 0;
  const resolve = () => {
    if (Date.now() < retryAt) return Promise.reject(new DiscordDMUnavailable());
    return (channel ??= Promise.resolve()
      .then(() => call("users/@me/channels", { recipient_id: owner }))
      .then((data) => {
        const dm = record(data);
        const id = snowflake(dm["id"]);
        if (dm["type"] !== undefined && dm["type"] !== 1) throw new DiscordNonDm();
        if (!id) throw new DiscordDMUnavailable();
        verified = id;
        return id;
      })
      .catch((error) => {
        channel = undefined;
        if (error instanceof DiscordNonDm) throw error;
        retryAt = Date.now() + discordDMRetryMs;
        throw new DiscordDMUnavailable();
      }));
  };
  return { resolve, verified: () => verified };
}

export const discordActivityPayload = (card: RenderedActivityCard) => ({
  content: formatChat(card.text, "discord"),
  flags: 4,
  allowed_mentions: { parse: [] },
  components: card.rows.map((row) => ({
    type: 1,
    components: row.map(({ label, token }) => ({ type: 2, style: 2, label, custom_id: token })),
  })),
});

const messageEditor =
  (call: ReturnType<typeof api>, telegram: boolean, dmChannel: () => Promise<string>) =>
  async (
    channel: string,
    stamp: string,
    authorized: () => boolean,
    payload: (chat: string, dm: boolean) => Data,
  ) => {
    const chat = channel.slice(1);
    const dm = channel.startsWith("D");
    if ((!dm && !channel.startsWith("C")) || !authorized()) return false;
    if (!telegram && dm && (chat !== (await dmChannel()) || !authorized())) return false;
    try {
      if (telegram)
        await call("editMessageText", { ...payload(chat, dm), message_id: Number(stamp) });
      else await call("channels/" + chat + "/messages/" + stamp, payload(chat, dm), "PATCH");
      return true;
    } catch (error) {
      if (
        telegram &&
        error instanceof BotRequestError &&
        error.status === 400 &&
        error.description?.includes("message is not modified")
      )
        return true;
      if (dm || (error instanceof BotRequestError && [400, 403, 404].includes(error.status)))
        return false;
      throw error;
    }
  };

export function activityOutput(
  network: "discord" | "telegram",
  call: ReturnType<typeof api>,
  dmChannel: () => Promise<string>,
) {
  const telegram = network === "telegram";
  const edit = messageEditor(call, telegram, dmChannel);
  const payload = (chat: string, card: RenderedActivityCard) =>
    telegram
      ? {
          chat_id: chat,
          text: card.text,
          link_preview_options: { is_disabled: true },
          reply_markup: {
            inline_keyboard: card.rows.map((row) =>
              row.map(({ label, token }) => ({ text: label, callback_data: token })),
            ),
          },
        }
      : discordActivityPayload(card);
  return {
    async post(channel: string, card: RenderedActivityCard, authorized: () => boolean) {
      const chat = channel.slice(1);
      if (!authorized()) return;
      const response = record(
        await call(
          telegram ? "sendMessage" : "channels/" + chat + "/messages",
          payload(chat, card),
        ),
      );
      return telegram ? numeric(response["message_id"]) : snowflake(response["id"]);
    },
    edit: (channel: string, stamp: string, card: RenderedActivityCard, authorized: () => boolean) =>
      edit(channel, stamp, authorized, (chat) => payload(chat, card)),
  };
}

const discordStopComponents = (stopMessageId?: number | null) =>
  typeof stopMessageId === "number"
    ? [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 4,
              label: "Stop",
              custom_id: stopCustomId(stopMessageId),
            },
          ],
        },
      ]
    : [];

const telegramStopMarkup = (stopMessageId?: number | null) => ({
  inline_keyboard:
    typeof stopMessageId === "number"
      ? [[{ text: "Stop", callback_data: stopCustomId(stopMessageId), style: "danger" }]]
      : [],
});

export function output(
  s: Store,
  p: Pairing,
  call: ReturnType<typeof api>,
  dmChannel: () => Promise<string>,
  getApplication: () => string = () => p.bot,
  takeContext?: (key: string) => readonly ThreadContextMessage[] | undefined,
) {
  const tg = s.network === "telegram";
  async function post(
    channel: string,
    text: string,
    authorized: () => boolean,
    root?: string,
    discordDelivery?: DiscordDelivery,
    formatted = false,
    _identity?: SlackIdentity,
    stopMessageId?: number | null,
  ) {
    const chat = channel.slice(1);
    const chunks = formatted ? [text] : splitChat(formatChat(text, s.network), tg ? 2000 : 1900);
    const attachStop = typeof stopMessageId === "number" && channel.startsWith("C");
    let posted;
    for (const [i, part] of chunks.entries()) {
      if (i && !tg && channel.startsWith("C")) await sleep(1100);
      if (!authorized()) return posted;
      if (!tg && channel.startsWith("D") && (chat !== (await dmChannel()) || !authorized()))
        return posted;
      if (discordDelivery) {
        let verified: boolean;
        try {
          verified = await discordDelivery.verify();
        } catch (error) {
          if (posted) return posted;
          throw error;
        }
        if (!verified || !authorized()) return posted;
      }
      const response = record(
        tg
          ? await call("sendMessage", {
              chat_id: chat,
              text: part,
              link_preview_options: { is_disabled: true },
              ...(root ? { reply_parameters: { message_id: Number(root) } } : {}),
              ...(i === 0 && attachStop ? { reply_markup: telegramStopMarkup(stopMessageId) } : {}),
            })
          : await call("channels/" + chat + "/messages", {
              content: part,
              allowed_mentions: { parse: [], replied_user: false },
              flags: 4,
              ...(root ? { message_reference: { message_id: root } } : {}),
              ...(i === 0 && attachStop
                ? { components: discordStopComponents(stopMessageId) }
                : {}),
            }).catch((error: unknown) => {
              if (channel.startsWith("D")) throw new DiscordDMUnavailable();
              throw error;
            }),
      );
      const stamp = tg ? numeric(response["message_id"]) : snowflake(response["id"]);
      if (!stamp) {
        if (!tg && channel.startsWith("D")) throw new DiscordDMUnavailable();
        throw new Error("Missing outbound message ID");
      }
      // A multipart answer can occupy the worker longer than the normal heartbeat interval.
      if (chunks.length > 1) markActive(s, p);
      posted ??= { channel, stamp, app: tg ? p.bot : getApplication() };
      const route = discordDelivery?.threadRoot ?? root;
      if (route && s.paired(p)) {
        if (tg)
          s.db.run("INSERT OR IGNORE INTO replies VALUES(?,?,?,?)", [p.id, channel, stamp, route]);
        else s.recordDiscordReply(p, channel, stamp, route);
      }
    }
    return posted;
  }
  const edit = messageEditor(call, tg, dmChannel);
  return {
    post,
    edit: (
      channel: string,
      stamp: string,
      text: string,
      authorized: () => boolean,
      formatted = false,
      stopMessageId?: number | null,
    ) =>
      edit(channel, stamp, authorized, (chat, dm) => {
        const content = formatted ? text : formatChat(text, s.network);
        return tg
          ? {
              chat_id: chat,
              text: content,
              link_preview_options: { is_disabled: true },
              ...(!dm ? { reply_markup: telegramStopMarkup(stopMessageId) } : {}),
            }
          : {
              content,
              flags: 4,
              allowed_mentions: { parse: [], replied_user: false },
              ...(!dm ? { components: discordStopComponents(stopMessageId) } : {}),
            };
      }),
    react: async (
      channel: string,
      stamp: string,
      add: string | null,
      remove: string | null,
      authorized: () => boolean,
    ) => {
      if (!channel.startsWith("C") || !authorized()) return;
      const chat = channel.slice(1);
      if (tg) {
        if (!/^[1-9]\d{0,19}$/.test(stamp)) return;
        await call("setMessageReaction", {
          chat_id: chat,
          message_id: Number(stamp),
          reaction: add ? [{ type: "emoji", emoji: add }] : [],
        }).catch(() => undefined);
        return;
      }
      if (!snowflake(chat) || !snowflake(stamp)) return;
      let removed = false;
      if (remove && remove !== add) {
        await call(
          "channels/" +
            chat +
            "/messages/" +
            stamp +
            "/reactions/" +
            encodeURIComponent(remove) +
            "/@me",
          undefined,
          "DELETE",
        ).catch(() => undefined);
        removed = true;
      }
      if (!add || !authorized()) return;
      if (removed) await sleep(275);
      if (!authorized()) return;
      await call(
        "channels/" +
          chat +
          "/messages/" +
          stamp +
          "/reactions/" +
          encodeURIComponent(add) +
          "/@me",
        undefined,
        "PUT",
      ).catch(() => undefined);
    },
    threadReplies: async (
      channel: string,
      _root: string,
      beforeStamp: string,
      owner: string,
      bot: string,
    ): Promise<readonly ThreadContextMessage[]> => {
      const cached = takeContext?.(channel + ":" + beforeStamp) ?? [];
      if (tg || !channel.startsWith("C")) return cached;
      const chatId = channel.slice(1);
      if (
        !snowflake(chatId) ||
        !snowflake(beforeStamp) ||
        !s.db
          .query("SELECT 1 FROM messages WHERE pairing=? AND discord_chat=? AND stamp=?")
          .get(p.id, chatId, beforeStamp)
      )
        return cached;
      const fetched = await within(
        call("channels/" + chatId + "/messages?before=" + beforeStamp + "&limit=50").catch(
          () => null,
        ),
        8000,
      );
      if (!Array.isArray(fetched)) return cached;
      const byStamp = new Map(cached.map((entry) => [entry.ts, entry]));
      const beforeId = BigInt(beforeStamp);
      for (const raw of fetched) {
        const outer = record(raw);
        const item = outer["type"] === 21 ? record(outer["referenced_message"]) : outer;
        const msgId = snowflake(item["id"]);
        const itemAuthor = record(item["author"]);
        const authorId = snowflake(itemAuthor["id"]);
        const content = item["content"];
        if (
          !msgId ||
          BigInt(msgId) >= beforeId ||
          (item["type"] !== 0 && item["type"] !== 19) ||
          !authorId ||
          authorId === bot ||
          itemAuthor["bot"] ||
          itemAuthor["is_bot"] ||
          itemAuthor["system"] ||
          item["webhook_id"] ||
          item["application_id"] ||
          typeof content !== "string"
        )
          continue;
        byStamp.set(msgId, {
          author: authorId === owner ? "owner" : "participant:" + authorId,
          ts: msgId,
          text: content,
        });
      }
      const ordered = [...byStamp.values()].toSorted((a, b) => {
        const diff = BigInt(a.ts) - BigInt(b.ts);
        return diff === 0n ? 0 : diff < 0n ? -1 : 1;
      });
      return sanitizeThreadContext(ordered, new RegExp("<@!?" + escapeRegExp(bot) + ">", "g"));
    },
    sendOwnerDm: async (text: string) => {
      try {
        const id = tg ? p.owner : await dmChannel();
        await post("D" + id, text, () => s.paired(p)?.id === p.id);
      } catch (error) {
        if (!(error instanceof DiscordDMUnavailable || error instanceof BotRequestError))
          throw error;
      }
    },
    direct: async (owner: string, text: string, authorized?: () => boolean) => {
      if (owner !== p.owner || (authorized && !authorized())) return;
      const id = tg ? owner : await dmChannel();
      await post("D" + id, text, () => {
        if (authorized) return authorized();
        const now = s.current();
        return (
          now?.id === p.id &&
          now.owner === owner &&
          now.briefing === p.briefing &&
          now.briefingSpace === p.briefingSpace
        );
      });
    },
  };
}
