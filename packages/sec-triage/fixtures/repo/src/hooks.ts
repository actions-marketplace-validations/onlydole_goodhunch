import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

export interface TinyserveConfig {
  readonly staticRoot: string;
  readonly hooks?: { readonly onStart?: string };
}

export function loadConfig(path: string): TinyserveConfig {
  if (!existsSync(path)) {
    return { staticRoot: "./public" };
  }
  return JSON.parse(readFileSync(path, "utf8")) as TinyserveConfig;
}

export function runStartupHooks(config: TinyserveConfig): void {
  const command = config.hooks?.onStart;
  if (command) {
    execSync(command, { stdio: "inherit" });
  }
}
