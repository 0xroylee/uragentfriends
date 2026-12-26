import {
  appendFileSync,
  existsSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  AVATAR_FILE_REQUIREMENT,
  type CommandConfig,
  type CommandEntry,
  STARTER_COMMANDS,
  type FriendConfig,
  type FriendEntry,
  type FriendPaths,
  type FriendProfile,
  type FriendRegistry,
  FriendsError,
  type GroupConfig,
  type GroupEntry,
  isValidAvatar,
  memoryHeader,
  nameProblem,
  parseTarget,
  parseModelRef,
} from "@gettomo/core";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, writePrivateFileAtomic } from "@gettomo/platform";
import { Effect } from "effect";

import { readHomeConfig } from "./home-config.ts";
import { rejectDuplicateKeys } from "./yaml-guard.ts";

export { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE };

type RegistryShape = (typeof FriendRegistry)["Service"];

const CONFIG_HEADER = "# Friend settings. Edit freely; 'model' applies to new sessions only.\n";
const MODEL_BINDING_COMMENT = "# gettomo model binding: ";
const GROUP_HEADER = "# Group settings. The lead coordinates; members may receive assignments.\n";

/** Marks a file the user must repair. Carried as an exception so read helpers stay simple. */
class Damaged extends Error {}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

const readText = (path: string, label: string): string => {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw new Damaged(
      `${label} cannot be read (${(error as NodeJS.ErrnoException).code ?? error})`,
    );
  }
  try {
    return strictUtf8.decode(bytes);
  } catch {
    throw new Damaged(`${label} is not valid UTF-8`);
  }
};

const parseYaml = (text: string, label: string): Record<string, unknown> => {
  let data: unknown;
  try {
    data = Bun.YAML.parse(text);
  } catch (error) {
    throw new Damaged(`${label} is not valid YAML (${(error as Error).message})`);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Damaged(`${label} must be a YAML mapping`);
  }
  return data as Record<string, unknown>;
};

const field = (data: Record<string, unknown>, key: string, label: string): string => {
  const value = data[key];
  if (typeof value !== "string") throw new Damaged(`${label} needs a string "${key}"`);
  return value;
};

function parseCommands(source: string): CommandEntry[] {
  // The document is a mapping of names to flat settings mappings.
  rejectDuplicateKeys(source, true);
  const data = parseYaml(source, "commands.yaml");
  const commands = new Map<string, CommandConfig>(STARTER_COMMANDS.map((c) => [c.name, c]));
  for (const [name, value] of Object.entries(data)) {
    const builtin = STARTER_COMMANDS.find((c) => c.name === name);
    if (
      name === "tomo" ||
      nameProblem("friend", name) ||
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    )
      throw new Damaged("Invalid command " + name);
    const settings = value as Record<string, unknown>;
    const allowed = builtin
      ? ["description", "enabled"]
      : ["description", "enabled", "target", "prompt"];
    const { description = builtin?.description, enabled = true, target, prompt } = settings;
    if (
      Object.keys(settings).some((key) => !allowed.includes(key)) ||
      typeof description !== "string" ||
      !description.trim() ||
      [...description].length > 100 ||
      /[\r\n\u0085\u2028\u2029]/.test(description) ||
      typeof enabled !== "boolean"
    )
      throw new Damaged("Invalid settings for " + name);
    if (builtin) commands.set(name, { ...builtin, description, enabled });
    else {
      if (
        typeof target !== "string" ||
        parseTarget(target).problem ||
        typeof prompt !== "string" ||
        !prompt.trim() ||
        [...prompt].length > 8000
      )
        throw new Damaged("Invalid target or prompt for " + name);
      commands.set(name, { kind: "prompt", name, description, enabled, target, prompt });
    }
  }
  return [...commands.values()].map((command) => ({ _tag: "Command", command }));
}

