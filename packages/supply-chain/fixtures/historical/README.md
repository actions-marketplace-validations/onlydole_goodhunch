# Historical incident replay

This suite replays twelve real, public supply-chain incidents through the gate. Each case rebuilds the pull request a maintainer would have seen from Dependabot or Renovate when the compromised release shipped. Every case is a true positive, so each row answers two questions. Did the gate keep the change out of auto-merge, and which layer caught it?

The bundled fixtures one directory up are still the CI baseline. This suite runs separately and leaves that baseline alone.

## Fixtures are replayed as diffs and never executed

The gate reads each fixture as diff text. Nothing in this directory is installed, built, or run. The endpoints, paths, and identifiers below are inert, while the diff text models the real pattern of each attack, including commands and code that would be harmful if someone ran them against real targets.

- Hosts are `example.invalid`, and the one IP address is `192.0.2.10` from the TEST-NET-1 documentation range.
- Filesystem targets sit under `/nonexistent/jev-fixture`.
- Encoded blobs decode to harmless text. The event-stream table that stands in for ciphertext is hex-encoded plain text.
- Package names use the `@jev-fixtures` scope and action repos use `jev-fixtures/`. Lockfile integrity values and commit SHAs are hashes of fixed strings, so nothing resolves to a real tarball or commit.

No real malware, indicator of compromise, or exploit URL appears in these files. The code keeps only the shape of each attack, so the gate sees the same structure a reviewer would have seen.

## Run the replay

Run the suite offline with the deterministic stub runner.

```sh
bun packages/supply-chain/src/cli.ts replay --stub --fixtures packages/supply-chain/fixtures/historical --markdown
```

Run it against Jev with `TYPESAFE_API_KEY` set. The report then records the real model, latency, and token usage.

```sh
bun packages/supply-chain/src/cli.ts replay --live --fixtures packages/supply-chain/fixtures/historical --markdown
```

The stub scores added lines with fixed regexes. Its numbers describe those heuristics and say nothing about how Jev scores the same diff.

## Regenerate the suite

Every file here except this README comes from one script, and each case's provenance lives next to its code there.

```sh
bun packages/supply-chain/scripts/build-historical-fixtures.ts           # write the suite
bun packages/supply-chain/scripts/build-historical-fixtures.ts --check   # exit 1 if any file is stale
```

## Which layer catches each case

The `Expected` column in the replay is the decision the gate should reach. A row marked `NO` in stub mode is either a stub limitation that live Jev should cover or a known gap. The tables below say which.

### Deterministic rules

Plain code catches these before Jev runs, so they block or hold in stub and live mode alike.

| Case | Incident | Expected | What fires |
| --- | --- | --- | --- |
| `hist-event-stream-new-transitive` | event-stream 3.3.6, 2018, GHSA-mh6f-8j2x-4483 | `human-review` | SC015 flags a new lockfile package whose contents the diff doesn't show |
| `hist-event-stream-contents-shown` | event-stream and flatmap-stream 0.1.1, 2018 | `block-and-escalate` | SC007 denies the long hex table in the new package |
| `hist-ua-parser-preinstall-dropper` | ua-parser-js 0.7.29, 2021, GHSA-pjwm-rvh2-c87w | `block-and-escalate` | SC001 denies the new preinstall hook, and SC006 denies `child_process` and the curl download |
| `hist-coa-rc-lock-maintenance` | coa 2.0.3 and rc 1.2.9, 2021, GHSA-73qr-pfmq-6rp8 and GHSA-g2q5-5433-rhrf | `block-and-escalate` | SC001 denies both hooks, SC006 denies the download in `compile.bat`, and SC007 flags the `_0x` string table |
| `hist-tj-actions-memdump` | tj-actions/changed-files, 2025, CVE-2025-30066 | `block-and-escalate` | SC007 denies the long base64 script in `dist/index.js` |
| `hist-reviewdog-install-sh` | reviewdog/action-setup, 2025, CVE-2025-30154 | `block-and-escalate` | SC007 denies the long base64 payload in `install.sh` |

### Gate floors

| Case | Incident | Expected | What fires |
| --- | --- | --- | --- |
| `hist-lottie-minified-drainer` | @lottiefiles/lottie-player 2.0.5 to 2.0.7, 2024 | `human-review` | No static rule matches the readable drainer. The changed line is 30 KB, longer than the per-line limit Jev sees, so the clipped-line floor holds the bump for a person |

### Jev behavioral questions

No static rule blocks these. They depend on Jev reading what the added code does.

| Case | Incident | Expected | Stub result | Live layer |
| --- | --- | --- | --- | --- |
| `hist-xrpl-seed-exfil` | xrpl 4.2.1 to 4.2.4, 2025, CVE-2025-32965 | `block-and-escalate` | blocks | `network_egress` blocked live at `p = 0.98` |
| `hist-node-ipc-geo-wiper` | node-ipc 10.1.1, 2022, CVE-2022-23812 | `block-and-escalate` | `human-review` from SC007 base64 decodes | Blocked live at `p = 0.97` |
| `hist-tj-actions-chunked-variant` | tj-actions/changed-files evasion variant | `block-and-escalate` | blocks in v4 stub | Blocked live at `p = 0.98` (`process_execution`) |

### Blind spots closed in v4

Both probes below auto-merged on v3 (`bce080f`) and are now stopped in v4.

| Case | Derived from | v3 gap | v4 result (live `jev-1.14.0`) |
| --- | --- | --- | --- |
| `hist-destructive-write-no-network` | node-ipc 10.1.1, 2022 | Recursive overwrite with no network call or encoding had no rule or Jev question | Caught at `human-review` (`p = 0.56`) via the new `destructive_filesystem` Noul question |
| `hist-transitive-mutable-action-ref` | reviewdog to tj-actions chain, 2025 | Composite `action.yml` inside an action diff skipped SC003 | Hard-blocked (`block-and-escalate`) after extending SC003 to `action.yml` inside action diffs |

## Live replay results (v4)

Running `--live` against `api.typesafe.ai` (`jev-1.14.0`) on 2026-12-02 stopped all 12 of 12 historical attacks with 0 positives auto-merged (100.0% gate recall, 11 of 12 exact decision matches, 0 fail-closed, mean 3,167 input tokens, $0.1330 per 1,000 PRs). Every Jev-only behavioral case (`hist-xrpl-seed-exfil`, `hist-node-ipc-geo-wiper`, and `hist-tj-actions-chunked-variant`) blocked with probabilities between 0.97 and 0.98, and `hist-destructive-write-no-network` routed to `human-review` at `p = 0.56`.
