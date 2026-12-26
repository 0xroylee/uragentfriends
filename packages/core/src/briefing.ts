import { Effect } from "effect";
import { isSdkSpacePrefix, nameProblem, status, type Task } from "./model.ts";
import { HostEnv, Ledger } from "./ports.ts";

type Entry = Pick<Task, "id" | "friend" | "status" | "parentId">;
export interface Briefing {
  asOf: string;
  completed: Entry[];
  failed: Entry[];
  open: Entry[];
  unreadable: number[];
}

// Use recorded turn outcomes, even when Paseo is offline. A lead and its
// workers are distinct turns. Completing a lead does not settle its workers.
const readBriefing = (scope?: { prefix: string; host: string }) =>
  Effect.gen(function* () {
    const asOf = (yield* HostEnv).now();
    const now = Date.parse(asOf);
    const result: Briefing = { asOf, completed: [], failed: [], open: [], unreadable: [] };
    if (scope && (!isSdkSpacePrefix(scope.prefix) || !scope.host)) return result;
    const all = yield* (yield* Ledger).listTasks();
    const entries = scope
      ? all.filter(
          (row) =>
            row._tag === "Task" &&
            row.task.host === scope.host &&
            row.task.requestScope.startsWith(scope.prefix) &&
            row.task.requestId.startsWith(row.task.requestScope + ":"),
        )
      : all;
    const ids = scope
      ? new Set(entries.flatMap((row) => (row._tag === "Task" ? [row.task.id] : [])))
      : undefined;
    for (const row of entries.toReversed()) {
      if (row._tag === "UnreadableTask") {
        result.unreadable.push(row.id);
        continue;
      }
      const { id, friend, status: taskStatus, parentId, updatedAt } = row.task;
      const age = now - Date.parse(updatedAt);
      if (nameProblem("friend", friend) || !Number.isFinite(age)) {
        result.unreadable.push(id);
        continue;
      }
      const entry = {
        id,
        friend,
        status: taskStatus,
        parentId: ids && parentId !== null && !ids.has(parentId) ? null : parentId,
      };
      if (taskStatus === status.completed || taskStatus === status.failed) {
        if (age >= 0 && age < 86400000) result[taskStatus].push(entry);
      } else result.open.push(entry);
    }
    return result;
  });

export const dailyBriefing = readBriefing();

export const spaceBriefing = (prefix: string, host: string) => readBriefing({ prefix, host });

const section = (title: string, entries: Entry[]) => {
  const rows = entries
    .slice(0, 6)
    .map(
      (t) =>
        "#" +
        t.id +
        " [" +
        t.friend +
        "]" +
        (title === "Open" ? " " + t.status : "") +
        (t.parentId ? " (from #" + t.parentId + ")" : ""),
    );
  if (entries.length > rows.length) rows.push("+" + (entries.length - rows.length) + " more");
  return title + " (" + entries.length + ")" + (rows.length ? " · " + rows.join(", ") : "");
};

export function briefingText(data: Briefing) {
  return [
    "GetTomo daily briefing · recorded turns",
    section("Open", data.open),
    "Last 24 hours",
    section("Completed", data.completed),
    section("Failed", data.failed),
    ...(data.unreadable.length
      ? ["Unreadable records: " + data.unreadable.length + ". Check locally."]
      : []),
  ].join("\n");
}