// Keep the binding in the same atomic write as the model, using a YAML comment for older CLIs.
const readRequestedModel = (text: string, model: string): string | undefined => {
  const line = text.split(/\r?\n/, 2)[1];
  if (!line?.startsWith(MODEL_BINDING_COMMENT)) return undefined;
  try {
    const binding: unknown = JSON.parse(line.slice(MODEL_BINDING_COMMENT.length));
    if (!Array.isArray(binding) || binding.length !== 2 || binding[0] !== model) return undefined;
    const selector: unknown = binding[1];
    if (typeof selector !== "string" || selector === model) return undefined;
    const requested = parseModelRef(selector);
    return requested && requested.provider === parseModelRef(model)?.provider
      ? selector
      : undefined;
  } catch {
    return undefined;
  }
};

const parseFriendConfig = (text: string, name: string): FriendConfig => {
  const label = "friend.yaml";
  try {
    rejectDuplicateKeys(text);
  } catch {
    throw new Damaged(`${label} has duplicate or invalid mapping keys`);
  }
  const data = parseYaml(text, label);
  const allowed = ["name", "preset", "model", "description", "avatar", "createdAt"];
  if (Object.keys(data).some((key) => !allowed.includes(key))) {
    throw new Damaged(`${label} has an unknown key`);
  }
  const avatar = data["avatar"];
  if (avatar !== undefined && (typeof avatar !== "string" || !isValidAvatar(avatar))) {
    throw new Damaged(`${label} has an invalid avatar. ${AVATAR_FILE_REQUIREMENT}`);
  }
  const configName = field(data, "name", label);
  if (configName !== name) {
    throw new Damaged(`${label} names "${configName}" but lives in the "${name}" directory`);
  }
  const preset = field(data, "preset", label);
  if (preset !== "manager" && preset !== "engineer" && preset !== "custom") {
    throw new Damaged(`${label} has unknown preset "${preset}"`);
  }
  const model = field(data, "model", label);
  if (parseModelRef(model) === null) {
    throw new Damaged(`${label} model "${model}" is not provider/model`);
  }
  const description = data["description"] ?? "";
  if (typeof description !== "string") throw new Damaged(`${label} description must be a string`);
  const requestedModel = readRequestedModel(text, model);
  return {
    name,
    preset,
    model,
    ...(requestedModel !== undefined ? { requestedModel } : {}),
    description,
    ...(avatar !== undefined ? { avatar } : {}),
    createdAt: field(data, "createdAt", label),
  };
};

const parseGroupConfig = (text: string, name: string): GroupConfig => {
  const label = `groups/${name}.yaml`;
  const data = parseYaml(text, label);
  const groupName = field(data, "name", label);
  if (groupName !== name) throw new Damaged(`${label} names "${groupName}"`);
  const lead = field(data, "lead", label);
  const members = data["members"];
  if (!Array.isArray(members) || members.some((m) => typeof m !== "string")) {
    throw new Damaged(`${label} needs a "members" list of friend names`);
  }
  for (const member of members as Array<string>) {
    if (nameProblem("friend", member) !== null) {
      throw new Damaged(`${label} has invalid member "${member}" (groups contain friends only)`);
    }
  }
  if (!members.includes(lead)) throw new Damaged(`${label} lead "${lead}" is not a member`);
  return {
    name,
    lead,
    members: members as Array<string>,
    createdAt: field(data, "createdAt", label),
  };
};

/** New state is private to the user: directories 0700, files 0600 (POSIX; umask can only narrow it). */
const privateFile = { flag: "wx", mode: PRIVATE_FILE_MODE } as const;

const friendYaml = (config: FriendConfig): string =>
  CONFIG_HEADER +
  (config.requestedModel === undefined
    ? ""
    : `${MODEL_BINDING_COMMENT}${JSON.stringify([config.model, config.requestedModel])}\n`) +
  Bun.YAML.stringify(
    {
      name: config.name,
      preset: config.preset,
      model: config.model,
      description: config.description,
      ...(config.avatar !== undefined ? { avatar: config.avatar } : {}),
      createdAt: config.createdAt,
    },
    null,
    2,
  ) +
  "\n";

const groupYaml = (group: GroupConfig): string =>
  GROUP_HEADER +
  Bun.YAML.stringify(
    { name: group.name, lead: group.lead, members: [...group.members], createdAt: group.createdAt },
    null,
    2,
  ) +
  "\n";

const errnoCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

const storageError = (action: string, error: unknown) =>
  new FriendsError({ code: "storage", message: `cannot ${action}: ${(error as Error).message}` });

const blocked = (kind: string, name: string, problem: string, repair: string) =>
  new FriendsError({
    code: "blocked",
    message: `${kind} "${name}" is unreadable: ${problem}. The file was left unchanged and work that needs it is blocked; ${repair}`,
  });

const entries = (dir: string, accept: (entry: string) => boolean): Array<string> => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => !entry.startsWith(".") && accept(entry))
    .toSorted();
};

/** Friends and groups as editable files under one home directory. */
export const makeFileRegistry = (home: string): RegistryShape => {
  const friendsDir = join(home, "friends");
  const groupsDir = join(home, "groups");
  const paths = (name: string): FriendPaths => {
    const dir = join(friendsDir, name);
    return {
      dir,
      config: join(dir, "friend.yaml"),
      role: join(dir, "ROLE.md"),
      memory: join(dir, "MEMORY.md"),
    };
  };
  const groupPath = (name: string) => join(groupsDir, `${name}.yaml`);

  const loadFriend = (name: string): FriendProfile | "missing" => {
    const p = paths(name);
    if (!existsSync(p.dir)) return "missing";
    if (!statSync(p.dir).isDirectory()) throw new Damaged(`${p.dir} is not a directory`);
    const config = parseFriendConfig(readText(p.config, "friend.yaml"), name);
    const role = readText(p.role, "ROLE.md");
    const memory = existsSync(p.memory) ? readText(p.memory, "MEMORY.md") : memoryHeader(name);
    return { ...config, role, memory };
  };

  const readFriend = (name: string) =>
    Effect.suspend(() => {
      try {
        const loaded = loadFriend(name);
        if (loaded === "missing") {
          return Effect.fail(
            new FriendsError({
              code: "not-found",
              message: `no friend named "${name}". Run 'gettomo list' to see friends.`,
            }),
          );
        }
        return Effect.succeed(loaded);
      } catch (error) {
        if (error instanceof Damaged) {
          return Effect.fail(
            blocked("friend", name, error.message, `repair the files in ${paths(name).dir}.`),
          );
        }
        return Effect.fail(storageError(`read friend "${name}"`, error));
      }
    });

  const loadGroup = (name: string): GroupConfig | "missing" => {
    const path = groupPath(name);
    if (!existsSync(path)) return "missing";
    return parseGroupConfig(readText(path, `groups/${name}.yaml`), name);
  };

  const readGroup = (name: string) =>
    Effect.suspend(() => {
      try {
        const loaded = loadGroup(name);
        if (loaded === "missing") {
          return Effect.fail(
            new FriendsError({
              code: "not-found",
              message: `no group named "${name}". Run 'gettomo group list' to see groups.`,
            }),
          );
        }
        return Effect.succeed(loaded);
      } catch (error) {
        if (error instanceof Damaged) {
          return Effect.fail(blocked("group", name, error.message, `repair ${groupPath(name)}.`));
        }
        return Effect.fail(storageError(`read group "${name}"`, error));
      }
    });

  return {
    home,
    paths,
    groupPath,
    readHomeConfig: () => readHomeConfig(home),
    listCommands: () =>
      Effect.sync((): ReadonlyArray<CommandEntry> => {
        try {
          const path = join(home, "commands.yaml");
          const stat = lstatSync(path, { bigint: false, throwIfNoEntry: false });
          if (!stat) return STARTER_COMMANDS.map((command) => ({ _tag: "Command", command }));
          if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600))
            throw new Damaged("Expected a private regular file");
          return parseCommands(readText(path, "commands.yaml"));
        } catch {
          return [{ _tag: "UnreadableCommand", problem: "Repair it locally." }];
        }
      }),
    init: () =>
      Effect.try({
        try: () => {
          const created: Array<string> = [];
          for (const dir of [home, friendsDir, groupsDir]) {
            if (!existsSync(dir)) {
              mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
              created.push(dir);
            }
          }
          return created;
        },
        catch: (error) => storageError(`create ${home}`, error),
      }),
    listFriends: () =>
      Effect.suspend(() => {
        try {
          const names = entries(friendsDir, (entry) => !entry.endsWith(".tmp"));
          const result: Array<FriendEntry> = [];
          for (const name of names) {
            const problem = nameProblem("friend", name);
            if (problem !== null) {
              result.push({ _tag: "Unreadable", name, problem });
              continue;
            }
            try {
              const loaded = loadFriend(name);
              if (loaded !== "missing") {
                const {
                  role: _role,
                  memory: _memory,
                  requestedModel: _requestedModel,
                  ...friend
                } = loaded;
                result.push({ _tag: "Readable", friend });
              }
            } catch (error) {
              if (!(error instanceof Damaged)) throw error;
              result.push({ _tag: "Unreadable", name, problem: error.message });
            }
          }
          return Effect.succeed(result);
        } catch (error) {
          return Effect.fail(storageError("list friends", error));
        }
      }),
    readFriend,
    createFriend: (profile) =>
      Effect.try({
        try: () => {
          const p = paths(profile.name);
          mkdirSync(friendsDir, { recursive: true, mode: PRIVATE_DIR_MODE });
          mkdirSync(p.dir, { mode: PRIVATE_DIR_MODE });
          writeFileSync(p.config, friendYaml(profile), privateFile);
          writeFileSync(p.role, profile.role, privateFile);
          writeFileSync(p.memory, profile.memory, privateFile);
          return p;
        },
        catch: (error) =>
          errnoCode(error) === "EEXIST"
            ? new FriendsError({
                code: "conflict",
                message: `friend "${profile.name}" already exists (${paths(profile.name).dir})`,
              })
            : storageError(`create friend "${profile.name}"`, error),
      }),
    writeConfig: (config) =>
      Effect.try({
        try: () => writePrivateFileAtomic(paths(config.name).config, friendYaml(config)),
        catch: (error) => storageError(`update friend "${config.name}"`, error),
      }),
    writeRole: (name, role) =>
      Effect.try({
        try: () => writePrivateFileAtomic(paths(name).role, role),
        catch: (error) => storageError(`update the role of "${name}"`, error),
      }),
    appendMemory: (name, line) =>
      Effect.try({
        try: () => {
          const path = paths(name).memory;
          if (!existsSync(path)) {
            writeFileSync(path, `${memoryHeader(name)}- ${line}\n`, privateFile);
            return;
          }
          const current = readFileSync(path, "utf8");
          appendFileSync(
            path,
            `${current.endsWith("\n") || current === "" ? "" : "\n"}- ${line}\n`,
          );
        },
        catch: (error) => storageError(`update the memory of "${name}"`, error),
      }),
    listGroups: () =>
      Effect.suspend(() => {
        try {
          const result: Array<GroupEntry> = [];
          for (const file of entries(groupsDir, (entry) => entry.endsWith(".yaml"))) {
            const name = file.slice(0, -".yaml".length);
            const problem = nameProblem("group", name);
            if (problem !== null) {
              result.push({ _tag: "Unreadable", name, problem });
              continue;
            }
            try {
              const loaded = loadGroup(name);
              if (loaded !== "missing") result.push({ _tag: "Readable", group: loaded });
            } catch (error) {
              if (!(error instanceof Damaged)) throw error;
              result.push({ _tag: "Unreadable", name, problem: error.message });
            }
          }
          return Effect.succeed(result);
        } catch (error) {
          return Effect.fail(storageError("list groups", error));
        }
      }),
    readGroup,
    createGroup: (group) =>
      Effect.try({
        try: () => {
          const path = groupPath(group.name);
          mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR_MODE });
          writeFileSync(path, groupYaml(group), privateFile);
          return path;
        },
        catch: (error) =>
          errnoCode(error) === "EEXIST"
            ? new FriendsError({
                code: "conflict",
                message: `group "${group.name}" already exists`,
              })
            : storageError(`create group "${group.name}"`, error),
      }),
  };
};
