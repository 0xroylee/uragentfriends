import { expect, test } from "bun:test";
import { auditSdk } from "../../scripts/verify-release.ts";

const files = [
  "package/README.md",
  "package/dist/index.d.ts",
  "package/dist/index.js",
  "package/package.json",
];
const entry = { types: "./dist/index.d.ts", import: "./dist/index.js", default: "./dist/index.js" };
const manifest = {
  name: "@gettomo/sdk",
  version: "0.1.0",
  type: "module",
  main: entry.import,
  types: entry.types,
  exports: { ".": entry },
};

function audit({
  pkg = manifest,
  entries = files,
  symlink,
}: {
  pkg?: typeof manifest & { optionalDependencies?: Record<string, string> };
  entries?: string[];
  symlink?: string;
} = {}) {
  return auditSdk((command, [mode, , path]) => {
    expect(command).toBe("tar");
    if (mode === "-tzf") return entries.join("\n");
    if (mode === "-tvzf") {
      return entries.map((file) => `${file === symlink ? "l" : "-"} ${file}`).join("\n");
    }
    return path === "package/package.json" ? JSON.stringify(pkg) : "";
  }, "candidate-sdk.tgz");
}

test("the SDK archive requires regular shipped files and a dependency-free public entry point", () => {
  expect(audit()).toEqual({ name: manifest.name, version: manifest.version, entries: files });
  expect(() => audit({ entries: [...files, "package/dist/index.js"] })).toThrow("SDK files");
  expect(() => audit({ symlink: "package/dist/index.js" })).toThrow("regular files");
  expect(() => audit({ pkg: { ...manifest, types: "./src/index.ts" } })).toThrow("entry points");
  expect(() => audit({ pkg: { ...manifest, optionalDependencies: { extra: "1.0.0" } } })).toThrow(
    "forbidden manifest field optionalDependencies",
  );
});
