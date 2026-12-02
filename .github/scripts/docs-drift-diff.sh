#!/usr/bin/env bash
# Writes the PR diff that docs-drift analyzes, the same way in every job that builds one.
#
# Usage: docs-drift-diff.sh <repo-dir> <base-sha> <head-sha> <exclude-path> <out-file> [<exclude-path> ...]
#
# The diff runs against the merge base (three dots). Attributes come from the base commit, so
# a PR can't mark its own files binary to hide them. Excluded paths stay out of rename
# detection, so a move across one reads as a plain add or delete. Pass an empty exclude path to
# keep every file, and pass more exclude paths after the output file. Exits 1 when an argument
# is malformed, git fails, or the diff is over 50 MB.
#
# Both commits must be full 40-character lowercase SHAs. A branch name, a short SHA, or a value
# that starts with a dash never reaches git, so neither can be read as an option or a revision
# range. Each exclude path is matched as a literal string, never as a glob or a pathspec.
set -eu

if [ "$#" -lt 5 ]; then
  echo "::error::docs-drift-diff.sh takes a repo, a base SHA, a head SHA, an exclude path, an output file, and optional extra exclude paths."
  exit 1
fi

repo=$1 base=$2 head=$3 out=$5
excludes=("$4" "${@:6}")
limit=52428800

# The values are never echoed, because a malformed one could carry a workflow command.
sha_pattern='^[0-9a-f]{40}$'
if ! [[ "$base" =~ $sha_pattern ]]; then
  echo "::error::The base commit must be a full 40-character lowercase SHA."
  exit 1
fi
if ! [[ "$head" =~ $sha_pattern ]]; then
  echo "::error::The head commit must be a full 40-character lowercase SHA."
  exit 1
fi

pathspec=(--)
for exclude in "${excludes[@]}"; do
  case "$exclude" in
    *$'\n'* | *$'\r'*)
      echo "::error::Each exclude path must be a single line."
      exit 1
      ;;
  esac
  # A trailing slash names the same directory, and git's literal pathspec wouldn't match it.
  while [ "${exclude%/}" != "$exclude" ]; do exclude=${exclude%/}; done
  if [ -n "$exclude" ]; then
    if [ "${#pathspec[@]}" -eq 1 ]; then pathspec+=(.); fi
    pathspec+=(":(exclude,top,literal)${exclude}")
  fi
done

git -C "$repo" cat-file -e "${base}^{commit}"
git -C "$repo" cat-file -e "${head}^{commit}"
git -C "$repo" --attr-source="$base" diff --no-ext-diff --no-textconv --find-renames \
  "${base}...${head}" "${pathspec[@]}" | head -c $((limit + 1)) > "$out"
status=("${PIPESTATUS[@]}")
if [ "$(wc -c < "$out")" -gt "$limit" ]; then
  echo "::error::The PR diff is over the 50 MB limit."
  exit 1
fi
if [ "${status[0]}" -ne 0 ] || [ "${status[1]}" -ne 0 ]; then
  echo "::error::git diff failed with status ${status[0]}."
  exit 1
fi
