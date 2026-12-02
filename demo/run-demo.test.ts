import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDemo, type CliResult, type Exec } from "./run-demo.ts";

type Tool = "docs-drift" | "sec-triage" | "supply-chain";

type Behavior = (args: readonly string[], write: (flag: string, body: unknown) => void) => CliResult;

const ok = (stdout = "ok"): CliResult => ({ status: 0, stdout, stderr: "" });

function argAfter(args: readonly string[], flag: string): string {
  const at = args.indexOf(flag);
  if (at < 0 || at + 1 >= args.length) throw new Error(`double called without ${flag}`);
  return args[at + 1]!;
}

const DEFAULTS: Record<Tool, Behavior> = {
  "docs-drift": (args, write) => {
    write("--json", { mode: args.includes("--stub") ? "stub" : "live", summary: { failedOpen: 0 } });
    write("--markdown", "# docs-drift\n");
    return ok();
  },
  "sec-triage": (_args, write) => {
    write("--out", { result: { decidedBy: "jev" } });
    write("--template-out", "# triage\n");
    return ok("triage summary");
  },
  "supply-chain": (args, write) => {
    write("--json", { exitCode: 0, decision: "auto-merge-safe", jev: { status: "ok" }, xray: args.includes("--xray") ? { status: "ok" } : null });
    return ok("gate summary");
  },
};

function harness(overrides: Partial<Record<Tool, Behavior>> = {}, options: { live?: boolean; outRoot?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "jev-demo-root-"));
  const outRoot = options.outRoot ?? join(root, "out");
  const calls: string[][] = [];
  const exec: Exec = (args) => {
    calls.push([...args]);
    const tool = (["docs-drift", "sec-triage", "supply-chain"] as const).find((t) => args[0] === `packages/${t}/src/cli.ts`);
    if (tool === undefined) throw new Error(`unexpected command ${args.join(" ")}`);
    const write = (flag: string, body: unknown) =>
      writeFileSync(argAfter(args, flag), typeof body === "string" ? body : `${JSON.stringify(body)}\n`);
    return (overrides[tool] ?? DEFAULTS[tool])(args, write);
  };
  const logs: string[] = [];
  const errors: string[] = [];
  const code = runDemo({ root, outRoot, live: options.live ?? false, exec, log: (t) => logs.push(t), error: (t) => errors.push(t) });
  return { code, calls, logs: logs.join("\n"), errors: errors.join("\n"), outRoot };
}

function telemetry(status: number, report: Record<string, unknown>, stderr = ""): Behavior {
  return (args, write) => {
    if (!args.includes("--xray")) return DEFAULTS["supply-chain"](args, write);
    write("--json", report);
    return { status, stdout: "gate summary", stderr };
  };
}

describe("bun run demo validates every case before it reports completion", () => {
  test("all cases pass with fresh, matching reports", () => {
    const run = harness();
    expect(run.code).toBe(0);
    expect(run.errors).toBe("");
    expect(run.logs).toContain("Done");
    expect(run.calls).toHaveLength(5);
  });

  test("a missing report fails the demo", () => {
    const run = harness({ "supply-chain": () => ok() });
    expect(run.code).not.toBe(0);
    expect(run.errors).toContain("no fresh report");
    expect(run.logs).not.toContain("Done");
  });

  test("a stale report from an earlier run is cleared and doesn't count", () => {
    const root = mkdtempSync(join(tmpdir(), "jev-demo-stale-"));
    const outRoot = join(root, "out");
    mkdirSync(outRoot, { recursive: true });
    const stale = join(outRoot, "sec-triage-genuine.json");
    writeFileSync(stale, `${JSON.stringify({ result: { decidedBy: "jev" } })}\n`);
    writeFileSync(join(outRoot, "sec-triage-genuine.md"), "# stale\n");
    const run = harness({ "sec-triage": () => ok() }, { outRoot });
    expect(run.code).not.toBe(0);
    expect(run.errors).toContain("sec-triage genuine: no fresh report");
    expect(existsSync(stale)).toBe(false);
    expect(run.logs).not.toContain("Done");
  });

  test("sec-triage exit 3 means triage failed closed, so the demo exits 3 with stderr", () => {
    const run = harness({
      "sec-triage": (_args, write) => {
        write("--out", { result: { decidedBy: "fail-closed" } });
        write("--template-out", "# triage\n");
        return { status: 3, stdout: "human review", stderr: "jev: request timed out" };
      },
    });
    expect(run.code).toBe(3);
    expect(run.errors).toContain("failed closed");
    expect(run.errors).toContain("jev: request timed out");
    expect(run.calls.filter((c) => c[0] === "packages/supply-chain/src/cli.ts")).toHaveLength(0);
  });

  test("supply-chain failing closed fails the demo even when the exit code matches", () => {
    const run = harness({
      "supply-chain": telemetry(1, { exitCode: 1, decision: "human-review", jev: { status: "failed-closed" }, xray: { status: "skipped" } }, "jev: 503"),
    });
    expect(run.code).toBe(1);
    expect(run.errors).toContain("Jev failed closed");
    expect(run.errors).toContain("jev: 503");
    expect(run.logs).not.toContain("Done");
  });

  test("a supply-chain exit code the fresh report disagrees with fails the demo", () => {
    const run = harness({
      "supply-chain": telemetry(0, { exitCode: 2, decision: "block-and-escalate", jev: { status: "ok" }, xray: { status: "ok" } }),
    });
    expect(run.code).not.toBe(0);
    expect(run.errors).toContain("exited 0, but the report's exitCode is 2");
  });

  test("a requested X-ray that errored fails the demo", () => {
    const run = harness({
      "supply-chain": telemetry(2, { exitCode: 2, decision: "block-and-escalate", jev: { status: "ok" }, xray: { status: "error", error: "ablation timed out" } }),
    });
    expect(run.code).toBe(2);
    expect(run.errors).toContain("X-ray failed (ablation timed out)");
  });

  test("a supply-chain crash propagates its exit code and stderr", () => {
    const run = harness({ "supply-chain": () => ({ status: 70, stdout: "", stderr: "TypeError: boom" }) });
    expect(run.code).toBe(70);
    expect(run.errors).toContain("TypeError: boom");
  });

  test("supply-chain decision exits 1 and 2 pass when the fresh report agrees and Jev didn't fail closed", () => {
    for (const [status, decision] of [
      [1, "human-review"],
      [2, "block-and-escalate"],
    ] as const) {
      const run = harness({ "supply-chain": telemetry(status, { exitCode: status, decision, jev: { status: "ok" }, xray: { status: "ok" } }) });
      expect(run.code).toBe(0);
      expect(run.logs).toContain(`(exit=${status})`);
      expect(run.logs).toContain("Done");
    }
  });

  test("docs-drift failing open in live mode fails the demo", () => {
    const run = harness(
      {
        "docs-drift": (_args, write) => {
          write("--json", { mode: "live", summary: { failedOpen: 2 } });
          write("--markdown", "# docs-drift\n");
          return ok();
        },
      },
      { live: true },
    );
    expect(run.code).not.toBe(0);
    expect(run.errors).toContain("2 Jev check(s) failed open");
    expect(run.calls).toHaveLength(1);
  });

  test("a docs-drift report from the wrong mode fails the demo", () => {
    const run = harness(
      {
        "docs-drift": (_args, write) => {
          write("--json", { mode: "stub", summary: { failedOpen: 0 } });
          write("--markdown", "# docs-drift\n");
          return ok();
        },
      },
      { live: true },
    );
    expect(run.code).not.toBe(0);
    expect(run.errors).toContain("report mode is stub, not live");
  });
});
