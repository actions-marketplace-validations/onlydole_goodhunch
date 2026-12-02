import { Command } from "commander";

export const DEFAULT_PORT = 9090;

export function createCli() {
  const program = new Command("quarry");
  program.command("build").option("--output <dir>", "output directory");
  return program;
}

export function saveLabel() {
  return "Apply & Reload";
}
