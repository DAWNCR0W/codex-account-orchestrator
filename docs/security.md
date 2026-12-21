# Security and Privacy

## Authentication and authorization

Remote gateways use dedicated bearer tokens. Use an encrypted private transport such as [Tailscale](https://tailscale.com/docs/reference/connection-types) or a TLS proxy. A private IP address alone does not provide encryption. CAO stores SHA-256 token hashes in `gateway.json` and keeps raw tokens in owner-only files. Tokens are generated without command-line arguments and are not printed by `gateway auth` commands. Rotation replaces the token file and hash; revocation disables the client and removes its token file.

Each client can have an IP allowlist. The socket address is used by default. `trustForwardedFor` is an explicit reverse-proxy option; invalid forwarded addresses are rejected. Browser-originated requests with `Origin`, `Cookie`, or `Sec-Fetch-Site` headers are rejected in remote mode.

## Network boundaries

Local mode remains loopback-only. Remote mode accepts only loopback or private network bind addresses, including Tailscale's `100.64.0.0/10` range. A public address or wildcard cannot silently expose the gateway. Tailscale ACLs, the host firewall, SSH configuration, and system network settings remain independent of CAO.

## Privacy

- Upstream account credentials remain on the server.
- Client credentials are separate from upstream credentials.
- Request and response bodies, prompts, source code, and conversation content are not logged by default.
- Diagnostic JSON and monitoring responses omit raw tokens, token hashes, upstream authentication material, and unnecessary account identifiers.
- Service logs redact bearer tokens and common credential fields.

## Reverse proxies

A reverse proxy can terminate TLS and forward to the loopback listener. Enable `trustForwardedFor` only when the proxy is trusted and the proxy's own authentication/authorization policy is understood. Do not enable public wildcard binding as a substitute for proxy security.
