# Migration and Rollback

1. Inspect the existing server and Mac installations and preserve both account directories, login sessions, projects, conversations, and unrelated Codex settings.
2. Deploy the new CAO package and create the remote client credential and systemd user service.
3. Validate configuration, service health, readiness, authenticated remote requests, official Codex CLI profiles, and the official desktop provider.
4. Keep the previous working bridge integration until the replacement passes validation.
5. Remove obsolete provider definitions and bridge processes only after validation. Verify that old local ports are no longer occupied.
6. Confirm that the original OpenAI provider remains available and remains the default.

## Rollback

Stop and disable the new service, uninstall the CAO-owned unit, and restore the client configuration from the CAO client backup/state files. Reinstall the previous CAO package if required. Do not delete account data during rollback.

## Deployment verification

Repository tests and CI do not prove deployment readiness. Record separate server installation, client integration, and end-to-end connectivity results. Tailscale relay operation is supported independently of direct P2P performance; a DERP connection does not indicate a CAO failure.
