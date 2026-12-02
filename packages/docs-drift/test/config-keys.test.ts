import { describe, expect, test } from "bun:test";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { snapshotFromRecord } from "../src/repo.ts";
import { isStaticDataCatalogPath } from "../src/surface.ts";
import { fileDiff } from "./helpers.ts";

type ConfigChange = { kind: "config_key_changed"; change_type: string; old_key: string | null; new_key: string | null; file: string };

function configChanges(diff: string, repo: Record<string, string>): ConfigChange[] {
  return analyzeDeterministic(diff, snapshotFromRecord(repo)).surfaceChanges.filter(
    (c): c is Extract<typeof c, { kind: "config_key_changed" }> => c.kind === "config_key_changed",
  ) as ConfigChange[];
}

const SERVER_GO = (withFlag: boolean) =>
  [
    "package server",
    "",
    'import "flag"',
    "",
    "type ServerConfig struct {",
    '\tPort int `yaml:"port"`',
    '\tTimeout string `yaml:"timeout"`',
    "}",
    "",
    "func registerFlags() {",
    ...(withFlag ? ['\tflag.String("port", "8080", "Listen port")'] : []),
    '\tflag.Bool("verbose", false, "Verbose output")',
    "}",
    "",
  ].join("\n");

describe("Go config tags beside same-file CLI flags", () => {
  test("adding a CLI flag beside an unchanged yaml tag invents no config removal", () => {
    const diff = fileDiff("internal/server/config.go", [], ['\tflag.String("port", "8080", "Listen port")']);
    const changes = configChanges(diff, { "internal/server/config.go": SERVER_GO(true), "README.md": "Set `port` in config.yaml.\n" });
    expect(changes.filter((c) => c.old_key === "port" || c.new_key === "port")).toEqual([]);
  });

  test("removing a CLI flag beside an unchanged yaml tag invents no config addition", () => {
    const diff = fileDiff("internal/server/config.go", ['\tflag.String("port", "8080", "Listen port")'], []);
    const changes = configChanges(diff, { "internal/server/config.go": SERVER_GO(false) });
    expect(changes.filter((c) => c.old_key === "port" || c.new_key === "port")).toEqual([]);
  });

  test("a real tag removal is still reported, and a tag that mirrors a flag on its own side is not", () => {
    const before = SERVER_GO(true);
    const after = before.replace('\tTimeout string `yaml:"timeout"`\n', "");
    const diff = fileDiff("internal/server/config.go", ['\tTimeout string `yaml:"timeout"`'], []);
    const changes = configChanges(diff, { "internal/server/config.go": after });
    expect(changes.map((c) => [c.change_type, c.old_key])).toEqual([["removed", "timeout"]]);

    const mirrored = fileDiff("internal/server/config.go", ['\tPort int `yaml:"port"`'], []);
    const withoutPort = before.replace('\tPort int `yaml:"port"`\n', "");
    expect(configChanges(mirrored, { "internal/server/config.go": withoutPort }).filter((c) => c.old_key === "port")).toEqual([]);
  });

  test("koanf tags stay out of config keys, even beside a matching CLI flag", () => {
    const text = SERVER_GO(true).replace('\tTimeout string `yaml:"timeout"`', '\tListen string `koanf:"listen_addr"`\n\tPortK int `koanf:"port"`');
    const diff = fileDiff("internal/server/config.go", [], ['\tListen string `koanf:"listen_addr"`', '\tPortK int `koanf:"port"`']);
    const keys = configChanges(diff, { "internal/server/config.go": text }).map((c) => c.new_key);
    expect(keys).not.toContain("listen_addr");
    expect(keys).not.toContain("port");
  });
});

describe("static data catalog paths", () => {
  test("site roots count only at the repository root", () => {
    for (const path of ["microsite/data/plugins/x.yaml", "website/config.yaml", "docs/config.yaml", "documentation/a.yaml", "site/data/a.yaml", "site/content/a.yaml", "app/data/catalog/a.yaml"]) {
      expect(isStaticDataCatalogPath(path)).toBe(true);
    }
    for (const path of ["internal/site/config/server.yaml", "site/config/server.yaml", "pkg/docs/config.yaml", "services/website/config.yaml"]) {
      expect(isStaticDataCatalogPath(path)).toBe(false);
    }
  });

  test("a config file under internal/site/config/ still reports key changes", () => {
    const diff = fileDiff("internal/site/config/server.yaml", ["listen_port: 8080"], ["bind_port: 8080"]);
    const changes = configChanges(diff, { "internal/site/config/server.yaml": "bind_port: 8080\n" });
    expect(changes.map((c) => [c.change_type, c.old_key, c.new_key])).toEqual([["renamed", "listen_port", "bind_port"]]);
  });
});
