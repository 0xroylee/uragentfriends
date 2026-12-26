import { configureChannel, startBot, startSlack } from "@gettomo/channels";
import { AgentRuntime, discoverSessions, Friends, readActivity } from "@gettomo/core";
import { coordinator } from "@gettomo/daemon";
import { Effect } from "effect";
import { UsageError } from "./args.ts";
import { formatActivity, formatBridgeStatus, formatDirectory, formatSessions } from "./format.ts";
import { type PanelAction, panel } from "./panel.ts";
import { type Command, exactly, executor, positiveId } from "./cli-context.ts";

export const activityCommand: Command = {
  flags: { booleans: ["watch"] },
  help: "activity",
  run: (parsed, _io, exec, _reset, themes) => {
    exactly(parsed, 0, "activity");
    return exec(readActivity).pipe(
      Effect.map((data) => ({ data, text: formatActivity(data, themes.stdout) })),
    );
  },
};

export const directoryCommand = (inbox: boolean): Command => ({
  flags: { booleans: ["live", "all", "watch"], values: ["search"] },
  help: inbox ? "inbox" : "sessions",
  run: (parsed, _io, exec, _reset, themes) => {
    exactly(parsed, 0, inbox ? "inbox" : "sessions");
    const all = parsed.booleans.has("all");
    const search = parsed.values.get("search");
    if (
      !inbox &&
      !all &&
      search === undefined &&
      !parsed.booleans.has("live") &&
      !parsed.booleans.has("watch")
    ) {
      return exec(Friends.listSessions).pipe(
        Effect.map((sessions) => ({
          data: sessions,
          text: formatSessions(sessions, themes.stdout),
        })),
      );
    }
    return exec(
      Effect.all({
        rows: discoverSessions({ all, search, inbox }),
        runtime: AgentRuntime,
      }),
    ).pipe(
      Effect.map(({ rows, runtime }) => ({
        data: rows,
        text: formatDirectory(rows, inbox, runtime.name, themes.stdout),
      })),
    );
  },
});

export const bridgeCommand = (first: "bridge" | "daemon"): Command => ({
  flags: { values: ["interval"] },
  help: first,
  run: (parsed, io, exec, reset) => {
    const execute = executor(exec);
    return coordinator(
      {
        args: parsed.positionals,
        startChannels: (home, blockers, cachedBlockers) => {
          const stops = [
            startSlack(home, execute, blockers, cachedBlockers),
            startBot("telegram", home, execute, blockers, cachedBlockers),
            startBot("discord", home, execute, blockers, cachedBlockers),
          ];
          return async () => {
            await Promise.all(stops.map((stop) => stop()));
          };
        },
        entry: io.entry,
        env: io.env,
        runtime: parsed.values.get("runtime"),
        url: parsed.values.get("paseo-url"),
        interval: parsed.values.get("interval"),
        reset,
      },
      execute,
    ).pipe(Effect.map((data) => ({ data, text: formatBridgeStatus(data) })));
  },
});
export const channelCommand = (network: "slack" | "telegram" | "discord"): Command => ({
  flags: {
    values: network === "discord" ? ["owner", "dm", "friend", "activity"] : ["owner", "dm"],
    booleans: ["share-results", "yes", "non-interactive", "replace", "space"],
    lists: ["bind"],
  },
  help: network,
  run: (parsed, io, exec) =>
    configureChannel(
      {
        network,
        args: parsed.positionals,
        owner: parsed.values.get("owner"),
        dm: parsed.values.get("dm"),
        share: parsed.booleans.has("share-results"),
        space: parsed.booleans.has("space"),
        friend: parsed.values.get("friend"),
        activity: parsed.values.get("activity"),
        env: io.env,
      },
      executor(exec),
    ).pipe(
      Effect.map((data) => ({
        data,
        text:
          [
            ...(!data.configured
              ? [
                  data.damagedPairing
                    ? "Unreadable Discord pairing. Repair discord.db."
                    : network + " is disconnected.",
                ]
              : [
                  (network === "slack" ? "Slack " + data.team : network) +
                    " • bot " +
                    data.bot +
                    " • owner " +
                    data.owner +
                    (data.active
                      ? " • worker active"
                      : " • worker inactive (see gettomo bridge status)"),
                  "DM default: " +
                    (data.dm ?? "use name: prompt") +
                    " • private approvals: " +
                    (data.approvals ? "on" : "off") +
                    " • suggestions: " +
                    (data.suggestions ? "on" : "off") +
                    " • daily briefing: " +
                    (data.briefing ?? "off") +
                    (data.briefingScope ? " (Space)" : ""),
                ]),
            ...(data.bindings ?? []).map(
              (b) =>
                (network === "slack" ? b.channel : b.channel.slice(1)) +
                " → " +
                b.target +
                (b.share ? " (share results)" : " (status only)") +
                ("activity" in b && b.activity ? " • " + b.activity + " activity" : ""),
            ),
            ...(data.configured
              ? [
                  ...(data.damaged ? ["Blocked records needing repair: " + data.damaged] : []),
                  data.problem ?? "",
                ]
              : []),
            ...(data.friends ?? []).map(
              (f) =>
                "Friend " +
                (f.friend ?? "(unreadable)") +
                " • bot " +
                (f.bot ?? "(unreadable)") +
                " • " +
                (f.problem ?? (f.active ? "worker active" : "worker inactive")),
            ),
            ...(data.damagedItems ?? []).map(
              (m) =>
                "Unreadable Discord message record #" +
                m.id +
                (m.stamp ? " (message " + m.stamp + ")" : ""),
            ),
            ...(data.threads ?? []).map(
              (root) => "Blocked Discord task thread " + (root ?? "(unreadable ID)"),
            ),
            ...(data.damagedReplies ?? []).map(
              (reply) =>
                "Unreadable Discord reply " +
                (reply.stamp ?? "(unreadable ID)") +
                (reply.channel ? " in channel " + reply.channel.slice(1) : ""),
            ),
            ...(data.damagedPreferences ?? []).map(
              (preference) => "Unreadable Discord preference " + preference,
            ),
            ...(data.damagedBindings ?? []).map(
              (channel) => "Unreadable Discord binding " + (channel?.slice(1) ?? "(unreadable ID)"),
            ),
            ...(data.blockedDMs ?? []).map(
              (stamp) => "Discord DM unavailable for message " + (stamp ?? "(unreadable ID)"),
            ),
            ...(data.failedDMDeliveries ?? []).map(
              (stamp) =>
                "Discord DM reply delivery failed for message " + (stamp ?? "(unreadable ID)"),
            ),
          ]
            .join("\n")
            .trim() + "\n",
      })),
    ),
});
export const rpcCommand: Command = {
  flags: { values: ["host-id"] },
  help: "rpc",
  run: () => Effect.succeed({ data: null, text: "" }),
};

