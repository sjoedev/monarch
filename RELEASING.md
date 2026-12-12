# Releasing

## What a release produces

Pushing a tag such as `v0.3.0` produces:

- A GitHub release with six archives, `checksums.txt` and a changelog. It is marked as the latest release, unless the
  version has a prerelease suffix.
- Seven npm packages: `@sjoedev/monarch` and `@sjoedev/monarch-{linux-x64,linux-arm64,darwin-x64,darwin-arm64,win32-x64,win32-arm64}`.
  They get the dist-tag `latest`, or `next` for versions with a prerelease suffix like `v0.3.0-rc.1`.

## One-time setup

The workflow is `.github/workflows/release.yml`. A maintainer adds it. The proposed content is in the pull request.

Packages are published with npm trusted publishing, so no npm token is stored. For each of the seven packages, open
npmjs.com, then the package, then Settings, then Trusted publishing, and choose GitHub Actions:

- Owner: `sjoedev`
- Repository: `monarch`
- Workflow filename: `release.yml`
- Environment: leave empty

npm only lets you configure trusted publishing on a package that already exists. So publish the platform packages
that do not exist yet once by hand. For each `npm/platforms/<p>` folder, run `npm login`, then from that folder:

```sh
npm publish --access public --tag bootstrap
```

This publishes the placeholder version `0.0.0` that is already in the repo, without a binary. The `bootstrap` tag
keeps `latest` from pointing at the placeholder. npm sets `latest` on the first publish anyway, and the first real
release overrides it. After you configure trusted publishing, you can mark the placeholder:

```sh
npm deprecate @sjoedev/monarch-<p>@0.0.0 "placeholder"
```

Afterwards, consider setting each package to "Require two-factor authentication and disallow tokens" in its package
settings.

Trusted publishing needs npm 11.5.1 or later and Node 22.14 or later in CI. The workflow takes care of that.

## Cutting a release

1. Make sure `main` is green.
2. Tag the commit and push the tag. Tags must be `v` followed by a semver version.

   ```sh
   git tag -a v1.2.3 -m v1.2.3 && git push origin v1.2.3
   ```

3. Check the result: the workflow run, the GitHub release (six archives and `checksums.txt`) and the seven packages
   on npm with the right dist-tag.

## Local dry run

```sh
goreleaser release --snapshot --clean
node npm/scripts/stage.mjs
```

`stage.mjs` rewrites the `version` in the `package.json` files. Revert them with `git checkout -- npm` afterwards and
do not commit them.

## Recovery

- **The GitHub release job fails.** Fix the problem, delete the draft or partial release and the tag
  (`git push --delete origin vX`, `git tag -d vX`), then tag again.
- **The npm job fails.** Re-run only that job from the Actions page ("Re-run failed jobs"). It downloads the `dist`
  artifact again and skips versions that are already on the registry. The workflow artifact is kept for 90 days by
  default (the workflow can set its own `retention-days`), so the re-run must happen within that time.
- **A broken npm version went out.** A version can not be published twice, and unpublishing is limited. Release a new
  patch version instead.
