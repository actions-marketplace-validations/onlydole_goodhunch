#!/usr/bin/env bash
# Runs the GoodHunch supply-chain gate for actions/supply-chain/action.yml.
#
# Refuses pull_request_target, runs from the pinned action checkout (never the PR checkout),
# diffs pinned npm tarballs in parallel, checks maintainer approvals on the exact head commit,
# fails closed on any missing report or error, and publishes optional GitHub feedback surfaces
# without requiring a GitHub App installation.
set -euo pipefail

fail() {
  echo "::error title=supply-chain::$1"
  exit 1
}

COMMIT_STATUS="${COMMIT_STATUS:-auto}"
STATUS_CONTEXT="${STATUS_CONTEXT:-goodhunch/supply-chain}"
CHECK_RUN="${CHECK_RUN:-auto}"
CHECK_NAME="${CHECK_NAME:-GoodHunch / supply-chain}"
INLINE_COMMENTS="${INLINE_COMMENTS:-false}"
STICKY_COMMENT="${STICKY_COMMENT:-false}"
BOT_LOGINS="${BOT_LOGINS:-dependabot[bot],renovate[bot]}"

case "${EVENT_NAME:-}" in
  pull_request | pull_request_review) ;;
  *) fail "This action only runs on pull_request and pull_request_review." ;;
esac
[[ "${BASE_SHA:-}" =~ ^[0-9a-f]{40}$ && "${HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || fail "The event has no pull request base and head commit."
[[ "${PR_NUMBER:-}" =~ ^[1-9][0-9]{0,9}$ ]] || fail "The event has no pull request number."

login='[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\[bot\])?'
[[ "$BOT_LOGINS" =~ ^[[:space:]]*${login}([[:space:]]*,[[:space:]]*${login})*[[:space:]]*$ ]] || fail "bot-logins must be one or more logins separated by commas."
[ -z "${MAINTAINERS:-}" ] || [[ "$MAINTAINERS" =~ ^[[:space:]]*${login}([[:space:]]*,[[:space:]]*${login})*[[:space:]]*$ ]] || fail "maintainers must be logins separated by commas."
probability='^(0(\.[0-9]{1,6})?|1(\.0{1,6})?)$'
[ -z "${LOW:-}" ] || [[ "$LOW" =~ $probability ]] || fail "low must be a number from 0 to 1."
[ -z "${HIGH:-}" ] || [[ "$HIGH" =~ $probability ]] || fail "high must be a number from 0 to 1."
if [ -n "${LOW:-}" ] && [ -n "${HIGH:-}" ] && ! awk -v l="$LOW" -v h="$HIGH" 'BEGIN { exit !(l + 0 <= h + 0) }'; then
  fail "low must not exceed high."
fi
if [ -n "${TIMEOUT_MS:-}" ]; then
  [[ "$TIMEOUT_MS" =~ ^[1-9][0-9]{3,5}$ ]] && [ "$TIMEOUT_MS" -le 600000 ] || fail "timeout-ms must be a whole number from 1000 to 600000."
fi
for toggle_name in COMMIT_STATUS CHECK_RUN; do
  case "${!toggle_name}" in
    auto | true | false) ;;
    *) fail "${toggle_name} must be auto, true, or false." ;;
  esac
done
for bool_name in INLINE_COMMENTS STICKY_COMMENT; do
  case "${!bool_name}" in
    true | false) ;;
    *) fail "${bool_name} must be true or false." ;;
  esac
done

gated=false
IFS=',' read -r -a logins <<< "$BOT_LOGINS"
for entry in "${logins[@]}"; do
  entry="${entry//[[:space:]]/}"
  if [ -n "$entry" ] && [ "$entry" = "${PR_AUTHOR:-}" ]; then gated=true; fi
done

