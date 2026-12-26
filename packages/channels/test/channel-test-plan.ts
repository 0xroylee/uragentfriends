import type { Test } from "bun:test";
import { CHANNEL_COMMANDS } from "../src/config.ts";

type ErrorCode = number | string;
type Coverage =
  | { kind: "run"; capability?: true }
  | { kind: "expect-error"; code: ErrorCode; reason?: string }
  | { kind: "skip"; reason: string };

export const runs = { kind: "run" } as const;
export const runsCapability = { ...runs, capability: true } as const;
export const expectError = (code: ErrorCode, reason?: string): Coverage => ({
  kind: "expect-error",
  code,
  ...(reason ? { reason } : {}),
});
export const skip = (reason: string): Coverage => ({ kind: "skip", reason });

type Declarations = Readonly<Record<string, Coverage>>;
type Commands = Readonly<Record<string, Readonly<Record<string, { options: readonly string[] }>>>>;
type Step = string | { entry: string; error: ErrorCode };
type Scenario = { name: string; steps: readonly Step[] };

export const httpRefusal = { entry: "live HTTP refusal", error: 403 } as const;
export const foreignSocketUrl = {
  entry: "live foreign Socket Mode URL",
  error: "untrusted",
} as const;
export const activeWebhook = { entry: "live active webhook", error: "webhook" } as const;
export const gatewayRefusal = { entry: "live Gateway refusal", error: 4014 } as const;
export const liveChecks = {
  rest: "live REST",
  delivery: "live delivery",
  turnUx: "live Turn UX",
  cleanup: "live cleanup",
  socketMode: "live Socket Mode",
  testBotApi: "live test Bot API",
  gatewayResume: "live Gateway resume",
  friendGateway: "live Friend Gateway",
} as const;

const common = {
  connect: runs,
  "connect --owner": runs,
  "connect --dm": runs,
  disconnect: runs,
  status: runs,
  bind: runs,
  unbind: runs,
  suggestions: runs,
  briefing: runs,
  "briefing --space": runs,
  [liveChecks.rest]: runsCapability,
  [liveChecks.delivery]: runsCapability,
  [liveChecks.cleanup]: runsCapability,
  [httpRefusal.entry]: expectError(httpRefusal.error),
  "live human owner mention": skip(
    "Requires a real human account to send a mention. Loopback fixtures cover owner handling.",
  ),
};
const declarations = {
  slack: {
    ...common,
    approvals: runs,
    "bind --share-results": runs,
    [liveChecks.socketMode]: runsCapability,
    "live block_actions click": skip("Requires a real human to click an interactive button."),
    [foreignSocketUrl.entry]: expectError(foreignSocketUrl.error),
  },
  telegram: {
    ...common,
    approvals: expectError(2, "Slack-only"),
    "bind --share-results": expectError(2, "Telegram does not share group results"),
    [liveChecks.turnUx]: runsCapability,
    [liveChecks.testBotApi]: runsCapability,
    "live callback_query click": skip("Requires a real human to click an inline Stop button."),
    [activeWebhook.entry]: expectError(activeWebhook.error),
  },
  discord: {
    ...common,
    approvals: expectError(2, "Slack-only"),
    "connect --friend": runs,
    "disconnect --friend": runs,
    "bind --share-results": runs,
    "bind --activity": runs,
    [liveChecks.turnUx]: runsCapability,
    [liveChecks.gatewayResume]: runsCapability,
    [liveChecks.friendGateway]: runsCapability,
    "live INTERACTION_CREATE click": skip(
      "Requires a real human to click a Stop button component.",
    ),
    [gatewayRefusal.entry]: expectError(gatewayRefusal.error),
  },
} satisfies Readonly<Record<keyof typeof CHANNEL_COMMANDS, Declarations>>;

const coverage: Declarations = Object.fromEntries(
  Object.entries(declarations).flatMap(([network, entries]) =>
    Object.entries(entries).map(([entry, declaration]) => [network + " " + entry, declaration]),
  ),
);
const e2eCommands = [
  "connect",
  "connect --owner",
  "connect --dm",
  "disconnect",
  "status",
  "bind",
  "unbind",
  "suggestions",
  "briefing",
  "briefing --space",
];
const liveSteps = [liveChecks.rest, liveChecks.delivery, liveChecks.cleanup, httpRefusal];

type Network = keyof typeof CHANNEL_COMMANDS;
type ChannelScenario = Scenario & { network: Network };
const scenario = (network: Network, name: string, steps: readonly Step[]): ChannelScenario => ({
  network,
  name,
  steps: steps.map((step) => qualified(network, step)),
});
function qualified(network: Network, step: Step): Step {
  return typeof step === "string"
    ? network + " " + step
    : { entry: network + " " + step.entry, error: step.error };
}

export const slackOnlyRefusals = ["approvals"].map((entry) => ({
  entry,
  error: 2,
  args: [entry, "off"],
}));
export const telegramShareRefusal = {
  entry: "bind --share-results",
  error: 2,
  args: ["bind", "-222", "max", "--share-results"],
};
export const cliScenarios = {
  slack: scenario("slack", "slack.test.ts", [...e2eCommands, "approvals", "bind --share-results"]),
  telegram: scenario("telegram", "bots.test.ts (telegram)", [
    ...e2eCommands,
    ...slackOnlyRefusals,
    telegramShareRefusal,
  ]),
  discord: scenario("discord", "bots.test.ts (discord)", [
    ...e2eCommands,
    ...slackOnlyRefusals,
    "connect --friend",
    "disconnect --friend",
    "bind --activity",
    "bind --share-results",
  ]),
};
export const liveScenarios = {
  slack: scenario("slack", "slack-live-smoke.test.ts", [
    ...liveSteps,
    liveChecks.socketMode,
    foreignSocketUrl,
  ]),
  telegram: scenario("telegram", "telegram-live-smoke.test.ts", [
    ...liveSteps,
    liveChecks.turnUx,
    liveChecks.testBotApi,
    activeWebhook,
  ]),
  discord: scenario("discord", "discord-live-smoke.test.ts", [
    ...liveSteps,
    liveChecks.turnUx,
    liveChecks.gatewayResume,
    liveChecks.friendGateway,
    gatewayRefusal,
  ]),
};
const scenarios = [...Object.values(cliScenarios), ...Object.values(liveScenarios)];

