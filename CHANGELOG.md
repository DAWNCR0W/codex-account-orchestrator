# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Adopted TypeScript 6.0.3 and Node types 25.9.1 from dependency PRs #13 and #15. The supported Node.js minimum is 20, matching Commander 14.
- Added Node 24 coverage, stricter type checks and an installation check for both CLI aliases. Builds clear stale output and the package check compares the tarball against the TypeScript sources.
- Shareable JSON reports omit IDs, paths and raw errors. Local `status --json` retains those fields. Doctor totals now count accounts by worst severity.
- Restricted gateway binding to loopback. Remote URLs require HTTPS. Redirects, raw request capture and ID-token retries are disabled. Request bodies default to a 64 MiB limit.

### Fixed

- Serialized local registry and status updates across processes. Preserved history on repeated registration and validated imports before overwrites.
- Protected account directories from writes through symbolic links and collisions on case-insensitive filesystems.
- Made doctor report damaged metadata with exit code 2 and `invalidFiles`. Kept usable records and deduplicated backups of corrupt files.
- Kept JSON output valid for empty registries and returned clear errors for incompatible options and invalid values.
- Forwarded interruptions to child processes, bounded output history and prevented CLI retries triggered by standard output. Rejected blank account selections and incomplete login results.
- Applied gateway settings from the selected data directory, restored saved cooldowns and delayed startup side effects until the listener binds.
- Rejected malformed saved gateway settings and upstream URLs pointing at the listener. Preserved local account history during gateway wrapper and passthrough requests.
- Updated TOML settings without disturbing quoted keys, comments or multiline strings. Checked backups before restoration, saved local wrapper and config edits on disable, and restored the macOS app environment on terminal hangup.
- Limited transient HTTP retries to GET, HEAD and OPTIONS. Preserved `Retry-After` and 304 cache headers, capped error bodies and closed idle streams.
- Corrected compressed response headers, canceled stalled streams on disconnect and applied timeouts while reading upstream errors.

## [1.4.2] - 2026-02-06

### Fixed

- `cao gateway start` now exports `OPENAI_BASE_URL` via `launchctl` on macOS so Codex Desktop launched from Dock/Finder routes through the gateway (`--no-app-env` disables this).

## [1.4.1] - 2026-02-06

### Fixed

- `cao gateway enable` now updates `~/.codex/config.toml` to route Codex via the configured gateway URL
- Gateway config update now ensures `~/.codex/` exists before writing `config.toml`

## [1.4.0] - 2026-01-27

### Added

- `cao status --pretty` dashboard view (TTY default)
- `cao status --doctor` and `cao status --report` consolidated flags

### Changed

- `cao status` now defaults to a dashboard in TTY and compact output otherwise
- `cao doctor` and `cao report` are deprecated (status flags preferred)
- `cao list --details` removed in favor of `cao status`
- Added Chinese and Spanish README translations

## [1.3.0] - 2026-01-27

### Added

- `cao doctor` health checks with JSON output and exit codes
- `cao report` for Markdown/JSON shareable account summaries
- Interactive account switching (`cao switch`) and `cao current` convenience command
- Optional `cao run --gateway` to route traffic through the gateway without CLI fallback
- `cao status --pretty` for a framed dashboard view

### Changed

- README emphasizes CAO’s unique observability and reporting features
- Added Korean and Japanese README translations
- Added Chinese and Spanish README translations

## [1.2.0] - 2026-01-27

### Added

- `cao switch` interactive account picker and `cao current` convenience command
- `cao status --compact` for one-line per-account summaries
- `cao import codex-auth` to migrate snapshots from codex-auth
- `cao run --gateway` for running through the local gateway without CLI fallback

### Changed

- Gateway status now includes token expiry and last refresh hints
- README expanded with migration, switching, and gateway run guidance

## [1.1.1] - 2026-01-27

### Fixed

- Made `npm run test` bash-compatible by using `node --test test/*.test.js`
- Restored CI stability across the GitHub Actions Node.js matrix

## [1.1.0] - 2026-01-27

### Added

- `cao status` command for detailed per-account inspection
- `cao list --details` for quick detailed status views
- Persisted account signals in `account_status.json` (attempt/success/quota/cooldown)
- Node.js test suite for the account status store

### Changed

- Gateway and fallback flows now update persisted account status signals
- CI now runs tests (build + Node test runner)
- README refreshed with badges, observability guidance, and clearer quick-start flows

### Fixed

- Eliminated shared empty-registry state in account status loading

## [1.0.2] - 2026-01-27

### Added

- Upstream retry/backoff options for gateway requests

### Changed

- Gateway now retries transient 5xx/network errors with exponential backoff
- Gateway ignores aborted client requests and guards stream writes
- Gateway config values are sanitized to avoid invalid overrides

## [1.0.1] - 2026-01-27

### Added

- Global npm install instructions and expanded debug options in README

### Changed

- Hardened registry and gateway config loading with automatic corruption backups
- Improved gateway config path resolution via `os.homedir()`
- Made codex shim resolution more robust when `codex` is missing from PATH

## [1.0.0] - 2025-01-27

### Added

- Account management with separate CODEX_HOME directories per account
- OAuth login support with browser and device auth flows
- Automatic fallback to next account on quota exhaustion
- Gateway mode for seamless account switching without session drops
- Codex shim installation for transparent traffic routing
- Token refresh and session management
- Configurable cooldown and retry settings
- Debug logging with header sanitization

### Commands

- `cao add <name>` - Register a new account
- `cao list` - List registered accounts
- `cao use <name>` - Set default account
- `cao remove <name>` - Remove an account
- `cao run` - Run codex with automatic fallback
- `cao gateway start` - Start local gateway server
- `cao gateway enable` - Install codex routing shim
- `cao gateway disable` - Remove shim and restore config
- `cao gateway status` - Show gateway and account status
