import {
  chatDmRequired,
  claimControlStamp,
  executeChatControl,
  ingressControl,
  makeControlQueue,
  type ControlQueue,
  parseChatControl,
  parseActivityControl,
  unboundChannelHint,
} from "./control.ts";
import {
  activityDmOnly,
  activityExpired,
  activityOwnerOnly,
  activityRefusal,
  activityToken,
  activityUnavailable,
  makeActivityControl,
  type ActivityControl,
  type DmState,
} from "./activity-control.ts";
import { record } from "./bot-api.ts";
import { stampPattern } from "./bridge-ingress.ts";
import {
  type Blocker,
  dailyBriefing,
  spaceBriefing,
  expandCommandPrompt,
  briefingText,
} from "@gettomo/core";
import { Effect } from "effect";
import { acceptAction, approvalLoop } from "./approvals.ts";
import { setTimeout as schedule, clearTimeout as cancel } from "node:timers";
import { createHash } from "node:crypto";
import { chatAccess, chatPairing } from "./chat-access.ts";
import { existsSync } from "node:fs";
import {
  drain,
  drainInstant,
  receive,
  enqueue,
  nextChatMessage,
  type LiveStatuses,
} from "./bridge.ts";
import { currentBriefingSpace, type Execute, socket } from "./config.ts";
import { chatInvocation, instantCommand, resolveCommand, argumentsRequired } from "./commands.ts";
import { formatChat } from "./format.ts";
import type { SlashAck, Transport } from "./socket.ts";
import { openStore, pathFor, type Store, type Pairing } from "./state.ts";

const pad = (n: number) => String(n).padStart(2, "0");

// Use local calendar dates so a repeated hour cannot send twice. Claim before
// posting: after a lost acknowledgement we cannot safely repeat the DM.
export async function sendBriefing(
  s: Store,
  p: Pairing,
  client: Pick<Transport, "direct">,
  execute: Execute,
  stopped: () => boolean,
) {
  const { briefing: time, briefingSpace: scope } = p;
  if (!time) return;
  const now = new Date();
  const day = [now.getFullYear(), pad(now.getMonth() + 1), pad(now.getDate())].join("-");
  const due = (pairing: Pairing) => (pairing.lastBriefing ?? "") < day;
  if (!due(p) || pad(now.getHours()) + ":" + pad(now.getMinutes()) < time) return;
  const program =
    scope === undefined
      ? dailyBriefing
      : currentBriefingSpace.pipe(
          Effect.flatMap(({ prefix, host }) =>
            prefix === scope ? spaceBriefing(prefix, host) : Effect.succeed(null),
          ),
        );
  const report = await execute(program).catch(() => null);
  if (!report) return;

  const selected = () => {
    if (stopped() || s.damagedPairing()) return null;
    const current = s.paired(p);
    return current?.briefing === time &&
      current.briefingSpace === scope &&
      current.owner === p.owner &&
      current.team === p.team &&
      current.bot === p.bot &&
      current.botToken === p.botToken &&
      current.appToken === p.appToken
      ? current
      : null;
  };
  const claimed = s.db
    .transaction(() => {
      const current = selected();
      if (!current || !due(current)) return false;
      const claim =
        scope === undefined
          ? s.db.run("UPDATE pairing SET lastBriefing=? WHERE id=?", [day, p.id])
          : s.db.run("UPDATE space_briefings SET lastBriefing=? WHERE pairing=? AND scope=?", [
              day,
              p.id,
              scope,
            ]);
      return claim.changes === 1;
    })
    .immediate();
  if (claimed) await client.direct(p.owner, briefingText(report), () => selected() !== null);
}

function formatSlackControl(p: Pairing, text: string) {
  return formatChat(text, "slack").replaceAll("&lt;@" + p.bot + "&gt;", "<@" + p.bot + ">");
}

export async function within<T>(operation: Promise<T>, milliseconds: number) {
  let clear: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<undefined>((resolve) => {
        const timer = schedule(resolve, milliseconds);
        clear = () => cancel(timer);
      }),
    ]);
  } finally {
    clear?.();
  }
}

