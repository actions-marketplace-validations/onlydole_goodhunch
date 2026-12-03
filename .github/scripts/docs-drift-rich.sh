#!/usr/bin/env bash
# Builds the rich check run for the docs-drift stage 2 publish job, from trusted tooling only.
#
# Usage: docs-drift-rich.sh <report-dir> <out-dir>
#
# <report-dir> is the downloaded docs-drift-jev-report artifact. The script always leaves a check
# run at <out-dir>/check-run.json. It starts from the plain one the jev job wrote and replaces it
# with the rich one when rendering works, so a rendering problem never blocks the check.
#
# On a public repository with IMAGE_HOSTING=auto, it first commits the flagged screenshots' PNGs to
# refs/goodhunch/runs/<RUN_ID> and embeds their raw.githubusercontent.com URLs. On a private one,
# FALLBACK_URL links the focus cards artifact instead, because raw URLs need a sign-in there.
#
# With STICKY=true it also writes <out-dir>/comment, with comment.md for GITHUB_TOKEN,
# comment-attach.md and attach.txt for a user token that uploads with gh pr comment --attach, and
# the focus card PNGs that attach.txt names.
#
# Environment: REPO, HEAD_SHA, NUMBER, RUN_ID, STAGE1_RUN_ID, VISIBILITY, IMAGE_HOSTING, FALLBACK_URL,
# FAIL_ON, STICKY, and GH_TOKEN for the image push.

report_dir=$1
out=$2
tool=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$out"
cp "$report_dir/check-run.json" "$out/check-run.json"
if [ ! -f "$report_dir/report.json" ] || ! command -v bun > /dev/null; then
  exit 0
fi
cli() { bun "$tool/packages/docs-drift/src/cli.ts" "$@"; }

images=()
if [ "${VISIBILITY:-}" = public ] && [ "${IMAGE_HOSTING:-auto}" = auto ] && [ -f "$report_dir/overlays/manifest.json" ]; then
  if cli publish-images --overlays "$report_dir/overlays" --repo-slug "$REPO" --run-id "$RUN_ID" --out "$out/images.json"; then
    images=(--images "$out/images.json")
  else
    echo "::warning title=docs-drift::Couldn't host the screenshots on refs/goodhunch/runs/${RUN_ID}, so the check run shows no images."
  fi
fi
ctx=(--repo-slug "$REPO" --head-sha "$HEAD_SHA" --run-id "$RUN_ID" --number "$NUMBER" --stage1-run-id "$STAGE1_RUN_ID" --fail-on "${FAIL_ON:-never}")
if [ -n "${FALLBACK_URL:-}" ] && [ "${IMAGE_HOSTING:-auto}" != none ]; then
  ctx+=(--image-fallback-url "$FALLBACK_URL")
fi

if ! cli render --report "$report_dir/report.json" --check-run "$out/check-run.rich.json" --summary "$out/summary.md" "${ctx[@]}" ${images[@]+"${images[@]}"}; then
  echo "::warning title=docs-drift::Couldn't render the rich summary, so the check run uses the plain one."
  exit 0
fi
mv "$out/check-run.rich.json" "$out/check-run.json"

if [ "${STICKY:-false}" = true ]; then
  mkdir -p "$out/comment"
  cli render --report "$report_dir/report.json" --summary "$out/comment/comment.md" "${ctx[@]}" ${images[@]+"${images[@]}"} || exit 0
  : > "$out/comment/attach.txt"
  if [ -f "$report_dir/overlays/manifest.json" ]; then
    cli render --report "$report_dir/report.json" --image-refs attach --overlays "$report_dir/overlays" \
      --attachments-out "$out/comment/attach.txt" --summary "$out/comment/comment-attach.md" "${ctx[@]}" || exit 0
    while IFS= read -r entry; do
      name=${entry%%#*}
      case "$name" in
        *.png) [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] && cp "$report_dir/overlays/$name" "$out/comment/$name" ;;
      esac
    done < "$out/comment/attach.txt"
  else
    cp "$out/comment/comment.md" "$out/comment/comment-attach.md"
  fi
fi