if [ "$gated" != "true" ]; then
  {
    echo "decision=not-gated"
    echo "report_path="
  } >> "$GITHUB_OUTPUT"
  echo "::notice title=supply-chain::The author isn't in bot-logins, so the gate doesn't apply to this pull request."
  {
    echo "## supply-chain \`not-gated\`"
    echo
    echo "The author isn't in \`bot-logins\`, so the gate didn't run and this check passes."
    echo "Require code owner review on lockfiles, manifests, and workflows so a person reviews dependency changes from people."
  } >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi

tool="$(cd "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
if ! checkout="$(cd -- "${REPO_DIR:-.}" 2> /dev/null && pwd -P)"; then
  fail "repo must be a checked out directory. Run actions/checkout with fetch-depth 0 first."
fi
if ! git -C "$checkout" cat-file -e "${BASE_SHA}^{commit}" 2> /dev/null ||
  ! git -C "$checkout" cat-file -e "${HEAD_SHA}^{commit}" 2> /dev/null; then
  fail "The checkout is missing base or head commit. Check out the pull request head with fetch-depth 0."
fi

out="$RUNNER_TEMP/supply-chain"
mkdir -p "$out"
rm -f "$out/pr.diff" "$out/packages.diff" "$out/gaps.txt" "$out/evidence.jsonl" \
  "$out/reviews.json" "$out/permissions.json" "$out/report.json" "$out/annotations.txt" \
  "$out/check-run.json" "$out/status.json" "$out/inline-review.json" "$out/summary.md"

git -C "$checkout" -c core.quotepath=off diff --no-color --no-ext-diff --no-textconv --full-index \
  "$BASE_SHA...$HEAD_SHA" > "$out/pr.diff"
merge_base="$(git -C "$checkout" merge-base "$BASE_SHA" "$HEAD_SHA")"
[[ "$merge_base" =~ ^[0-9a-f]{40}$ ]] || fail "Couldn't resolve the merge base between base and head."

cli="$tool/packages/supply-chain/src/cli.ts"

# Diff pinned npm tarballs in parallel inside a stop-commands window.
(
  exec 2>&1
  stop="$(openssl rand -hex 16)"
  echo "::stop-commands::${stop}"
  trap 'echo "::${stop}::"' EXIT
  cd "$tool"
  bun "$cli" diff-bumps --limit 25 --concurrency 6 --repo "$checkout" \
    "--base-rev=$merge_base" "--head-rev=$HEAD_SHA" \
    --diff "$out/pr.diff" --out "$out/packages.diff" --evidence "$out/evidence.jsonl" --gaps "$out/gaps.txt" ||
    echo "bumps-failed" >> "$out/gaps.txt"
)