const slackOwnerDm = async (
  client: Transport,
  owner: string,
  channel: string,
): Promise<DmState> => {
  if (!channel.startsWith("D")) return "non-match";
  try {
    if (client.ownerDmState) return await client.ownerDmState(owner, channel);
    return (await client.ownerDmChannel?.(owner)) === channel ? "match" : "non-match";
  } catch {
    return "error";
  }
};

async function slashCommand(
  s: Store,
  p: Pairing,
  client: Transport,
  execute: Execute,
  blockers: readonly Blocker[],
  body: Record<string, unknown>,
  ack: SlashAck,
  connected: () => boolean,
  wake: () => void,
  enqueueControl: ControlQueue,
  activity: ActivityControl,
) {
  const {
    team_id: team,
    user_id: user,
    channel_id: channel,
    command,
    text,
    trigger_id: trigger,
  } = body;
  if (
    !connected() ||
    !chatPairing(s, p) ||
    team !== p.team ||
    typeof channel !== "string" ||
    !/^[DCG][A-Z0-9]+$/.test(channel) ||
    typeof command !== "string" ||
    !command.startsWith("/")
  )
    return ack();
  const ephemeral = (message: string) =>
    ack({ response_type: "ephemeral", text: formatChat(message, "slack") });
  const dm = channel.startsWith("D");
  const args = typeof text === "string" ? text : "";
  const request = parseActivityControl(command + " " + args, p.bot);
  if (request) {
    if (user !== p.owner) return ephemeral(activityOwnerOnly);
    if (typeof trigger !== "string" || !trigger) return ephemeral("Please retry this command.");
    const stamp = "native:" + createHash("sha256").update(trigger).digest("hex");
    if (!claimControlStamp(s, p, channel, stamp)) return ack();
    if (body["is_ext_shared_channel"] || body["is_shared"] || body["is_ext_shared"]) return ack();
    const authorized = () => connected() && !!chatPairing(s, p) && p.friend === undefined;
    const operation = enqueueControl(async () => {
      if (!dm) {
        const state = await client.channelAccessState?.(channel).catch(() => "error");
        return state === "private"
          ? activityDmOnly
          : state === "non-private"
            ? null
            : activityUnavailable;
      }
      return (
        activityRefusal(
          p.friend === undefined,
          body["thread_ts"] !== undefined,
          await slackOwnerDm(client, p.owner, channel),
        ) ?? (await activity.open(channel, request, authorized))
      );
    }).catch(() => activityUnavailable);
    const immediate = await within(operation, 1500);
    if (typeof immediate === "string") return ephemeral(immediate);
    await ack();
    const result = await operation;
    if (!result || !connected() || !chatPairing(s, p)) return;
    if (typeof result === "string") {
      await client.ephemeral?.(channel, p.owner, result, authorized);
    } else {
      const posted = await client.postActivity?.(channel, result.card, authorized);
      if (posted) result.commit(posted);
    }
    return;
  }
  if (user !== p.owner) return ack();
  const control =
    p.friend === undefined
      ? parseChatControl(command + " " + args, { dm, addressed: true, network: "slack" })
      : null;
  if (control) {
    if (body["is_ext_shared_channel"]) return ack();
    const authorized = () => connected() && !!chatPairing(s, p);
    if (typeof trigger !== "string" || !trigger)
      return ephemeral("Could not identify this command. Please retry.");
    const stamp = "native:" + createHash("sha256").update(trigger).digest("hex");
    if (!claimControlStamp(s, p, channel, stamp)) return ack();
    let verifiedDm = false;
    const operation = enqueueControl(async () => {
      if (!authorized()) return null;
      if (dm) {
        verifiedDm = (await client.ownerDmChannel?.(p.owner).catch(() => null)) === channel;
        if (!verifiedDm) return chatDmRequired;
      } else if (!(await client.channelPrivate?.(channel).catch(() => false))) return null;
      return executeChatControl(s, p, channel, control, execute, client, authorized);
    }).catch(() => "Could not run this command. Check the bot's connection and permissions.");
    const result = await within(operation, 1500);
    if (result !== undefined)
      return result && authorized()
        ? ack({ response_type: "ephemeral", text: formatSlackControl(p, result) })
        : ack();
    await ack();
    const message = await operation;
    if (!message || !authorized()) return;
    if (verifiedDm)
      await client.post(
        channel,
        formatSlackControl(p, message),
        authorized,
        undefined,
        undefined,
        true,
      );
    else
      await client.ephemeral?.(
        channel,
        p.owner,
        formatSlackControl(p, message),
        authorized,
        undefined,
        true,
      );
    return;
  }
  if (dm && s.damagedDM(p)) return ephemeral("Repair the damaged DM setting locally.");
  const access = chatAccess(s, p, channel);
  const share = access?.share === true;
  const authorized = () => {
    if (!connected() || !access) return false;
    const current = chatAccess(s, p, channel, access.revision);
    return !!current && (!share || current.share);
  };
  if (!dm && !access && s.binding(channel))
    return ephemeral("Repair this channel's unreadable binding locally.");
  const invocation = chatInvocation(command === "/tomo" ? command + " " + args : command, true);
  if (!invocation) return ephemeral("Unknown command. Try /tomo help.");
  const resolved = await resolveCommand(execute, invocation);
  if (!connected() || !chatPairing(s, p)) return ack();
  if ("text" in resolved) return ephemeral(resolved.text);
  if (resolved.command.kind === "builtin") {
    const detail = dm || authorized();
    const privacy = share && !dm ? client.channelPrivate?.(channel).catch(() => false) : undefined;
    const verified = privacy ? within(privacy, 1500) : undefined;
    const content = await instantCommand(execute, resolved.command, "slack", detail, blockers);
    if (!connected() || !chatPairing(s, p)) return ack();
    if (!dm && detail && !authorized())
      return ephemeral("This channel binding changed. Please retry.");
    if (!verified) return ephemeral(content);
    const channelPrivate = await verified;
    if (channelPrivate === false)
      return ephemeral("This channel is no longer private to the workspace.");
    if (!authorized()) return ephemeral("This channel binding changed. Please retry.");
    if (channelPrivate)
      return ack({ response_type: "in_channel", text: formatChat(content, "slack") });
    // The privacy check can finish after Slack's acknowledgement deadline.
    await ack();
    if ((await privacy) && authorized()) await client.post(channel, content, authorized);
    return;
  }
  if (!access || !authorized())
    return ephemeral("Bind this channel first or run this command in a DM.");
  if (
    dm &&
    (await within(
      client.ownerDmChannel?.(p.owner).catch(() => null) ?? Promise.resolve(null),
      1500,
    )) !== channel
  )
    return ephemeral(chatDmRequired);
  if (!authorized()) return ack();
  const promptArgs = command === "/tomo" ? resolved.args : args;
  if (!expandCommandPrompt(resolved.command.prompt, promptArgs).trim())
    return ephemeral(argumentsRequired(resolved.command.name));
  if (typeof trigger !== "string" || !trigger)
    return ephemeral("Could not identify this command. Please retry.");
  const stamp = "native:" + createHash("sha256").update(trigger).digest("hex");
  const queued = enqueue(s, p, channel, stamp, stamp, "", true, undefined, {
    name: resolved.command.name,
    args: promptArgs,
    revision: access.revision,
  });
  await ack();
  if (queued) wake();
}

