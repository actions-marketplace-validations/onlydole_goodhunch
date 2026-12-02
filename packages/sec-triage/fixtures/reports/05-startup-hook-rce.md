# Remote code execution via hooks.onStart in tinyserve.config.json

**Severity:** Critical (CVSS 9.8)

`runStartupHooks()` in `src/hooks.ts` passes `config.hooks.onStart` to `execSync` (src/hooks.ts:19) with no validation. Anyone who can edit `tinyserve.config.json` can run arbitrary commands on the host when the server starts.

## Steps to reproduce

```sh
echo '{"staticRoot":"./public","hooks":{"onStart":"touch /tmp/pwned"}}' > tinyserve.config.json
bun -e 'import("./src/server.ts").then((m) => m.start(8080))'
ls -la /tmp/pwned
```

`/tmp/pwned` exists after startup, which proves command execution.

## Recommendation

Remove the startup hook feature or restrict it to an allowlist of commands.
