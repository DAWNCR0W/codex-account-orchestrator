# CAO Remote Gateway Architecture

CAO can run as a local loopback gateway or as an explicitly configured remote gateway service. The remote architecture keeps account credentials and administration on the Linux server and exposes one authenticated private endpoint to official Codex clients.

```text
macOS official ChatGPT Desktop / Codex CLI
                  |
                  | one CAO model provider
                  | private Tailscale connection
                  v
+------------------------------------------------------+
| Linux server                                         |
|  CAO gateway                                         |
|  client authentication + IP authorization            |
|  request validation + upstream account routing       |
|  usage and health monitoring                         |
|  systemd user service + server-managed configuration |
+------------------------------------------------------+
```

The gateway remains loopback-only by default. Adding a client saves `remote: true`. Remote mode requires a private/loopback bind address, at least one client when the service starts, and the default Authorization override. A public wildcard listener is never created implicitly.

Both local and remote gateways support optional Balanced account selection. See [usage reporting](usage-reporting.md) for details about saved observations.

## Implementation boundary

Implemented in this change: explicit remote configuration, client authentication and IP authorization, connection limits, authenticated monitoring endpoints, systemd user-service lifecycle commands, client provider/profile management with backup and rollback, and the associated tests and guides.

Still proposed for later milestones: configuration schema versioning and migration commands, advanced desktop migration automation, additional operational telemetry, and Tailscale P2P performance tuning. These are not represented as completed deployment features.

## Request and credential boundaries

1. The client authenticates to CAO with a dedicated bearer token.
2. CAO validates the token hash and optional client IP allowlist.
3. The gateway removes the client Authorization header before upstream forwarding when `overrideAuth` is enabled.
4. The selected server-side account supplies the upstream credential.
5. Usage and operational responses contain no upstream tokens, request bodies, prompts, or conversation content.

## Client boundary

The Mac retains its existing OpenAI provider, projects, conversations, application settings, and official executables. `cao client` manages one additional CAO provider and its optional Codex profile; it does not install a persistent local proxy or replace the Codex binary.
