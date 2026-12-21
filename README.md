# codex-account-orchestrator (CAO)

[![CI](https://github.com/DAWNCR0W/codex-account-orchestrator/actions/workflows/ci.yml/badge.svg)](https://github.com/DAWNCR0W/codex-account-orchestrator/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/codex-account-orchestrator.svg)](https://www.npmjs.com/package/codex-account-orchestrator)
[![npm downloads](https://img.shields.io/npm/dm/codex-account-orchestrator.svg)](https://www.npmjs.com/package/codex-account-orchestrator)
[![license](https://img.shields.io/npm/l/codex-account-orchestrator.svg)](LICENSE)
[![node](https://img.shields.io/node/v/codex-account-orchestrator.svg)](https://nodejs.org/)
[![typescript](https://img.shields.io/badge/TypeScript-6.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

Codex OAuth account fallback orchestrator. CAO keeps separate `CODEX_HOME` directories per account and automatically falls back to the next account when quota is exhausted.

Language: English | [한국어](README.ko.md) | [日本語](README.ja.md) | [中文](README.zh.md) | [Español](README.es.md)

## Why CAO

CAO focuses on long-running Codex sessions, resilience, and visibility.

- Automatic fallback on quota exhaustion
- Gateway mode for seamless account switching without session drops
- Balanced gateway routing based on live account usage
- Live usage comparisons with reset times and manual account selection
- Health checks and compact status summaries
- Shareable Markdown or JSON reports
- Per-account isolation with separate `CODEX_HOME` directories

## Requirements

- Node.js 20+
- Codex CLI installed and available on `PATH`

## Install

```bash
npm install -g codex-account-orchestrator
```

The CLI is available as `cao` (alias) or `codex-account-orchestrator`.

## Quick Start

1. Add accounts

```bash
cao add accountA
cao add accountB
```

2. Select the default account

```bash
cao switch
```

3. Run with fallback

```bash
cao run
```

To pass arguments to Codex, put them after `--`:

```bash
cao run -- exec "summarize README"
```

## Core Commands

| Command | Description |
| --- | --- |
| `cao add <name>` | Add an account and log in |
| `cao switch [name]` | Select a default account by name or interactively |
| `cao current` | Show current default account |
| `cao list` | List accounts (quick) |
| `cao remove <name> --keep-files` | Unregister an account and retain its directory |
| `cao usage [--account <name>] [--json]` | Compare live usage windows and UTC reset times |
| `cao usage --select` | Review usage and manually choose a default account |
| `cao status` | Status dashboard (TTY) or compact summary |
| `cao status --full` | Full verbose status |
| `cao status --compact` | One-line summaries |
| `cao status --doctor` | Health checks and exit codes |
| `cao status --report [format]` | Shareable report (Markdown/JSON) |
| `cao run` | Run with fallback |
| `cao run --gateway` | Route through gateway |
| `cao --version` | Print the installed version |

Without `--keep-files`, `cao remove` deletes the account directory, including its Codex history and configuration. CAO refuses to write through a linked account directory or a name with different capitalization on a case-insensitive volume. If two older entries refer to the same directory, use `cao remove <alias> --keep-files` to drop the extra entry without deleting the shared files.

## Compare live usage

Run `cao usage` to compare the Codex usage windows for your registered ChatGPT accounts. Each percentage measures the share of that window already used. A short window and a weekly window have separate denominators and reset times. Do not add their percentages together.

```text
Account  Window   Used  Usage       Resets (UTC)
* work   5h        25%  ##--------  2027-01-15 08:00:00
         7d        42%  ####------  2027-01-19 08:00:00
  lab    5h         0%  ----------  2027-01-15 10:00:00
  spare  -           -  -           not-signed-in
* Default account
```

```sh
cao usage
cao usage --account work --json
cao usage --select
cao usage --codex /path/to/codex --timeout-ms 20000
```

`--select` prompts for a name or number after the comparison. Press Enter to cancel. This updates the CAO default for subsequent commands only. To run a CLI task on exactly one account, use `cao run --account work --no-fallback`. Selection does not change an existing conversation or a running gateway.

The command starts the installed Codex app server separately for each account and calls [account/rateLimits/read](https://learn.chatgpt.com/docs/app-server). It requires network access, a Codex version with this RPC and a file-backed ChatGPT sign-in. Codex may refresh its own login. CAO starts no model turn. Existing `cao status` and `cao doctor` commands remain local.

- `--json` returns an array in registry order. A successful row has `name`, `isDefault`, `status: "ok"` and `windows`. Each window contains `kind`, `usedPercent`, `windowDurationMins` and `resetsAt` (Unix seconds). Unknown durations and reset times are null.
- A failed row has a status of `not-signed-in`, `invalid-profile`, `codex-unavailable`, `timeout` or `unavailable`. Missing windows are never filled with a zero. Check the account login, the Codex executable and network access. The timeout applies to each account separately and defaults to 15 seconds.
- Exit codes are `0` for a complete report, `2` for incomplete data or damaged registry metadata, and `1` for invalid arguments or selection. The output includes local account names. Review names before sharing a report.

## Observability

```bash
cao status                 # pretty dashboard in TTY, compact otherwise
cao status --full          # verbose multi-line output
cao status --compact       # one-line summaries
cao status --pretty        # force the dashboard view
```

Health checks return exit code 0 for success, 1 for warnings and 2 for errors.

```bash
cao status --doctor
cao status --doctor --json
```

The totals count each account once, using its highest severity. The `issues` array lists every finding. Set the warning thresholds in doctor mode with `--expires-within-hours` and `--max-failures`. The defaults are 24 hours and 3 consecutive failures.

If `registry.json` or `account_status.json` is damaged, doctor returns 2 and includes the affected filenames in the JSON field `invalidFiles`. It still counts usable records. An empty, valid registry returns 0.

Generate a report for sharing.

```bash
cao status --report        # Markdown report
cao status --report json   # JSON report
```

Reports include account names, timing, and failure counts. Review account names before sharing. JSON reports omit account IDs, organization IDs, filesystem paths, and raw error text. Use `cao status --json` for the full local record. With no accounts, the local JSON result is `[]`, reports contain an empty account list, and doctor returns zero totals.

## Gateway Mode

The local gateway listens on `127.0.0.1:4319` by default. It has no client authentication and only accepts loopback bind addresses. Other programs on the same machine may be able to contact it. Use it only on a trusted machine.

### Remote gateway and service management

Remote operation requires client authentication and a private or loopback address. Replace the example addresses with your own. The first command enables remote mode in the saved settings. The second runs the gateway in the foreground.

```bash
cao gateway auth add mac --ips 100.101.102.3
cao gateway start --remote --bind 100.101.102.4 --save
```

Client tokens are stored in owner-only files. Only hashes are saved in `gateway.json`. Remote mode supports authenticated `/health`, `/ready`, `/status`, and `/usage` endpoints. Local mode retains its existing behavior and upstream routes.

Once startup succeeds, stop the foreground gateway with Ctrl+C before starting the [systemd user service](docs/service-management.md). On the Mac, first [install the client credential](docs/client-configuration.md), then register the CAO provider. The official Codex executable and default OpenAI provider stay in place.

```bash
cao client add dev2 --url http://100.101.102.4:4319
cao client test dev2
```

See [the architecture](docs/architecture.md), [remote gateway guide](docs/remote-gateway.md), [service management](docs/service-management.md), [client configuration](docs/client-configuration.md), [security model](docs/security.md), [migration guide](docs/migration.md), and [troubleshooting](docs/troubleshooting.md).

### Local gateway

Start the gateway using the saved settings. A fresh data directory defaults to loopback.

### Balanced mode

Balanced mode is opt-in with `--balanced`. Existing account selection behavior is unchanged when the option is omitted.

Balanced mode requires the default Authorization override; it cannot be combined with `--passthrough-auth`.

Balanced mode reads the primary and secondary Codex usage windows for every registered account. It selects the account with the lowest usage in its most constrained window, rather than merely rotating requests evenly. The saved sample retains the window duration, reset time and observation time in `account_status.json`. Accounts without a successful usage lookup retain their previous sample; if no sample exists, account order is used as a tie-breaker.

`cao gateway status` provides a read-only presentation of saved settings, verified local file state, and saved usage observations. It labels running gateway state as unverified, reports short and weekly windows separately, shows observation/reset timestamps and states, and calculates window differences in percentage points only when at least two comparable current samples exist. Missing, stale, expired, partial, and unknown-reset data are shown as `N/A` where appropriate. See [read-only usage reporting](docs/usage-reporting.md).

By default, Balanced mode refreshes usage before every request. Set a positive `--usage-refresh-ms` to reuse samples for that many milliseconds. Each lookup has its own timeout (`--usage-timeout-ms`, default 15000 ms). `--codex` is optional: CAO finds the real Codex executable on `PATH` and skips the CAO gateway shim. If you provide `--codex`, use the real executable path because Balanced mode starts a short-lived app server to read usage.

```bash
cao gateway start --balanced --save
# Reuse each usage sample for 30 seconds instead of querying on every request.
cao gateway start --balanced --usage-refresh-ms 30000
# Optionally select a specific real Codex executable.
cao gateway start --balanced --codex /path/to/real/codex
```

For remote server use, place an authenticated reverse proxy in front of the loopback listener. The CAO gateway itself remains loopback-only; remote service management and Tailscale-specific access control are separate concerns.

Start the gateway:

```bash
cao gateway start
```

On macOS in local mode, `cao gateway start` also exports `OPENAI_BASE_URL` via `launchctl` (so the Codex desktop app can route through the gateway when launched from Dock/Finder). You can disable this with:

```bash
cao gateway start --no-app-env
```

To save a different port, run `cao gateway start --port 5000 --save`. After a successful bind, CAO writes the settings to `gateway.json` in the selected data directory. Command-line options take precedence over the saved settings, followed by built-in defaults. Both `cao run --gateway` and `cao gateway enable` use the saved listener by default.

Use `cao gateway status` to inspect saved settings and account cooldowns. Check the running listener with `GET /health` or `HEAD /health`. CAO rejects invalid saved settings and upstream URLs pointing back to the listener. Upstream URLs require HTTPS except on loopback, and redirects are rejected. Only use endpoints you trust with the request and account data.

- The request body limit defaults to 64 MiB. Change it with `--max-request-bytes`. Error bodies larger than 64 KiB after decompression are replaced with a short error message.
- `--timeout-ms` defaults to 120000. It limits the wait for upstream headers and error bodies. For successful streams, each chunk resets the idle timer.
- `--upstream-retries` applies to transient network and 5xx failures for GET, HEAD and OPTIONS only. The gateway returns a server's `Retry-After` on 429 or 503 responses instead of immediately retrying.
- Requests using `--passthrough-auth` leave the local account health history unchanged.

Run Codex through the gateway (CLI fallback disabled):

```bash
cao run --gateway
```

Enable routing for Codex:

```bash
cao gateway enable
```

Disable routing:

```bash
cao gateway disable
```

Enabling installs a wrapper at `~/.local/bin/codex` and backs up `~/.codex/config.toml`. These paths are user-wide even with `--data-dir`. CAO leaves an existing non-CAO executable or link alone. It edits the root `model_provider` and the `[model_providers.openai]` table while preserving profiles, comments and multiline text. If an inline table or dotted key conflicts with that table, enabling stops without changing the configuration.

If you edit the configuration or wrapper while routing is active, run `cao gateway disable` before enabling again. Disabling saves edits to adjacent `*.cao-edits-*` files and prints their paths. Reapply any edits you want to keep. Keep `config.toml.cao.bak` and `config.toml.cao.state` together. If the backup fails its integrity check, CAO stops before restoring it. Older backups without a stored fingerprint cannot be verified.

On macOS, normal shutdown, including SIGINT, SIGTERM and SIGHUP, restores the previous app environment value if it still matches the one CAO set.

## How It Works

Each account lives under its own directory:

```text
~/.codex-account-orchestrator/<account>/
```

`config.toml` is created per account:

```toml
cli_auth_credentials_store = "file"
forced_login_method = "chatgpt"
```

On quota errors, CAO re-runs Codex with the next account and can recheck all accounts for multiple passes.

## Security Model

Use only accounts you are authorized to use and observe provider limits. CAO starts Codex and chooses its local account directory. The Codex runtime enforces sandbox and approval settings. Changing the selected account grants no additional filesystem or network permissions.

Treat the data directory and its backups as private. Never attach `auth.json` to a report. Optional `CAO_DEBUG_HEADERS=1` diagnostics show upstream header names and request size. Raw body logging and capture are disabled.

## Data Layout

```text
~/.codex-account-orchestrator/
  registry.json
  account_status.json
  gateway.json
  <account>/auth.json
  <account>/config.toml
```

Use `cao --data-dir <path> status` to inspect a separate data directory. The same global option applies to account commands and gateway settings. Concurrent local writers serialize registry and status changes. CAO keeps a private `*.corrupt-*` copy of each distinct damaged metadata file. Inspect the copy before repairing the original.

## Snapshot Import (Optional)

If you have snapshots from other tools, import them:

```bash
cao import codex-auth
cao import codex-auth --source ~/.codex/accounts
cao import codex-auth --overwrite
```

CAO skips existing files unless you pass `--overwrite`. It validates snapshot structure before writing and returns a nonzero exit code for import errors. A successful import confirms the local file format only.

## Development

```bash
npm ci
npm run check
```

## Notes

- Fallback examines recent standard error from a failed child process. Standard output never triggers a retry. Piped output may look like a non-TTY to Codex. Use `--no-fallback` if you want a pure TTY session.
- CLI fallback can repeat work that a previous invocation already performed. Use `--no-fallback` for commands with side effects. A signal or an unrelated error such as a timeout stops the run.

## Changelog

See `CHANGELOG.md` for release notes.
