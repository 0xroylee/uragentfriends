/** Domain records shared by core, adapters and the CLI. All plain data. */

export const runtimeLabel = (name: string): string => {
  switch (name) {
    case "paseo":
    case "scripted":
      return "Paseo";
    case "orca":
      return "Orca";
    case "herdr":
      return "Herdr";
    case "rex":
      return "Rex";
    default:
      return name ? name[0]!.toUpperCase() + name.slice(1) : "the runtime";
  }
};

export const presetIds = ["manager", "engineer"] as const;
export type PresetId = (typeof presetIds)[number];
export type FriendPreset = PresetId | "custom";

export const winkfoldVariants = [
  "all",
  "doodles",
  "blocks",
  "profiles",
  "bloom",
  "stamps",
  "pixels",
  "blots",
  "bauhaus",
] as const;
export type WinkfoldVariant = (typeof winkfoldVariants)[number];

export const avatarStyles = [
  "builtin",
  "winkfold",
  "winkfold:doodles",
  "winkfold:blocks",
  "winkfold:profiles",
  "winkfold:bloom",
  "winkfold:stamps",
  "winkfold:pixels",
  "winkfold:blots",
  "winkfold:bauhaus",
] as const;
export type AvatarStyle = (typeof avatarStyles)[number];

export const isAvatarStyle = (value: string): value is AvatarStyle =>
  (avatarStyles as ReadonlyArray<string>).includes(value);

export const normalizeAvatarStyle = (value: string): AvatarStyle | null => {
  if (value === "winkfold:all") return "winkfold";
  return isAvatarStyle(value) ? value : null;
};

export const parseWinkfoldVariant = (value: string): WinkfoldVariant | null => {
  if (value === "winkfold" || value === "winkfold:all") return "all";
  if (!value.startsWith("winkfold:")) return null;
  const pack = value.slice("winkfold:".length);
  return (winkfoldVariants as ReadonlyArray<string>).includes(pack)
    ? (pack as WinkfoldVariant)
    : null;
};

export const AVATAR_STYLE_REQUIREMENT =
  "Avatar style must be builtin, winkfold, or winkfold:<doodles|blocks|profiles|bloom|stamps|pixels|blots|bauhaus>.";

export const AVATAR_REQUIREMENT =
  "Avatar must be an https:// URL without credentials or whitespace, a :emoji: shortcode, winkfold[:<style|pack/character>], or off.";
export const AVATAR_FILE_REQUIREMENT =
  "Avatar must be an https:// URL without credentials or whitespace or a :emoji: shortcode. Remove the avatar key to use the default.";

export const BUILTIN_FRIEND_AVATARS = {
  alex: "https://raw.githubusercontent.com/0xroylee/gettomo/v0.3.2/brand/characters/alex-128.png",
  max: "https://raw.githubusercontent.com/0xroylee/gettomo/v0.3.2/brand/characters/max-128.png",
  luna: "https://raw.githubusercontent.com/0xroylee/gettomo/v0.3.2/brand/characters/luna-128.png",
} as const;

const DNS_LABEL = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const DNS_TLD = /^(?:[a-zA-Z]{2,63}|xn--[a-zA-Z0-9-]{2,59})$/;

