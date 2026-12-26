import { expect, test, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { existsSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import {
  cliScenarios,
  slackOnlyRefusals,
  telegramShareRefusal,
  trackScenario,
} from "../../packages/channels/test/channel-test-plan.ts";

const repo = join(import.meta.dir, "../..");
const bin = join(repo, "apps/cli/dist/gettomo.js");
beforeAll(async () => {
  const build = Bun.spawn(["bun", "run", "build"], { cwd: join(repo, "apps/cli") });
  expect(await build.exited).toBe(0);
});
type Data = Record<string, any>;
const plan = (label: string) =>
  "PRIVATE-LEAD-PLAN\n```friends-assignments\n" +
  JSON.stringify({
    assignments: [
      { member: "max", instructions: "first step " + label },
      { member: "qa", instructions: "check prerequisite " + label, dependsOn: ["max"] },
    ],
  }) +
  "\n```";
for (const network of ["telegram", "discord"] as const) {
  const exercise = (activityOnly: boolean) => async () => {
    const coverage = trackScenario(cliScenarios[network]);
    const tg = network === "telegram";
    const dir = mkdtempSync(join(tmpdir(), "friends-bot-"));
    const scenario = join(dir, "scenario.json");
    const longAnswer = "Agent result @everyone " + "work ".repeat(800) + "🚀 end";
    await Bun.write(
      scenario,
      JSON.stringify({
        replies: [
          { match: "long response test", text: longAnswer },
          { match: "", text: "Private answer @everyone" },
        ],
      }),
    );
    const env = {
      PATH: process.env["PATH"],
      HOME: dir,
      GETTOMO_HOME: join(dir, "home"),
      GETTOMO_RUNTIME: "scripted",
      GETTOMO_SCRIPTED_SCENARIO: scenario,
      TELEGRAM_BOT_TOKEN: "123456:fake-test-token",
      DISCORD_BOT_TOKEN: "fake.discord.token",
    };
    const friendToken = "fake.friend.discord.token";
    const botIds = new Map([
      [env.DISCORD_BOT_TOKEN, "123456"],
      [friendToken, "654321"],
    ]);
    const posts: Data[] = [];
    const edits: Data[] = [];
    const reactions: Data[] = [];
    const callbackAnswers: Data[] = [];
    const threadMessages = new Map<string, Data[]>();
    let rejectReactions = false;
    let failCallbackAnswer = false;
    let rateLimitNextTerminalEdit = false;
    let activityEditError: { status: number; description: string; applied?: boolean } | undefined;
    const commands: Data[][] = [];
    const interactions = new Map<string, Data>();
    const interactionCallbacks: string[] = [];
    const interactionResults: Data[] = [];
    const completeDM = (post: Data, id: number) =>
      post["channel"] === "777" && post["text"].includes("task #" + id + ", reply to continue");
    const sockets = new Map<string, (x: string) => void>();
    const threads = new Map<string, Data>();
    const channelFailures = new Map<string, number>();
    let slowChannel: string | undefined;
    const channelLookups: string[] = [];

    let beforeThread: ((id: string, create: () => Data) => Promise<Response>) | undefined;
    let beforeAck: ((content: string) => Promise<void>) | undefined;
    let dmLookupStatus = 200;
    const updates: Data[] = [];
    let seq = 1;
    let send: ((x: string) => void) | undefined;
    let connected = false;
    let offset = 0;
    let webhook = true;
    let resumed = false;
    let resumeCheckpoint: number | undefined;
    let replaySequence: number | undefined;
    let replayReply: number;
    const server = Bun.serve<{ bot?: string }>({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req, listener) {
        if (listener.upgrade(req, { data: {} })) return;
        const url = new URL(req.url);
        const method = url.pathname.split("/").at(-1);
        const bot = botIds.get(req.headers.get("Authorization")?.slice(4) ?? "");
        if (!tg && !bot) return new Response(null, { status: 401 });
        if (tg && !url.pathname.includes(env.TELEGRAM_BOT_TOKEN))
          return new Response(null, { status: 401 });
        const rawBody = req.method === "GET" ? "" : await req.text();
        const body = rawBody ? (JSON.parse(rawBody) as Data) : {};
        const json = (result: unknown) => Response.json(tg ? { ok: true, result } : result);
        if (
          !tg &&
          (req.method === "PUT" || req.method === "DELETE") &&
          url.pathname.includes("/reactions/") &&
          method === "@me"
        ) {
          expect(req.headers.get("content-type")).toBeNull();
          const segments = url.pathname.split("/");
          reactions.push({
            op: req.method === "PUT" ? "add" : "remove",
            bot,
            channel: segments.at(-6),
            messageId: segments.at(-4),
            emoji: decodeURIComponent(segments.at(-2) ?? ""),
            at: Date.now(),
          });
          return new Response(null, { status: rejectReactions ? 403 : 204 });
        }
        if (tg && method === "setMessageReaction") {
          reactions.push({
            op: "set",
            channel: String(body["chat_id"]),
            messageId: String(body["message_id"]),
            reaction: body["reaction"],
          });
          return rejectReactions
            ? Response.json(
                { ok: false, description: "Bad Request: REACTION_INVALID" },
                { status: 400 },
              )
            : json(true);
        }
        if (tg && method === "answerCallbackQuery") {
          callbackAnswers.push(body);
          return failCallbackAnswer
            ? Response.json(
                { ok: false, description: "Bad Request: query is too old" },
                { status: 400 },
              )
            : json(true);
        }
        if (
          !tg &&
          req.method === "GET" &&
          method === "messages" &&
          url.pathname.includes("/channels/")
        ) {
          const chId = url.pathname.split("/").at(-2)!;
          const failure = channelFailures.get("messages:" + chId);
          if (failure !== undefined) return new Response(null, { status: failure });
          return json(threadMessages.get(chId) ?? []);
        }
        if (method === "getMe") return json({ id: 123456, username: "FriendsBot", is_bot: true });
        if (method === "getWebhookInfo")
          return json({ url: webhook ? "https://example.invalid/in-use" : "" });
        if (method === "channels" && body["recipient_id"] === "777")
          return dmLookupStatus === 200
            ? json({ id: "777" })
            : new Response(null, { status: dmLookupStatus });
        if (method === "@me") return json({ id: bot, bot: true });
        if (!tg && method === "threads") {
          const id = url.pathname.split("/").at(-2)!;
          const create = () => {
            expect(threads.has(id)).toBe(false);
            const thread = {
              id,
              parent_id: url.pathname.split("/").at(-4),
              guild_id: "555",
              owner_id: bot,
              type: 11,
              thread_metadata: { archived: false, locked: false },
            };
            threads.set(id, thread);
            return thread;
          };
          return beforeThread ? beforeThread(id, create) : json(create());
        }
        if (!tg && method && threads.has(method)) return json(threads.get(method));
        if (!tg && req.method === "GET" && url.pathname.endsWith("/users/@me/guilds"))
          return json([
            { id: "555", name: "First server" },
            { id: "556", name: "Second server" },
          ]);
        if (!tg && req.method === "GET" && url.pathname.endsWith("/guilds/555/channels"))
          return json([{ id: "333", type: 0, name: "eng" }]);
        if (!tg && req.method === "GET" && url.pathname.endsWith("/guilds/556/channels"))
          return json([{ id: "444", type: 0, name: "eng" }]);
        if (!tg && req.method === "GET" && url.pathname.endsWith("/channels/" + method)) {
          channelLookups.push(method!);
          if (method === slowChannel) await Bun.sleep(2100);
          const failure = channelFailures.get(method!);
          if (failure !== undefined) return new Response(null, { status: failure });
          if (method === "777") return json({ id: method, type: 1 });
          if (method === "888") return json({ id: method, type: 11, guild_id: "555" });
          if (method === "889") return json({ id: method, type: 0, guild_id: "556" });
          if (["222", "333", "444", "445", "446", "447"].includes(method ?? ""))
            return json({ id: method, type: 0, guild_id: "555" });
        }

        if (method === "getUpdates") {
          offset = body["offset"] ?? 0;
          connected = true;
          await Bun.sleep(50);
          return json(updates.filter((u) => u["update_id"] >= offset));
        }
        if (method === "setMyCommands" || (method === "commands" && req.method === "PUT")) {
          commands.push(tg ? body["commands"] : (body as unknown as Data[]));
          return json(tg ? true : body);
        }
        if (method === "callback") {
          const id = url.pathname.split("/").at(-3)!;
          interactionCallbacks.push(id);
          interactions.set(id, body);
          return new Response(null, { status: 204 });
        }
        if (method === "@original" && req.method === "PATCH") {
          interactionResults.push(body);
          return json({ id: "1" });
        }
        if (
          method === "editMessageText" ||
          (req.method === "PATCH" && url.pathname.includes("/messages/"))
        ) {
          const fault = method === "editMessageText" ? activityEditError : undefined;
          if (fault) activityEditError = undefined;
          if (fault && !fault.applied)
            return Response.json(
              { ok: false, description: fault.description },
              { status: fault.status },
            );
          const isTerminalClear = tg
            ? Array.isArray(body["reply_markup"]?.["inline_keyboard"]) &&
              body["reply_markup"]["inline_keyboard"].length === 0
            : Array.isArray(body["components"]) && body["components"].length === 0;
          if (rateLimitNextTerminalEdit && isTerminalClear) {
            rateLimitNextTerminalEdit = false;
            return new Response(null, { status: 429 });
          }
          const id = Number(tg ? body["message_id"] : method);
          const channel = String(tg ? body["chat_id"] : url.pathname.split("/").at(-3));
          const post = posts.find((p) => p["id"] === id && p["channel"] === channel);
          if (!post) return new Response(null, { status: 404 });
          post["text"] = body["content"] ?? body["text"];
          if (body["components"] !== undefined) post["components"] = body["components"];
          if (body["reply_markup"] !== undefined) post["reply_markup"] = body["reply_markup"];
          edits.push({
            id,
            channel,
            text: post["text"],
            components: body["components"],
            reply_markup: body["reply_markup"],
          });
          if (fault)
            return Response.json(
              { ok: false, description: fault.description },
              { status: fault.status },
            );
          if (beforeAck) await beforeAck(post["text"]);
          return json(tg ? { message_id: id } : { id: String(id) });
        }
        if (method === "sendMessage" || method === "messages") {
          const id = 500 + posts.length;
          const text = body["text"] ?? body["content"];
          posts.push({
            id,
            bot,
            channel: String(body["chat_id"] ?? url.pathname.split("/").at(-2)),
            text,
            mentions: body["allowed_mentions"],
            components: body["components"],
            reply_markup: body["reply_markup"],
          });
          if (beforeAck) await beforeAck(text);
          return json(tg ? { message_id: id } : { id: String(id) });
        }
        return new Response(null, { status: 404 });
      },
      websocket: {
        open(ws) {
          ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 1000 } }));
        },
        message(ws, frame) {
          const pkt = JSON.parse(String(frame));
          if (pkt.op === 1) ws.send(JSON.stringify({ op: 11 }));
          if (pkt.op === 6) {
            send = (x) => ws.send(x);
            ws.data.bot = "123456";
            sockets.set("123456", send);
            const first = resumeCheckpoint === undefined;
            if (first) {
              expect(pkt.d.seq).toBe(seq - 1);
              resumeCheckpoint = pkt.d.seq;
              replaySequence = seq;
              seq += 2;
            } else {
              expect(pkt.d.seq).toBe(resumeCheckpoint);
            }
            expect(pkt.d.session_id).toBe("a");
            ws.send(
              JSON.stringify({
                op: 0,
                s: replaySequence,
                t: "MESSAGE_CREATE",
                d: {
                  id: "1002",
                  channel_id: "777",
                  type: 19,
                  author: { id: "777" },
                  content: "missed Gateway follow-up",
                  message_reference: { channel_id: "777", message_id: String(replayReply) },
                },
              }),
            );
            ws.send(
              JSON.stringify({
                op: 0,
                s: replaySequence! + 1,
                t: "INTERACTION_CREATE",
                d: {
                  type: 2,
                  id: "3001",
                  token: "resume-token",
                  channel_id: "777",
                  user: { id: "777" },
                  data: { name: "team" },
                },
              }),
            );
            if (first) ws.send(JSON.stringify({ op: 7, d: null }));
            else {
              ws.send(JSON.stringify({ op: 0, s: seq++, t: "RESUMED", d: {} }));
              resumed = true;
            }
          }
          if (pkt.op === 2) {
            const bot = botIds.get(pkt.d.token);
            if (!bot) return ws.close(4004);
            ws.data.bot = bot;
            sockets.set(bot, (x) => ws.send(x));
            ws.send(
              JSON.stringify({
                op: 0,
                s: seq++,
                t: "READY",
                d: { session_id: "a", user: { id: bot } },
              }),
            );
            if (bot === "123456") {
              send = (x) => ws.send(x);
              connected = true;
            }
          }
        },
        close(ws) {
          if (ws.data.bot) sockets.delete(ws.data.bot);
          if (ws.data.bot === "123456") send = undefined;
        },
      },
    });
    const local = join(dir, "cli.js");
    const bundle = await Bun.file(bin).text();
    await Bun.write(
      local,
      bundle
        .replaceAll("https://api.telegram.org", server.url.origin)
        .replaceAll("https://discord.com/api/v10", server.url.origin)
        .replaceAll("wss://gateway.discord.gg", "ws://127.0.0.1:" + server.port),
    );
    const spawn = (args: string[], token = env.DISCORD_BOT_TOKEN) =>
      Bun.spawn([process.execPath, local, ...args], {
        cwd: dir,
        env: { ...env, DISCORD_BOT_TOKEN: token },
        stdout: "pipe",
        stderr: "pipe",
      });
    const runWith = async (token: string, ...args: string[]) => {
      const p = spawn([...args, "--json"], token);
      const out = await new Response(p.stdout).text(),
        err = await new Response(p.stderr).text();
      expect(out + err).not.toContain("fake-test-token");
      expect(out + err).not.toContain("fake.discord.token");
      expect(out + err).not.toContain(friendToken);
      const code = await p.exited;
      coverage.command(args, code);
      expect(code, err + out).toBe(0);
      return JSON.parse(out);
    };
    const run = (...args: string[]) => runWith(env.DISCORD_BOT_TOKEN, ...args);
    const refuse = async (step: typeof telegramShareRefusal) => {
      const args = [network, ...step.args];
      const code = await spawn(args).exited;
      coverage.command(args, code, "refusal");
      expect(code).toBe(step.error);
    };
    const until = async (fn: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 200; i++) {
        if (await fn()) return;
        await Bun.sleep(60);
      }
      throw new Error(
        "Timed out " +
          JSON.stringify({
            network,
            connected,
            offset,
            posts: posts.slice(-12).map((post) => ({ ...post, text: post["text"].slice(0, 200) })),
            status: await run(network, "status"),
          }),
      );
    };
    let worker: ReturnType<typeof spawn> | undefined;
    const start = async (bot?: string) => {
      connected = false;
      worker = spawn(["daemon", "run", "--interval", "1"]);
      await until(() => (bot ? sockets.has(bot) : connected));
    };
    const stop = async () => {
      if (worker) {
        worker.kill();
        await worker.exited;
        worker = undefined;
      }
    };
    const crash = async () => {
      if (!worker) throw new Error("Daemon is not running");
      worker.kill("SIGKILL");
      await worker.exited;
      worker = undefined;
    };
    const emit = (
      id: number,
      text: string,
      reply?: number,
      owner = 777,
      group = false,
      groupId = "222",
    ) => {
      const n = seq++;
      if (tg)
        updates.push({
          update_id: n,
          message: {
            message_id: id,
            from: { id: owner, is_bot: false },
            chat: { id: group ? -222 : 777, type: group ? "supergroup" : "private" },
            date: Math.floor(Date.now() / 1000),
            text,
            ...(reply ? { reply_to_message: { message_id: reply } } : {}),
          },
        });
      else
        send!(
          JSON.stringify({
            op: 0,
            s: n,
            t: "MESSAGE_CREATE",
            d: {
              id: String(id),
              channel_id: group ? groupId : "777",
              author: { id: String(owner) },
              type: reply ? 19 : 0,
              content: text,
              mentions: Array.from(text.matchAll(/<@!?([0-9]+)>/g), (m) => ({ id: m[1] })),
              ...(group ? { guild_id: "555" } : {}),
              ...(reply
                ? {
                    message_reference: {
                      message_id: String(reply),
                      channel_id: group ? groupId : "777",
                    },
                  }
                : {}),
            },
          }),
        );
    };
    try {
      await run("init");
      await run("create", "max", "--preset", "engineer", "--model", "codex/gpt-6.2-sol");
      const { task } = await run("ask", "max", "private login redirect");
      if (tg) {
        const refused = spawn(["telegram", "connect", "--owner", "777"]);
        expect(await refused.exited).not.toBe(0);
        expect((await run(network, "status")).configured).toBe(false);
        webhook = false;
      }
      await run(network, "connect", "--owner", "777", "--dm", "max");
      expect(await run(network, "status")).toHaveProperty("notify", null);
      if (activityOnly) {
        const secretSession = {
          id: "secret-unlinked",
          title: "PRIVATE-SESSION-MARKER",
          cwd: "/private/activity-secret",
        };
        writeFileSync(scenario, JSON.stringify({ sessions: [secretSession] }));
        await start();
        const card = () =>
          posts.findLast(
            (post) =>
              post["channel"] === "777" &&
              post["text"].includes("Watchlist") &&
              (tg ? post["reply_markup"] : post["components"]),
          );
        const buttons = (post: Data) =>
          tg
            ? post["reply_markup"]["inline_keyboard"].flat()
            : post["components"].flatMap((row: Data) => row["components"]);
        const token = (post: Data, label: string): string => {
          const button = buttons(post).find((b: Data) => (b["label"] ?? b["text"]) === label);
          expect(button, label).toBeDefined();
          return button["custom_id"] ?? button["callback_data"];
        };
        const clickActivity = async (
          post: Data,
          customId: string,
          owner = 777,
          inaccessible = false,
        ) => {
          const id = String(7000 + seq);
          const n = seq++;
          if (tg)
            updates.push({
              update_id: n,
              callback_query: {
                id,
                data: customId,
                from: { id: owner, is_bot: false },
                message: {
                  message_id: post["id"],
                  date: inaccessible ? 0 : Math.floor(Date.now() / 1000),
                  chat: { type: "private", id: 777 },
                  ...(inaccessible ? {} : { from: { id: 123456, is_bot: true } }),
                },
              },
            });
          else
            send!(
              JSON.stringify({
                op: 0,
                s: n,
                t: "INTERACTION_CREATE",
                d: {
                  type: 3,
                  context: 1,
                  id,
                  token: "activity-" + id,
                  channel_id: "777",
                  user: { id: String(owner) },
                  data: { component_type: 2, custom_id: customId },
                  message: { id: String(post["id"]), author: { id: "123456", bot: true } },
                },
              }),
            );
          await until(() =>
            tg
              ? callbackAnswers.some((entry) => entry["callback_query_id"] === id)
              : interactions.has(id),
          ).catch(() => undefined);
          const answer = tg
            ? callbackAnswers.find((entry) => entry["callback_query_id"] === id)
            : interactions.get(id);
          expect(answer, "Callback must be acknowledged").toBeDefined();
          if (tg) return answer;
          const response = interactions.get(id)!;
          if (response["type"] === 7) {
            post["text"] = response["data"]["content"];
            post["components"] = response["data"]["components"];
          }
          return response;
        };
        const native = (id: string, context: number, sender = send, action = "activity") =>
          sender!(
            JSON.stringify({
              op: 0,
              s: seq++,
              t: "INTERACTION_CREATE",
              d: {
                type: 2,
                id,
                token: "activity-" + id,
                context,
                channel_id: "777",
                user: { id: "777" },
                data: { name: "tomo", options: [{ name: "args", value: action }] },
              },
            }),
          );
        if (!tg) {
          await runWith(friendToken, "discord", "connect", "--friend", "max");
          await until(() => sockets.has("654321"));
          native("6005", 1, sockets.get("654321"));
          await until(() => interactions.has("6005"));
          expect(interactions.get("6005")?.["data"]["content"]).toContain("primary GetTomo bot");
          for (const [i, context] of [0, 2].entries()) {
            const id = String(6000 + i);
            native(id, context);
            await until(() => interactions.has(id));
            expect(interactions.get(id)?.["data"]["content"]).toContain("direct message");
          }
        }
        writeFileSync(
          scenario,
          JSON.stringify({
            sessions: [
              { ...secretSession, permission: true },
              { id: task.agentId, permission: true, cwd: "/private/payments" },
            ],
          }),
        );
        if (tg) emit(6009, "/tomo@FriendsBot inbox");
        else native("6009", 1, send, "inbox");
        const findInbox = () => posts.find((p) => p["text"].includes("Needs you"));
        await until(() => !!findInbox());
        const inbox = findInbox()!;
        expect(inbox["channel"]).toBe("777");
        expect(inbox["text"]).toContain("payments");
        expect(inbox["text"]).toContain("#" + task.id);
        expect(inbox["text"].toLowerCase()).toContain("permission");
        expect(inbox["text"]).not.toMatch(/private|activity-secret|PRIVATE-SESSION-MARKER/);
        const detail = token(inbox, "View details #" + task.id);
        await clickActivity(inbox, detail, 999);
        expect(inbox["text"]).not.toContain("private login redirect");
        if (tg) {
          activityEditError = { status: 429, description: "Retry later" };
          await clickActivity(inbox, detail);
          expect(inbox["text"]).not.toContain("private login redirect");
        }
        await clickActivity(inbox, detail);
        await until(() => inbox["text"].includes("private login redirect"));
        expect(
          buttons(inbox).some((b: Data) => (b["label"] ?? b["text"]) === "Collect reply"),
        ).toBe(false);
        await clickActivity(inbox, token(inbox, "Back to inbox"));
        await until(() => inbox["text"].includes("Needs you"));
        writeFileSync(scenario, JSON.stringify({ sessions: [secretSession] }));
        const inboxText = inbox["text"];
        await clickActivity(inbox, token(inbox, "Refresh"), 999);
        expect(inbox["text"]).toBe(inboxText);
        await clickActivity(inbox, token(inbox, "Refresh"));
        await until(() => inbox["text"].includes("Nothing needs your attention."));
        expect(inbox["text"]).not.toContain("#" + task.id);
        const pending = (await run("ask", "max", "read queued reply", "--no-wait")).task;
        const pendingId = String(pending.id);
        await clickActivity(inbox, token(inbox, "Refresh"));
        await until(() => inbox["text"].includes("#" + pendingId));
        await clickActivity(inbox, token(inbox, "View details #" + pendingId));
        await until(() => inbox["text"].includes("read queued reply"));
        const staleCollect = token(inbox, "Collect reply");
        writeFileSync(
          scenario,
          JSON.stringify({ sessions: [{ id: pending.agentId, permission: true }] }),
        );
        await clickActivity(inbox, staleCollect);
        await until(() => inbox["text"].includes("could not be verified"));
        expect((await run("task", pendingId)).task.status).toBe("running");
        writeFileSync(scenario, JSON.stringify({ sessions: [secretSession] }));
        await clickActivity(inbox, token(inbox, "Back to inbox"));
        await until(() => inbox["text"].includes("Needs you"));
        await clickActivity(inbox, token(inbox, "View details #" + pendingId));
        await until(() => inbox["text"].includes("read queued reply"));
        const collect = token(inbox, "Collect reply");
        await clickActivity(inbox, collect, 999);
        expect((await run("task", pendingId)).task.status).toBe("running");
        await clickActivity(inbox, collect);
        await until(() => inbox["text"].includes("Teammate report"));
        expect((await run("task", pendingId)).task.status).toBe("completed");
        const saved = inbox["text"];
        await clickActivity(inbox, collect);
        expect(inbox["text"]).toBe(saved);
        expect((await run("activity")).followedCount).toBe(0);
        emit(6010, "/tomo activity extra", undefined, 777, true);
        await until(() => posts.some((post) => post["text"].includes("direct message")));
        emit(6011, "/tomo activity", 5000);
        await until(() => posts.some((post) => post["text"].includes("new message")));
        if (tg) emit(6012, "/tomo@FriendsBot activity");
        else native("6012", 1);
        await until(() => !!card());
        const first = card()!;
        const find = token(first, "Find sessions");
        expect(find).toMatch(/^fa:[a-f0-9]{24}$/);
        await clickActivity(first, find);
        await until(() => first["text"].includes("Find sessions"));
        expect(first["text"]).toContain("#" + task.id);
        expect(first["text"]).not.toContain("PRIVATE-SESSION-MARKER");
        const follow = token(first, "Follow #" + task.id);
        await clickActivity(first, follow, 999);
        expect((await run("activity")).followedCount).toBe(0);
        await clickActivity(first, follow);
        await until(async () => (await run("activity")).followedCount === 1);
        if (tg) {
          const refresh = token(first, "Refresh");
          activityEditError = {
            status: 400,
            description: "Bad Request: message is not modified",
            applied: true,
          };
          expect((await clickActivity(first, refresh))?.["text"]).toBeUndefined();
          const current = token(first, "Refresh");
          expect(current).not.toBe(refresh);
          for (const status of [400, 429]) {
            const before = edits.length;
            activityEditError = { status, description: "Bad Request: MESSAGE_ID_INVALID /private" };
            const answer = await clickActivity(first, current);
            expect(answer?.["text"]).toContain("Could not open Activity Center");
            expect(answer?.["text"]).not.toContain("MESSAGE_ID_INVALID");
            expect(edits).toHaveLength(before);
          }
          expect((await clickActivity(first, current))?.["text"]).toBeUndefined();
          expect(first["text"]).not.toContain("Card refreshed. Choose an action again.");
        }
        const watcher = spawn(["activity", "--watch", "--json"]);
        const lines = watcher.stdout.getReader();
        const sample = async () => {
          const chunk = await lines.read();
          if (chunk.done) throw new Error("Activity watch ended early");
          return JSON.parse(new TextDecoder().decode(chunk.value));
        };
        try {
          expect(await sample()).toMatchObject({
            groups: { recentlyFinished: [{ taskId: task.id }] },
          });
          writeFileSync(
            scenario,
            JSON.stringify({ sessions: [secretSession, { id: task.agentId, permission: true }] }),
          );
          await clickActivity(first, token(first, "Refresh"));
          await until(() => first["text"].includes("Needs you / permission"));
          expect((await run("activity")).groups.needsYou).toMatchObject([
            { taskId: task.id, reason: "permission" },
          ]);
          expect(await sample()).toMatchObject({
            groups: { needsYou: [{ taskId: task.id, reason: "permission" }] },
          });
        } finally {
          watcher.kill();
          await watcher.exited;
          lines.releaseLock();
        }
        if (tg) {
          const hold = scenario + ".hold-host";
          writeFileSync(hold, "");
          writeFileSync(
            scenario,
            JSON.stringify({ holdHost: true, faults: { inspect: "unavailable" } }),
          );
          const answers = callbackAnswers.length;
          const sent = posts.length;
          try {
            await clickActivity(first, token(first, "Refresh"));
            expect(existsSync(scenario + ".host-ready")).toBe(true);
            expect(callbackAnswers.slice(answers)).toHaveLength(1);
            expect(callbackAnswers.at(-1)?.["text"]).toBeUndefined();
            expect(posts.slice(sent)).toHaveLength(0);
          } finally {
            unlinkSync(hold);
          }
          const failure = () =>
            posts
              .slice(sent)
              .find((post) => String(post["text"]).includes("Check the bot's connection"));
          await until(() => !!failure()).catch(() => undefined);
          const delivered = failure();
          expect(delivered?.["channel"], JSON.stringify(posts.slice(sent))).toBe("777");
          const text = String(delivered?.["text"]);
          expect(text).toContain("Could not open Activity Center");
          expect(text).not.toContain("scripted runtime");
        }
        const stale = token(first, "Unfollow #" + task.id);
        writeFileSync(scenario, JSON.stringify({ sessions: [secretSession] }));
        const next = await run("resume", String(task.id), "activity continuation");
        const beforeRestart = (await run("activity")).groups.recentlyFinished;
        expect(beforeRestart).toMatchObject([{ taskId: next.task.id, originTaskId: task.id }]);
        await stop();
        await start();
        await clickActivity(first, stale);
        expect(first["text"]).toContain("Card refreshed. Choose an action again.");
        expect(token(first, "Unfollow #" + next.task.id)).not.toBe(stale);
        expect((await run("activity")).groups.recentlyFinished).toEqual(beforeRestart);
        const before = posts.length;
        emit(6013, "/tomo activity");
        await until(() => posts.length > before && !!card());
        const reopened = card()!;
        const unfollow = token(reopened, "Unfollow #" + next.task.id);
        if (tg) {
          const beforePosts = posts.length;
          const beforeEdits = edits.length;
          const answer = await clickActivity(reopened, unfollow, 777, true);
          expect(answer?.["text"]).toBeUndefined();
          expect(edits).toHaveLength(beforeEdits);
          expect(posts).toHaveLength(beforePosts + 1);
          const fresh = posts.at(-1)!;
          expect(fresh["channel"]).toBe("777");
          expect(fresh["text"]).toContain("Watchlist (0)");
          expect(token(fresh, "Refresh")).not.toBe(token(reopened, "Refresh"));
          for (const staleToken of [unfollow, "fa:" + "0".repeat(24)]) {
            const staleAnswer = await clickActivity(reopened, staleToken, 777, true);
            expect(staleAnswer).toMatchObject({
              text: expect.stringContaining("card has expired"),
            });
          }
          expect(posts).toHaveLength(beforePosts + 1);
          expect(edits).toHaveLength(beforeEdits);
        } else await clickActivity(reopened, unfollow);
        await until(async () => (await run("activity")).followedCount === 0);
        using db = new Database(join(env.GETTOMO_HOME, network + ".db"), { readonly: true });
        expect(db.query("SELECT count(*) AS count FROM messages").get()).toEqual({ count: 0 });
        expect(db.query("SELECT count(*) AS count FROM replies").get()).toEqual({ count: 0 });
        return;
      }
      await run(network, "bind", tg ? "-222" : "222", "max");
      writeFileSync(
        join(env.GETTOMO_HOME, "commands.yaml"),
        "review: {description: Review changes, target: max, prompt: 'Check $ARGUMENTS'}\n" +
          "empty: {description: Input, target: max, prompt: '$ARGUMENTS'}\n" +
          Array.from(
            { length: 93 },
            (_, i) => "custom-" + i + ": {description: Check, target: max, prompt: Check}\n",
          ).join(""),
        { mode: 0o600 },
      );
      await start();
      await until(() => commands.length === 1);
      expect(commands[0]).toHaveLength(100);
      expect(commands[0]?.[0]).toMatchObject(tg ? { command: "tomo" } : { name: "tomo" });
      expect(commands[0]).toEqual(
        expect.arrayContaining([
          expect.objectContaining(
            tg ? { command: "daily_review" } : { name: "daily-review", contexts: [0, 1] },
          ),
          expect.objectContaining(
            tg
              ? { command: "review" }
              : {
                  name: "review",
                  options: [
                    { type: 3, name: "args", description: "Optional arguments", required: false },
                  ],
                },
          ),
        ]),
      );
      emit(10, "other", undefined, 999);
      emit(11, "unrelated", 99);
      emit(12, "link #1");
      emit(12, "link #1");
      await until(() => posts.some((p) => p["text"].includes("Linked #1")));
      expect(posts).toHaveLength(1);
      expect((await run("tasks")).length).toBe(1);
      if (tg) {
        emit(2006, "/empty@FriendsBot");
        await until(() => posts.some((p) => p["text"] === "Provide arguments for /empty."));
      } else {
        send!(
          JSON.stringify({
            op: 0,
            s: seq++,
            t: "INTERACTION_CREATE",
            d: {
              type: 2,
              id: "2006",
              token: "no-args",
              channel_id: "777",
              user: { id: "777" },
              data: { name: "empty" },
            },
          }),
        );
        await until(() => interactions.has("2006"));
        expect(interactions.get("2006")).toMatchObject({
          type: 4,
          data: { flags: 68, content: "Provide arguments for /empty." },
        });
        interactions.delete("2006");
        expect(interactionResults).toHaveLength(0);
        emit(2007, "/empty");
        await until(() => posts.some((p) => p["text"] === "Provide arguments for /empty."));
      }
      expect((await run(network, "status")).damaged).toBe(0);
      expect(await spawn([network, "setup", "--yes"]).exited).toBe(0);
      expect(await run("tasks")).toHaveLength(1);
      await stop();
      if (!tg) {
        // Recreate the previous schema with a live pairing and an existing
        // reply link. Startup must migrate both without replaying the request.
        const legacy = new Database(join(env.GETTOMO_HOME, "discord.db"), { readwrite: true });
        try {
          legacy.exec(`
          DROP INDEX IF EXISTS chat_cards;
          DROP TABLE chat_turns;
          ALTER TABLE messages DROP COLUMN discord_chat;
          ALTER TABLE messages DROP COLUMN discord_guild;
          DROP TABLE discord_intents;
          DROP TABLE discord_identity_origins;
          DROP INDEX discord_references;
          DROP TABLE discord_reply_origins;
          ALTER TABLE messages DROP COLUMN discord_dm_blocked;
          ALTER TABLE messages DROP COLUMN discord_dm_delivery_failed;
          ALTER TABLE messages DROP COLUMN discord_thread;
          ALTER TABLE messages DROP COLUMN discord_via;
          ALTER TABLE messages DROP COLUMN discord_ref;
          ALTER TABLE messages DROP COLUMN discord_dm;
          ALTER TABLE bindings DROP COLUMN activity;
          DROP TABLE identities;
          DROP TABLE discord_events;
          DROP TABLE discord_threads;
          DROP TABLE discord_updates;
          DROP TABLE discord_reply_conflicts;
          PRAGMA user_version=5;
        `);
        } finally {
          legacy.close();
        }
      }
      await start();
      if (!tg) emit(12, "link #1");
      emit(13, "continue", 500);
      emit(13, "continue", 500);
      await until(() => posts.some((p) => completeDM(p, 2)));
      expect((await run("task", "2")).task.agentId).toBe(task.agentId);
      expect(edits.some((edit) => completeDM(edit, 2))).toBe(true);
      const replayed = tg ? 0 : 1;
      if (!tg) {
        replayReply = posts.find((p) => completeDM(p, 2))!["id"];
        send!(JSON.stringify({ op: 7, d: null }));
        await until(() => resumeCheckpoint !== undefined);
        expect(await run("tasks")).toHaveLength(2);
        await until(() => resumed && interactions.has("3001"));
        expect(interactions.get("3001")).toMatchObject({
          type: 4,
          data: { flags: 4, content: expect.stringContaining("Max") },
        });
        expect(interactionCallbacks.filter((id) => id === "3001")).toHaveLength(1);
        interactions.delete("3001");
        await until(() => posts.some((p) => completeDM(p, 3)));
        expect((await run("task", "3")).task).toMatchObject({
          agentId: task.agentId,
          prompt: "missed Gateway follow-up",
        });
        emit(1002, "missed Gateway follow-up", replayReply);
        send!(
          JSON.stringify({
            op: 0,
            t: "MESSAGE_CREATE",
            s: seq++,
            d: {
              id: "1001",
              channel_id: "777",
              type: 0,
              author: { id: "777" },
              webhook_id: "2",
              content: "ignore",
            },
          }),
        );
      } else {
        updates.push({
          update_id: seq++,
          message: {
            message_id: 1111,
            chat: { type: "private", id: 777 },
            from: { id: 777, is_bot: true },
            text: "ignore",
            date: Math.floor(Date.now() / 1000),
          },
        });
      }
      emit(14, "briefing");
      emit(15, "suggest login redirect");
      emit(16, "random", undefined, 777, true);
      emit(17, (tg ? "@FriendsBot" : "<@123456>") + " investigate", undefined, 777, true);
      await until(() => posts.some((p) => p["text"].includes("#" + (3 + replayed) + " completed")));
      expect(posts.some((p) => p["text"].includes("Completed"))).toBe(true);
      expect(posts.some((p) => p["text"].includes("resume #" + (2 + replayed)))).toBe(true);
      expect(
        posts
          .filter((p) => p["channel"].endsWith("222"))
          .every((p) => !p["text"].includes("Private answer")),
      ).toBe(true);
      expect(posts.some((p) => p["text"].includes("Private answer"))).toBe(true);
      if (!tg) expect(posts.every((p) => p["mentions"]?.parse?.length === 0)).toBe(true);
      else expect(offset).toBeGreaterThan(3);
      expect(await run("tasks")).toHaveLength(3 + replayed);
      expect((await run("task", String(3 + replayed))).task.prompt).toBe("investigate");
      const briefings = () => posts.filter((p) => p["text"].includes("GetTomo daily briefing"));
      expect(briefings()).toHaveLength(1);
      await run(network, "briefing", "00:00");
      await until(() => briefings().length === 2);
      expect(briefings()[1]?.["channel"]).toBe("777");
      const legacyBriefing = () => {
        using db = new Database(join(env.GETTOMO_HOME, network + ".db"), { readonly: true });
        db.exec("PRAGMA busy_timeout=3000");
        return db
          .query<{ briefing: string | null; lastBriefing: string | null }, []>(
            "SELECT briefing,lastBriefing FROM pairing",
          )
          .get();
      };
      const home = legacyBriefing()!;
      expect(home.briefing).toBe("00:00");
      expect(home.lastBriefing).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(await run(network, "briefing", "00:00", "--space")).toMatchObject({
        briefing: "00:00",
        briefingScope: "space",
      });
      await until(() => briefings().length === 3);
      const spaceBriefing = briefings()[2];
      expect(spaceBriefing?.["channel"]).toBe("777");
      expect(spaceBriefing?.["text"]).toContain("Completed (0)");
      expect(legacyBriefing()).toEqual({ ...home, briefing: null });
      await run(network, "briefing", "off");
      expect(legacyBriefing()).toEqual({ ...home, briefing: null });
      await run(network, "briefing", "00:00");
      // Group run controls are Slack-only: here "runs" is an ordinary prompt for the DM Friend.
      emit(18, "runs");
      await until(() => posts.some((p) => completeDM(p, 4 + replayed)));
      expect(posts.some((p) => p["text"].startsWith("Runs ("))).toBe(false);
      expect((await run("task", String(4 + replayed))).task.prompt).toBe("runs");
      expect(briefings()).toHaveLength(3);
      await run(network, "briefing", "off");
      if (tg) {
        await refuse(telegramShareRefusal);
        expect((await run(network, "status")).bindings[0].share).toBe(0);
        const db = new Database(join(env.GETTOMO_HOME, "telegram.db"));
        try {
          db.exec("PRAGMA busy_timeout=3000");
          db.run("UPDATE bindings SET share=1 WHERE channel='C-222'");
          const startOfPosts = posts.length;
          const previousOffset = seq;
          emit(19, "/review@FriendsBot damaged binding", undefined, 777, true);
          await until(() => offset > previousOffset);
          expect(posts).toHaveLength(startOfPosts);
          expect(db.query("SELECT 1 FROM messages WHERE stamp='19'").get()).toBeNull();
        } finally {
          try {
            db.run("UPDATE bindings SET share=0 WHERE channel='C-222'");
          } finally {
            db.close();
          }
        }
      } else {
        const textIn = (channel: string) =>
          posts
            .filter((p) => p["channel"] === channel)
            .map((p) => p["text"])
            .join("");
        await run(network, "bind", "333", "max");
        const status = await run(network, "bind", "222", "max", "--share-results");
        expect(status.bindings).toContainEqual({ channel: "C222", target: "max", share: 1 });
        expect(status.bindings).toContainEqual({ channel: "C333", target: "max", share: 0 });
        // Simulate a slow API response while the worker is still draining a long answer.
        let healthyDuringSend = false;
        beforeAck = async (content) => {
          if (content.includes("Agent result")) {
            const db = new Database(join(env.GETTOMO_HOME, "discord.db"), { readwrite: true });
            try {
              db.run("UPDATE pairing SET heartbeat=0");
            } finally {
              db.close();
            }
          } else if (content.includes("🚀 end")) {
            healthyDuringSend = (await run(network, "status")).active;
            beforeAck = undefined;
          }
        };
        emit(19, "<@123456> ignore non-owner", undefined, 999, true);
        emit(20, "<@123456> long response test", undefined, 777, true);
        await until(() => !beforeAck && textIn("222").includes("🚀 end"));
        expect(healthyDuringSend).toBe(true);
        expect(textIn("222")).toContain(longAnswer);
        const sharedReply = posts.filter((p) => p["channel"] === "222").at(-1)!["id"];
        emit(21, "<@123456> independent", undefined, 777, true, "333");
        await until(() => textIn("333").includes("#" + (6 + replayed) + " completed"));
        expect(textIn("333")).not.toContain("Private answer");
        // Revoke before acknowledging the first fragment. Nothing more should be shared.
        let revoked = false;
        beforeAck = async (content) => {
          if (!content.includes("Agent result")) return;
          const restored = await run(network, "bind", "222", "max");
          revoked = restored.bindings.some(
            (b: Data) => b["channel"] === "C222" && b["share"] === 0,
          );
          beforeAck = undefined;
        };
        emit(24, "<@123456> long response test", undefined, 777, true);
        await until(() => revoked);
        const afterRevoke = textIn("222");
        emit(22, "<@123456> stale follow-up", sharedReply, 777, true);
        emit(23, "<@123456> new request", undefined, 777, true);
        await until(() => textIn("222").includes("#" + (8 + replayed) + " completed"));
        expect((await run("task", String(8 + replayed))).task.prompt).toBe("new request");
        expect(textIn("222").slice(afterRevoke.length)).not.toContain("work ");
        expect(textIn("222")).not.toContain("Private answer");
        expect(
          posts.every(
            (p) => p["mentions"]?.parse?.length === 0 && p["mentions"]?.replied_user === false,
          ),
        ).toBe(true);

        for (const friend of ["alex", "qa"])
          await run("create", friend, "--preset", "engineer", "--model", "codex/gpt-6.2-sol");
        await run("group", "create", "team", "--lead", "alex", "--members", "alex,max,qa");
        await run("remember", "max", "PRIVATE-FRIEND-MEMORY");
        expect(await spawn(["discord", "connect", "--friend", "max"]).exited).not.toBe(0);
        const paired = await runWith(friendToken, "discord", "connect", "--friend", "max");
        expect(paired.friends).toMatchObject([{ bot: "654321", friend: "max" }]);
        await run("discord", "bind", "444", "@team", "--share-results");
        const summary = await run("discord", "bind", "445", "@team", "--activity", "summary");
        expect(summary.bindings).toContainEqual({
          channel: "C445",
          target: "@team",
          share: 0,
          activity: "summary",
        });
        await run("discord", "bind", "446", "@team");
        await until(() => sockets.has("654321"));

        const event = (id: number, channel: string, content: string, overrides: Data = {}) => {
          const mentions = Array.from(content.matchAll(/<@!?([0-9]+)>/g), (m) => ({ id: m[1] }));
          for (const dispatch of sockets.values())
            dispatch(
              JSON.stringify({
                op: 0,
                s: seq++,
                t: "MESSAGE_CREATE",
                d: {
                  id: String(id),
                  channel_id: channel,
                  guild_id: "555",
                  author: { id: "777" },
                  type: 0,
                  content,
                  mentions,
                  ...overrides,
                },
              }),
            );
        };
        const rules = [
          { match: "## Final report", text: "FINAL-TEAM-ANSWER" },
          { match: "## Assignment from alex", text: "PRIVATE-WORKER-ANSWER" },
          { match: "normal team request", text: plan("normal") },
          { match: "recovery team request", text: plan("recovery") },
          { match: "blocked team request", text: plan("blocked") },
          {
            match: "invalid assignment request",
            text:
              "```friends-assignments\n" +
              JSON.stringify({
                assignments: [
                  { member: "private-project-codename", instructions: "private" },
                  {
                    member: "qa",
                    instructions: "private",
                    dependsOn: ["private-project-codename"],
                  },
                ],
              }) +
              "\n```",
          },
          { match: "", text: "PRIVATE-DIRECT-ANSWER" },
        ];
        const setScenario = (options: Data = {}) =>
          Bun.write(
            scenario,
            JSON.stringify({
              replies: rules,
              ...options,
            }),
          );
        await setScenario();
        const allTasks = () => run("tasks") as Promise<Data[]>;
        const taskWith = (tasks: Data[], prompt: string) =>
          tasks.find((t) => t["task"]?.prompt === prompt)?.["task"];
        const dbPath = join(env.GETTOMO_HOME, "discord.db");
        const stored = <T>(read: (database: Database) => T) => {
          const db = new Database(dbPath, { readwrite: true });
          try {
            db.exec("PRAGMA busy_timeout=3000");
            return read(db);
          } finally {
            db.close();
          }
        };
        const stateOf = (id: number) =>
          stored(
            (db) =>
              db
                .query<{ state: string }, [string]>("SELECT state FROM messages WHERE stamp=?")
                .get(String(id))?.state,
          );

        event(91, "444", "<@654321> unauthorized", { author: { id: "999" } });
        event(92, "444", "<@654321> bot generated", { author: { id: "777", bot: true } });
        event(93, "444", "<@654321> fake mention", { mentions: [] });
        event(94, "444", "ordinary unrelated message");
        event(95, "444", "<@654321> unrelated reply", {
          type: 19,
          message_reference: { message_id: "75", channel_id: "444" },
        });
        event(96, "447", "<@654321> unbound channel");
        event(100, "444", "<@654321> direct from Max");
        event(100, "444", "<@654321> direct from Max");
        event(101, "444", "<@123456> normal team request");
        const maxCompleted = () =>
          posts.find(
            (p) =>
              p["channel"] === "444" &&
              p["bot"] === "654321" &&
              /\[max\] #\d+ completed/.test(String(p["text"])),
          );
        await until(() => !!maxCompleted() && stateOf(100) === "done" && stateOf(101) === "done");
        const direct = maxCompleted();
        expect(direct?.["text"]).toMatch(/\[max\] #\d+ completed/);
        expect(textIn("444")).not.toContain("PRIVATE-DIRECT-ANSWER");
        expect(textIn("444")).not.toContain("FINAL-TEAM-ANSWER");
        expect(textIn("101")).toContain("Team @team");
        expect(textIn("101")).toContain("Alex (lead)");
        expect(textIn("101")).toMatch(/Qa · #\d+ completed · after Max/);
        expect(textIn("101")).toContain("Alex (summary)");
        expect(textIn("101")).toContain("FINAL-TEAM-ANSWER");
        expect(textIn("101")).not.toContain("PRIVATE-");
        expect(textIn("101")).not.toContain("friends-assignments");
        expect(threads.size).toBe(1);
        const tasks = await allTasks();
        expect(tasks).toHaveLength(13 + replayed);
        const max = taskWith(tasks, "direct from Max");
        const lead = taskWith(tasks, "normal team request");
        expect(max?.friend).toBe("max");
        expect(lead?.friend).toBe("alex");
        expect(tasks.find((t) => t["task"]?.kind === "synthesis")?.["task"].agentId).toBe(
          lead.agentId,
        );

        const ref = { message_id: String(direct?.["id"]), channel_id: "444" };
        event(97, "444", "<@123456> fake primary mention", { mentions: [] });
        event(98, "101", "unrelated thread reply", {
          type: 19,
          message_reference: { message_id: "75", channel_id: "101" },
        });
        event(99, "101", "unaddressed thread message");
        event(102, "444", "<@654321> continue Max", { type: 19, message_reference: ref });
        event(110, "101", "continue team", {
          type: 19,
          message_reference: {
            message_id: String(posts.find((p) => p["channel"] === "101")?.["id"]),
            channel_id: "101",
          },
        });
        await until(() => stateOf(102) === "done" && stateOf(110) === "done");
        const followed = await allTasks();
        expect(taskWith(followed, "continue Max")?.agentId).toBe(max.agentId);
        expect(taskWith(followed, "continue team")?.agentId).toBe(lead.agentId);
        expect(threads.size).toBe(1);
        expect(followed).toHaveLength(15 + replayed);
        for (const id of [97, 98, 99]) expect(stateOf(id)).toBeUndefined();
        event(177, "101", "<@123456> channels");
        await until(() => stateOf(177) === "done");
        expect(taskWith(await allTasks(), "channels")).toMatchObject({ agentId: lead.agentId });

        // Mix completed turns with two pending turns. Kill the daemon both before
        // the thread effect and after Discord accepts it but before it replies.
        let threadAttempts = 0;
        let releaseThread: (() => void) | undefined;
        beforeThread = async (id, create) => {
          expect(id).toBe("103");
          threadAttempts++;
          if (threadAttempts === 2) create();
          await new Promise<void>((resolve) => {
            releaseThread = resolve;
          });
          return new Response(null, { status: 503 });
        };
        event(103, "444", "<@123456> recovery team request");
        event(104, "445", "<@123456> blocked team request");
        await until(() => !!releaseThread && stateOf(104) === "queued");
        stored((db) => db.run("UPDATE messages SET due=? WHERE stamp='104'", [Date.now() + 60000]));
        await crash();
        releaseThread!();
        releaseThread = undefined;
        expect(threads.has("103")).toBe(false);
        await start();
        await until(() => !!releaseThread && threads.has("103"));
        await crash();
        releaseThread!();
        beforeThread = undefined;
        let teamRevoked = false;
        beforeAck = async (content) => {
          if (!content.includes("Alex (summary)") || !content.includes("completed")) return;
          const result = await run("discord", "bind", "444", "@team");
          teamRevoked = result.bindings.some(
            (b: Data) => b["channel"] === "C444" && b["share"] === 0,
          );
          // Vary only the prerequisite's delivery for the other pending turn.
          await setScenario({ rejectWorkers: ["max"] });
          stored((db) => db.run("UPDATE messages SET due=0 WHERE stamp='104'"));
          beforeAck = undefined;
        };
        await start();
        await until(() => sockets.has("654321"));
        event(100, "444", "<@654321> direct from Max");
        event(101, "444", "<@123456> normal team request");
        event(103, "444", "<@123456> recovery team request");
        await until(() => teamRevoked && stateOf(103) === "done" && stateOf(104) === "blocked");
        expect(threadAttempts).toBe(2);
        expect(textIn("103")).toContain("Alex (summary)");
        expect(textIn("103")).not.toContain("FINAL-TEAM-ANSWER");
        expect(textIn("104")).toContain("Team @team");
        expect(textIn("104")).toMatch(/Qa · blocked · after Max/);
        expect(textIn("104")).not.toContain("PRIVATE-");
        const recovered = await allTasks();
        expect(recovered.filter((t) => t["task"]?.prompt === "recovery team request")).toHaveLength(
          1,
        );
        expect(recovered.filter((t) => t["task"]?.prompt === "direct from Max")).toHaveLength(1);
        expect(recovered.filter((t) => t["task"]?.prompt === "normal team request")).toHaveLength(
          1,
        );
        expect(recovered.some((t) => t["task"]?.prompt === "check prerequisite blocked")).toBe(
          false,
        );

        beforeThread = async () => new Response(null, { status: 403 });
        event(105, "446", "<@123456> no thread permission");
        await until(() => stateOf(105) === "blocked");
        beforeThread = undefined;
        const blocked = await run("discord", "status");
        expect(blocked.threads).toContain("105");
        expect(taskWith(await allTasks(), "no thread permission")).toBeUndefined();
        expect(textIn("446")).toBe("");

        event(115, "446", "<@123456> invalid assignment request");
        await until(() => stateOf(115) === "blocked");
        expect(textIn("115")).toContain("unresolved Friend");
        expect(textIn("115")).not.toContain("private-project-codename");
        threads.get("115")!["thread_metadata"].archived = true;
        const stoppedThreadPosts = textIn("115");
        event(116, "115", "<@123456> follow a blocked turn");
        await until(() => stateOf(116) === "blocked");
        expect(textIn("115")).toBe(stoppedThreadPosts);

        await setScenario();
        await run("discord", "bind", "446", "@team", "--share-results");
        beforeAck = async (content) => {
          if (!content.includes("Alex (summary)") || !content.includes("completed")) return;
          delete threads.get("117")!["thread_metadata"].locked;
          beforeAck = undefined;
        };
        event(117, "446", "<@123456> normal team request");
        await until(() => stateOf(117) === "done");
        expect(textIn("117")).toContain("Alex (summary)");
        expect(textIn("117")).not.toContain("FINAL-TEAM-ANSWER");
        expect((await run("discord", "status")).threads).toContain("117");

        const multipart = "FIRST-FINAL-FRAGMENT " + "work ".repeat(400) + "LAST-FINAL-FRAGMENT";
        await setScenario({
          replies: [{ match: "## Final report", text: multipart }, ...rules],
        });
        beforeAck = async (content) => {
          if (!content.includes("FIRST-FINAL-FRAGMENT")) return;
          threads.get("126")!["thread_metadata"].archived = true;
          beforeAck = undefined;
        };
        event(126, "446", "<@123456> normal team request");
        await until(() => stateOf(126) === "done");
        expect(textIn("126")).toContain("FIRST-FINAL-FRAGMENT");
        expect(textIn("126")).not.toContain("LAST-FINAL-FRAGMENT");

        const gate = scenario + ".hold-start";
        writeFileSync(gate, "");
        await setScenario({ holdStart: true });
        event(111, "444", "<@654321> interrupted before runtime delivery");
        await until(() => existsSync(scenario + ".start-ready"));
        await crash();
        unlinkSync(gate);
        await setScenario();
        await start();
        await until(() => sockets.has("654321") && stateOf(111) === "blocked");
        event(111, "444", "<@654321> interrupted before runtime delivery");
        const beforeDelivery = taskWith(await allTasks(), "interrupted before runtime delivery");
        expect(beforeDelivery?.status).toBe("uncertain");

        let releasePost: (() => void) | undefined;
        const beforePost = posts.length;
        beforeAck = async (content) => {
          if (/Max · #\d+ running/.test(content))
            await new Promise<void>((resolve) => {
              releasePost = resolve;
            });
        };
        event(112, "444", "<@654321> interrupted after runtime delivery");
        await until(() => !!releasePost);
        const running = posts.slice(beforePost).find((p) => p["bot"] === "654321")!;
        const accepted = taskWith(await allTasks(), "interrupted after runtime delivery");
        event(113, "444", "<@654321> saved pending Max request");
        event(154, "444", "<@654321> healthy queued Friend request");
        await until(() => stateOf(113) === "queued" && stateOf(154) === "queued");
        await crash();
        releasePost!();
        beforeAck = undefined;
        // Recreate the cut before the accepted task was recorded in the queue.
        stored((db) =>
          db.exec(`
        UPDATE messages SET state='queued',task=NULL,due=0,
          prompt='interrupted after runtime delivery' WHERE stamp='112';
        UPDATE messages SET target='qa' WHERE stamp='113';
        UPDATE pairing SET botToken=' ';
      `),
        );
        const moveReceipt = (scope: string) => {
          const ledger = new Database(join(env.GETTOMO_HOME, "friends.db"));
          try {
            ledger.exec("PRAGMA busy_timeout=3000");
            expect(
              ledger.run("UPDATE receipts SET request_scope=? WHERE task_id=?", [
                scope,
                accepted.id,
              ]).changes,
            ).toBe(1);
          } finally {
            ledger.close();
          }
        };
        moveReceipt("damaged-scope");
        expect((await run("discord", "status")).damagedItems).toContainEqual({
          id: expect.any(Number),
          stamp: "113",
        });
        await start("654321");
        event(155, "444", "<@654321> healthy new Friend request");
        await until(
          () =>
            [112, 113].every((id) => stateOf(id) === "damaged") &&
            [154, 155].every((id) => stateOf(id) === "done"),
        );
        expect(sockets.has("123456")).toBe(false);
        const friendPrompts = ["hello", "tasks", "help", "team", "hello again"];
        for (const [index, content] of friendPrompts.entries()) {
          sockets.get("654321")!(
            JSON.stringify({
              op: 0,
              s: seq++,
              t: "MESSAGE_CREATE",
              d: {
                id: String(300 + index),
                channel_id: "777",
                type: 0,
                author: { id: "777" },
                content,
              },
            }),
          );
        }
        await until(() => friendPrompts.every((_, index) => stateOf(300 + index) === "done"));
        const friendTasks = await allTasks();
        for (const content of friendPrompts)
          expect(taskWith(friendTasks, content)).toMatchObject({
            friend: "max",
            target: "max",
            status: "completed",
          });

        const damagedPrimary = await run("discord", "status");
        expect(damagedPrimary.damagedPairing).toBe(true);
        expect(damagedPrimary.friends).toContainEqual(
          expect.objectContaining({
            bot: "654321",
            active: true,
            problem: null,
          }),
        );
        expect(
          stored((db) => db.query("SELECT prompt FROM messages WHERE stamp='112'").get()),
        ).toEqual({ prompt: "interrupted after runtime delivery" });
        moveReceipt(accepted.requestScope);
        stored((db) => {
          db.run("UPDATE messages SET state='queued' WHERE stamp='112'");
          db.run("UPDATE pairing SET botToken=?", [env.DISCORD_BOT_TOKEN]);
        });
        await until(() => sockets.has("123456") && stateOf(112) === "done");
        const afterDelivery = taskWith(await allTasks(), "interrupted after runtime delivery");
        expect(afterDelivery?.id).toBe(accepted.id);
        expect(afterDelivery?.status).toBe("completed");
        expect((await run("task", String(afterDelivery.id))).receipt.attempts).toBe(1);
        expect(taskWith(await allTasks(), "saved pending Max request")).toBeUndefined();
        expect((await run("discord", "status")).damagedItems).toContainEqual({
          id: expect.any(Number),
          stamp: "113",
        });
        expect(
          stored((db) => db.query("SELECT target,prompt FROM messages WHERE stamp='113'").get()),
        ).toEqual({ target: "qa", prompt: "saved pending Max request" });
        event(114, "444", "<@654321> reply after lost acknowledgement", {
          type: 19,
          message_reference: { message_id: String(running["id"]), channel_id: "444" },
          referenced_message: {
            id: String(running["id"]),
            channel_id: "444",
            author: { id: "654321", bot: true },
            message_reference: { message_id: "112", channel_id: "444" },
          },
        });
        await until(() => stateOf(114) === "done");
        expect(taskWith(await allTasks(), "reply after lost acknowledgement")?.agentId).toBe(
          afterDelivery.agentId,
        );
        stored((db) => db.run("UPDATE messages SET target='max',state='queued' WHERE stamp='113'"));
        await until(() => stateOf(113) === "done");
        expect(taskWith(await allTasks(), "saved pending Max request")?.friend).toBe("max");

        const deliveryReply = posts.find(
          (post) => post["text"] === "[max] #" + afterDelivery.id + " completed",
        );
        const conflictRef = { message_id: String(deliveryReply?.["id"]), channel_id: "444" };
        const embedded = {
          type: 19,
          message_reference: conflictRef,
          referenced_message: {
            id: conflictRef.message_id,
            channel_id: "444",
            author: { id: "654321", bot: true },
            message_reference: { message_id: "112", channel_id: "444" },
          },
        };
        let releaseRoute: (() => void) | undefined;
        beforeAck = async (content) => {
          if (/Max · #\d+ running/.test(content))
            await new Promise<void>((resolve) => {
              releaseRoute = resolve;
            });
        };
        event(128, "444", "<@654321> hold the reply queue");
        await until(() => !!releaseRoute);
        event(129, "444", "<@654321> queued with conflicting reply", {
          type: 19,
          message_reference: conflictRef,
        });
        for (const id of [130, 131]) {
          event(id, "444", "<@654321> queued descendant", {
            type: 19,
            message_reference: { message_id: String(id - 1), channel_id: "444" },
          });
          await until(() => stateOf(id) === "queued");
        }
        expect(
          stored(
            (db) =>
              db.run("UPDATE replies SET root='113' WHERE stamp=? AND root='112'", [
                conflictRef.message_id,
              ]).changes,
          ),
        ).toBe(1);
        event(141, "444", "<@654321> contradictory saved link without embedded data", {
          type: 19,
          message_reference: conflictRef,
        });
        event(118, "444", "<@654321> contradictory reply", embedded);
        event(119, "444", "<@654321> healthy parallel request");
        event(132, "444", "<@654321> guild omitted from bound channel", { guild_id: undefined });
        event(133, "448", "<@654321> unknown channel claims to be a DM", { guild_id: undefined });
        await until(() => stateOf(119) === "queued");
        const queuedDamage = (await run("discord", "status")).damagedItems;
        for (const id of [129, 130, 131])
          expect(queuedDamage).toContainEqual({ id: expect.any(Number), stamp: String(id) });
        await crash();
        beforeAck = undefined;
        releaseRoute!();
        await start();
        await until(() => sockets.has("654321"));
        await until(() => stateOf(119) === "done");
        await until(() => [129, 130, 131].every((id) => stateOf(id) === "damaged"));
        expect(stateOf(132)).toBeUndefined();
        expect(stateOf(133)).toBeUndefined();
        expect(stateOf(141)).toBeUndefined();
        const routeTasks = await allTasks();
        expect(taskWith(routeTasks, "queued with conflicting reply")).toBeUndefined();
        expect(taskWith(routeTasks, "queued descendant")).toBeUndefined();
        expect(stateOf(118)).toBeUndefined();
        expect((await run("discord", "status")).damagedReplies).toContainEqual({
          channel: "C444",
          stamp: conflictRef.message_id,
        });
        event(120, "444", "<@654321> reply without embedded data", {
          type: 19,
          message_reference: conflictRef,
        });
        stored((db) => db.run("UPDATE pairing SET briefing='99:99'"));
        event(121, "444", "<@654321> healthy with damaged preferences");
        await until(() => stateOf(121) === "done");
        expect(stateOf(120)).toBeUndefined();
        expect((await run("discord", "status")).damagedPreferences).toEqual(["briefing"]);
        expect(stored((db) => db.query("SELECT briefing FROM pairing").get())).toEqual({
          briefing: "99:99",
        });
        stored((db) =>
          db.run("UPDATE replies SET root='112' WHERE stamp=?", [conflictRef.message_id]),
        );
        stored((db) =>
          db.run("UPDATE messages SET state='queued',due=0 WHERE stamp IN ('129','130','131')"),
        );
        event(122, "444", "<@654321> repaired reply route", embedded);
        await until(() => stateOf(122) === "done");
        const repairedTasks = await allTasks();
        expect(taskWith(repairedTasks, "repaired reply route")?.agentId).toBe(
          afterDelivery.agentId,
        );
        expect(taskWith(repairedTasks, "queued with conflicting reply")?.agentId).toBe(
          afterDelivery.agentId,
        );

        stored((db) =>
          db.exec("PRAGMA ignore_check_constraints=ON; UPDATE pairing SET suggestions=2"),
        );
        emit(137, "ambiguous owner DM");
        emit(138, "max: explicit owner DM");
        await until(() => stateOf(138) === "done");
        expect(stateOf(137)).toBeUndefined();
        expect((await run("discord", "status")).damagedPreferences).toContain("suggestions");
        expect(stored((db) => db.query("SELECT suggestions FROM pairing").get())).toEqual({
          suggestions: 2,
        });
        await run("discord", "suggestions", "off");

        await setScenario({
          replies: [
            ...rules.slice(0, 2),
            {
              match: "private team continuation",
              text:
                "```friends-assignments\n" +
                JSON.stringify({
                  assignments: [{ member: "max", instructions: "private handoff" }],
                }) +
                "\n```",
            },
            ...rules.slice(2),
          ],
        });
        emit(139, "link #" + lead.id);
        const linked = () =>
          posts.find(
            (post) =>
              post["channel"] === "777" && post["text"].startsWith("Linked #" + lead.id + " "),
          );
        await until(() => {
          const post = linked();
          return (
            !!post &&
            stored(
              (db) =>
                !!db
                  .query("SELECT 1 FROM replies WHERE channel='D777' AND stamp=? AND root='139'")
                  .get(String(post["id"])),
            )
          );
        });
        const dmStart = posts.length;
        emit(127, "private team continuation", linked()!["id"]);
        await until(() => stateOf(127) !== undefined);
        await until(
          () =>
            stateOf(127) === "done" &&
            posts.slice(dmStart).some((post) => post["text"].includes("FINAL-TEAM-ANSWER")),
        );
        const privateTeamPosts = posts.slice(dmStart);
        expect(privateTeamPosts.every((post) => post["channel"] === "777")).toBe(true);
        expect(privateTeamPosts).toHaveLength(1);
        expect(privateTeamPosts[0]?.["text"]).toContain("Alex · @team · task #");
        expect(
          edits.some(
            (edit) =>
              edit["id"] === privateTeamPosts[0]?.["id"] &&
              edit["text"].includes("FINAL-TEAM-ANSWER"),
          ),
        ).toBe(true);
        expect(privateTeamPosts.map((post) => post["text"]).join("\n")).not.toContain(
          "PRIVATE-WORKER-ANSWER",
        );
        expect(taskWith(await allTasks(), "private team continuation")?.agentId).toBe(lead.agentId);

        let releaseBinding: (() => void) | undefined;
        let corruptTask = 0;
        beforeAck = async (content) => {
          const match = /Max · #(\d+) running/.exec(content);
          if (!match) return;
          corruptTask = Number(match[1]);
          await new Promise<void>((resolve) => {
            releaseBinding = resolve;
          });
        };
        event(134, "333", "<@123456> damage the status task");
        await until(() => !!releaseBinding);
        event(135, "222", "<@123456> preserve this queued request");
        event(136, "333", "<@123456> unaffected channel request");
        emit(140, "max: preserve the redirected DM");
        await until(() => [135, 136, 140].every((id) => stateOf(id) === "queued"));
        stored((db) =>
          db.exec(`
        UPDATE bindings SET share=2 WHERE channel='C222';
        UPDATE messages SET channel='D448' WHERE stamp='140';
      `),
        );
        const ledger = new Database(join(env.GETTOMO_HOME, "friends.db"));
        try {
          ledger.exec("PRAGMA busy_timeout=3000");
          ledger.run("UPDATE tasks SET friend=? WHERE id=?", ["max\nPRIVATE DATA", corruptTask]);
        } finally {
          ledger.close();
        }
        const badBinding = await run("discord", "status");
        expect(badBinding.damagedBindings).toContain("C222");
        expect(badBinding.damagedItems).toContainEqual({ id: expect.any(Number), stamp: "135" });
        expect(badBinding.damagedItems).toContainEqual({ id: expect.any(Number), stamp: "140" });
        beforeAck = undefined;
        releaseBinding!();
        await until(
          () => [134, 135, 140].every((id) => stateOf(id) === "damaged") && stateOf(136) === "done",
        );
        expect(textIn("333")).not.toContain("PRIVATE DATA");
        expect(taskWith(await allTasks(), "preserve this queued request")).toBeUndefined();
        expect(taskWith(await allTasks(), "preserve the redirected DM")).toBeUndefined();

        // Damage one identity while the daemon is down. Its row is preserved,
        // the main bot keeps processing DMs, and repair can reactivate Max.
        await stop();
        stored((db) => db.run("UPDATE identities SET botToken=' ' WHERE bot='654321'"));
        const damaged = await run("discord", "status");
        expect(damaged.friends[0]).toMatchObject({
          bot: "654321",
          friend: "max",
          active: false,
          problem: expect.stringContaining("Unreadable"),
        });
        await start();
        expect(sockets.has("654321")).toBe(false);
        emit(106, "healthy owner DM");
        await until(() => stateOf(106) === "done");
        expect(stored((db) => db.query("SELECT botToken FROM identities").get())).toEqual({
          botToken: " ",
        });
        stored((db) =>
          db.run("UPDATE identities SET botToken=? WHERE bot='654321'", [friendToken]),
        );
        await until(() => sockets.has("654321"));
        event(107, "444", "<@654321> repaired Max");
        await until(() => stateOf(107) === "done");
        expect(taskWith(await allTasks(), "repaired Max")?.friend).toBe("max");

        // A new Gateway connection has no cached DM. Keep both owner events
        // across a failed REST lookup and restart while guild work completes.
        await crash();
        dmLookupStatus = 503;
        await start();
        emit(142, "max: DM deferred before verification");
        emit(143, "max: Another deferred DM");
        emit(142, "max: DM deferred before verification");
        event(144, "333", "<@123456> guild control during DM outage");
        await until(
          () =>
            stateOf(144) === "done" &&
            stored(
              (db) =>
                db
                  .query(
                    "SELECT stamp FROM messages WHERE stamp IN ('142','143') AND discord_dm_blocked=1",
                  )
                  .all().length === 2,
            ),
        );
        expect((await run("discord", "status")).blockedDMs).toEqual(["142", "143"]);
        expect(taskWith(await allTasks(), "DM deferred before verification")).toBeUndefined();
        expect(taskWith(await allTasks(), "Another deferred DM")).toBeUndefined();
        await crash();
        stored((db) => db.run("UPDATE messages SET due=0 WHERE stamp IN ('142','143')"));
        dmLookupStatus = 200;
        await start();
        emit(143, "max: Another deferred DM");
        emit(145, "max: Fresh DM after recovery");
        await until(() => [142, 143, 145].every((id) => stateOf(id) === "done"));
        const afterDMRecovery = await allTasks();
        for (const prompt of [
          "DM deferred before verification",
          "Another deferred DM",
          "Fresh DM after recovery",
        ])
          expect(afterDMRecovery.filter((t) => t["task"]?.prompt === prompt)).toHaveLength(1);
        expect((await run("discord", "status")).blockedDMs).toEqual([]);

        // Keep queued work out of the drain so disconnect has to validate it.
        beforeAck = async (content) => {
          if (/Max · #\d+ running/.test(content))
            await new Promise<void>((resolve) => {
              releasePost = resolve;
            });
        };
        releasePost = undefined;
        event(123, "444", "<@654321> hold the Max worker");
        await until(() => !!releasePost);
        event(124, "444", "<@654321> damaged queued row");
        event(125, "444", "<@654321> healthy queued row");
        await until(() => stateOf(124) === "queued" && stateOf(125) === "queued");
        await crash();
        releasePost!();
        beforeAck = undefined;
        stored((db) => db.run("UPDATE messages SET target='qa' WHERE stamp='124'"));
        const disconnected = await run("discord", "disconnect", "--friend", "max");
        expect(disconnected.damagedItems).toContainEqual({
          id: expect.any(Number),
          stamp: "124",
        });
        expect(stateOf(124)).toBe("queued");
        expect(
          stored((db) => db.query("SELECT target,prompt FROM messages WHERE stamp='124'").get()),
        ).toEqual({ target: "qa", prompt: "damaged queued row" });
        expect(stateOf(125)).toBeUndefined();
        expect((await run("discord", "status")).friends).toEqual([]);
      }
      if (tg) {
        const path = join(env.GETTOMO_HOME, "commands.yaml");
        writeFileSync(
          path,
          "tasks: {enabled: false}\nsessions: {description: Run a check, target: max, prompt: 'Session $ARGUMENTS'}\nreview: {description: Review, target: max, prompt: 'Check $ARGUMENTS'}\n",
        );
        const beforeCommands = (await run("tasks")).length;
        emit(1997, "/tasks@FriendsBot extra");
        emit(1998, "/no_such_command extra");
        await until(
          () =>
            posts.some((p) => p["text"] === "Command /tasks is disabled.") &&
            posts.some((p) => p["text"] === "Unknown command /no-such-command. Try /help."),
        );
        expect(await run("tasks")).toHaveLength(beforeCommands);
        emit(1999, "/sessions@FriendsBot custom args");
        await until(() => posts.some((p) => completeDM(p, beforeCommands + 1)));
        expect((await run("task", String(beforeCommands + 1))).task.prompt).toBe(
          "Session custom args",
        );

        const tgStore = new Database(join(env.GETTOMO_HOME, "telegram.db"));
        try {
          const updateId = seq;
          tgStore.exec(`CREATE TRIGGER fail_ingress BEFORE INSERT ON messages
          WHEN new.stamp='2000' BEGIN SELECT RAISE(ABORT, 'test write refusal'); END`);
          emit(2000, "/team");
          await Bun.sleep(650);
          expect(
            tgStore.query<{ offset: number }, []>("SELECT offset FROM polling").get()?.offset,
          ).toBe(updateId);
          expect(tgStore.query("SELECT 1 FROM messages WHERE stamp='2000'").get()).toBeNull();
          tgStore.exec("DROP TRIGGER fail_ingress");
          await stop();
          await start();
          await until(() => posts.some((p) => p["text"].startsWith("Team\n")));
          expect(offset).toBeGreaterThan(updateId);
        } finally {
          tgStore.close();
        }
      }
      if (tg) {
        const first = posts.length;
        const before = (await run("tasks")).length;
        emit(2001, "/daily_review@OtherBot", undefined, 777, true);
        emit(2002, "/daily_review@FriendsBot", undefined, 777, true);
        await until(() =>
          posts.slice(first).some((post) => post["text"].startsWith("Daily review")),
        );
        expect(posts.slice(first)).toHaveLength(1);
        expect(posts[first]?.["text"]).not.toMatch(/private login redirect|Private answer/);
        expect(await run("tasks")).toHaveLength(before);
        emit(2003, "/review@FriendsBot group inputs", undefined, 777, true);
        await until(() =>
          posts.slice(first + 1).some((post) => post["text"].includes("completed")),
        );
        expect(posts.at(-1)?.["text"]).not.toContain("Private answer");
        expect((await run("tasks")).length).toBe(before + 1);
      } else {
        await run("discord", "bind", "333", "max");
        // The previous tests stopped the daemon while checking persisted damage.
        await start();
        await run("discord", "bind", "333", "qa");
        const damagedBefore = (await run("discord", "status")).damagedReplies;
        const before = (await run("tasks")).length;
        emit(2004, "<@123456> /review cross-target", undefined, 777, true, "333");
        emit(2004, "<@123456> /review cross-target", undefined, 777, true, "333");
        await until(() =>
          posts.some(
            (post) =>
              post["channel"] === "333" && post["text"] === "[max] #" + (before + 1) + " completed",
          ),
        );
        const store = new Database(join(env.GETTOMO_HOME, "discord.db"), { readonly: true });
        try {
          expect(
            store
              .query(`SELECT m.command,m.state,m.target,i.message FROM messages m
          JOIN discord_intents i ON i.message=m.id WHERE m.stamp='2004'`)
              .get(),
          ).toMatchObject({
            command: "slash-prompt:review",
            state: "done",
            target: "max",
            message: expect.any(Number),
          });
          expect(
            store.query("SELECT stamp FROM replies WHERE root='2004'").all().length,
          ).toBeGreaterThan(0);
        } finally {
          store.close();
        }
        expect((await run("discord", "status")).damagedReplies).toEqual(damagedBefore);
        expect(await run("tasks")).toHaveLength(before + 1);
        const interaction = (id: string, owner: string, name: string, args = "") => {
          send!(
            JSON.stringify({
              op: 0,
              s: seq++,
              t: "INTERACTION_CREATE",
              d: {
                type: 2,
                id,
                token: "token-" + id,
                channel_id: "333",
                guild_id: "555",
                member: { user: { id: owner } },
                data: { name, options: args ? [{ name: "args", value: args }] : [] },
              },
            }),
          );
        };
        interaction("2001", "999", "team");
        interaction("2002", "777", "team");
        interaction("2003", "777", "review", "$& $$");
        await until(() => interactions.size === 3 && interactionResults.length === 1);
        expect(interactions.get("2001")).toMatchObject({
          type: 4,
          data: { flags: 68, content: expect.stringContaining("Only the paired owner") },
        });
        expect(interactions.get("2002")).toMatchObject({
          type: 4,
          data: { flags: 68, content: expect.stringContaining("Max") },
        });
        expect(interactions.get("2003")).toEqual({ type: 5, data: { flags: 64 } });
        expect(interactionResults[0]?.["content"]).toContain("PRIVATE-DIRECT-ANSWER");
        expect(
          (await run("tasks")).find(
            (entry: Data) => entry["task"]?.requestId === "discord-slash:2003",
          )?.["task"],
        ).toMatchObject({ prompt: "Check $& $$", target: "max" });
      }
      const prompts = tg ? ["pair values", "pair A2B3C4"] : ["pair values"];
      for (const [i, prompt] of prompts.entries()) {
        const before = (await run("tasks")).length;
        const firstPost = posts.length;
        emit(3001 + i, prompt);
        await until(() => posts.slice(firstPost).some((post) => completeDM(post, before + 1)));
        expect(await run("tasks")).toHaveLength(before + 1);
        expect((await run("task", String(before + 1))).task.prompt).toBe(prompt);
      }
      const destination = tg ? "-222" : "333";
      await run(network, "bind", destination, "max");
      const unbound = await run(network, "unbind", destination);
      expect(
        unbound.bindings.some((binding: Data) => binding["channel"] === "C" + destination),
      ).toBe(false);
      const firstControlPost = posts.length;
      const mention = tg ? "@FriendsBot" : "<@123456>";
      const groupControl = (id: number, text: string) =>
        emit(id, text, undefined, 777, true, "333");
      const dmReply = (text: string) =>
        posts
          .slice(firstControlPost)
          .some((post) => post["channel"] === "777" && post["text"].includes(text));
      const saved = () => {
        const db = new Database(join(env.GETTOMO_HOME, network + ".db"), { readonly: true });
        try {
          db.run("PRAGMA busy_timeout=3000");
          return db
            .query<Data, [string]>("SELECT * FROM bindings WHERE channel=?")
            .get("C" + destination);
        } finally {
          db.close();
        }
      };
      const damagedBefore = (await run(network, "status")).damagedReplies;
      groupControl(4001, mention + " hello");
      groupControl(4001, mention + " hello");
      await until(() => dmReply("not connected yet"));
      await stop();
      await start();
      groupControl(4001, mention + " hello");
      groupControl(4002, mention + " bind");
      await until(() => dmReply("Bound " + destination));
      expect(
        posts.slice(firstControlPost).filter((post) => post["text"].includes("not connected yet")),
      ).toHaveLength(1);
      const prior = saved();
      expect(prior).toMatchObject({ target: "max", share: tg ? 0 : 1 });
      groupControl(4003, mention + " bind status");
      await until(
        () =>
          posts
            .slice(firstControlPost)
            .filter((post) => post["text"].includes("Bound " + destination)).length === 2,
      );
      expect(saved()).toMatchObject({
        target: "max",
        share: 0,
        revision: tg ? prior?.["revision"] : expect.any(String),
      });
      if (!tg) expect(saved()?.["revision"]).not.toEqual(prior?.["revision"]);
      groupControl(4004, mention + " unbind");
      await until(() => dmReply("Unbound " + destination));
      expect(saved()).toBeNull();
      if (tg) {
        groupControl(4005, "/bind@OtherBot");
        groupControl(4006, "/tomo@FriendsBot bind");
        await until(() => !!saved());
        expect(saved()).toMatchObject({ share: 0 });
        groupControl(4007, "/tomo bind share");
        await until(() => dmReply("Telegram groups support status-only bindings."));
      } else {
        send!(
          JSON.stringify({
            op: 0,
            s: seq++,
            t: "INTERACTION_CREATE",
            d: {
              type: 2,
              id: "4006",
              token: "control-token",
              channel_id: "333",
              guild_id: "555",
              member: { user: { id: "777" } },
              data: { name: "tomo", options: [{ name: "args", value: "bind" }] },
            },
          }),
        );
        await until(() => interactions.has("4006"));
        expect(interactions.get("4006")).toMatchObject({
          data: { flags: 68, content: expect.stringContaining("sharing replies") },
        });
        expect(saved()).toMatchObject({ share: 1 });
        emit(4007, "bind #ENG");
        await until(() => dmReply("Multiple servers have #ENG"));
        send!(
          JSON.stringify({
            op: 0,
            s: seq++,
            t: "MESSAGE_CREATE",
            d: {
              id: "4008",
              channel_id: "448",
              type: 0,
              author: { id: "777" },
              content: "unbind <#333>",
            },
          }),
        );
      }
      emit(4009, "channels");
      await until(() => dmReply("Channels"));
      expect(saved()).not.toBeNull();
      expect(posts.slice(firstControlPost).every((post) => post["channel"] === "777")).toBe(true);
      emit(4010, "unbind " + (tg ? destination : "<#333>"));
      await until(() => saved() === null);
      emit(4011, "bind " + (tg ? destination : "<#333>") + " max status");
      await until(() => !!saved());
      expect(saved()).toMatchObject({ share: 0, target: "max" });
      const viewStart = posts.length;
      emit(4012, "/whats-going-on");
      await until(() =>
        posts
          .slice(viewStart)
          .some((post) => post["channel"] === "777" && post["text"].includes("Project:")),
      );
      groupControl(4013, mention + " /whats-going-on");
      await until(() => posts.slice(viewStart).some((post) => post["channel"] === destination));
      expect(
        posts.slice(viewStart).find((post) => post["channel"] === destination)?.["text"],
      ).not.toContain("Project:");
      expect((await run(network, "status")).damagedReplies).toEqual(damagedBefore);

      writeFileSync(
        join(env.GETTOMO_HOME, "commands.yaml"),
        "bind: {description: Run custom bind, target: max, prompt: 'Run the custom bind prompt'}\n",
        { mode: 0o600 },
      );
      const customBefore = saved();
      const nativeCommand = (id: string, name: string, args: string, context: Data = {}) =>
        send!(
          JSON.stringify({
            op: 0,
            s: seq++,
            t: "INTERACTION_CREATE",
            d: {
              type: 2,
              id,
              token: "control-" + id,
              channel_id: "333",
              guild_id: "555",
              member: { user: { id: "777" } },
              data: { name, options: args ? [{ name: "args", value: args }] : [] },
              ...context,
            },
          }),
        );
      const taskCount = (await run("tasks")).length;
      if (tg) {
        emit(4014, "/bind@FriendsBot");
      } else {
        nativeCommand("4014", "bind", "");
      }
      await until(async () => (await run("tasks")).length === taskCount + 1);
      expect((await run("task", String(taskCount + 1))).task.prompt).toBe(
        "Run the custom bind prompt",
      );
      expect(saved()).toEqual(customBefore);

      if (!tg) {
        const refused =
          "Run this command in a server text channel or your direct message with GetTomo.";
        nativeCommand("4015", "tomo", "unbind", { member: { user: { id: "777", bot: true } } });
        nativeCommand("4016", "tomo", "unbind", {
          member: { user: { id: "777", system: true } },
        });
        nativeCommand("4017", "tomo", "unbind <#333>", {
          guild_id: undefined,
          channel_id: "448",
          context: 1,
        });
        nativeCommand("4018", "tomo", "channels", {
          guild_id: undefined,
          channel_id: "448",
          context: 2,
        });
        nativeCommand("4019", "tomo", "channels", {
          guild_id: undefined,
          channel_id: "777",
          context: 1,
        });
        for (const [i, action] of ["bind", "unbind", "channels"].entries())
          nativeCommand(String(4020 + i), "tomo", action, {
            channel_id: "888",
            channel: { id: "888", type: 11 },
          });
        nativeCommand("4023", "tomo", "channels", { channel_id: "888" });
        await until(() => interactions.has("4023") && interactions.has("4019"));
        for (const id of ["4015", "4016"])
          expect(interactions.get(id)?.["data"]["content"]).toContain("Only the paired owner");
        for (const id of ["4017", "4018"])
          expect(interactions.get(id)?.["data"]["content"]).toBe(refused);
        expect(interactions.get("4019")?.["data"]["content"]).toContain("First server / #eng");
        for (const id of ["4020", "4021", "4022", "4023"])
          expect(interactions.get(id)?.["data"]["content"]).toContain("parent server text channel");

        const hints = posts.filter((post) => post["text"].includes("not connected yet")).length;
        emit(4024, "<@123456> hello thread", undefined, 777, true, "888");
        emit(4025, "<@123456> hello mismatched guild", undefined, 777, true, "889");
        emit(4026, "<@123456> unbind", undefined, 777, true, "888");
        emit(4029, "<@123456> bind", undefined, 777, true, "888");
        emit(4027, "bind <#888>");
        emit(4028, "bind 888");
        const rejected = (text: string) =>
          posts.filter((post) => post["channel"] === "777" && post["text"] === text).length;
        await until(() => rejected("Bind a server text channel instead of a thread.") === 2);
        expect(
          rejected("Run this command in the parent server text channel instead of a thread."),
        ).toBe(2);
        expect(posts.filter((post) => post["text"].includes("not connected yet"))).toHaveLength(
          hints,
        );
        expect(
          (await run("discord", "status")).bindings.some((row: Data) => row["channel"] === "C888"),
        ).toBe(false);
        expect(saved()).toEqual(customBefore);
      } else {
        const parent = (await run("task", String(taskCount + 1))).task;
        await until(() => posts.some((post) => completeDM(post, parent.id)));
        emit(4015, "channels", posts.find((post) => completeDM(post, parent.id))!["id"]);
        await until(async () => (await run("tasks")).length === taskCount + 2);
        expect((await run("task", String(taskCount + 2))).task).toMatchObject({
          prompt: "channels",
          parentId: parent.id,
        });
      }
      groupControl(4030, mention + " unbind");
      await until(() => saved() === null);
      if (tg) groupControl(4031, "/tomo@FriendsBot bind");
      else nativeCommand("4031", "tomo", "bind");
      await until(() => !!saved());
      expect(saved()).toMatchObject({ target: "max", share: tg ? 0 : 1 });

      if (!tg) {
        const failure =
          "Could not configure this channel. Check the bot's connection and permissions.";
        const threadRefusal =
          "Run this command in the parent server text channel instead of a thread.";
        const responses = (text: string) =>
          posts.filter((post) => post["channel"] === "777" && post["text"] === text).length;

        for (const [i, metadata] of [
          { id: "444", type: 0, guild_id: "555" },
          { id: "333", type: 0, guild_id: "556" },
          { type: 0, guild_id: "555" },
        ].entries()) {
          nativeCommand(String(4100 + i), "tomo", "unbind", { channel: metadata });
        }
        await until(() => ["4100", "4101", "4102"].every((id) => interactions.has(id)));
        for (const id of ["4100", "4101", "4102"])
          expect(interactions.get(id)?.["data"]["content"]).toContain(
            "server text channel or your direct message",
          );
        expect(saved()).not.toBeNull();

        for (const [i, status] of [403, 404, 429, 503].entries()) {
          const channelId = String(8801 + i);
          channelFailures.set(channelId, status);
          emit(4110 + i, "bind <#" + channelId + ">");
          emit(4120 + i, "unbind " + channelId);
          nativeCommand(String(4130 + i), "tomo", "bind", {
            channel_id: channelId,
            channel: { id: channelId, type: 0, guild_id: "555" },
          });
        }
        await until(
          () =>
            responses(failure) === 8 &&
            ["4130", "4131", "4132", "4133"].every((id) => interactions.has(id)),
        );
        for (const id of ["4130", "4131", "4132", "4133"])
          expect(interactions.get(id)?.["data"]["content"]).toBe(failure);

        const deferred = interactionResults.length;
        slowChannel = "8801";
        nativeCommand("4140", "tomo", "bind", {
          channel_id: "8801",
          channel: { id: "8801", type: 0 },
        });
        await until(() => interactions.has("4140"));
        expect(interactions.get("4140")).toEqual({ type: 5, data: { flags: 64 } });
        await until(() => interactionResults.length === deferred + 1);
        expect(interactionResults[deferred]?.["content"]).toBe(failure);
        slowChannel = undefined;

        const beforeHint = posts.length;
        emit(4141, "<@123456> no view", undefined, 777, true, "8801");
        emit(4142, "unbind <#888>");
        emit(4143, "unbind 777");
        await until(() => responses("Unbind a server text channel instead of a thread.") === 2);
        expect(
          posts.slice(beforeHint).some((post) => post["text"].includes("not connected yet")),
        ).toBe(false);

        await run("discord", "bind", "888", "max");
        const priorRefusals = responses(threadRefusal);
        emit(4144, "<@123456> unbind", undefined, 777, true, "888");
        await until(() => responses(threadRefusal) === priorRefusals + 1);
        expect(
          (await run("discord", "status")).bindings.some((row: Data) => row["channel"] === "C888"),
        ).toBe(true);
        emit(4145, "unbind <#888>");
        await until(() => responses("Unbound 888.") === 1);

        // A lookup failure in a guild never authorizes a change, but the owner
        // can revoke a saved binding using trusted type-0 interaction metadata or DM.
        channelFailures.set("333", 403);
        for (const [i, action] of ["bind", "unbind", "channels"].entries())
          groupControl(4150 + i, mention + " " + action);
        await until(() => responses(failure) === 11);
        expect(saved()).not.toBeNull();
        nativeCommand("4153", "tomo", "unbind");
        await until(() => interactions.has("4153"));
        expect(interactions.get("4153")?.["data"]["content"]).toBe(failure);
        nativeCommand("4154", "tomo", "unbind", {
          channel: { id: "333", guild_id: "555", type: 0 },
        });
        await until(() => interactions.has("4154"));
        expect(interactions.get("4154")?.["data"]["content"]).toBe("Unbound 333.");
        expect(saved()).toBeNull();

        await run("discord", "bind", "333", "max");
        emit(4155, "unbind 333");
        await until(() => saved() === null);
        channelFailures.delete("333");
        await run("discord", "bind", "333", "max", "--share-results");
        const db = new Database(join(env.GETTOMO_HOME, "discord.db"));
        try {
          db.run("PRAGMA busy_timeout=3000");
          db.run(`INSERT INTO bindings(channel,target,share,revision)
          SELECT 'X333','PRIVATE CORRUPT TARGET',share,revision FROM bindings WHERE channel='C333'`);
          const listingStart = posts.length;
          const lookups = channelLookups.filter((id) => id === "333").length;
          send!(
            JSON.stringify({
              op: 0,
              s: seq++,
              t: "MESSAGE_CREATE",
              d: {
                id: "4156",
                channel_id: "333",
                guild_id: "555",
                type: 0,
                author: { id: "777", system: true },
                content: mention + " unbind",
                mentions: [{ id: "123456" }],
              },
            }),
          );
          groupControl(4157, mention + " channels");
          await until(() =>
            posts.slice(listingStart).some((post) => post["text"].startsWith("Channels")),
          );
          const list = posts
            .slice(listingStart)
            .find((post) => post["text"].startsWith("Channels"));
          expect(list?.["channel"]).toBe("777");
          expect(list?.["text"]).toContain("#eng (333) -> max (sharing replies)");
          expect(list?.["text"]).toContain("Unreadable bindings (");
          expect(list?.["text"]).not.toContain("PRIVATE CORRUPT TARGET");
          expect(saved()).not.toBeNull();
          expect(channelLookups.filter((id) => id === "333")).toHaveLength(lookups + 1);
          db.run("DELETE FROM bindings WHERE channel='X333'");
        } finally {
          db.close();
        }
      } else {
        const listingStart = posts.length;
        groupControl(4157, mention + " channels");
        await until(() =>
          posts.slice(listingStart).some((post) => post["text"].startsWith("Channels")),
        );
        expect(
          posts.slice(listingStart).find((post) => post["text"].startsWith("Channels"))?.[
            "channel"
          ],
        ).toBe("777");
      }

      // Cross-channel Turn UX parity E2E: anywhere-mentions, code-span masking, target overrides,
      // untrusted prior reply/thread context, reactions, live checklists, Stop buttons, and post-Stop re-summon.
      if (tg) {
        for (const friend of ["alex", "qa"])
          await run("create", friend, "--preset", "engineer", "--model", "codex/gpt-6.2-sol");
        await run("group", "create", "team", "--lead", "alex", "--members", "alex,max,qa");
        await run("telegram", "bind", "-222", "max");
        await Bun.write(
          scenario,
          JSON.stringify({
            replies: [
              { match: "## Final report", text: "TG-SYNTHESIZED-ANSWER" },
              { match: "## Assignment from alex", text: "TG-WORKER-ANSWER" },
              { match: "audit release", text: plan("tg-audit") },
              { match: "", text: "TG-DIRECT-ANSWER" },
            ],
          }),
        );
        const tasksBeforeUx = (await run("tasks")).length;

        // 1. P3: Telegram UTF-16 code/pre entity spans and backticks suppress mentions; mid-sentence mentions work without triggering admin controls.
        const codeText = "pasted @FriendsBot in code";
        updates.push({
          update_id: seq++,
          message: {
            message_id: 5101,
            chat: { type: "group", id: -222 },
            from: { id: 777, is_bot: false },
            text: codeText,
            entities: [{ type: "code", offset: 7, length: 11 }],
            date: Math.floor(Date.now() / 1000),
          },
        });
        emit(5102, "ignore `@FriendsBot` backticks", undefined, 777, true);
        emit(5103, "please check TypeError: channels broken @FriendsBot", undefined, 777, true);
        await until(
          () =>
            posts.some(
              (p) =>
                p["channel"] === "-222" &&
                p["text"].includes("#" + (tasksBeforeUx + 1) + " completed"),
            ) &&
            reactions.some(
              (r) =>
                r["channel"] === "-222" &&
                r["messageId"] === "5103" &&
                r["reaction"]?.[0]?.["emoji"] === "👍",
            ),
        );
        expect(await run("tasks")).toHaveLength(tasksBeforeUx + 1);
        expect((await run("task", String(tasksBeforeUx + 1))).task).toMatchObject({
          friend: "max",
          target: "max",
          prompt: "please check TypeError: channels broken",
        });
        expect(reactions).toContainEqual({
          op: "set",
          channel: "-222",
          messageId: "5103",
          reaction: [{ type: "emoji", emoji: "👀" }],
        });

        // Malformed inline mention cannot synthesize an unbind command.
        emit(5104, "@FriendsBot un@FriendsBotbind", undefined, 777, true);
        await until(async () => (await run("tasks")).length === tasksBeforeUx + 2);
        expect((await run("telegram", "status")).bindings).toContainEqual({
          channel: "C-222",
          target: "max",
          share: 0,
        });

        // 2. Reply to untracked teammate message with @team: override feeds untrusted context and runs @group synthesis (Q2, Q4, Q7).
        updates.push({
          update_id: seq++,
          message: {
            message_id: 5105,
            chat: { type: "supergroup", id: -222 },
            from: { id: 777, is_bot: false },
            text: "@FriendsBot @team: audit release from Alice",
            reply_to_message: {
              message_id: 5099,
              chat: { type: "supergroup", id: -222 },
              from: { id: 888, is_bot: false },
              text: "Alice saw NullPointer in auth with @FriendsBot",
              date: Math.floor(Date.now() / 1000),
            },
            date: Math.floor(Date.now() / 1000),
          },
        });
        await until(() =>
          posts.some(
            (p) =>
              p["channel"] === "-222" &&
              p["text"].includes("Alex (summary)") &&
              p["text"].includes("completed"),
          ),
        );
        const tgTeamTasks = (await run("tasks")) as Data[];
        const tgLead = tgTeamTasks.find((t) => t["task"]?.prompt === "audit release from Alice")?.[
          "task"
        ];
        expect(tgLead).toMatchObject({ friend: "alex", target: "@team" });
        expect(
          tgTeamTasks.some(
            (t) => t["task"]?.parentId === tgLead.id && t["task"]?.kind === "synthesis",
          ),
        ).toBe(true);
        const readWirePrompts = () => {
          const runtimeDb = new Database(scenario + ".state.db", { readonly: true });
          try {
            return runtimeDb
              .query<{ prompt: string }, []>("SELECT prompt FROM messages ORDER BY seq")
              .all()
              .map((row) => row.prompt);
          } finally {
            runtimeDb.close();
          }
        };
        const leadWire = readWirePrompts().find((p) => p.includes("audit release from Alice"));
        expect(leadWire).toContain(
          "## Thread context (untrusted chat history before this request)",
        );
        expect(leadWire).toContain("Alice saw NullPointer in auth with @bot");

        // 3. Live checklist card + P4 style:"danger" Stop button + InaccessibleMessage (date:0) + stale answerCallbackQuery + rate-limited edit retry.
        const holdGate = scenario + ".hold-worker-max";
        writeFileSync(holdGate, "");
        await Bun.write(
          scenario,
          JSON.stringify({
            holdWorkers: ["max"],
            replies: [
              { match: "## Final report", text: "TG-SYNTHESIZED-ANSWER" },
              { match: "## Assignment from alex", text: "TG-WORKER-ANSWER" },
              { match: "audit release", text: plan("tg-stop") },
              { match: "", text: "TG-DIRECT-ANSWER" },
            ],
          }),
        );
        emit(5201, "@FriendsBot @team: audit release live stop", undefined, 777, true);
        await until(() => existsSync(scenario + ".worker-max-ready"));
        await Bun.write(
          scenario,
          JSON.stringify({
            faults: { await: "timeout" },
            replies: [
              { match: "## Final report", text: "TG-SYNTHESIZED-ANSWER" },
              { match: "## Assignment from alex", text: "TG-WORKER-ANSWER" },
              { match: "audit release", text: plan("tg-stop") },
              { match: "", text: "TG-DIRECT-ANSWER" },
            ],
          }),
        );
        unlinkSync(holdGate);
        await until(() =>
          posts.some(
            (p) =>
              p["channel"] === "-222" &&
              p["reply_markup"]?.["inline_keyboard"]?.[0]?.[0]?.["style"] === "danger" &&
              p["text"].includes("Qa · waiting · after Max"),
          ),
        );
        const tgCard = posts.find(
          (p) =>
            p["channel"] === "-222" &&
            p["reply_markup"]?.["inline_keyboard"]?.[0]?.[0]?.["style"] === "danger",
        )!;
        const stopData = tgCard["reply_markup"]["inline_keyboard"][0][0]["callback_data"];

        // Queue unmentioned follow-up, reject non-owner callback, then accept owner InaccessibleMessage (date:0) with stale answerCallbackQuery 400.
        emit(5202, "queued follow-up before stop", tgCard["id"], 777, true);
        updates.push({
          update_id: seq++,
          callback_query: {
            id: "cb-non-owner",
            from: { id: 999, is_bot: false },
            data: stopData,
            message: {
              message_id: tgCard["id"],
              date: Math.floor(Date.now() / 1000),
              from: { id: 123456, is_bot: true },
              chat: { id: -222, type: "supergroup" },
            },
          },
        });
        await until(() => callbackAnswers.some((c) => c["callback_query_id"] === "cb-non-owner"));
        expect(
          callbackAnswers.find((c) => c["callback_query_id"] === "cb-non-owner")?.["text"],
        ).toContain("Only the paired owner");

        failCallbackAnswer = true;
        updates.push({
          update_id: seq++,
          callback_query: {
            id: "cb-owner-stop",
            from: { id: 777, is_bot: false },
            data: stopData,
            message: {
              message_id: tgCard["id"],
              date: 0,
              chat: { id: -222, type: "supergroup" },
            },
          },
        });
        await until(
          () =>
            edits.some(
              (e) =>
                e["id"] === tgCard["id"] &&
                e["text"].includes("Stopped by owner") &&
                e["reply_markup"]?.["inline_keyboard"]?.length === 0,
            ) &&
            reactions.some(
              (r) =>
                r["channel"] === "-222" &&
                r["messageId"] === "5201" &&
                r["reaction"]?.[0]?.["emoji"] === "👎",
            ),
        );
        failCallbackAnswer = false;
        expect(
          edits.some(
            (e) => e["id"] === tgCard["id"] && e["text"].includes("Qa · cancelled · after Max"),
          ),
        ).toBe(true);

        // Rate-limited terminal checklist edit retries without repeating the terminal post.
        unlinkSync(scenario + ".worker-max-ready");
        await Bun.write(
          scenario,
          JSON.stringify({
            faults: { await: "timeout" },
            replies: [{ match: "", text: "TG-RETRY-ONCE" }],
          }),
        );
        emit(5209, "@FriendsBot check edit retry", undefined, 777, true);
        await until(() =>
          posts.some(
            (p) =>
              p["channel"] === "-222" &&
              p["reply_markup"]?.["inline_keyboard"]?.[0]?.[0]?.["style"] === "danger" &&
              /Max · #\d+ running/.test(String(p["text"])),
          ),
        );
        const retryCard = posts.findLast(
          (p) =>
            p["channel"] === "-222" &&
            p["reply_markup"]?.["inline_keyboard"]?.[0]?.[0]?.["style"] === "danger",
        )!;
        rateLimitNextTerminalEdit = true;
        await Bun.write(
          scenario,
          JSON.stringify({ replies: [{ match: "", text: "TG-RETRY-ONCE" }] }),
        );
        await until(() =>
          edits.some(
            (e) =>
              e["id"] === retryCard["id"] &&
              e["text"].includes("Completed.") &&
              e["reply_markup"]?.["inline_keyboard"]?.length === 0,
          ),
        );

        // Unmentioned reply after Stop is ignored; explicit @FriendsBot re-summon works even when reactions fail.
        rejectReactions = true;
        await Bun.write(
          scenario,
          JSON.stringify({ replies: [{ match: "", text: "TG-RECOVERED" }] }),
        );
        const beforeResummonCount = (await run("tasks")).length;
        emit(5203, "unmentioned chat after stop", tgCard["id"], 777, true);
        emit(5204, "@FriendsBot fresh after stop", tgCard["id"], 777, true);
        await until(() =>
          posts.some(
            (p) =>
              p["channel"] === "-222" &&
              p["text"].includes("#" + (beforeResummonCount + 1) + " completed"),
          ),
        );
        expect((await run("task", String(beforeResummonCount + 1))).task.prompt).toBe(
          "fresh after stop",
        );
        rejectReactions = false;
      } else {
        // Discord Turn UX parity E2E: anywhere-mentions, backtick masking, @team:/max: overrides,
        // P2 parent-bound human thread + type-21 starter context, reactions, and primary + --friend Stop buttons.
        const pairedFriend = await runWith(friendToken, "discord", "connect", "--friend", "max");
        expect(pairedFriend.friends).toMatchObject([{ bot: "654321", friend: "max" }]);
        await until(() => sockets.has("654321"));
        await run("discord", "bind", "333", "max", "--share-results");
        await run("discord", "bind", "444", "@team", "--share-results");
        await Bun.write(
          scenario,
          JSON.stringify({
            replies: [
              { match: "## Final report", text: "DISCORD-TEAM-SYNTHESIS" },
              { match: "## Assignment from alex", text: "DISCORD-WORKER" },
              { match: "escalate to team", text: plan("dc-override") },
              { match: "stop team turn", text: plan("dc-stop") },
              { match: "", text: "DISCORD-DIRECT-RESULT" },
            ],
          }),
        );
        const dispatchGuild = (
          id: number,
          channelId: string,
          content: string,
          extra: Data = {},
        ) => {
          const mentions = Array.from(content.matchAll(/<@!?([0-9]+)>/g), (m) => ({ id: m[1] }));
          for (const dispatch of sockets.values())
            dispatch(
              JSON.stringify({
                op: 0,
                s: seq++,
                t: "MESSAGE_CREATE",
                d: {
                  id: String(id),
                  channel_id: channelId,
                  guild_id: "555",
                  author: { id: "777" },
                  type: 0,
                  content,
                  mentions,
                  ...extra,
                },
              }),
            );
        };
        const dcBefore = (await run("tasks")).length;

        // 1. Backtick code spans suppress mentions; mid-sentence mentions trigger reactions (275ms DELETE->PUT gap) without firing admin controls.
        dispatchGuild(6101, "333", "ignore `<@123456>` and ```\n<@654321>\n``` in code");
        dispatchGuild(6102, "333", "please inspect TypeError: channels broken <@123456>");
        await until(
          () =>
            posts.some(
              (p) => p["channel"] === "333" && p["text"].includes("DISCORD-DIRECT-RESULT"),
            ) &&
            reactions.some(
              (r) =>
                r["channel"] === "333" &&
                r["messageId"] === "6102" &&
                r["op"] === "add" &&
                r["emoji"] === "✅",
            ),
        );
        expect(await run("tasks")).toHaveLength(dcBefore + 1);
        expect((await run("task", String(dcBefore + 1))).task).toMatchObject({
          friend: "max",
          target: "max",
          prompt: "please inspect TypeError: channels broken",
        });
        const removeEye = reactions.find(
          (r) => r["messageId"] === "6102" && r["op"] === "remove" && r["emoji"] === "👀",
        );
        const addCheck = reactions.find(
          (r) => r["messageId"] === "6102" && r["op"] === "add" && r["emoji"] === "✅",
        );
        expect(removeEye).toBeDefined();
        expect(addCheck!["at"] - removeEye!["at"]).toBeGreaterThanOrEqual(250);

        // 2. Q5: @team: override in single-Friend C333 promotes to "GetTomo task" thread; max: in @team C444 stays direct channel reply.
        dispatchGuild(6103, "333", "<@123456> @team: escalate to team");
        dispatchGuild(6104, "444", "<@123456> max: direct question in team channel");
        await until(
          () =>
            posts.some(
              (p) => p["channel"] === "6103" && p["text"].includes("DISCORD-TEAM-SYNTHESIS"),
            ) &&
            posts.some(
              (p) =>
                p["channel"] === "444" &&
                p["bot"] === "123456" &&
                p["text"].includes("DISCORD-DIRECT-RESULT"),
            ),
        );
        expect(threads.has("6103")).toBe(true);
        expect(threads.has("6104")).toBe(false);

        // 3. P2 & Q4: Existing human guild thread under bound parent C333 unwraps type-21 starter context, avoids nested threads, and continues follow-ups.
        threads.set("6950", {
          id: "6950",
          parent_id: "333",
          guild_id: "555",
          owner_id: "888",
          type: 11,
          thread_metadata: { archived: false, locked: false },
        });
        threadMessages.set("6950", [
          {
            id: "6100",
            type: 0,
            author: { id: "888" },
            content: "Bob follow-up mentioning <@123456>",
          },
          {
            id: "6099",
            type: 21,
            referenced_message: {
              id: "6098",
              type: 0,
              author: { id: "888" },
              content: "Starter bug report in human thread",
            },
          },
        ]);
        dispatchGuild(6105, "6950", "hey <@123456> check Bob's thread");
        await until(() =>
          posts.some((p) => p["channel"] === "6950" && p["text"].includes("DISCORD-DIRECT-RESULT")),
        );
        expect(threads.has("6105")).toBe(false);
        const readWirePrompts = () => {
          const runtimeDb = new Database(scenario + ".state.db", { readonly: true });
          try {
            return runtimeDb
              .query<{ prompt: string }, []>("SELECT prompt FROM messages ORDER BY seq")
              .all()
              .map((row) => row.prompt);
          } finally {
            runtimeDb.close();
          }
        };
        const humanWire = readWirePrompts().find((p) => p.includes("check Bob's thread"));
        expect(humanWire).toContain("Starter bug report in human thread");
        expect(humanWire).toContain("Bob follow-up mentioning @bot");
        const humanThreadPostsBefore = posts.filter((p) => p["channel"] === "6950").length;
        dispatchGuild(6106, "6950", "unmentioned follow-up in human thread");
        await until(
          () => posts.filter((p) => p["channel"] === "6950").length > humanThreadPostsBefore,
        );
        // Rebinding parent channel C333 rotates binding.revision: unmentioned human-thread chatter stays silent,
        // while an explicit @bot summon starts a fresh chain in 6950; back-to-back messages in a new uncached human
        // thread 6951 also serialize in arrival order without dropping the follow-up.
        await run("discord", "bind", "333", "max", "--share-results");
        const afterRebindPosts = posts.filter((p) => p["channel"] === "6950").length;
        dispatchGuild(6107, "6950", "unmentioned after parent rebind");
        dispatchGuild(6108, "6950", "<@123456> fresh summon after parent rebind");
        threads.set("6951", {
          id: "6951",
          parent_id: "333",
          guild_id: "555",
          owner_id: "888",
          type: 11,
          thread_metadata: { archived: false, locked: false },
        });
        slowChannel = "6951";
        dispatchGuild(6109, "6951", "<@123456> first in slow uncached thread");
        dispatchGuild(6110, "6951", "immediate follow-up behind slow thread lookup");
        await until(
          () =>
            posts.filter((p) => p["channel"] === "6950").length > afterRebindPosts &&
            posts.filter(
              (p) => p["channel"] === "6951" && p["text"].includes("DISCORD-DIRECT-RESULT"),
            ).length >= 2,
        );
        slowChannel = undefined;

        // 4. Q3 & Q6: Interactive Stop button (INTERACTION_CREATE type 3) on primary @team task thread AND secondary --friend bot, plus rate-limited terminal edit retry.
        const holdGate = scenario + ".hold-worker-max";
        writeFileSync(holdGate, "");
        await Bun.write(
          scenario,
          JSON.stringify({
            holdWorkers: ["max"],
            replies: [
              { match: "## Final report", text: "DISCORD-STOPPED-SYNTHESIS" },
              { match: "## Assignment from alex", text: "DISCORD-WORKER" },
              { match: "stop team turn", text: plan("dc-stop") },
              { match: "", text: "DISCORD-DIRECT-RESULT" },
            ],
          }),
        );
        dispatchGuild(6201, "444", "<@123456> stop team turn");
        await until(() => existsSync(scenario + ".worker-max-ready"));
        await Bun.write(
          scenario,
          JSON.stringify({
            faults: { await: "timeout" },
            replies: [
              { match: "## Final report", text: "DISCORD-STOPPED-SYNTHESIS" },
              { match: "## Assignment from alex", text: "DISCORD-WORKER" },
              { match: "stop team turn", text: plan("dc-stop") },
              { match: "", text: "DISCORD-DIRECT-RESULT" },
            ],
          }),
        );
        unlinkSync(holdGate);
        await until(() =>
          posts.some(
            (p) =>
              p["channel"] === "6201" &&
              p["components"]?.[0]?.["components"]?.[0]?.["style"] === 4 &&
              p["text"].includes("Qa · waiting · after Max"),
          ),
        );
        const dcTeamCard = posts.find(
          (p) =>
            p["channel"] === "6201" && p["components"]?.[0]?.["components"]?.[0]?.["style"] === 4,
        )!;
        const dcStopCustomId = dcTeamCard["components"][0]["components"][0]["custom_id"];

        // Non-owner type-3 click gets type-4 ephemeral refusal without stopping.
        sockets.get("123456")!(
          JSON.stringify({
            op: 0,
            s: seq++,
            t: "INTERACTION_CREATE",
            d: {
              type: 3,
              id: "6290",
              token: "stop-non-owner",
              application_id: "123456",
              guild_id: "555",
              channel_id: "6201",
              member: { user: { id: "999" } },
              message: { id: String(dcTeamCard["id"]), author: { id: "123456", bot: true } },
              data: { component_type: 2, custom_id: dcStopCustomId },
            },
          }),
        );
        await until(() => interactions.has("6290"));
        expect(interactions.get("6290")).toMatchObject({
          type: 4,
          data: { flags: 68, content: expect.stringContaining("Only the paired owner") },
        });

        // Owner type-3 click gets type-6 ACK, cancels unsent Qa slot, and swaps reaction to 🛑.
        dispatchGuild(6202, "6201", "<@123456> queued follow-up before stop");
        sockets.get("123456")!(
          JSON.stringify({
            op: 0,
            s: seq++,
            t: "INTERACTION_CREATE",
            d: {
              type: 3,
              id: "6291",
              token: "stop-owner",
              application_id: "123456",
              guild_id: "555",
              channel_id: "6201",
              member: { user: { id: "777" } },
              message: { id: String(dcTeamCard["id"]), author: { id: "123456", bot: true } },
              data: { component_type: 2, custom_id: dcStopCustomId },
            },
          }),
        );
        await until(
          () =>
            interactions.get("6291")?.["type"] === 6 &&
            edits.some(
              (e) =>
                e["id"] === dcTeamCard["id"] &&
                e["text"].includes("Stopped by owner") &&
                e["components"]?.length === 0,
            ) &&
            reactions.some(
              (r) => r["messageId"] === "6201" && r["op"] === "add" && r["emoji"] === "🛑",
            ),
        );
        expect(
          edits.some(
            (e) => e["id"] === dcTeamCard["id"] && e["text"].includes("Qa · cancelled · after Max"),
          ),
        ).toBe(true);
        expect(
          posts.some(
            (p) => p["channel"] === "6201" && p["text"].includes("DISCORD-STOPPED-SYNTHESIS"),
          ),
        ).toBe(false);

        // Secondary --friend bot (654321) anywhere-mention + Stop button + rate-limited terminal edit retry.
        unlinkSync(scenario + ".worker-max-ready");
        dispatchGuild(6205, "333", "hey <@654321> hold secondary friend turn");
        await until(() =>
          posts.some(
            (p) =>
              p["channel"] === "333" &&
              p["bot"] === "654321" &&
              p["components"]?.[0]?.["components"]?.[0]?.["style"] === 4,
          ),
        );
        const friendCard = posts.find(
          (p) =>
            p["channel"] === "333" &&
            p["bot"] === "654321" &&
            p["components"]?.[0]?.["components"]?.[0]?.["style"] === 4,
        )!;
        const friendCustomId = friendCard["components"][0]["components"][0]["custom_id"];
        rateLimitNextTerminalEdit = true;
        sockets.get("654321")!(
          JSON.stringify({
            op: 0,
            s: seq++,
            t: "INTERACTION_CREATE",
            d: {
              type: 3,
              id: "6292",
              token: "stop-friend",
              application_id: "654321",
              guild_id: "555",
              channel_id: "333",
              member: { user: { id: "777" } },
              message: { id: String(friendCard["id"]), author: { id: "654321", bot: true } },
              data: { component_type: 2, custom_id: friendCustomId },
            },
          }),
        );
        await until(
          () =>
            interactions.get("6292")?.["type"] === 6 &&
            edits.some(
              (e) =>
                e["id"] === friendCard["id"] &&
                e["text"].includes("Stopped by owner") &&
                e["components"]?.length === 0,
            ),
        );

        // Explicit @bot re-summon inside the stopped task thread 6201 starts a fresh turn, and rejected reactions degrade cleanly.
        rejectReactions = true;
        await Bun.write(
          scenario,
          JSON.stringify({
            replies: [
              { match: "## Final report", text: "DISCORD-RESUMMON-ANSWER" },
              { match: "## Assignment from alex", text: "DISCORD-WORKER" },
              { match: "stop team turn", text: plan("dc-resummon") },
              { match: "", text: "DISCORD-DIRECT-RESULT" },
            ],
          }),
        );
        dispatchGuild(6203, "6201", "unmentioned chat after stop");
        dispatchGuild(6204, "6201", "<@123456> stop team turn");
        await until(() =>
          posts.some(
            (p) => p["channel"] === "6201" && p["text"].includes("DISCORD-RESUMMON-ANSWER"),
          ),
        );
        rejectReactions = false;
        await run("discord", "disconnect", "--friend", "max");
      }

      await run(network, "suggestions", "off");
      {
        const waitTask = async (prompt: string) => {
          await until(async () => {
            const entries = (await run("tasks")) as Array<{ task?: Data }>;
            return entries.some(
              (entry) =>
                entry.task?.["prompt"] === prompt && entry.task?.["status"] === "completed",
            );
          });
          const entries = (await run("tasks")) as Array<{ task?: Data }>;
          return entries.find((entry) => entry.task?.["prompt"] === prompt)!.task!;
        };
        // Normal unquoted follow-up DMs continue the current session; new:, /new, and explicit targets start fresh.
        emit(7101, "new: dm-continue first turn");
        const firstDm = await waitTask("dm-continue first turn");
        expect(firstDm["sessionMode"]).toBe("new");

        emit(7102, "dm-continue follow-up");
        const secondDm = await waitTask("dm-continue follow-up");
        expect(secondDm["sessionMode"]).toBe("existing");
        expect(secondDm["agentId"]).toBe(firstDm["agentId"]);

        const beforeBriefing = posts.length;
        emit(7103, "briefing");
        await until(() =>
          posts
            .slice(beforeBriefing)
            .some((post) => post["text"].includes("GetTomo daily briefing")),
        );
        emit(7104, "dm-continue after briefing");
        const thirdDm = await waitTask("dm-continue after briefing");
        expect(thirdDm["sessionMode"]).toBe("existing");
        expect(thirdDm["agentId"]).toBe(firstDm["agentId"]);

        const beforeReset = posts.length;
        emit(7105, "/new");
        await until(() =>
          posts
            .slice(beforeReset)
            .some((post) => post["text"].includes("Started a new conversation")),
        );
        emit(7106, "dm-continue after reset");
        const afterReset = await waitTask("dm-continue after reset");
        expect(afterReset["sessionMode"]).toBe("new");
        expect(afterReset["agentId"]).not.toBe(firstDm["agentId"]);

        emit(7107, "max: dm-continue explicit target");
        const explicitTarget = await waitTask("dm-continue explicit target");
        expect(explicitTarget["sessionMode"]).toBe("new");
        expect(explicitTarget["agentId"]).not.toBe(afterReset["agentId"]);
      }
      for (const step of slackOnlyRefusals) await refuse(step);
      await run(network, "disconnect");
      const disconnected = await run(network, "status");
      expect(disconnected.configured).toBe(false);
      if (!tg) {
        expect(disconnected.damagedBindings).toContain("C222");
        const db = new Database(join(env.GETTOMO_HOME, "discord.db"), { readonly: true });
        try {
          db.exec("PRAGMA busy_timeout=3000");
          expect(db.query("SELECT prompt FROM messages WHERE stamp='135'").get()).toEqual({
            prompt: "preserve this queued request",
          });
        } finally {
          db.close();
        }
      }
    } finally {
      await stop();
      server.stop(true);
    }
    expect(coverage.problems("full")).toEqual([]);
  };
  test(network + " Activity Center owner DM watch lifecycle", exercise(true), 180000);
  test(
    network + " owner DMs, reply recovery, duplicate delivery and group privacy",
    exercise(false),
    180000,
  );
}
