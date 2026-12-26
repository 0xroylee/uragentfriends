# CLI and SDK releases

## Build

With dependencies already installed, run the full release check before packaging from the repository root.

```sh
bun run check:release
bun run package:cli
bun run package:sdk
```

`.github/workflows/release-e2e.yml` runs the same sequence on `v*` tag pushes and `workflow_dispatch`.

The CLI packaging command bundles the CLI with Bun in a new temporary directory, packs it there with an empty npm configuration and prints the tarball path on its last line. It writes only `dist/release/gettomo-<v>.tgz` and `dist/release/gettomo-<v>.json`. Other files in `dist` stay as they are. The JSON file records the package name, version, filename, byte size, SHA-256 digest and archive entries.

To stage a test release under another version, add `--version`, for example `bun scripts/package-cli.ts --version 0.3.1-rc.1`. Only the version reported by `gettomo --version`, the manifest, and the packaged README change.

The tarball contains the Bun executable `gettomo.js`, the npm manifest, and a README with standalone install steps and links to the full documentation. Workspace manifests, workspace links, source files, credentials, and local GetTomo state stay out of the package. The verifier refuses an archive with any other file, a dependency or workspace reference, a credential value such as a Slack or GitHub token or private key, or a build machine's home directory path.

`bun run package:sdk` builds the standalone ESM package and writes `dist/release/gettomo-sdk-<sdk-version>.tgz` and its companion JSON. The archive contains JavaScript, TypeScript declarations, a manifest and a README. Its version comes from `packages/sdk/package.json` and can differ from the CLI version.

## Verify and install

Run verification with Bun, npm and Node.js 20 or later available. Supply the SDK archive to verify both packages. Pass a previous CLI tarball to exercise SQLite upgrade and rollback with saved tasks, a queued run and a project note.

```sh
cli_version=$(bun -e 'import cli from "./apps/cli/package.json"; console.log(cli.version)')
sdk_version=$(bun -e 'import sdk from "./packages/sdk/package.json"; console.log(sdk.version)')
bun scripts/verify-release.ts "dist/release/gettomo-${cli_version}.tgz" \
  --sdk "dist/release/gettomo-sdk-${sdk_version}.tgz"
```

Append `--previous /path/to/older-gettomo.tgz` to run the upgrade and rollback check. Omit `--sdk` to verify the CLI archive by itself.

The verifier takes a private copy of each input and uses it for the audit and all installs, so another build can replace an archive without affecting an ongoing check. It requires `gettomo-<v>.json` next to the tarball. It checks the name, version, size and SHA-256 and stops on any difference or a missing manifest, before anything from the archive runs. A previous tarball from an older release may lack its manifest; when one is present, it is checked the same way. It then installs offline into temporary prefixes and runs the CLI with a scripted runtime outside the checkout. The SDK check requires its companion JSON and verifies the archive entries, digest, and dependency-free manifest before installation. It installs the SDK offline into a clean consumer directory and uses Node to read a CLI task and complete a Space operation through the installed CLI. When given a previous CLI, it also resumes and replays the saved Space operation after rolling back and upgrading again. Use `--keep` to preserve the temporary files for inspection.

Use a user-owned prefix to install the verified tarball.

```sh
npm install -g --prefix ~/.local <tgz> --offline --no-audit --no-fund --no-update-notifier
```

Put `~/.local/bin` on your `PATH` and keep Bun available there or elsewhere on `PATH`. The local workflow requires no network access, uses no registry credentials, and creates no Git tags.

## Release CI/CD and publishing

Update the version in `apps/cli/package.json` and add a matching version heading with release notes in `CHANGELOG.md`. From the repository root, run the offline check.

```sh
bun scripts/release-notes.ts check
```

Once both changes are on `develop`, tag the release commit `v<version>` and push that tag to `origin`. For example, for version `0.3.0` run `git tag v0.3.0 develop` and `git push origin v0.3.0`.

The tag push triggers `.github/workflows/release-e2e.yml`. The `verify` job checks the tag and changelog, runs `bun run check`, packages and verifies both archives, and uploads the CLI release assets and a separate `verified-sdk` artifact while four parallel `integration` matrix shards run the full `tests/integration` suite through `scripts/integration-shards.ts`. `SHA256SUMS.txt` covers the `.tgz`, `.json`, and `release-notes.md` files. Both publishing jobs wait for `verify` and all `integration` shards, check the checksum file against the digest from `verify`, validate all listed files, and check the tarball against its separate digest.

The `github-release` job creates the release and fails if it already exists. The optional `publish-npm` job runs after the GitHub Release succeeds. Manual workflow dispatches only run `verify` and the four `integration` shards and upload the artifacts, including when dispatched on a tag.

To enable npm Trusted Publishing, configure a GitHub Actions trusted publisher for the `gettomo` package on npmjs.com. Set the repository to `0xroylee/gettomo`, the workflow filename to `release-e2e.yml` (under `.github/workflows/`), and the environment to `npm`. Then set the GitHub repository variable `NPM_PUBLISH_ENABLED` to `true`. Publishing uses OIDC credentials and provenance. Stable releases use npm's default `latest` dist-tag and prereleases explicitly use `next`. Publish jobs run one at a time per dist-tag and refuse a version that is equal to or older than the version currently on that tag.

For manual publishing, sign in to npm with a package maintainer account and publish the verified archive. Replace `<v>` with the version.

```sh
npm publish dist/release/gettomo-<v>.tgz
```

For a prerelease, add `--tag next`.

## Publish the SDK manually

Before releasing the SDK, update `packages/sdk/package.json` to an unpublished version. Run the build and verification commands above with the candidate CLI, SDK, and a previous CLI archive. Use the same verified SDK tarball for publication. The CLI tag workflow makes the SDK archive available as a CI artifact.

From the repository root, with the `sdk_version` set as above, publish using your npm maintainer account.

```sh
npm publish "dist/release/gettomo-sdk-${sdk_version}.tgz" --access public
```

For a prerelease, add `--tag next`.

## Upgrade and roll back

1. In the original project directory, stop the daemon with `gettomo daemon stop`, or `friends daemon stop` when upgrading from 0.1.0.
2. Close other GetTomo processes and back up the whole data directory, including any SQLite journal, WAL and SHM files. GetTomo uses `--home`, then `GETTOMO_HOME`, then `FRIENDS_HOME`. With no override it reuses an existing `~/.agent-friends` or starts in `~/.gettomo`.
3. Install the verified archive or run `npm install -g gettomo@latest`. Check `gettomo --version` and `gettomo tasks` before running `gettomo daemon start` in the same directory.

To roll back, stop the daemon and reinstall your previous archive. Use your saved local archive for version 0.1.0. The npm package named `friends` belongs to another project. The first ledger command upgrades a v1 `friends.db` to v2. A v1 binary refuses that file. Preserve the upgraded data directory, restore the complete pre-upgrade backup into a separate directory, and point the previous CLI at the restored copy. Run `gettomo tasks` there to verify it before starting the previous daemon. The backup contains work recorded through the time it was taken. The registry, `friends.db`, `coordinator.db`, `projects.db` and `runs.db` keep their on-disk names.
