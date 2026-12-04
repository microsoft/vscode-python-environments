# Release process

Python Environments uses even minor versions for stable releases and odd minor
versions for pre-release development. For example, `1.38.0` is a stable release
and `1.39.0` starts the next pre-release cycle.

Release PRs must originate from a branch in the upstream
`microsoft/vscode-python-environments` repository, not a fork. The PR's head and
base repositories must match. **Release PR / Release** skips fork-originated
PRs, even when opened by a maintainer.

## Prepare the release branch

Complete these steps before release day:

1. Change the version in `package.json` to the next even minor version, for
   example `1.38.0`.
2. Run `npm i` to update `package-lock.json`.
3. Create and merge a pull request against `main`.
4. Create the release branch from the updated `main` branch. Name it
   `release/1.<even minor>.0`, for example `release/1.38.0`, and push it to the
   upstream repository.
5. Change the version in `package.json` to the next odd minor version, for
   example `1.39.0`.
6. Run `npm i` to update `package-lock.json`.
7. Create and merge a second pull request against `main`. Do not merge this
   change into the release branch.

The release branch must therefore retain the even version while `main` moves
back to an odd pre-release version.

## Publish on release day

1. The DevDiv stable pipeline defined by
   `build/azure-devdiv-pipeline.stable.yml` runs automatically whenever a
   `release/*` branch is updated, for example `release/1.38.0`. Its
   **Publish Extension** parameter defaults to `true`. To publish manually,
   queue the pipeline from the release branch.
2. Complete the pipeline's required approvals and monitor the build until
   publishing completes.
3. Verify that the extension is available in the Marketplace and that the
   corresponding GitHub tag and release were created. The stable pipeline
   automatically generates and publishes the GitHub release notes.

## Publish a point release

Use the existing release branch for a patch to a stable release. For example,
release `1.38.1` from `release/1.38.0`; do not create a
`release/1.38.1` branch.

1. Change the version in `package.json` to the new patch version, for example
   `1.38.1`.
2. Run `npm i` to update `package-lock.json`.
3. Create and merge a pull request against the existing release branch, for
   example `release/1.38.0`.
4. Merging that pull request starts the DevDiv stable pipeline from the
   release branch. Complete its approvals and monitor publishing.
5. Verify the Marketplace publication and the automatically generated GitHub
   tag and release notes for the point release.

Do not change the version on `main` as part of the point release. It should
remain on the odd minor version for the current pre-release development cycle.

## Python environment tools dependency

The DevDiv pipelines do not bundle the Python environment tools (PET) binary.
At runtime, the extension uses the PET binary shipped with the Python
extension.
