#!/usr/bin/env bash
# The deterministic docs-drift check that both actions run.
#
# actions/docs-drift-deterministic/action.yml and the root action.yml call this file from their
# own action path, so both run the same code from the pinned copy of this repository and never
# from the caller's checkout. The tool root is two directories up from this file, wherever
# GitHub downloaded the action.
#
# Inputs arrive as environment variables. REPO_DIR, BASE, EXCLUDE, DOC_GLOBS, ASSET_PARITY,
# EVENT_BASE_SHA, and FAIL_ON come from the action step. RUNNER_TEMP, GITHUB_STEP_SUMMARY,
# GITHUB_OUTPUT, GITHUB_REPOSITORY, and GITHUB_RUN_ID come from the runner.
set -euo pipefail
case "$FAIL_ON" in
  never | error) ;;
  *)
    echo "::error title=docs-drift::fail-on must be never or error."
    exit 2
    ;;
esac
tool="$(cd "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
if ! checkout="$(cd -- "$REPO_DIR" 2> /dev/null && pwd -P)"; then
  echo "::error title=docs-drift::repo must be a checked out directory. Run actions/checkout first."
  exit 2
fi
# The base goes to git as a full commit SHA, so an input can't be read as a git option.
if ! base_sha="$(git -C "$checkout" rev-parse --verify --quiet --end-of-options "${BASE}^{commit}")" ||
  ! [[ "$base_sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error title=docs-drift::base doesn't name a commit in this checkout. Check out with fetch-depth 0."
  exit 2
fi
if ! head_sha="$(git -C "$checkout" rev-parse --verify --quiet "HEAD^{commit}")" ||
  ! [[ "$head_sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error title=docs-drift::The checkout has no HEAD commit. Run actions/checkout first."
  exit 2
fi
out="$RUNNER_TEMP/docs-drift"
mkdir -p "$out"
rm -f "$out/report.json" "$out/report.md" "$out/summary.md" "$out/pr.diff" "$out/asset-parity.json"
excludes=()
while IFS= read -r path; do
  path="${path%$'\r'}"
  if [ -n "$path" ]; then excludes+=("$path"); fi
done <<< "$EXCLUDE"
# The pinned helper builds the diff with attributes read from the base commit, so a
# .gitattributes file in the pull request can't mark changed files binary to hide them.
# It also keeps excluded paths out of rename detection and caps the diff at 50 MB.
if ! "$tool/.github/scripts/docs-drift-diff.sh" "$checkout" "$base_sha" "$head_sha" "" "$out/pr.diff" ${excludes[@]+"${excludes[@]}"}; then
  echo "::error title=docs-drift::Couldn't build the pull request diff."
  exit 1
fi
args=(check --deterministic-only --repo "$checkout" --diff "$out/pr.diff" "--fail-on=$FAIL_ON"
  --json "$out/report.json" --markdown "$out/report.md" --annotations
  --summary "$out/summary.md" "--repo-slug=${GITHUB_REPOSITORY:-}" "--head-sha=$head_sha" "--run-id=${GITHUB_RUN_ID:-}")
for path in ${excludes[@]+"${excludes[@]}"}; do args+=("--exclude=$path"); done
while IFS= read -r glob; do
  glob="${glob%$'\r'}"
  if [ -z "$glob" ]; then continue; fi
  case "$glob" in
    /* | -* | *..*)
      echo "::error title=docs-drift::Each doc-globs line must be a repo-relative glob without .. segments."
      exit 2
      ;;
  esac
  args+=("--doc-glob=$glob")
done <<< "${DOC_GLOBS:-}"
# Parity rules come from a trusted base commit, never from the checkout. The pull request
# controls the checkout, so reading the manifest there would let a PR delete or loosen the
# rules that check its own copies. The source and target files themselves are still read at
# the PR head. A PR can still edit a pull_request workflow that calls this action, so require
# this check in branch protection, or run the same manifest in the reusable stage 2
# workflow, which always runs from the default branch.
if [ -n "${ASSET_PARITY:-}" ]; then
  case "$ASSET_PARITY" in
    *$'\n'* | *$'\r'* | /* | -* | :* | .. | ../* | */.. | */../*)
      echo "::error title=docs-drift::asset-parity must be one repo-relative path."
      exit 2
      ;;
  esac
  # The event's base SHA is set by GitHub, not the PR, so it's the only trusted base. The
  # base input and HEAD^1 are not, even on a merge commit, because a PR author can merge
  # the base branch into the PR and make HEAD^1 a commit the PR owns.
  manifest_base=""
  if [[ "${EVENT_BASE_SHA:-}" =~ ^[0-9a-f]{40}$ ]] &&
    git -C "$checkout" cat-file -e "${EVENT_BASE_SHA}^{commit}" 2> /dev/null; then
    manifest_base="$EVENT_BASE_SHA"
  fi
  if [ -z "$manifest_base" ]; then
    echo "::warning title=docs-drift::No trusted base commit to read the asset-parity manifest from, so parity isn't checked. Run on pull_request or merge_group, and check out with fetch-depth 0."
    args+=(--asset-parity-skipped unverified-base)
  elif [ "$(git -C "$checkout" cat-file -t "${manifest_base}:${ASSET_PARITY}" 2> /dev/null)" = "blob" ]; then
    if [ "$(git -C "$checkout" cat-file -s "${manifest_base}:${ASSET_PARITY}")" -gt 1048576 ]; then
      echo "::error title=docs-drift::The asset-parity manifest is over 1 MB."
      exit 2
    fi
    git -C "$checkout" cat-file blob "${manifest_base}:${ASSET_PARITY}" > "$out/asset-parity.json"
    args+=(--asset-parity "$out/asset-parity.json")
  else
    echo "::notice title=docs-drift::The asset-parity manifest isn't in the base commit, so parity isn't checked. A new or renamed manifest takes effect after it merges."
    args+=(--asset-parity-skipped missing-from-base)
  fi
fi
# Bun runs from the pinned tool directory, so it never loads a bunfig.toml or .env file
# from the pull request.
cd "$tool"
code=0
bun packages/docs-drift/src/cli.ts "${args[@]}" || code=$?
# Exit 1 means the checks ran and fail-on matched. Anything else above 0 is a tool error.
if [ "$code" -gt 1 ] || [ ! -s "$out/report.json" ] || [ ! -s "$out/report.md" ]; then
  echo "::error title=docs-drift::The deterministic checks didn't finish (exit ${code})."
  exit 1
fi
has_errors="$(bun -e 'const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); console.log(r.summary.deterministicErrors > 0 ? "true" : "false");' "$out/report.json")"
case "$has_errors" in
  true | false) ;;
  *)
    echo "::error title=docs-drift::The report has no error count."
    exit 1
    ;;
esac
if [ -s "$out/summary.md" ]; then cat "$out/summary.md" >> "$GITHUB_STEP_SUMMARY"; else cat "$out/report.md" >> "$GITHUB_STEP_SUMMARY"; fi
{
  echo "has_errors=$has_errors"
  echo "report_path=$out/report.json"
} >> "$GITHUB_OUTPUT"
exit "$code"
