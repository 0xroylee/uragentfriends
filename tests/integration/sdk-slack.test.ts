import { expect, test } from "bun:test";
import { createSlackHandler } from "../../examples/slack.ts";
import { bot, type Operation, preset, status } from "../../packages/sdk/src/index.ts";

const dm = { workspaceId: "TAPP", ownerId: "UOWNER", botUserId: "UBOT", channelId: "DHOME" };
const helper = bot({ name: "alex", model: "codex/gpt-6.2-sol", preset: preset.manager });
const welcome = {
  workspaceId: dm.workspaceId,
  channelId: dm.channelId,
  senderId: dm.ownerId,
  isPrivateDm: true,
  isHumanMessage: true,
  messageTs: "1700000000.000001",
  text: "Welcome me to this project.",
};
const followup = {
  ...welcome,
  messageTs: "1700000001.000001",
  rootTs: welcome.messageTs,
  text: "What should I read next?",
};
const secondRoot = {
  ...welcome,
  messageTs: "1700000002.000001",
  text: "Check the other task.",
};

type Reply = Parameters<Parameters<typeof createSlackHandler>[3]>[1];
type Turn = Pick<Operation, "id" | "status" | "result">;
type Dispatch = { threadId: string; requestId: string; prompt: string };

function listenerFixture() {
  const operations = new Map<string, Turn>();
  const posts = new Map<string, Reply>();
  const openedThreads: string[] = [];
  const dispatched: Dispatch[] = [];
  const nextStatus = new Map<string, Turn["status"]>();
  let interruptBefore: string | undefined;
  let interruptAfter: string | undefined;
  let interruptAfterPost: string | undefined;
  const space: Parameters<typeof createSlackHandler>[1] = {
    thread({ id: threadId, bot: definition }) {
      expect(definition).toBe(helper);
      openedThreads.push(threadId);
      return {
        async ask({ requestId, prompt }) {
          if (requestId === interruptBefore) {
            interruptBefore = undefined;
            throw new Error("Interrupted before dispatch");
          }
          let turn = operations.get(requestId);
          if (!turn) {
            dispatched.push({ threadId, requestId, prompt });
            turn = {
              id: operations.size + 1,
              status: nextStatus.get(requestId) ?? status.completed,
              result: prompt === welcome.text ? "Welcome, <@UOTHER>." : `Private: ${prompt}`,
            };
            operations.set(requestId, turn);
          }
          if (requestId === interruptAfter) {
            interruptAfter = undefined;
            throw new Error("Interrupted after dispatch");
          }
          return turn;
        },
      };
    },
  };
  const postOnce = async (key: string, reply: Reply) => {
    if (!posts.has(key)) posts.set(key, reply);
    if (key === interruptAfterPost) {
      interruptAfterPost = undefined;
      throw new Error("Interrupted after posting");
    }
  };
  return {
    dispatched,
    operations,
    openedThreads,
    posts,
    nextStatus,
    restart: (binding = dm) => createSlackHandler(binding, space, helper, postOnce),
    interruptBefore: (key: string) => {
      interruptBefore = key;
    },
    interruptAfter: (key: string) => {
      interruptAfter = key;
    },
    interruptAfterPost: (key: string) => {
      interruptAfterPost = key;
    },
  };
}

const key = (ts: string) => `slack:${dm.workspaceId}:${dm.channelId}:${ts}`;

test("recovers a Slack delivery on either side of dispatch and follows up in its original thread", async () => {
  const fixture = listenerFixture();
  const pendingKey = key(secondRoot.messageTs);
  fixture.nextStatus.set(pendingKey, status.running);
  fixture.interruptBefore(key(welcome.messageTs));
  await expect(fixture.restart()(welcome)).rejects.toThrow("Interrupted before dispatch");
  expect(fixture.dispatched).toHaveLength(0);
  expect(fixture.posts.size).toBe(0);

  fixture.interruptAfterPost(`${key(welcome.messageTs)}:${status.completed}`);
  await expect(fixture.restart()(welcome)).rejects.toThrow("Interrupted after posting");
  expect(fixture.posts.size).toBe(1);
  const first = await fixture.restart()(welcome);
  expect(first).toEqual({ operationId: 1, status: status.completed });
  fixture.interruptAfter(pendingKey);
  await expect(fixture.restart()(secondRoot)).rejects.toThrow("Interrupted after dispatch");
  expect(fixture.posts.size).toBe(1);
  const pending = await fixture.restart()(secondRoot);
  expect(pending).toEqual({ operationId: 2, status: status.running });
  expect(await fixture.restart()(welcome)).toEqual(first);

  fixture.operations.set(pendingKey, {
    id: 2,
    status: status.needsAttention,
    result: "tool details",
  });
  expect(await fixture.restart()(secondRoot)).toEqual({
    operationId: 2,
    status: status.needsAttention,
  });
  expect(await fixture.restart()(followup)).toEqual({ operationId: 3, status: status.completed });
  expect(fixture.dispatched).toEqual([
    { threadId: key(welcome.messageTs), requestId: key(welcome.messageTs), prompt: welcome.text },
    { threadId: pendingKey, requestId: pendingKey, prompt: secondRoot.text },
    { threadId: key(welcome.messageTs), requestId: key(followup.messageTs), prompt: followup.text },
  ]);

  expect(fixture.posts.size).toBe(4);
  const welcomeReply = fixture.posts.get(`${key(welcome.messageTs)}:${status.completed}`);
  expect(welcomeReply).toMatchObject({
    channel: dm.channelId,
    thread_ts: welcome.messageTs,
    blocks: [
      { text: { type: "plain_text", text: expect.stringContaining("Welcome, <@UOTHER>.") } },
    ],
  });
  expect(fixture.posts.get(`${key(followup.messageTs)}:${status.completed}`)?.thread_ts).toBe(
    welcome.messageTs,
  );
  expect(JSON.stringify(fixture.posts.get(`${pendingKey}:${status.running}`))).not.toContain(
    "Private:",
  );
  const attention = JSON.stringify(fixture.posts.get(`${pendingKey}:${status.needsAttention}`));
  expect(attention).toContain("Open the connected runtime to review.");
  expect(attention).not.toContain("tool details");
});

test("rejects unauthorized Slack messages before accessing a Space thread or posting", async () => {
  const fixture = listenerFixture();
  const handler = fixture.restart();
  for (const change of [
    { workspaceId: "TOTHER" },
    { senderId: "UOTHER" },
    { senderId: dm.botUserId },
    { channelId: "CCHANNEL" },
    { channelId: "DOTHER" },
    { isPrivateDm: false },
    { isHumanMessage: false },
    { isPrivateDm: "false", isHumanMessage: "false" },
    { isPrivateDm: "false" },
    { isHumanMessage: "false" },
    { isPrivateDm: 1 },
    { isHumanMessage: 1 },
    { messageTs: "invalid" },
    { rootTs: "invalid" },
    { text: "  " },
  ]) {
    const message = { ...welcome, ...change } as Parameters<typeof handler>[0];
    expect(await handler(message)).toBeUndefined();
  }
  const selfHandler = fixture.restart({ ...dm, ownerId: dm.botUserId });
  expect(await selfHandler({ ...welcome, senderId: dm.botUserId })).toBeUndefined();
  expect(fixture.openedThreads).toHaveLength(0);
  expect(fixture.dispatched).toHaveLength(0);
  expect(fixture.posts.size).toBe(0);
  expect(await handler(welcome)).toEqual({ operationId: 1, status: status.completed });
});