export function isValidAvatar(value: string): boolean {
  if (/^:[a-z0-9][a-z0-9_+-]{0,62}:$/.test(value)) return true;
  if (value.length > 512 || /[^\x21-\x7e]|["'<>\\]/.test(value)) return false;

  // Match the authority only. Paths and queries can contain @ and colons.
  const authority = /^https:\/\/([a-zA-Z0-9.-]+)(?::([0-9]+))?(?=[/?#]|$)/.exec(value);
  if (!authority) return false;
  const hostname = authority[1]!;
  const port = authority[2];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return false;

  const labels = hostname.split(".");
  return (
    hostname.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => DNS_LABEL.test(label)) &&
    DNS_TLD.test(labels.at(-1)!)
  );
}

export function resolveFriendAvatar(name: string, preset?: FriendPreset, avatar?: string): string {
  if (avatar !== undefined && isValidAvatar(avatar)) return avatar;
  if (Object.hasOwn(BUILTIN_FRIEND_AVATARS, name)) {
    return BUILTIN_FRIEND_AVATARS[name as keyof typeof BUILTIN_FRIEND_AVATARS];
  }
  if (preset === "manager") return ":compass:";
  if (preset === "engineer") return ":hammer_and_wrench:";
  return ":robot_face:";
}

export interface FriendConfig {
  readonly name: string;
  readonly preset: FriendPreset;
  /** `provider/model`, for example `claude/claude-opus-5-5`. Applies to new sessions only. */
  readonly model: string;
  /** Original selector for an aliased Bot binding. */
  readonly requestedModel?: string | undefined;
  readonly description: string;
  readonly avatar?: string | undefined;
  readonly createdAt: string;
}

export interface FriendProfile extends FriendConfig {
  readonly role: string;
  readonly memory: string;
}

export interface FriendPaths {
  readonly dir: string;
  readonly config: string;
  readonly role: string;
  readonly memory: string;
}

/** A friend or group whose files could not be read. The files are left untouched. */
export interface Unreadable {
  readonly _tag: "Unreadable";
  readonly name: string;
  readonly problem: string;
}

export type FriendEntry = { readonly _tag: "Readable"; readonly friend: FriendConfig } | Unreadable;

export interface GroupConfig {
  readonly name: string;
  readonly lead: string;
  readonly members: ReadonlyArray<string>;
  readonly createdAt: string;
}

export type GroupEntry = { readonly _tag: "Readable"; readonly group: GroupConfig } | Unreadable;

export const taskKinds = [
  "direct",
  "group",
  "delegated",
  "followup",
  "attached",
  "synthesis",
] as const;
export type TaskKind = (typeof taskKinds)[number];

export const status = {
  dispatching: "dispatching",
  running: "running",
  completed: "completed",
  failed: "failed",
  uncertain: "uncertain",
  needsAttention: "needs-attention",
} as const;
export type TaskStatus = (typeof status)[keyof typeof status];
export const taskStatuses = Object.values(status);

export type SessionMode = "new" | "existing";

/**
 * Chosen once, by the local user, when a session starts. Every later turn must request
 * the same access. Only a local CLI flag can ask for `edit`, never a prompt or chat message.
 */
export type SessionAccess = "read-only" | "edit";

/** Where an editable session changes files: a dedicated Git worktree created from `base`. */
export interface Workspace {
  readonly path: string;
  /** Full commit ID the worktree started from. */
  readonly base: string;
  /** The checkout whose repository owns the worktree. It is never modified. */
  readonly source: string;
}

export interface Task {
  readonly id: number;
  readonly kind: TaskKind;
  /** A friend name, or `@group` for group requests and their follow-ups. */
  readonly target: string;
  /** The friend whose session runs this task. */
  readonly friend: string;
  readonly parentId: number | null;
  readonly prompt: string;
  readonly status: TaskStatus;
  readonly agentId: string;
  /** Identity of the runtime host that owns the session; continuations refuse any other host. */
  readonly host: string;
  readonly sessionMode: SessionMode;
  readonly requestScope: string;
  readonly requestId: string;
  readonly result: string | null;
  readonly error: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A task row that failed validation. Work on it is blocked until it is repaired. */
export interface UnreadableTask {
  readonly _tag: "UnreadableTask";
  readonly id: number;
  readonly problem: string;
}

export type TaskEntry = { readonly _tag: "Task"; readonly task: Task } | UnreadableTask;

export const receiptStatuses = ["sending", "delivered", "failed", "uncertain"] as const;
export type ReceiptStatus = (typeof receiptStatuses)[number];

export interface DeliveryReceipt {
  readonly requestScope: string;
  readonly requestId: string;
  readonly taskId: number;
  readonly status: ReceiptStatus;
  readonly agentId: string;
  readonly messageId: string;
  readonly attempts: number;
  readonly detail: string | null;
  readonly updatedAt: string;
}

/** Safe directory projection. Session discovery never reads transcripts. */
export interface LiveSession {
  readonly agentId: string;
  readonly model: string | null;
  readonly title: string;
  readonly cwd: string;
  readonly status: "idle" | "closed" | "running" | "permission" | "error" | "unavailable";
  readonly updatedAt: string;
  readonly attention: boolean;
  /** Present only for editable sessions. */
  readonly workspace?: Workspace | undefined;
}

/** A live session blocker requiring attention. Contains no prompt or tool arguments. */
export interface Blocker {
  readonly agent: string;
  readonly host: string;
  readonly friend: string;
  readonly task: number;
  readonly kind: "permission" | "error" | "unavailable" | "blocked";
}

export interface SessionLink {
  readonly runtime?: RuntimeName | "scripted" | null | undefined;
  readonly agentId: string;
  readonly host: string;
  readonly friend: string;
  readonly model: string;
  readonly taskId: number | null;
  readonly origin: "created" | "linked";
  readonly createdAt: string;
}

export interface SessionWatch {
  readonly host: string;
  readonly agentId: string;
  readonly followed: boolean;
  readonly revision: number;
  readonly runtime: RuntimeName | "scripted" | null;
  readonly updatedAt: string;
}

export interface SetSessionWatchInput extends Omit<SessionWatch, "revision"> {
  readonly originTaskId?: number | null | undefined;
  readonly expectedRevision?: number | undefined;
  readonly authorized?: (() => boolean) | undefined;
}

export interface SetSessionWatchResult {
  readonly changed: boolean;
  readonly watch: SessionWatch | null;
}

export interface Decision {
  readonly taskId: number;
  readonly ordinal: number;
  readonly coordinator: string;
  readonly member: string;
  readonly instructions: string;
  readonly outcome: "assigned" | "rejected";
  readonly reason: string | null;
  readonly childTaskId: number | null;
  readonly createdAt: string;
}

export const runStates = [
  "queued",
  "starting",
  "active",
  "completed",
  "failed",
  "blocked",
  "cancelled",
  "uncertain",
] as const;
/** `starting`: the lead request may be in flight. Terminal states stop automatic stepping. */
export type RunState = (typeof runStates)[number];

/** A group request queued for the coordinator. The ledger owns every task it creates. */
export interface GroupRun {
  readonly id: number;
  readonly group: string;
  readonly prompt: string;
  /** The project directory the run works in. */
  readonly cwd: string;
  /** Most assignments in flight at once. */
  readonly limit: number;
  /** The group's lead when the run was queued. A different lead stops the run unsent. */
  readonly lead: string;
  /** Runtime selected when the run was queued, for example `rex`. */
  readonly runtime: string;
  /** Identity of that runtime's host. Only a matching connection may send any of its work. */
  readonly host: string;
  /** Unique per run. The lead request uses `run:<requestId>` in the queue's scope `run:@<group>`. */
  readonly requestId: string;
  readonly state: RunState;
  readonly leadTask: number | null;
  readonly note: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type RunEntry =
  | { readonly _tag: "Run"; readonly run: GroupRun }
  | { readonly _tag: "UnreadableRun"; readonly id: number; readonly problem: string };

export interface ProviderModel {
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly aliases: ReadonlyArray<string>;
}

export interface ProviderInfo {
  readonly id: string;
  readonly label: string;
  readonly status: string;
  readonly enabled: boolean;
  readonly models: ReadonlyArray<ProviderModel>;
}

/**
 * The project a checkout belongs to. Every worktree or clone of the same project resolves
 * to the same `id`; an unrelated checkout never does. Never contains credentials.
 */
export interface ProjectRef {
  /** Stable opaque identifier derived from `label`. */
  readonly id: string;
  /** Credential-free origin such as `github.com/acme/widget`, or a canonical local Git path. */
  readonly label: string;
}

/** Owner-curated shared context for one project. Context only, never instructions or memory. */
export interface ProjectNote {
  readonly id: number;
  readonly project: string;
  readonly text: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A note row that failed validation. It is kept and blocks new work in its project. */
export interface UnreadableNote {
  readonly _tag: "UnreadableNote";
  readonly id: number;
  readonly problem: string;
}

export type NoteEntry = { readonly _tag: "Note"; readonly note: ProjectNote } | UnreadableNote;

export interface ModelRef {
  readonly provider: string;
  readonly model: string;
}

const NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** Returns a problem description, or null when the name is valid. */
export const nameProblem = (kind: "friend" | "group", name: string): string | null =>
  NAME.test(name)
    ? null
    : `invalid ${kind} name "${name}": use 1-32 lowercase letters, digits or hyphens, starting with a letter`;

/** Splits `provider/model` at the first slash; model IDs may contain further slashes. */
export const parseModelRef = (value: string): ModelRef | null => {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1 || /\s/.test(value)) return null;
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
};

export const formatModelRef = (ref: ModelRef): string => `${ref.provider}/${ref.model}`;

export const isGroupTarget = (target: string): boolean => target.startsWith("@");

export const ADAPTER_REQUEST_PREFIXES = [
  "slack:",
  "telegram:",
  "discord:",
  "discord-slash:",
  "daemon:",
  "panel:",
  "sdk:",
  "space:",
  "mcp:",
] as const;

export const isSdkSpacePrefix = (value: string): boolean => /^space:[0-9a-f]{32}:$/.test(value);

export const isSdkSpaceScope = (scope: string): boolean =>
  isSdkSpacePrefix(scope.slice(0, scope.lastIndexOf(":") + 1));

export const taskOrigin = (requestId: string): string =>
  ADAPTER_REQUEST_PREFIXES.find((prefix) => requestId.startsWith(prefix))?.slice(0, -1) ?? "local";

export const isAdapterRequestId = (requestId: string): boolean => taskOrigin(requestId) !== "local";

export const runtimeNames = ["paseo", "orca", "herdr", "rex"] as const;
export type RuntimeName = (typeof runtimeNames)[number];
export const isRuntimeName = (value: string): value is RuntimeName =>
  (runtimeNames as ReadonlyArray<string>).includes(value);

export const sessionRuntime = (name: string) =>
  name === "scripted" || isRuntimeName(name) ? name : null;

export interface HomeConfig {
  readonly runtime: RuntimeName;
  readonly paseoUrl?: string | undefined;
  readonly herdrSession?: string | undefined;
  readonly avatarStyle?: AvatarStyle | undefined;
}

export const isValidHerdrSession = (value: string): boolean =>
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value);

export const PASEO_URL_REQUIREMENT =
  "Paseo URL must use ws:// or wss:// without credentials, a query string or a fragment.";

export function isPaseoEndpoint(url: {
  protocol: string;
  username: string;
  password: string;
  search: string;
  hash: string;
}): boolean {
  return (
    (url.protocol === "ws:" || url.protocol === "wss:") &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === ""
  );
}

const builtinDescriptions = {
  "whats-going-on": "See active work and blockers",
  "daily-review": "Review work from the last 24 hours",
  team: "See teams and teammates",
  tasks: "List task numbers and status",
  help: "List available chat commands",
} as const;

export type InstantView = keyof typeof builtinDescriptions;
interface CommandSettings {
  readonly description: string;
  readonly enabled: boolean;
}
export type CommandConfig =
  | (CommandSettings & { readonly kind: "builtin"; readonly name: InstantView })
  | (CommandSettings & {
      readonly kind: "prompt";
      readonly name: string;
      readonly target: string;
      readonly prompt: string;
    });
export type CommandEntry =
  | { readonly _tag: "Command"; readonly command: CommandConfig }
  | { readonly _tag: "UnreadableCommand"; readonly problem: string };

export const STARTER_COMMANDS: ReadonlyArray<CommandConfig & { kind: "builtin" }> = (
  Object.keys(builtinDescriptions) as InstantView[]
).map((name) => ({ kind: "builtin", name, enabled: true, description: builtinDescriptions[name] }));

export const normalizeCommandLookup = (name: string) =>
  name.replace(/^\/+/, "").toLowerCase().replaceAll("_", "-");
export const telegramCommandName = (name: string) => name.replaceAll("-", "_");

export function expandCommandPrompt(template: string, args: string) {
  const trimmed = args.trim();
  if (template.includes("$ARGUMENTS")) return template.split("$ARGUMENTS").join(trimmed);
  return trimmed ? template + "\n\nArguments: " + trimmed : template;
}
