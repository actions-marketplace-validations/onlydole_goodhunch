import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface DownloadLimits {
  readonly idleMs: number;
  readonly tarballMs: number;
  readonly commandMs: number;
}

// npm gives up on a dead connection after 250 s of these, and a 15 minute job still has to run the gate.
export const DOWNLOAD_LIMITS: DownloadLimits = { idleMs: 60_000, tarballMs: 300_000, commandMs: 600_000 };

const CONFIG_TIMEOUT_MS = 30_000;
const SAFE_NPM_SPEC = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*@[0-9A-Za-z][0-9A-Za-z.+_-]{0,127}$/;
// npm retries a request that fails before its response starts, but never one that dies mid-body.
const LOST_MID_BODY = /^npm error code (?:ECONNRESET|EIDLETIMEOUT)$/m;

// Output goes to a file because a killed npm can leave a pipe that never closes.
async function runNpm(
  args: readonly string[],
  capture: "stdout" | "stderr",
  file: string,
  timeoutMs: number,
  env?: Record<string, string>,
): Promise<{ readonly ok: boolean; readonly output: string }> {
  const proc = Bun.spawn(["npm", ...args], {
    stdout: "ignore",
    stderr: "ignore",
    [capture]: Bun.file(file),
    env: { ...process.env, ...env },
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const code = await proc.exited;
  return { ok: code === 0, output: readFileSync(file, "utf8") };
}

// npm config ls lists only what an npmrc or the environment set, never npm's defaults.
async function readNpmConfig(): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), "goodhunch-npm-config-"));
  try {
    const { ok, output } = await runNpm(["config", "ls"], "stdout", join(dir, "config.txt"), CONFIG_TIMEOUT_MS);
    return ok ? output : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export type TarballDownloader = (spec: string, destDir: string) => Promise<string | null>;

export function createNpmDownloader(limits: DownloadLimits = DOWNLOAD_LIMITS): TarballDownloader {
  const commandDeadline = performance.now() + limits.commandMs;
  let settings: Promise<string | null> | undefined;

  return async (spec, destDir) => {
    if (!SAFE_NPM_SPEC.test(spec)) return null;
    const config = await (settings ??= readNpmConfig());
    if (performance.now() >= commandDeadline) return null;
    mkdirSync(destDir, { recursive: true });
    const deadline = Math.min(performance.now() + limits.tarballMs, commandDeadline);
    const env = /^fetch-timeout = /m.test(config ?? "") ? undefined : { npm_config_fetch_timeout: String(limits.idleMs) };
    for (let attempt = 1; ; attempt++) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) return null;
      const args = ["pack", "--ignore-scripts", "--loglevel=error", "--pack-destination", destDir, spec];
      const { ok, output } = await runNpm(args, "stderr", join(destDir, "npm-error.log"), remaining, env);
      if (ok) break;
      if (attempt === 2 || !LOST_MID_BODY.test(output)) return null;
    }
    const tgz = readdirSync(destDir).find((f) => f.endsWith(".tgz"));
    return tgz === undefined ? null : join(destDir, tgz);
  };
}