function matchesOutcome(a: Step, b: Step) {
  return typeof a === "string" || typeof b === "string"
    ? a === b
    : a.entry === b.entry && a.error === b.error;
}

// Keep all observations so a valid step cannot mask a contradictory outcome.
export function trackScenario({ network, steps }: ChannelScenario) {
  const observed: Step[] = [];
  let registered = 0;
  let executed = 0;
  const register = (count = 1) => {
    registered += count;
  };
  return {
    register,
    executed() {
      executed++;
    },
    scope: () => (executed >= registered ? ("full" as const) : ("observed" as const)),
    tests(test: Test<[]>) {
      return Object.assign(
        (...args: Parameters<Test<[]>>) => {
          register();
          test(...args);
        },
        {
          each: ((rows: readonly unknown[]) => {
            register(rows.length);
            return test.each(rows);
          }) as typeof test.each,
        },
      );
    },
    command(args: readonly string[], code = 0, outcome: "command" | "refusal" = "command") {
      const [actualNetwork, action, ...rest] = args;
      if (actualNetwork !== network || !action) return;
      const command = network + " " + action;
      const options = rest
        .filter((arg) => arg.startsWith("--"))
        .map((option) => command + " " + option);
      // A refused option does not establish that the base action itself was refused.
      const entries = outcome === "refusal" && options.length ? options : [command, ...options];
      for (const entry of entries) observed.push(code === 0 ? entry : { entry, error: code });
    },
    checked(...checks: Step[]) {
      for (const check of checks) observed.push(qualified(network, check));
    },
    problems(scope: "full" | "observed") {
      const problems = new Set<string>();
      for (const step of observed) {
        const entry = typeof step === "string" ? step : step.entry;
        const error = typeof step === "string" ? undefined : step.error;
        const expected = Object.hasOwn(coverage, entry) ? coverage[entry] : undefined;
        if (!expected) problems.add("Observed undeclared entry " + entry);
        else if (expected.kind === "skip") problems.add("Observed skipped entry " + entry);
        else if (expected.kind === "run" && error !== undefined)
          problems.add(entry + " must run but returned error " + error);
        else if (expected.kind === "expect-error" && error !== expected.code)
          problems.add(
            entry +
              " must return error " +
              expected.code +
              (error === undefined ? " but ran successfully" : " but returned " + error),
          );
      }
      if (scope === "full") {
        for (const step of steps) {
          if (!observed.some((check) => matchesOutcome(step, check)))
            problems.add(
              typeof step === "string"
                ? "Missing " + step
                : "Missing " + step.entry + " refusal " + step.error,
            );
        }
      }
      return [...problems];
    },
  };
}

export function planProblems(
  commands: Commands = CHANNEL_COMMANDS,
  declared: Declarations = coverage,
  planned: readonly Scenario[] = scenarios,
): string[] {
  const problems: string[] = [];
  const canonical = new Set<string>();
  for (const [network, actions] of Object.entries(commands)) {
    for (const [action, { options }] of Object.entries(actions)) {
      const command = network + " " + action;
      for (const name of [command, ...options.map((option) => command + " " + option)]) {
        canonical.add(name);
        if (!Object.hasOwn(declared, name)) problems.push("Undeclared command " + name);
        else {
          const expectation = declared[name];
          if (expectation?.kind !== "run" || expectation.capability)
            problems.push("Canonical command must run " + name);
        }
      }
    }
  }

  const reached = new Map<string, (ErrorCode | undefined)[]>();
  for (const { name, steps } of planned) {
    for (const step of steps) {
      const entry = typeof step === "string" ? step : step.entry;
      const errors = reached.get(entry) ?? [];
      errors.push(typeof step === "string" ? undefined : step.error);
      reached.set(entry, errors);
      if (!Object.hasOwn(declared, entry))
        problems.push(name + " reaches undeclared entry " + entry);
      else if (declared[entry]?.kind === "skip")
        problems.push(name + " reaches skipped entry " + entry);
    }
  }
  for (const [entry, expectation] of Object.entries(declared)) {
    if (expectation.kind === "skip") continue;
    if (expectation.kind === "run" && !expectation.capability && !canonical.has(entry))
      problems.push("Non-canonical command declared to run " + entry);
    const errors = reached.get(entry);
    if (!errors) problems.push("Uncovered " + expectation.kind + " entry " + entry);
    else if (expectation.kind === "run" && errors.some((error) => error !== undefined))
      problems.push(entry + " must be reached only by run steps");
    else if (
      expectation.kind === "expect-error" &&
      errors.some((error) => error !== expectation.code)
    )
      problems.push(
        entry + " must be reached only by error-expecting steps for " + expectation.code,
      );
  }
  return problems;
}

if (import.meta.main) {
  const problems = planProblems();
  for (const [network, entries] of Object.entries(declarations)) {
    console.log(network);
    for (const [name, entry] of Object.entries<Coverage>(entries)) {
      const detail = entry.kind === "expect-error" ? " " + entry.code : "";
      console.log(
        "  " +
          entry.kind.padEnd(12) +
          " " +
          name +
          detail +
          ("reason" in entry ? " (" + entry.reason + ")" : ""),
      );
    }
  }
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
}