# Fetch PR reviews and reviewer permissions when gh + token are available.
echo '[]' > "$out/reviews.json"
echo '{}' > "$out/permissions.json"
if [ -n "${GH_TOKEN:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && command -v gh > /dev/null 2>&1; then
  if gh api --paginate --slurp "repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}/reviews" > "$out/reviews-pages.json" &&
    jq -e 'add // [] | arrays' "$out/reviews-pages.json" > "$out/reviews.json"; then
    jq -r '.[] | select(.state == "APPROVED" or .state == "CHANGES_REQUESTED") | .user.login' "$out/reviews.json" | sort -u |
      while IFS= read -r login_entry; do
        [ -n "$login_entry" ] || continue
        level="$(gh api "repos/${GITHUB_REPOSITORY}/collaborators/${login_entry}/permission" --jq .permission 2> /dev/null || echo unknown)"
        jq --arg l "$login_entry" --arg p "$level" '. + {($l): $p}' "$out/permissions.json" > "$out/permissions.next"
        mv "$out/permissions.next" "$out/permissions.json"
      done
  else
    echo "::warning title=supply-chain::Could not read pull request reviews, so no approval can clear this run."
  fi
fi

maintainers_csv="${MAINTAINERS//[[:space:]]/}"
args=(
  gate
  --diff "$out/pr.diff"
  --package-diff "$out/packages.diff"
  --repo "$checkout"
  "--base-rev=$merge_base"
  "--head-rev=$HEAD_SHA"
  --evidence "$out/evidence.jsonl"
  --verify-actions
  --reviews "$out/reviews.json"
  --reviewer-permissions "$out/permissions.json"
  "--head-sha=$HEAD_SHA"
  "--maintainer=$maintainers_csv"
  --json "$out/report.json"
  --summary "$out/summary.md"
  --check-run "$out/check-run.json"
  --status-json "$out/status.json"
  --inline-review "$out/inline-review.json"
  --xray-on-risk
  --annotations-out "$out/annotations.txt"
  "--title=${PR_TITLE:-}"
  "--author=${PR_AUTHOR:-}"
  "--head-ref=${HEAD_REF:-}"
  "--base-ref=${BASE_REF:-}"
  "--repo-slug=${GITHUB_REPOSITORY:-}"
  "--run-id=${GITHUB_RUN_ID:-}"
  "--number=$PR_NUMBER"
)
if [ -n "${LOW:-}" ]; then args+=("--low=$LOW"); fi
if [ -n "${HIGH:-}" ]; then args+=("--high=$HIGH"); fi
if [ -n "${TIMEOUT_MS:-}" ]; then args+=("--timeout-ms=$TIMEOUT_MS"); fi
if [ -s "$out/gaps.txt" ]; then
  while IFS= read -r gap; do
    if [ -n "$gap" ]; then args+=("--incomplete=$gap"); fi
  done < "$out/gaps.txt"
fi

cd "$tool"
stop="$(openssl rand -hex 16)"
echo "::stop-commands::${stop}"
code=0
bun "$cli" "${args[@]}" 2>&1 || code=$?
echo "::${stop}::"
if [ -s "$out/annotations.txt" ]; then cat "$out/annotations.txt"; fi
if [ -s "$out/summary.md" ]; then cat "$out/summary.md" >> "$GITHUB_STEP_SUMMARY"; fi

problem=""
if [ ! -s "$out/report.json" ]; then
  problem="the gate wrote no report (exit $code)"
elif ! jq -e --argjson code "$code" '.exitCode == $code' "$out/report.json" > /dev/null 2>&1; then
  problem="the gate's exit status $code doesn't match its report"
elif [ "$code" -eq 0 ] && ! jq -e '.decision == "auto-merge-safe" or (.decision == "human-review" and .clearedBy != null)' "$out/report.json" > /dev/null; then
  problem="gate exited 0 without a passing report"
elif [ "$code" -ne 0 ] && [ "$code" -ne 1 ] && [ "$code" -ne 2 ]; then
  problem="the gate exited with unexpected status $code"
fi
if [ -n "$problem" ]; then
  {
    echo "decision=unknown"
    echo "report_path="
  } >> "$GITHUB_OUTPUT"
  fail "$problem"
fi

decision="$(jq -r '.decision' "$out/report.json")"
case "$decision" in
  auto-merge-safe | human-review | block-and-escalate) ;;
  *) decision=unknown ;;
esac

