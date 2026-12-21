# Gateway Service Management

On Linux, CAO can manage an unprivileged systemd user service. The unit is owned by CAO and is only replaced or removed when it carries the CAO marker.

```sh
cao service install
cao service enable
cao service start
cao service status
cao service logs
cao service doctor
```

Use `cao service stop`, `cao service restart`, `cao service disable`, and `cao service uninstall` for controlled lifecycle operations. The service survives SSH logout and is restarted on failure according to the unit policy. `systemctl --user` must be available and the user must have a running user manager.

## Data and rollback

`cao service uninstall` removes only the CAO-owned unit and leaves account directories, credentials, registry data, and configuration intact. To roll back an installation, stop and disable the service, uninstall the unit, and restore the previous CAO package and client configuration using the backups created by `cao client`.

Service logs are read through `journalctl` and bearer tokens and common credential fields are redacted. Request and response bodies are not logged by the gateway by default.
