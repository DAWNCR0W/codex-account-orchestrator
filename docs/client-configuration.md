# Codex Client Configuration

The client commands manage one CAO provider and its Codex profile without replacing the official Codex executable or changing the default OpenAI provider.

```sh
# Store the server-generated client key at ~/.config/cao-dev2/client.key with mode 0600.
# Replace the example address with the server address.
cao client add dev2 --url http://100.101.102.4:4319

cao client list
cao client test dev2
```

The default token file is `~/.config/cao-dev2/client.key`. Use `--token-file` to select another owner-only file. The provider references that path and requests a credential refresh every 30 seconds. Keep the key outside repositories.

`cao client add` creates backups before updating `~/.codex/config.toml` and `<name>.config.toml`. It refuses to overwrite an unmanaged provider or profile. `cao client remove <name>` checks the fingerprints of both installed files and both backups before restoring the saved configuration.

The resulting provider can be selected in the official desktop application. The CLI can use the normal configuration or the generated profile:

```sh
codex
codex --profile dev2
```

Remove obsolete account-specific providers and local bridge processes only after the replacement has passed health, CLI, and desktop validation. Keep the original OpenAI provider and its sign-in intact.
