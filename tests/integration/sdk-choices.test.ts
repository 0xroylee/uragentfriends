import { expect, expectTypeOf, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  type Briefing,
  type FriendPreset,
  isPresetId,
  presetIds,
  runtimeNames,
  sessionRuntime,
  status as coreStatus,
  type TaskStatus,
} from "../../packages/core/src/index.ts";
import {
  type CreateTomoClientOptions,
  createTomoClient,
  preset,
  runtime,
  status,
  type TomoBriefing,
  type TomoPreset,
  type TomoTaskStatus,
} from "../../packages/sdk/src/index.ts";
import { sandbox } from "./cli-sandbox.ts";

test("SDK choices match the core runtime, roster and task contracts", () => {
  const runtimes = Object.values(runtime);
  expect(new Set(runtimes)).toEqual(new Set([...runtimeNames, runtime.scripted]));
  for (const value of runtimes) expect(sessionRuntime(value)).toBe(value);
  expect(Object.values(preset).filter(isPresetId)).toEqual([...presetIds]);
  expect(isPresetId(preset.custom)).toBe(false);
  expect(status).toEqual(coreStatus);
  expectTypeOf<TomoTaskStatus>().toEqualTypeOf<TaskStatus>();
  expectTypeOf<TomoPreset>().toEqualTypeOf<FriendPreset>();
  expectTypeOf<Briefing>().toExtend<TomoBriefing>();
});

test("SDK accepts the named runtime and rejects invalid external runtime values", async () => {
  const host = "sdk-choices-host";
  const sb = sandbox({ host });
  const options = {
    cwd: sb.dir,
    command: [process.execPath, join(import.meta.dir, "../../apps/cli/src/main.ts")],
    env: sb.env({}),
    runtime: runtime.scripted,
  } satisfies CreateTomoClientOptions;

  try {
    const client = createTomoClient(options);
    try {
      expect((await client.catalog()).host).toBe(host);
    } finally {
      await client.close();
    }

    for (const value of ["unknown-runtime", runtime.paseo.toUpperCase(), null]) {
      expect(() =>
        createTomoClient({ ...options, runtime: value } as CreateTomoClientOptions),
      ).toThrow("Unsupported runtime selection.");
    }
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});
