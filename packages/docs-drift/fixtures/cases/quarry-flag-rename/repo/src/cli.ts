import { parseArgs } from "node:util";
import { build } from "./build.ts";

export const USAGE = "quarry build [--output <dir>] [--drafts] [--watch]";

const { values } = parseArgs({
  options: {
    output: { type: "string", default: "dist" },
    drafts: { type: "boolean", default: false },
    watch: { type: "boolean", default: false },
  },
});

await build({
  outDir: values["output"] ?? "dist",
  drafts: values["drafts"] ?? false,
  watch: values.watch ?? false,
});