export function startSlack(
  home: string,
  execute: Execute,
  blockers: () => readonly Blocker[] | null,
  cachedBlockers?: () => readonly Blocker[],
) {
  const viewBlockers = cachedBlockers ?? (() => blockers() ?? []);
  const enqueueControl = makeControlQueue();
  const statuses: LiveStatuses = new Map();
  const activity = makeActivityControl(execute);
  const approvals = approvalLoop(() => (stopped ? [] : blockers()));
  let store: Store | undefined;
  let client: Transport | undefined;
  let pairing: string | undefined;
  let stopped = false;
  let retry = 0;
  let current: Promise<void> | undefined;
  let instant: Promise<void> | undefined;
  const disconnect = async () => {
    const old = client;
    client = undefined;
    pairing = undefined;
    statuses.clear();
    activity.clear();
    await old?.disconnect().catch(() => undefined);
  };
  async function tick() {
    if (!store && (Date.now() < retry || !existsSync(pathFor(home)))) return;
    const s = (store ??= openStore(home));
    const p = s.current();
    if (pairing !== p?.id) await disconnect();
    if (!p || stopped || Date.now() < retry) return;
    try {
      if (!client) {
        const transport = await socket({ botToken: p.botToken, appToken: p.appToken });
        if (stopped) return;
        client = transport;
        pairing = p.id;
        const identity = await transport.identity();
        if (identity.team !== p.team || identity.bot !== p.bot)
          throw new Error("Unexpected Slack identity");
        if (stopped || s.current()?.id !== p.id) return;
        const onEnqueue = () => wake({ store: s, pairing: p, client: transport });
        const connected = () => !stopped && client === transport;
        const authorized = () => connected() && !!chatPairing(s, p);
        const activityAuthorized = () => authorized() && p.friend === undefined;
        await transport.listen(
          (body) => {
            if (!connected()) return;
            if (
              receive(
                s,
                p,
                body,
                (channel, stamp, prompt, addressed, controlAddressed, thread, shared) => {
                  const request = parseActivityControl(prompt, p.bot);
                  if (request) {
                    if (claimControlStamp(s, p, channel, stamp))
                      void enqueueControl(async () => {
                        if (!authorized() || shared) return;
                        if (!channel.startsWith("D")) {
                          if ((await transport.channelAccessState?.(channel)) === "private")
                            await transport.ephemeral?.(
                              channel,
                              p.owner,
                              activityDmOnly,
                              activityAuthorized,
                            );
                          return;
                        }
                        const refusal = activityRefusal(
                          p.friend === undefined,
                          !!thread,
                          await slackOwnerDm(transport, p.owner, channel),
                        );
                        const result =
                          refusal ?? (await activity.open(channel, request, activityAuthorized));
                        if (typeof result === "string")
                          await transport.ephemeral?.(channel, p.owner, result, authorized);
                        else if (result) {
                          const posted = await transport.postActivity?.(
                            channel,
                            result.card,
                            activityAuthorized,
                          );
                          if (posted) result.commit(posted);
                        }
                      }).catch(() => undefined);
                    return true;
                  }
                  const pendingControl = ingressControl(
                    s,
                    p,
                    channel,
                    stamp,
                    prompt,
                    addressed,
                    (control) =>
                      enqueueControl(async () => {
                        if (!authorized()) return;
                        const dm = channel.startsWith("D");
                        if (dm) {
                          const verified = await transport
                            .ownerDmChannel?.(p.owner)
                            .catch(() => null);
                          if (verified !== channel) {
                            await transport.ephemeral?.(
                              channel,
                              p.owner,
                              chatDmRequired,
                              authorized,
                            );
                            return;
                          }
                        } else if (!(await transport.channelPrivate?.(channel))) return;
                        if (!authorized()) return;
                        const message = control
                          ? await executeChatControl(
                              s,
                              p,
                              channel,
                              control,
                              execute,
                              transport,
                              authorized,
                            )
                          : await unboundChannelHint(s, p, channel, execute);
                        if (dm)
                          await transport.post(
                            channel,
                            formatSlackControl(p, message),
                            authorized,
                            undefined,
                            undefined,
                            true,
                          );
                        else
                          await transport.ephemeral?.(
                            channel,
                            p.owner,
                            formatSlackControl(p, message),
                            authorized,
                            undefined,
                            true,
                          );
                      }),
                    controlAddressed,
                  );
                  if (pendingControl) void pendingControl().catch(() => undefined);
                  return !!pendingControl;
                },
              )
            )
              onEnqueue();
          },
          (body) => {
            const actions = body["actions"];
            const action = Array.isArray(actions) && actions.length === 1 ? record(actions[0]) : {};
            const token = action["value"];
            if (typeof token === "string" && activityToken.test(token)) {
              const channel = record(body["channel"])["id"];
              const user = record(body["user"])["id"];
              const container = record(body["container"]);
              const message = record(body["message"]);
              const stamp = container["message_ts"];
              if (
                body["type"] !== "block_actions" ||
                record(body["team"])["id"] !== p.team ||
                typeof channel !== "string" ||
                !channel.startsWith("D") ||
                container["channel_id"] !== channel ||
                action["type"] !== "button" ||
                !authorized()
              )
                return;
              if (user !== p.owner) {
                if (typeof user === "string")
                  void transport
                    .ephemeral?.(channel, user, activityOwnerOnly, authorized)
                    ?.catch(() => undefined);
                return;
              }
              if (
                typeof stamp !== "string" ||
                !stampPattern.test(stamp) ||
                message["ts"] !== stamp ||
                message["user"] !== p.bot
              ) {
                void transport
                  .ephemeral?.(channel, p.owner, activityExpired, activityAuthorized)
                  ?.catch(() => undefined);
                return;
              }
              void enqueueControl(async () => {
                const refusal = activityRefusal(
                  p.friend === undefined,
                  message["thread_ts"] !== undefined,
                  await slackOwnerDm(transport, p.owner, channel),
                );
                const result =
                  refusal ?? (await activity.click(channel, stamp, token, activityAuthorized));
                if (typeof result === "string")
                  await transport.ephemeral?.(channel, p.owner, result, activityAuthorized);
                else if (
                  result &&
                  (await transport.editActivity?.(channel, stamp, result.card, activityAuthorized))
                )
                  result.commit(stamp);
              }).catch(() => undefined);
              return;
            }
            if (!stopped && client === transport && acceptAction(s, p, body)) onEnqueue();
          },
          (body, ack) => {
            // The handler ACKs as soon as a prompt has been authorized.
            let acknowledged = false;
            const once: SlashAck = async (response) => {
              if (acknowledged) return;
              acknowledged = true;
              await ack(response);
            };
            void slashCommand(
              s,
              p,
              transport,
              execute,
              viewBlockers(),
              body,
              once,
              () => !stopped && client === transport,
              onEnqueue,
              enqueueControl,
              activity,
            ).catch(() => undefined);
            return Promise.resolve();
          },
        );
        s.db.run("UPDATE pairing SET problem=NULL WHERE id=?", [p.id]);
      }
      if (stopped || s.current()?.id !== p.id) return;
      if (Date.now() - p.heartbeat > 5000)
        s.db.run("UPDATE pairing SET heartbeat=? WHERE id=?", [Date.now(), p.id]);
      await approvals(s, p, client, execute);
      if (stopped || s.current()?.id !== p.id) return;
      await drain(s, p, client, execute, undefined, statuses, viewBlockers());
      if (nextChatMessage(s, p)) pending = true;
      if (!stopped) await sendBriefing(s, p, client, execute, () => stopped);
    } catch {
      retry = Date.now() + 10000;
      s.db.run("UPDATE pairing SET heartbeat=0,problem=? WHERE id=?", [
        "Slack connection or delivery failed. Check tokens and channel membership.",
        p.id,
      ]);
      await disconnect();
    }
  }
  let pending = false;
  function wake(enqueued?: { store: Store; pairing: Pairing; client: Transport }) {
    if (stopped) return;
    if (current) {
      pending = true;
      if (enqueued && !instant) {
        const { store: saved, pairing: owner, client: transport } = enqueued;
        instant = drainInstant(
          saved,
          owner,
          transport,
          execute,
          viewBlockers(),
          () => !stopped && client === transport,
        )
          .catch(() => undefined)
          .finally(() => {
            instant = undefined;
          });
      }
      return;
    }
    current = tick()
      .catch(async () => {
        retry = Date.now() + 10000;
        await disconnect();
        await instant;
        store?.close();
        store = undefined;
      })
      .finally(async () => {
        await instant;
        current = undefined;
        const rerun = pending;
        pending = false;
        if (rerun) wake();
      });
  }
  const timer = setInterval(() => {
    if (!current) wake();
  }, 400);
  return async () => {
    stopped = true;
    clearInterval(timer);
    if (pairing) store?.db.run("UPDATE pairing SET heartbeat=0 WHERE id=?", [pairing]);
    await disconnect();
    await current;
    store?.close();
  };
}
