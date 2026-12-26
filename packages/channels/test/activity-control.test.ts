import { expect, test } from "bun:test";
import {
  FriendsError,
  readActivityCard,
  readInboxCards,
  readRecentCards,
  type ActivityItem,
} from "@gettomo/core";
import {
  ACTIVITY_TOKEN_TTL,
  activityRefusal,
  makeActivityControl,
} from "../src/activity-control.ts";
import type { Execute } from "../src/config.ts";

const item: ActivityItem = {
  taskId: 1,
  originTaskId: 1,
  friend: "max",
  target: "max",
  group: "running",
  reason: "active-turn",
  liveStatus: "running",
  taskStatus: "running",
  origin: "created",
  runtimeLabel: "Scripted",
  updatedAt: "2026-08-01T00:00:00Z",
  revision: 2,
};
const authorized = () => true;
const command = { action: "activity" } as const;
const fixture = () => {
  let timestamp = 0;
  let writes = 0;
  const execute = (async (effect: unknown) => {
    if (effect === readActivityCard(false))
      return { runtimeLabel: "Scripted", counts: {}, followedCount: 0, rows: [] };
    if (effect === readActivityCard(true))
      return {
        runtimeLabel: "Scripted",
        counts: {},
        followedCount: 0,
        rows: Array.from({ length: 9 }, (_, index) => ({
          item: { ...item, taskId: index + 1, originTaskId: index + 1 },
          followed: false,
          handle: {
            host: "host",
            agentId: "agent-" + index,
            originTaskId: index + 1,
            expectedRevision: 2,
          },
        })),
      };
    writes++;
    throw new FriendsError({ code: "conflict", message: "private detail" });
  }) as Execute;
  return {
    control: makeActivityControl(execute, () => timestamp),
    writes: () => writes,
    age: () => {
      timestamp += ACTIVITY_TOKEN_TTL;
    },
  };
};
const card = (result: Awaited<ReturnType<ReturnType<typeof makeActivityControl>["open"]>>) => {
  if (!result || typeof result === "string") throw new Error("Expected Activity card");
  return result;
};
const token = (render: ReturnType<typeof card>, label: string) =>
  render.card.rows.flat().find((button) => button.label === label)!.token;

const refreshed = (result: Parameters<typeof card>[0], stale: string) => {
  expect(result).toMatchObject({
    card: { text: expect.stringContaining("Card refreshed. Choose an action again.") },
  });
  const fresh = token(card(result), "Find sessions");
  expect(fresh).toMatch(/^fa:[a-f0-9]{24}$/);
  expect(fresh).not.toBe(stale);
};

test("Activity pagination, stale CAS refresh, and token replacement are scoped to the card", async () => {
  const { control, writes, age } = fixture();
  const first = card(await control.open("dm", command, authorized));
  expect(first.card.text).toContain("Activity Center · Scripted · Watchlist (0)");
  expect(first.card.text).toContain(
    "Needs you (0) · Running (0) · Waiting (0) · Recently finished (0)",
  );
  const find = token(first, "Find sessions");
  expect(Buffer.byteLength(find)).toBe(27);
  expect(find).toMatch(/^fa:[a-f0-9]{24}$/);
  first.commit("1");
  refreshed(await control.click("another", "1", find, authorized), find);
  refreshed(await control.click("dm", "wrong", find, authorized), find);
  expect(await control.click("dm", "1", find, () => false)).toBeNull();
  const found = card(await control.click("dm", "1", find, authorized));
  found.commit("1");
  expect(found.card.rows).toHaveLength(5);
  expect(found.card.text).not.toContain("#5 [");
  refreshed(await control.click("dm", "1", find, authorized), find);
  const retry = card(await control.click("dm", "1", token(found, "Follow #1"), authorized));
  expect(writes()).toBe(1);
  expect(retry.card.text).toContain("watchlist changed");
  expect(retry.card.text).not.toContain("private detail");
  retry.commit("1");
  const next = card(await control.click("dm", "1", token(retry, "Next >"), authorized));
  expect(next.card.text).toContain("#5 [");
  expect(next.card.text).not.toContain("#9 [");
  next.commit("1");
  const end = card(await control.click("dm", "1", token(next, "Next >"), authorized));
  end.commit("1");
  expect(end.card.rows).toHaveLength(2);
  const expiredWatch = token(end, "Follow #9");
  age();
  refreshed(await control.click("dm", "1", expiredWatch, authorized), expiredWatch);
  expect(writes()).toBe(1);
});

