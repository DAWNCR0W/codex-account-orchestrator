# Codex Client Configuration

The client commands manage one CAO provider and its Codex profile without replacing the official Codex executable or changing the default OpenAI provider.

```sh
# Transfer the server-generated token file to the Mac first.
cao client add dev2 --url http://100.91.114.100:4319

cao client list
cao client test dev2
```

The default token file is `~/.config/cao-dev2/client.key`. Use `--token-file` to select another owner-only file. The provider's auth command reads that file at request time; the raw token is not written to `config.toml`, logs, or Git.

`cao client add` writes a backup and fingerprint state before changing `~/.codex/config.toml` and `<name>.config.toml`. It refuses to overwrite an unmanaged provider or profile. `cao client remove <name>` restores the saved configuration when no manual edits have occurred since the last CAO write.

The resulting provider can be selected in the official desktop application. The CLI can use the normal configuration or the generated profile:

```sh
codex
codex --profile dev2
```

Remove obsolete account-specific providers and local bridge processes only after the replacement has passed health, CLI, and desktop validation. Keep the original OpenAI provider and its sign-in intact.
