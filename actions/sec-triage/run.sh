#!/usr/bin/env bash
# Runs GoodHunch sec-triage for actions/sec-triage/action.yml.
#
# Always fails closed to escalate-deep-review when Jev errors, times out, or has no API key.
# Full maintainer analysis stays on the runner on public repositories so public workflow logs and
# step summaries don't expose security report details, and it never posts to public issues.
set -euo pipefail

fail() {
  echo "::error title=sec-triage::$1"
  exit 1
}

POST_COMMENT="${POST_COMMENT:-false}"
STEP_SUMMARY="${STEP_SUMMARY:-private}"
REPO_PRIVATE="${REPO_PRIVATE:-false}"
case "$POST_COMMENT" in
  true | false) ;;
  *) fail "post-comment must be true or false." ;;
esac
case "$STEP_SUMMARY" in
  private | minimal | full) ;;
  *) fail "step-summary must be private, minimal, or full." ;;
esac
publish_full_summary=false
if [ "$STEP_SUMMARY" = "full" ]; then
  publish_full_summary=true
elif [ "$STEP_SUMMARY" = "private" ] && [ "$REPO_PRIVATE" = "true" ]; then
  publish_full_summary=true
fi
[ -z "${ISSUE_NUMBER:-}" ] || [[ "$ISSUE_NUMBER" =~ ^[1-9][0-9]{0,9}$ ]] || fail "issue-number must be an issue number in digits."
if [ -n "${ISSUE_NUMBER:-}" ] && [ -n "${REPORT_PATH:-}" ]; then
  fail "Pass issue-number or report-path, not both."
fi
if [ -z "${ISSUE_NUMBER:-}" ] && [ -z "${REPORT_PATH:-}" ]; then
  fail "Provide issue-number or report-path."
fi

tool="$(cd "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
if ! checkout="$(cd -- "${REPO_DIR:-.}" 2> /dev/null && pwd -P)"; then
  fail "repo must be a checked out directory. Run actions/checkout first."
fi

out="$RUNNER_TEMP/sec-triage"
mkdir -p "$out"
rm -f "$out/report.md" "$out/report.json" "$out/triage.json" "$out/reply.md" "$out/summary.md" "$out/triage.log"

if [ -n "${REPORT_PATH:-}" ]; then
  case "$REPORT_PATH" in
    /* | ./* | ../* | */./* | */../* | */. | */.. | . | .. | *//* | */ | *$'\n'*)
      fail "report-path must be a plain path relative to the repository root."
      ;;
  esac
  entries=()
  while IFS= read -r -d '' entry; do entries+=("$entry"); done \
    < <(git -C "$checkout" ls-files -s -z -- ":(literal)$REPORT_PATH")
  if [ "${#entries[@]}" -ne 1 ] || [ "${entries[0]#*$'\t'}" != "$REPORT_PATH" ]; then
    fail "report-path must name exactly one file tracked by Git."
  fi
  read -r mode blob _ <<< "${entries[0]%%$'\t'*}"
  case "$mode" in
    100644 | 100755) ;;
    *) fail "report-path must be a regular tracked file." ;;
  esac
  case "$REPORT_PATH" in
    *.json) report_file="$out/report.json" ;;
    *) report_file="$out/report.md" ;;
  esac
  git -C "$checkout" cat-file blob "$blob" > "$report_file"
  report_id="dispatch-${GITHUB_RUN_ID:-local}"
else
  if [ -z "${GH_TOKEN:-}" ] || [ -z "${GITHUB_REPOSITORY:-}" ]; then
    fail "Triaging an issue requires github-token and GITHUB_REPOSITORY."
  fi
  gh issue view "$ISSUE_NUMBER" --repo "$GITHUB_REPOSITORY" --json title,body \
    --jq '"# " + .title + "\n\n" + (.body // "")' > "$out/report.md"
  report_file="$out/report.md"
  report_id="issue-$ISSUE_NUMBER"
fi

workflow_ref="${GITHUB_WORKFLOW_REF:-}"
workflow_ref="${workflow_ref%%@*}"
head_sha="$(git -C "$checkout" rev-parse HEAD 2> /dev/null || true)"

cd "$tool"
code=0
bun packages/sec-triage/src/cli.ts triage "$report_file" \
  --repo "$checkout" \
  --project "${GITHUB_REPOSITORY#*/}" \
  --report-id "$report_id" \
  --format summary \
  --out "$out/triage.json" \
  --template-out "$out/reply.md" \
  --summary-out "$out/summary.md" \
  "--repo-slug=${GITHUB_REPOSITORY:-}" \
  "--run-id=${GITHUB_RUN_ID:-}" \
  "--head-sha=$head_sha" \
  "--workflow-file=${workflow_ref##*/}" \
  ${ISSUE_NUMBER:+"--number=$ISSUE_NUMBER"} > "$out/triage.log" 2>&1 || code=$?
