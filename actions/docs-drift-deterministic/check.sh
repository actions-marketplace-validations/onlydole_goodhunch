#!/usr/bin/env bash
# Runs GoodHunch docs-drift for both the root Marketplace action and the secretless sub-path action.
#
# Everything runs from the pinned copy of this repository at two directories above this file,
# never from the caller's checkout. When TYPESAFE_API_KEY is unset (or MODE=deterministic), only
# plain-code checks run and nothing leaves the runner. When TYPESAFE_API_KEY is supplied, Jev
# scores matched doc sections and optional fresh screenshot captures.
#
# Optional GitHub feedback (commit status, named check run, inline PR review comments, and sticky
# PR comment) posts directly through gh api using GH_TOKEN (GITHUB_TOKEN by default, or a custom
# token) without requiring a GitHub App installation. In auto mode, permission errors (such as
# read-only tokens on public fork PRs) skip gracefully with a notice and never fail the build.
set -euo pipefail

MODE="${MODE:-auto}"
FAIL_ON="${FAIL_ON:-never}"
COMMIT_STATUS="${COMMIT_STATUS:-false}"
STATUS_CONTEXT="${STATUS_CONTEXT:-goodhunch/docs-drift}"
CHECK_RUN="${CHECK_RUN:-false}"
CHECK_NAME="${CHECK_NAME:-GoodHunch / docs-drift}"
INLINE_COMMENTS="${INLINE_COMMENTS:-false}"
STICKY_COMMENT="${STICKY_COMMENT:-false}"
MAX_CANDIDATES="${MAX_CANDIDATES:-25}"
XRAY="${XRAY:-false}"

case "$MODE" in
  auto | deterministic | jev) ;;
  *)
    echo "::error title=docs-drift::mode must be auto, deterministic, or jev."
    exit 2
    ;;
esac
case "$FAIL_ON" in
  never | error | flag) ;;
  *)
    echo "::error title=docs-drift::fail-on must be never, error, or flag."
    exit 2
    ;;
esac
for toggle_name in COMMIT_STATUS CHECK_RUN; do
  case "${!toggle_name}" in
    auto | true | false) ;;
    *)
      echo "::error title=docs-drift::${toggle_name} must be auto, true, or false."
      exit 2
      ;;
  esac
done
for bool_name in INLINE_COMMENTS STICKY_COMMENT XRAY; do
  case "${!bool_name}" in
    true | false) ;;
    *)
      echo "::error title=docs-drift::${bool_name} must be true or false."
      exit 2
      ;;
  esac
done
if ! [[ "$MAX_CANDIDATES" =~ ^[1-9][0-9]{0,2}$ ]]; then
  echo "::error title=docs-drift::max-candidates must be a whole number from 1 to 999."
  exit 2
fi
probability='^(0(\.[0-9]{1,6})?|1(\.0{1,6})?)$'
if [ -n "${LOW:-}" ] && ! [[ "$LOW" =~ $probability ]]; then
  echo "::error title=docs-drift::low must be a number from 0 to 1."
  exit 2
fi
if [ -n "${HIGH:-}" ] && ! [[ "$HIGH" =~ $probability ]]; then
  echo "::error title=docs-drift::high must be a number from 0 to 1."
  exit 2
fi

run_jev=false
if [ "$MODE" = "jev" ]; then
  if [ -z "${TYPESAFE_API_KEY:-}" ]; then
    echo "::error title=docs-drift::mode is jev, but typesafe-api-key is empty. Pass typesafe-api-key or use mode auto."
    exit 2
  fi
  run_jev=true
elif [ "$MODE" = "auto" ] && [ -n "${TYPESAFE_API_KEY:-}" ]; then
  run_jev=true
fi
if [ "$run_jev" != "true" ] && [ "$FAIL_ON" = "flag" ]; then
  echo "::notice title=docs-drift::Running deterministic-only checks (no typesafe-api-key), so only deterministic errors can trip fail-on."
fi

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

