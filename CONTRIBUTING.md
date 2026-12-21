# Contributing

Thanks for contributing to codex-account-orchestrator (CAO).

## Development Setup

Prerequisites:

- Node.js 20+
- Codex CLI on `PATH` for manual use. Automated tests use fixtures and loopback servers.

Install and build:

```bash
npm ci
npm run build
```

Link the CLI for local use:

```bash
npm link
cao --help
```

## Development Checks

Run the full check locally:

```bash
npm run check
```

The check builds the project, runs the Node.js tests, then installs a local npm tarball in a temporary directory and verifies both command names. The package check needs access to npm for runtime dependencies. Use `npm test` for just the build and offline tests.

CI runs these checks on Node 20, 22, and 24. It also runs the test suite on Node 18 for legacy compatibility. Commander 14 requires Node 20 or later for supported installs.

## Branching & Commits

Use `develop` for integration. Keep changes under `Unreleased` in `CHANGELOG.md` until a release is planned. Leave the package version and release tags unchanged during development.

Recommended branch naming:

- `feature/<description>`
- `fix/<description>`
- `chore/<description>`
- `refactor/<description>`

Commit message style:

- `feat: Add account status command`
- `fix: Handle corrupt status registry safely`
- `docs: Refresh README and usage examples`

## Release Process (Maintainers)

1. Update `CHANGELOG.md` with a new version entry.
2. Bump the `version` in `package.json`.
3. Run `npm run test`.
4. Create a tag on `main`:

```bash
git tag -a vX.Y.Z -m "Release X.Y.Z"
```

5. Create a GitHub Release from the tag.
6. Publishing to npm is handled by the `Publish to npm` workflow on release.