test("Inbox pages stay read-only across refresh, resolution and disconnect", async () => {
  const tasks = Array.from({ length: 5 }, (_, i) => ({
    taskId: i + 1,
    friend: "max",
    nextStep: "Review",
  }));
  const execute = (async (effect: unknown) => {
    expect(effect).toBe(readInboxCards);
    return [{ project: "billing", tasks }];
  }) as Execute;
  const control = makeActivityControl(execute);
  const first = card(await control.open("dm", { action: "inbox" }, authorized));
  first.commit("1");
  expect(first.card.text).not.toContain("#5");
  const click = async (current: typeof first, label: string) => {
    const next = card(await control.click("dm", "1", token(current, label), authorized));
    next.commit("1");
    return next;
  };
  const second = await click(first, "Next >");
  expect(await control.click("dm", "1", token(first, "Next >"), authorized)).toBeNull();
  expect(second.card.text).toContain("billing");
  expect(second.card.text).toContain("#5");
  expect(second.card.text).not.toContain("#1");
  expect(second.card.rows.flat().map((b) => b.label)).toEqual([
    "View details #5",
    "Refresh",
    "Recent results",
    "< Prev",
  ]);
  tasks.pop();
  const clamped = await click(second, "Refresh");
  expect(clamped.card.text).toContain("#1");
  expect(clamped.card.rows.at(-1)!.map((b) => b.label)).toEqual(["Refresh", "Recent results"]);
  control.clear();
  const restored = await click(clamped, "Refresh");
  expect(restored.card.text).toContain("Needs you (4)");
  expect(token(restored, "Refresh")).not.toBe(token(clamped, "Refresh"));
});

test("Inbox reviews edited files and directs revisions to the local CLI", async () => {
  const selection = { taskId: 5, snapshot: "not for chat" };
  const task = { taskId: 5, friend: "max", nextStep: "Review changes", selection };
  const detail = {
    ...task,
    prompt: "Fix login",
    runtime: "Rex",
    status: "completed",
    editable: true,
    canRevise: true,
    result: "Fix " + "x".repeat(500) + "\nTests passed",
  };
  const responses = [detail, { ...detail, changes: ["src/index.ts", "test/index.ts"] }, detail];
  const execute = (async (program: unknown) => {
    if (program === readInboxCards) return [];
    if (program === readRecentCards) return [{ project: "billing", tasks: [task] }];
    return responses.shift();
  }) as Execute;
  const control = makeActivityControl(execute);
  let current = card(await control.open("dm", { action: "inbox" }, authorized));
  current.commit("1");
  const press = async (label: string) => {
    current = card(await control.click("dm", "1", token(current, label), authorized));
    current.commit("1");
    expect(JSON.stringify(current.card)).not.toContain(selection.snapshot);
    return current.card.text;
  };
  await press("Recent results");
  expect(await press("View details #5")).toContain("Reported checks · Tests passed");
  const preview = await press("Review changes");
  expect(preview).toContain("index.ts (file 1)");
  expect(preview).toContain("index.ts (file 2)");
  expect(preview).not.toContain("src/");
  expect(preview).toContain('gettomo deliver preview 5 --check "bun run check"');
  expect(await press("Request revision")).toContain('gettomo resume 5 "your changes" --edit');
  expect(responses).toHaveLength(0);
});

test("Activity retains only the most recent 256 tokens and clears them on disconnect", async () => {
  const { control, writes } = fixture();
  const rendered = [];
  for (let i = 0; i <= 128; i++) {
    const next = card(await control.open("dm", command, authorized));
    next.commit(String(i));
    rendered.push(next);
  }
  const oldest = token(rendered[0]!, "Refresh");
  refreshed(await control.click("dm", "0", oldest, authorized), oldest);
  const last = token(rendered[128]!, "Refresh");
  card(await control.click("dm", "128", last, authorized));
  control.clear();
  refreshed(await control.click("dm", "128", last, authorized), last);
  expect(writes()).toBe(0);
  expect(activityRefusal(false, false, "match")).toContain("primary");
  expect(activityRefusal(true, true, "match")).toContain("new message");
  expect(activityRefusal(true, false, "error")).toContain("connection");
  expect(activityRefusal(true, false, "non-match")).toContain("direct message");
});