# Commit statuses, check runs, and PR review comments belong on the PR head commit, not the
# synthetic merge commit that actions/checkout checks out on pull_request events.
report_sha="$head_sha"
if [[ "${PR_HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
  report_sha="$PR_HEAD_SHA"
fi

out="$RUNNER_TEMP/docs-drift"
mkdir -p "$out"
rm -f "$out/report.json" "$out/report.md" "$out/summary.md" "$out/pr.diff" \
  "$out/asset-parity.json" "$out/check-run.json" "$out/status.json" "$out/inline-review.json" \
  "$out/annotations.txt"

analysis_repo="$checkout"
analysis_head="$head_sha"
coords_match_report=true
pr_head_dir=""
if [ "$report_sha" != "$head_sha" ]; then
  if git -C "$checkout" cat-file -e "${report_sha}^{commit}" 2> /dev/null; then
    git_dir="$(cd "$checkout" && cd "$(git rev-parse --git-dir)" && pwd -P)"
    pr_head_dir="$out/pr-head"
    rm -rf "$pr_head_dir" "$out/pr-head.index"
    mkdir -p "$pr_head_dir"
    trap 'rm -rf "$pr_head_dir" "$out/pr-head.index"' EXIT
    # Materialize the PR head tree without modifying the caller's checkout so diff hunks,
    # check-run annotations, and inline review lines all match GitHub's PR head coordinates.
    if GIT_INDEX_FILE="$out/pr-head.index" git --git-dir="$git_dir" read-tree "$report_sha" &&
      GIT_INDEX_FILE="$out/pr-head.index" git --git-dir="$git_dir" -c core.autocrlf=false --work-tree="$pr_head_dir" checkout-index -a -f; then
      rm -f "$out/pr-head.index"
      analysis_repo="$pr_head_dir"
      analysis_head="$report_sha"
    else
      rm -rf "$pr_head_dir" "$out/pr-head.index"
      coords_match_report=false
      echo "::warning title=docs-drift::Couldn't materialize the PR head tree, so file annotations and inline review comments are skipped to avoid mismatched diff lines. The job summary still has the full report."
    fi
  else
    coords_match_report=false
    echo "::warning title=docs-drift::PR head commit isn't in this checkout, so file annotations and inline review comments are skipped to avoid mismatched diff lines. Check out with fetch-depth 0."
  fi
fi

excludes=()
while IFS= read -r path; do
  path="${path%$'\r'}"
  if [ -n "$path" ]; then excludes+=("$path"); fi
done <<< "${EXCLUDE:-}"

# The pinned helper builds the diff with attributes read from the base commit, so a
# .gitattributes file in the pull request can't mark changed files binary to hide them.
# It also keeps excluded paths out of rename detection and caps the diff at 50 MB.
if ! "$tool/.github/scripts/docs-drift-diff.sh" "$checkout" "$base_sha" "$analysis_head" "" "$out/pr.diff" ${excludes[@]+"${excludes[@]}"}; then
  echo "::error title=docs-drift::Couldn't build the pull request diff."
  exit 1
fi

args=(check --repo "$analysis_repo" --diff "$out/pr.diff" "--fail-on=$FAIL_ON" "--max-candidates=$MAX_CANDIDATES"
  --json "$out/report.json" --markdown "$out/report.md" --check-run "$out/check-run.json"
  --max-check-annotations=150
  --summary "$out/summary.md" --status-json "$out/status.json" --inline-review "$out/inline-review.json"
  "--repo-slug=${GITHUB_REPOSITORY:-}" "--head-sha=$report_sha" "--run-id=${GITHUB_RUN_ID:-}")
if [ "$coords_match_report" = "true" ]; then
  args+=(--annotations)
fi
if [ "$run_jev" != "true" ]; then
  args+=(--deterministic-only)
fi
if [[ "${PR_NUMBER:-}" =~ ^[1-9][0-9]{0,9}$ ]]; then
  args+=("--number=$PR_NUMBER")
fi
if [ -n "${LOW:-}" ]; then args+=("--low=$LOW"); fi
if [ -n "${HIGH:-}" ]; then args+=("--high=$HIGH"); fi
if [ "$XRAY" = "true" ] && [ "$run_jev" = "true" ]; then args+=(--xray); fi
if [ -n "${FRESH_CAPTURES:-}" ] && [ "$run_jev" = "true" ]; then
  if fresh_dir="$(cd -- "$FRESH_CAPTURES" 2> /dev/null && pwd -P)"; then
    args+=(--fresh "$fresh_dir" --overlays "$out/overlays" --png)
  else
    echo "::warning title=docs-drift::fresh-captures directory not found, so screenshot checks are skipped."
  fi
fi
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

# Parity rules come from a trusted base commit, never from the checkout.
if [ -n "${ASSET_PARITY:-}" ]; then
  case "$ASSET_PARITY" in
    *$'\n'* | *$'\r'* | /* | -* | :* | .. | ../* | */.. | */../*)
      echo "::error title=docs-drift::asset-parity must be one repo-relative path."
      exit 2
      ;;
  esac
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
  echo "::error title=docs-drift::The docs-drift checks didn't finish (exit ${code})."
  exit 1
fi

read -r has_errors flagged <<< "$(bun -e 'const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); console.log((r.summary.deterministicErrors > 0 ? "true" : "false") + " " + String(r.summary.flagged ?? 0));' "$out/report.json")"
case "$has_errors" in
  true | false) ;;
  *)
    echo "::error title=docs-drift::The report has no error count."
    exit 1
    ;;
esac

if [ -s "$out/summary.md" ]; then cat "$out/summary.md" >> "$GITHUB_STEP_SUMMARY"; else cat "$out/report.md" >> "$GITHUB_STEP_SUMMARY"; fi

# Optional GitHub PR feedback surfaces (named check run, commit status, inline review comments,
# sticky comment). Every call uses GH_TOKEN with no GitHub App required. In auto mode or on
# read-only fork tokens, permission errors warn/skip gracefully without changing the exit code.
details_url=""
if [ -n "${GITHUB_SERVER_URL:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && [ -n "${GITHUB_RUN_ID:-}" ]; then
  details_url="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
fi

if [ -n "${GH_TOKEN:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && command -v gh > /dev/null 2>&1; then
  feedback_cli="$tool/packages/core/src/feedback-cli.ts"
  comment_cli="$tool/packages/core/src/comment-cli.ts"

  if [ "$CHECK_RUN" != "false" ] && [ -s "$out/check-run.json" ]; then
    if [ "$coords_match_report" != "true" ]; then
      bun -e 'const fs = require("node:fs"); const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (p && p.output) p.output.annotations = []; fs.writeFileSync(process.argv[1], JSON.stringify(p, null, 2) + "\n");' "$out/check-run.json"
    fi
    cr_args=(check-run --repo "$GITHUB_REPOSITORY" --sha "$report_sha" --name "$CHECK_NAME" --payload "$out/check-run.json")
    if [ "$code" -eq 1 ]; then cr_args+=(--conclusion failure); fi
    if [ -n "$details_url" ]; then cr_args+=(--details-url "$details_url"); fi
    if [ "$CHECK_RUN" = "auto" ]; then cr_args+=(--best-effort); fi
    if cr_out="$(bun "$feedback_cli" "${cr_args[@]}")"; then
      read -r cr_action cr_uploaded cr_total cr_url <<< "$(bun -e 'const o = JSON.parse(process.argv[1]); console.log([o.action || "", o.annotations ?? 0, o.totalAnnotations ?? o.annotations ?? 0, o.htmlUrl || ""].join(" "));' "$cr_out" 2> /dev/null || true)"
      if [ -n "${cr_url:-}" ]; then details_url="$cr_url"; fi
      if [ "${cr_action:-}" = "partial" ]; then
        echo "::warning title=docs-drift::Published check run with ${cr_uploaded} of ${cr_total} annotations. See the job summary for the rest."
      fi
    else
      echo "::warning title=docs-drift::Couldn't publish the GoodHunch check run. The job summary still has the full report."
    fi
  fi

  if [ "$COMMIT_STATUS" != "false" ] && [ -s "$out/status.json" ]; then
    st_args=(status --repo "$GITHUB_REPOSITORY" --sha "$report_sha" --context "$STATUS_CONTEXT" --status-json "$out/status.json")
    if [ -n "$details_url" ]; then st_args+=(--target-url "$details_url"); fi
    if [ "$COMMIT_STATUS" = "auto" ]; then st_args+=(--best-effort); fi
    if ! bun "$feedback_cli" "${st_args[@]}" > /dev/null; then
      echo "::warning title=docs-drift::Couldn't publish the GoodHunch commit status. Grant statuses: write or set commit-status: false."
    fi
  fi

  if [ "$INLINE_COMMENTS" = "true" ] && [ "$coords_match_report" = "true" ] && [[ "${PR_NUMBER:-}" =~ ^[1-9][0-9]{0,9}$ ]] && [ -s "$out/inline-review.json" ]; then
    ir_args=(inline-review --tool docs-drift --repo "$GITHUB_REPOSITORY" --number "$PR_NUMBER" --head-sha "$report_sha" --findings "$out/inline-review.json" --best-effort)
    if [ "${CUSTOM_TOKEN:-false}" = "true" ]; then
      ir_args+=(--author-from-token)
    else
      ir_args+=(--author "github-actions[bot]")
    fi
    if ir_out="$(bun "$feedback_cli" "${ir_args[@]}")"; then
      ir_summary="$(bun -e 'const o = JSON.parse(process.argv[1]); if (o.action === "skipped") console.log("skipped (" + String(o.reason || "unknown") + ")"); else console.log([o.action || "noop", "created=" + (o.created ?? 0), "updated=" + (o.updated ?? 0), "unchanged=" + (o.unchanged ?? 0), "resolved=" + (o.resolved ?? 0), "marked=" + (o.markedResolved ?? 0), "skipped=" + (o.resolveSkipped ?? 0)].join(" "));' "$ir_out" 2> /dev/null || true)"
      if [ -n "${ir_summary:-}" ]; then echo "docs-drift inline review: ${ir_summary}"; fi
    else
      echo "::warning title=docs-drift::Couldn't sync inline review comments. Grant pull-requests: write or set inline-comments: false."
    fi
  fi

  if [ "$STICKY_COMMENT" = "true" ] && [[ "${PR_NUMBER:-}" =~ ^[1-9][0-9]{0,9}$ ]] && [ -s "$out/summary.md" ]; then
    sc_args=(--tool docs-drift --repo "$GITHUB_REPOSITORY" --number "$PR_NUMBER" --body-file "$out/summary.md")
    if [ "${CUSTOM_TOKEN:-false}" = "true" ]; then
      sc_args+=(--author-from-token)
    else
      sc_args+=(--author "github-actions[bot]")
    fi
    if ! bun "$comment_cli" "${sc_args[@]}" > /dev/null; then
      echo "::warning title=docs-drift::Couldn't update the sticky comment. Grant pull-requests: write or set sticky-comment: false."
    fi
  fi
fi

{
  echo "has_errors=$has_errors"
  echo "flagged=$flagged"
  echo "report_path=$out/report.json"
  echo "summary_path=$out/summary.md"
} >> "$GITHUB_OUTPUT"
exit "$code"
