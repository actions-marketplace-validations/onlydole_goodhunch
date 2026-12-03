# Releasing GoodHunch

This is the checklist for the first release, v1.0.0, and the pattern for every release after it. A maintainer does each step by hand. The release workflow checks a release and moves the major tag, and it never creates a release, a version tag, or a Marketplace listing.

## How a release is shaped

- **The version tag carries the release.** `v1.0.0` gets a published, immutable release. Immutability locks the tag and attaches a release attestation, so `v1.0.0` always names the same commit.
- **The major tag stays bare.** `v1` is a plain tag with no release, so it can move forward to each new `v1.x.y`. Never create a release for `v1`, because an immutable release would lock it.
- **Callers pin a full SHA.** Every `uses` line in the docs pins a 40-character commit SHA with the version in a comment. Tags are a convenience for people who trust the maintainer.
- **The root `action.yml` is the Marketplace listing.** GitHub lists only the action at the repository root. The sub-path action under `actions/` and the four reusable workflows work by `uses` line and aren't listed.

## One-time setup

1. Confirm the repository is public, and that the owner account has two-factor authentication turned on.
2. Accept the GitHub Marketplace Developer Agreement for the owner account. GitHub disables the publish checkbox until it's accepted.
3. Search the Marketplace for `GoodHunch docs-drift check`. The `name` in `action.yml` can't match a listed action, a user, an organization, or a Marketplace category. If it's taken, change `name` and the matching test in `packages/core/test/action-metadata.test.ts`.
4. Turn on release immutability. Open **Settings**, find the **Releases** section, and select **Enable release immutability**. It applies only to releases published after you turn it on.
5. Check that no tag ruleset blocks GitHub Actions from creating or updating `v*` tags. If one does, plan to move the major tag by hand in step 5 of the release.

## Cut the release

1. **Get main green.** CI must pass on the commit you'll release. Run the same checks locally if you like.

   ```sh
   bun install --frozen-lockfile --ignore-scripts
   bun run typecheck
   bun test
   bun demo/site-data.ts --check
   bun packages/docs-drift/src/cli.ts replay --stub
   bun packages/sec-triage/src/cli.ts replay --stub --format summary
   bun packages/supply-chain/src/cli.ts replay --stub --markdown
   actionlint -ignore 'property "workflow_(repository|sha)" is not defined in object type'
   zizmor action.yml actions .github/workflows
   ```

2. **Draft the release.** Open **Releases**, then **Draft a new release**. Create the tag `v1.0.0` on `main`, and title the release `v1.0.0`.
3. **Publish to the Marketplace.** In the same form, select **Publish this Action to the GitHub Marketplace**. GitHub checks `action.yml` and shows any metadata problem there. Pick a primary category and an optional second one.
4. **Write the release notes and publish.** Paste the notes below, then select **Publish release**. With immutability on, the tag and the release are now locked.
5. **Let the release workflow check it.** The `release` workflow runs on the published release in dry run. It runs the full CI on the release commit, and its plan job's summary says whether `v1` would be created or moved. Nothing is written.
6. **Move the major tag.** Open **Actions**, then the `release` workflow, then **Run workflow**. Enter `v1.0.0`, clear **dry_run**, and run it. The tag job creates `v1` at the release commit after CI passes.

   GitHub may refuse that update, because a `GITHUB_TOKEN` can't create a ref that points at commits with workflow files, and this repository has them. The job then fails and its summary prints the commands to run by hand from a clone with push access.

   ```sh
   git fetch origin tag v1.0.0
   git tag -f v1 "$(git rev-parse 'v1.0.0^{commit}')"
   git push -f origin refs/tags/v1
   ```

7. **Verify what shipped.** Each command reads the live state.

   ```sh
   gh release view v1.0.0 --repo onlydole/goodhunch --json tagName,isImmutable,isDraft,isPrerelease
   gh release verify v1.0.0 --repo onlydole/goodhunch
   git ls-remote https://github.com/onlydole/goodhunch 'refs/tags/v1.0.0^{}' refs/tags/v1.0.0 refs/tags/v1
   ```

   `isImmutable` must be `true`. `v1` and the commit of `v1.0.0` must match. Open the Marketplace page and check the name, the description, the icon, and the color.

8. **Swap the placeholder SHA.** The docs pin `0000000000000000000000000000000000000000` until a release exists. Replace it with the release commit in one pull request.

   ```sh
   sha="$(git rev-parse 'v1.0.0^{commit}')"
   git grep -l 0000000000000000000000000000000000000000 -- README.md actions/README.md docs/index.html packages/docs-drift/README.md |
     xargs sed -i '' "s/0000000000000000000000000000000000000000 # v1.0.0, placeholder SHA until the first release/${sha} # v1.0.0/"
   bun test packages/core/test
   ```

   On Linux, drop the `''` after `-i`. Then rewrite the sentences that explain the placeholder in `actions/README.md`, `README.md`, and the note under the workflow snippets in `docs/index.html`. `packages/core/test/use-it-docs.test.ts` fails until every reference and the Pages note agree.

## Release notes for v1.0.0

Paste this, then add the changes since the last tag.

```markdown
## Breaking changes for callers of the reusable workflows

The calling job must now grant `contents: write` and `pull-requests: write` for docs-drift stage 2 (`reusable-docs-drift-jev.yml`), and `pull-requests: write` for supply-chain (`reusable-supply-chain.yml`). GitHub checks every job in a reusable workflow against the caller's grant before the run starts, even a job that will skip, so a caller without these grants ends in `startup_failure`. The keyed jobs still get read-only contents, and only the keyless publish and comment jobs use write. See actions/README.md for the full caller snippets.

## Pin by SHA

uses: onlydole/goodhunch@<release commit> # v1.0.0
```

Fill in `<release commit>` before you publish.

## Later releases

Follow the same steps with the new version. A patch or minor release moves `v1` forward. The plan refuses to move `v1` back to an older release, to move it for a prerelease, or to move it when the release isn't immutable. A new major version, such as `v2.0.0`, creates `v2` and leaves `v1` where it is.

## When a release is wrong

An immutable release can't be edited, and its tag can't be moved or reused. Publish a fixed patch release instead, and run the release workflow for it. To point `v1` back at an earlier release while you fix it, move the tag by hand with the commands in step 6, using the earlier version. The workflow won't move a major tag backward on its own.
