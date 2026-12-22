# Release process

Releases follow [semver](https://semver.org/). Stable versions and intentionally qualified numbered release candidates can deploy production.

Production deploys through **Deploy published release** after publication on GitHub. Staging remains a manual **Publish Staging** workflow using `--env staging`, the `blastr-publish-jobs-staging` queue, and the `blastr-db-staging` database.

The changelog section `1.0.0 — 2025-03-12` is a historical baseline. It is not GitHub Release `v1.0.0`.

## Distribution and snapshots

Release artifacts or zip/tarball snapshots **must not include**: `node_modules/`, `coverage/`, `.git/`, `tsconfig.tsbuildinfo`, `.wrangler/`, `.dev.vars`, or any `target/` directory. To produce a clean tarball without those paths:

```bash
git archive --format=tar.gz --prefix=blastr/ HEAD -o blastr-snapshot.tar.gz
```

## Prerequisites

- CI is green (validate, unit, integration, security tests, coverage with thresholds).
- CHANGELOG.md has an **Unreleased** section with entries for user-facing or breaking changes; move those into a new version section before releasing.

## Steps

1. **Bump version** in `package.json` (e.g. `1.0.0` → `1.1.0`).
2. **Update CHANGELOG.md:** Replace the **Unreleased** heading with the new version and date (e.g. `## 1.1.0 — 2025-03-15`). Add an empty **Unreleased** section again for future entries.
3. **Commit:** e.g. `Release v1.1.0`.
4. **Tag:** `git tag -a v1.1.0 -m "v1.1.0"` and `git push origin v1.1.0`. Do not force-update an existing tag.
5. **Publish:** Once the exact tagged commit has passed qualification, publish an immutable GitHub release. The workflow uploads and activates the released code while existing queue consumers, routes and schedules stay in service. See [Hosted releases](../README.md#hosted-releases) for replay, verification and rollback.
