import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

export function sdkSpacePrefix(cwd: string, runtime: string, host: string): string {
  const scope = JSON.stringify([realpathSync(cwd), runtime, host]);
  return "space:" + createHash("sha256").update(scope).digest("hex").slice(0, 32) + ":";
}
