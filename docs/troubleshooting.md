# Troubleshooting

## Remote startup failures

- `Remote gateway requires at least one authenticated client`: run `cao gateway auth add <id> --ips <address>` before starting remote mode.
- `Remote gateway bind address must be a loopback or private network address`: choose a Tailscale/private interface address or use an authenticated reverse proxy with loopback binding.
- `Remote gateway requires the default Authorization override`: remove `--passthrough-auth` or restore `--override-auth`.
- `Gateway port ... is already in use`: stop the conflicting process or choose another port; do not delete account data.

## Client and service failures

- `401 unauthorized`: verify the bearer token and client ID. Rotate or revoke credentials with `cao gateway auth`.
- `403 client_not_authorized`: check the client IP allowlist and `trustForwardedFor` proxy settings.
- `403 browser_request_forbidden`: use the official Codex client rather than a browser origin/cookie request.
- `service is not active`: inspect `cao service status`, `cao service logs`, and `cao service doctor`.
- `Codex client configuration changed`: preserve the manual edit and resolve the backup/state mismatch before running `cao client remove` again.

## Usage and network

`usage` rows with a non-`ok` status contain no fabricated zero percentages. Check the account login, Codex executable, network access, and lookup timeout. Tailscale may use an encrypted DERP relay instead of direct P2P; CAO continues to work over that private transport.

## Rollback

Use the service and client rollback procedures in [migration.md](migration.md). Keep the previous integration until the replacement is verified.