if [ "$publish_full_summary" = "true" ] && [ -s "$out/triage.log" ]; then
  stop="$(openssl rand -hex 16)"
  echo "::stop-commands::${stop}"
  cat "$out/triage.log"
  echo "::${stop}::"
fi

lane="escalate-deep-review"
audience=""
if [ "$code" -eq 0 ] && [ -s "$out/triage.json" ]; then
  lane="$(jq -r '.result.lane // "escalate-deep-review"' "$out/triage.json" 2> /dev/null || echo escalate-deep-review)"
  audience="$(jq -r '.template.audience // ""' "$out/triage.json" 2> /dev/null || true)"
fi
case "$lane" in
  fast-track-maintainer | request-repro-template | escalate-deep-review) ;;
  *) lane="escalate-deep-review" ;;
esac
case "$audience" in
  reporter | maintainer) ;;
  *) audience="" ;;
esac

if [ "$publish_full_summary" = "true" ] && [ -s "$out/summary.md" ]; then
  cat "$out/summary.md" >> "$GITHUB_STEP_SUMMARY"
  if [ -s "$out/reply.md" ] && [ "$audience" = "reporter" ]; then
    {
      echo
      echo "<details><summary>Fixed-template reply for the reporter (reply.md)</summary>"
      echo
      cat "$out/reply.md"
      echo
      echo "</details>"
    } >> "$GITHUB_STEP_SUMMARY"
  fi
elif [ "$publish_full_summary" != "true" ]; then
  {
    echo "## GoodHunch sec-triage · \`$lane\`"
    echo
    echo "Maintainer analysis stays on the runner (\`summary_path\` and \`report_path\`) so public workflow runs don't expose security report details. Review the report privately or set \`step-summary: full\` on a private workflow."
  } >> "$GITHUB_STEP_SUMMARY"
else
  {
    echo "## sec-triage lane \`$lane\`"
    echo
    echo "Triage did not produce a summary. Review this report by hand."
  } >> "$GITHUB_STEP_SUMMARY"
fi

if [ -n "${ISSUE_NUMBER:-}" ] && [ -n "${GH_TOKEN:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ] && command -v gh > /dev/null 2>&1; then
  case "$lane" in
    fast-track-maintainer) color="b60205" ;;
    escalate-deep-review) color="fbca04" ;;
    request-repro-template) color="c5def5" ;;
  esac
  if gh label create "sec-triage:$lane" --repo "$GITHUB_REPOSITORY" --color "$color" --force \
    --description "Set by GoodHunch sec-triage" > /dev/null 2>&1; then
    gh issue edit "$ISSUE_NUMBER" --repo "$GITHUB_REPOSITORY" --add-label "sec-triage:$lane" > /dev/null || true
    current="$(gh issue view "$ISSUE_NUMBER" --repo "$GITHUB_REPOSITORY" --json labels --jq '.labels[].name' 2> /dev/null || true)"
    for other in fast-track-maintainer request-repro-template escalate-deep-review; do
      if [ "$other" != "$lane" ] && grep -qxF "sec-triage:$other" <<< "$current"; then
        gh issue edit "$ISSUE_NUMBER" --repo "$GITHUB_REPOSITORY" --remove-label "sec-triage:$other" > /dev/null || true
      fi
    done
  else
    echo "::warning title=sec-triage::Couldn't label issue #${ISSUE_NUMBER}. Grant issues: write to apply sec-triage:${lane}."
  fi

  if [ "$POST_COMMENT" = "true" ] && [ "$code" -eq 0 ] && [ "$lane" = "request-repro-template" ] && [ "$audience" = "reporter" ] && [ -s "$out/reply.md" ]; then
    if [ "$(jq -r '.result.lane' "$out/triage.json")" = "request-repro-template" ] &&
      [ "$(jq -r '.template.audience' "$out/triage.json")" = "reporter" ]; then
      gh issue comment "$ISSUE_NUMBER" --repo "$GITHUB_REPOSITORY" --body-file "$out/reply.md" > /dev/null ||
        echo "::warning title=sec-triage::Couldn't post the fixed reproduction request comment on #${ISSUE_NUMBER}."
    fi
  fi
fi

summary_out=""
reply_out=""
if [ -s "$out/summary.md" ]; then summary_out="$out/summary.md"; fi
if [ -s "$out/reply.md" ]; then reply_out="$out/reply.md"; fi
{
  echo "lane=$lane"
  echo "report_path=$out/triage.json"
  echo "summary_path=$summary_out"
  echo "reply_path=$reply_out"
} >> "$GITHUB_OUTPUT"

if [ "$code" -ne 0 ]; then
  echo "::error title=sec-triage::sec-triage failed closed (exit ${code}). The report is routed to escalate-deep-review for human review."
  exit 1
fi