details_url=""
if [ -n "${GITHUB_SERVER_URL:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && [ -n "${GITHUB_RUN_ID:-}" ]; then
  details_url="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
fi

if [ -n "${GH_TOKEN:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && command -v gh > /dev/null 2>&1; then
  feedback_cli="$tool/packages/core/src/feedback-cli.ts"
  comment_cli="$tool/packages/core/src/comment-cli.ts"

  if [ "$CHECK_RUN" != "false" ] && [ -s "$out/check-run.json" ]; then
    cr_args=(check-run --repo "$GITHUB_REPOSITORY" --sha "$HEAD_SHA" --name "$CHECK_NAME" --payload "$out/check-run.json")
    if [ -n "$details_url" ]; then cr_args+=(--details-url "$details_url"); fi
    if [ "$CHECK_RUN" = "auto" ]; then cr_args+=(--best-effort); fi
    if cr_out="$(bun "$feedback_cli" "${cr_args[@]}")"; then
      read -r cr_action cr_uploaded cr_total cr_url <<< "$(bun -e 'const o = JSON.parse(process.argv[1]); console.log([o.action || "", o.annotations ?? 0, o.totalAnnotations ?? o.annotations ?? 0, o.htmlUrl || ""].join(" "));' "$cr_out" 2> /dev/null || true)"
      if [ -n "${cr_url:-}" ]; then details_url="$cr_url"; fi
      if [ "${cr_action:-}" = "partial" ]; then
        echo "::warning title=supply-chain::Published check run with ${cr_uploaded} of ${cr_total} annotations. See the job summary for the rest."
      fi
    else
      echo "::warning title=supply-chain::Couldn't publish the GoodHunch check run. The job summary still has the full report."
    fi
  fi

  if [ "$COMMIT_STATUS" != "false" ] && [ -s "$out/status.json" ]; then
    st_args=(status --repo "$GITHUB_REPOSITORY" --sha "$HEAD_SHA" --context "$STATUS_CONTEXT" --status-json "$out/status.json")
    if [ -n "$details_url" ]; then st_args+=(--target-url "$details_url"); fi
    if [ "$COMMIT_STATUS" = "auto" ]; then st_args+=(--best-effort); fi
    if ! bun "$feedback_cli" "${st_args[@]}" > /dev/null; then
      echo "::warning title=supply-chain::Couldn't publish the GoodHunch commit status. Grant statuses: write or set commit-status: false."
    fi
  fi

  if [ "$INLINE_COMMENTS" = "true" ] && [ -s "$out/inline-review.json" ]; then
    ir_args=(inline-review --tool supply-chain --repo "$GITHUB_REPOSITORY" --number "$PR_NUMBER" --head-sha "$HEAD_SHA" --findings "$out/inline-review.json" --best-effort)
    if [ "${CUSTOM_TOKEN:-false}" = "true" ]; then
      ir_args+=(--author-from-token)
    else
      ir_args+=(--author "github-actions[bot]")
    fi
    if ir_out="$(bun "$feedback_cli" "${ir_args[@]}")"; then
      ir_summary="$(bun -e 'const o = JSON.parse(process.argv[1]); if (o.action === "skipped") console.log("skipped (" + String(o.reason || "unknown") + ")"); else console.log([o.action || "noop", "created=" + (o.created ?? 0), "updated=" + (o.updated ?? 0), "unchanged=" + (o.unchanged ?? 0), "resolved=" + (o.resolved ?? 0), "marked=" + (o.markedResolved ?? 0), "skipped=" + (o.resolveSkipped ?? 0)].join(" "));' "$ir_out" 2> /dev/null || true)"
      if [ -n "${ir_summary:-}" ]; then echo "supply-chain inline review: ${ir_summary}"; fi
    else
      echo "::warning title=supply-chain::Couldn't sync inline review comments. Grant pull-requests: write or set inline-comments: false."
    fi
  fi

  if [ "$STICKY_COMMENT" = "true" ] && [ -s "$out/summary.md" ]; then
    sc_args=(--tool supply-chain --repo "$GITHUB_REPOSITORY" --number "$PR_NUMBER" --body-file "$out/summary.md")
    if [ "${CUSTOM_TOKEN:-false}" = "true" ]; then
      sc_args+=(--author-from-token)
    else
      sc_args+=(--author "github-actions[bot]")
    fi
    if ! bun "$comment_cli" "${sc_args[@]}" > /dev/null; then
      echo "::warning title=supply-chain::Couldn't update the sticky comment. Grant pull-requests: write or set sticky-comment: false."
    fi
  fi
fi

{
  echo "decision=$decision"
  echo "report_path=$out/report.json"
} >> "$GITHUB_OUTPUT"
exit "$code"
