import { describe, expect, test } from "bun:test";
import { branch, goal, type Operation, parallel, sequence, status } from "../src/index.ts";

const directTurn = { kind: "direct", sessionMode: "new", delivery: "sent" } as const;

function operation(id: number, state: Operation["status"], spaceId = "review-space"): Operation {
  const result = state === status.completed ? `Review ${id}` : null;
  return {
    id,
    spaceId,
    status: state,
    result,
    report: {
      task: {
        id,
        kind: directTurn.kind,
        target: "alex",
        friend: "alex",
        parentId: null,
        prompt: "Review tests",
        status: state,
        agentId: `agent-${id}`,
        host: "host-1",
        sessionMode: directTurn.sessionMode,
        requestScope: "ask:alex",
        requestId: `review:${id}`,
        result,
        error: null,
        createdAt: "2026-12-25T00:00:00.000Z",
        updatedAt: "2026-12-25T00:00:00.000Z",
      },
      delivery: directTurn.delivery,
      error: null,
      assignments: [],
      assignmentProblem: null,
    },
  };
}

describe("@gettomo/sdk workflows", () => {
  test("composes a lazy reusable chain, preserving tuple order and branch types", async () => {
    let currentInventory = operation(1, status.completed);
    const calls: string[] = [];
    const run = sequence(
      (...args: []) => {
        expect(args).toEqual([]);
        calls.push("inventory");
        return currentInventory;
      },
      branch(
        (inventory) => inventory.status === status.completed,
        sequence(
          parallel(
            async (inventory) => {
              await Promise.resolve();
              calls.push("unit");
              return inventory.result?.toUpperCase() ?? "";
            },
            (inventory) => {
              calls.push("integration");
              return inventory.id;
            },
          ),
          ([unit, integration]) => unit.repeat(integration),
          async (summary) => summary.length,
          (length) => length > 0,
        ),
        (inventory) => inventory,
      ),
    );

    expect(calls).toEqual([]);
    const result: boolean | Operation = await run();
    expect(result).toBe(true);
    expect(calls).toEqual(["inventory", "integration", "unit"]);

    currentInventory = operation(1, status.running);
    expect(await run()).toBe(currentInventory);
    expect(calls).toEqual(["inventory", "integration", "unit", "inventory"]);
  });

  test.each([0, 1])(
    "propagates interruption after %i dispatches and lets the caller recover",
    async (recorded) => {
      const interruption = new Error("Connection closed");
      let attempts = 0;
      let effects = 0;
      let summaries = 0;
      let saved: Operation | undefined;
      const dispatch = () => {
        if (saved === undefined) {
          effects += 1;
          saved = operation(1, status.completed);
        }
        return saved;
      };
      const summarize = (review: Operation) => {
        summaries += 1;
        return review.result;
      };
      const run = sequence(async () => {
        attempts += 1;
        if (recorded) dispatch();
        throw interruption;
      }, summarize);

      await expect(run()).rejects.toBe(interruption);
      expect({ attempts, effects, summaries }).toEqual({
        attempts: 1,
        effects: recorded,
        summaries: 0,
      });

      const recover = sequence(dispatch, summarize);
      expect(await recover()).toBe("Review 1");
      expect({ attempts, effects, summaries }).toEqual({ attempts: 1, effects: 1, summaries: 1 });
    },
  );

  test.each([1, 2])(
    "collects pending operation %i and keeps the completed review",
    async (pendingId) => {
      const review = goal({ objective: "Review coverage", externalId: "issue-120" });
      expect(review.objective).toBe("Review coverage");
      expect(review.externalId).toBe("issue-120");
      expect(review.progress.total).toBe(0);

      const calls: number[] = [];
      const ask = (id: number) => {
        calls.push(id);
        return operation(id, id === pendingId ? status.running : status.completed);
      };
      const finish = branch(
        async (reviews: readonly Operation[]) =>
          reviews.every((item) => item.status === status.completed),
        (reviews) => reviews.map((item) => item.result).join("\n"),
        (reviews) => reviews,
      );
      const start = sequence(
        parallel(
          () => ask(1),
          () => ask(2),
        ),
        (reviews) => {
          for (const item of reviews) review.track(item);
          return finish(reviews);
        },
      );

      expect(await start()).toEqual(review.progress.operations);
      const initial = review.progress;
      expect(initial.total).toBe(2);
      expect(initial.counts[status.running]).toBe(1);
      expect(initial.counts[status.completed]).toBe(1);

      const pending = initial.operations.find((item) => item.status === status.running);
      expect(pending?.id).toBe(pendingId);
      const completed = initial.operations.find((item) => item.status === status.completed);
      const resumed = operation(pendingId, status.completed);
      review.track(resumed);
      review.track(resumed);

      expect(review.progress.total).toBe(2);
      expect(review.progress.counts[status.running]).toBe(0);
      expect(review.progress.counts[status.completed]).toBe(2);
      expect(review.progress.operations.find((item) => item.id !== pendingId)).toBe(completed);
      expect(await finish(review.progress.operations)).toBe("Review 1\nReview 2");
      expect(calls).toEqual([1, 2]);
    },
  );

  test("keeps identical operation IDs isolated across Spaces", () => {
    const review = goal({ objective: "Review coverage" });
    const otherReview = goal({ objective: "Review coverage elsewhere" });
    const first = operation(1, status.running);
    const other = operation(1, status.completed, "another-space");
    review.track(first);
    expect(() => review.track(other)).toThrow(TypeError);
    otherReview.track(other);
    expect(review.progress.operations).toEqual([first]);
    expect(otherReview.progress.operations).toEqual([other]);
  });
});
