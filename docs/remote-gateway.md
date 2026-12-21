# Remote Gateway

## Enable remote mode

Remote mode is opt-in. Adding the first client enables remote mode in the saved settings. Replace the example client and server addresses below with your own.

```sh
# Create a client and its owner-only token file. The token is not printed.
cao gateway auth add mac --ips 100.101.102.3

# Start with the saved private listener and client configuration.
cao gateway start --remote --bind 100.101.102.4 --save
```

This starts a foreground server. After a successful start, stop it with Ctrl+C before starting the systemd service. The CLI reloads the saved client list for each new remote request. Client changes leave existing streams intact. Restart the gateway to change listener or upstream settings.

For a Tailscale deployment, use the server's Tailscale IPv4 address, such as `100.101.102.4`, as the bind address. Loopback remote mode is also supported for an authenticated reverse proxy. Public IP addresses and wildcard addresses are rejected by configuration validation.

`gateway.json` stores client token hashes, not raw tokens. Token files are written below the CAO data directory with owner-only permissions. Use `cao gateway auth rotate <id>` for rotation and `cao gateway auth revoke <id>` for revocation.

## Security-sensitive settings

- `remote`: explicit remote-mode switch.
- `bindAddress`: loopback or a private network interface address; no implicit wildcard exposure.
- `clients`: client IDs, SHA-256 token hashes, optional IP allowlists, and revocation state.
- `maxConnections`: connection limit, default 32.
- `trustForwardedFor`: opt-in trust of `X-Forwarded-For` when a reverse proxy is used. The socket address is used by default.
- `overrideAuth`: remote mode requires the default upstream Authorization handling.

Invalid saved settings fail before startup. Remote mode rejects missing clients at server startup and rejects passthrough authorization because it would forward the client credential upstream.

## Monitoring endpoints

Remote mode exposes authenticated `GET /health`, `GET /ready`, `GET /status`, and `GET /usage` endpoints. Local mode does not reserve these paths, so existing upstream `/status` routes remain compatible.

- `/health`: process liveness.
- `/ready`: account availability readiness.
- `/status`: version, PID, uptime, endpoint, client/request counters, latency, and configuration validity. The transport field describes the bind address as `loopback` or `private-network`. Verify the actual VPN route separately.
- `/usage`: per-account authentication/availability, independent usage windows, reset metadata, observation time, and lookup status. Unavailable data is not converted to zero usage.

All remote monitoring endpoints require the same client authentication as model requests.
