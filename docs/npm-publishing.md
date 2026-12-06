# npm Publishing (`@humanive/compute`)

`@humanive/compute` publishes the standalone `compute` CLI to the public npm registry (`https://registry.npmjs.org`) using **GitHub Actions OIDC Trusted Publishing** (no `NPM_TOKEN` repository secret, automatic Sigstore SLSA provenance).

## One-Time Bootstrap (Maintainer Only)

npm requires a package to exist on `npmjs.org` before configuring a Trusted Publisher. From a clean checkout of `main` with Node.js `>= 22.14` and npm `>= 11.5.1`:

```bash
npm login --registry=https://registry.npmjs.org
npm whoami --registry=https://registry.npmjs.org
npm ci
npm run typecheck
npm test
npm run test:pack
npm publish --access public --registry https://registry.npmjs.org
```

Then configure **Trusted Publishing** once on `https://www.npmjs.com/package/@humanive/compute/access` (**Trusted Publisher → GitHub Actions**):

| Field | Value |
| --- | --- |
| Organization or user | `Humanive` |
| Repository | `compute` |
| Workflow filename | `release.yml` |
| Environment name | *(leave empty)* |
| Allowed actions | Enable direct `npm publish` |

> Note: npm requires the first OIDC publish to complete within **2 days** of adding a Trusted Publisher configuration. Cut a `v0.1.1` patch release (or run `Release to npm` on a bumped tag) to verify OIDC end-to-end.

## Cutting Subsequent Releases

Once Trusted Publishing is configured, no npm credentials are needed locally or in GitHub Actions:

```bash
git checkout main && git pull --ff-only
npm version patch   # or minor / major (updates package.json + package-lock.json + tags vX.Y.Z)
git push origin main --follow-tags
```

Pushing a `v*` tag triggers [`.github/workflows/release.yml`](../.github/workflows/release.yml):
1. Verifies the git tag matches `package.json`.
2. Runs `npm ci`, `npm run typecheck`, `npm test`, and `npm run test:pack` (tarball whitelist + isolated install + `compute --version` / `compute config` smoke checks).
3. Publishes the exact smoke-verified tarball to `registry.npmjs.org` via GitHub OIDC (`id-token: write`).
4. Creates the matching GitHub Release with generated notes.

## Installing & Updating Across Machines

If your machine uses a mirror registry (such as `registry.npmmirror.com`) in `~/.npmrc`, route `@humanive` directly to `npmjs.org` so new releases are visible immediately:

```ini
@humanive:registry=https://registry.npmjs.org
```

Install or update:

```bash
npm install -g @humanive/compute@latest
compute --version
```

Or run ephemerally without a global install:

```bash
npx -y @humanive/compute@latest --version
```

## Rollback

npm versions are immutable. If a release has a regression:

```bash
npm dist-tag add @humanive/compute@<last-good-version> latest --registry=https://registry.npmjs.org
npm deprecate @humanive/compute@<bad-version> "Regression in ...; use <last-good-version>" --registry=https://registry.npmjs.org
```

Then ship a fixed patch release via `npm version patch && git push origin main --follow-tags`.