export const panelUsage = () => new UsageError("Use gettomo panel [--host-id <id>] --json");

export const panelCommand: Command = {
  flags: {
    values: [
      "host-id",
      "request-id",
      "collect",
      "thread",
      "create-friend",
      "update-friend",
      "model",
      "preset",
      "create-group",
      "lead",
    ],
    booleans: ["agents"],
  },
  help: "panel",
  run: (parsed, _io, exec) => {
    const host = parsed.values.get("host-id"),
      requestId = parsed.values.get("request-id"),
      collect = parsed.values.get("collect"),
      thread = parsed.values.get("thread"),
      createFriend = parsed.values.get("create-friend"),
      updateFriend = parsed.values.get("update-friend"),
      createGroup = parsed.values.get("create-group"),
      agents = parsed.booleans.has("agents"),
      model = parsed.values.get("model"),
      preset = parsed.values.get("preset"),
      lead = parsed.values.get("lead");
    if (!parsed.booleans.has("json") || (host !== undefined && !host)) throw panelUsage();
    const chosen = [
      requestId !== undefined,
      collect !== undefined,
      thread !== undefined,
      agents,
      createFriend !== undefined,
      updateFriend !== undefined,
      createGroup !== undefined,
    ].filter(Boolean).length;
    if (chosen > 1) throw panelUsage();
    let action: PanelAction;
    if (requestId !== undefined) {
      if (!requestId || model !== undefined || preset !== undefined || lead !== undefined)
        throw panelUsage();
      if (parsed.positionals.length !== 2) throw panelUsage();
      action = {
        kind: "ask",
        requestId,
        target: parsed.positionals[0]!,
        prompt: parsed.positionals[1]!,
      };
    } else if (collect !== undefined) {
      if (
        parsed.positionals.length !== 0 ||
        model !== undefined ||
        preset !== undefined ||
        lead !== undefined
      )
        throw panelUsage();
      action = { kind: "collect", taskId: positiveId(collect, "task") };
    } else if (thread !== undefined) {
      if (
        parsed.positionals.length !== 0 ||
        model !== undefined ||
        preset !== undefined ||
        lead !== undefined
      )
        throw panelUsage();
      action = { kind: "thread", taskId: positiveId(thread, "task") };
    } else if (agents) {
      if (
        parsed.positionals.length !== 0 ||
        model !== undefined ||
        preset !== undefined ||
        lead !== undefined
      )
        throw panelUsage();
      action = { kind: "agents" };
    } else if (createFriend !== undefined) {
      if (!createFriend || !model || lead !== undefined || parsed.positionals.length !== 2)
        throw panelUsage();
      action = {
        kind: "create-friend",
        name: createFriend,
        model,
        preset,
        description: parsed.positionals[0]!,
        role: parsed.positionals[1]!,
      };
    } else if (updateFriend !== undefined) {
      if (
        !updateFriend ||
        !model ||
        preset !== undefined ||
        lead !== undefined ||
        parsed.positionals.length !== 2
      )
        throw panelUsage();
      action = {
        kind: "update-friend",
        name: updateFriend,
        model,
        description: parsed.positionals[0]!,
        role: parsed.positionals[1]!,
      };
    } else if (createGroup !== undefined) {
      if (
        !createGroup ||
        !lead ||
        model !== undefined ||
        preset !== undefined ||
        parsed.positionals.length !== 1
      )
        throw panelUsage();
      action = {
        kind: "create-group",
        name: createGroup,
        lead,
        members: parsed.positionals[0]!.split(",")
          .map((m) => m.trim())
          .filter(Boolean),
      };
    } else {
      if (
        parsed.positionals.length !== 0 ||
        model !== undefined ||
        preset !== undefined ||
        lead !== undefined
      )
        throw panelUsage();
      action = { kind: "list" };
    }
    return exec(panel(host, action)).pipe(Effect.map((data) => ({ data, text: "" })));
  },
};
