import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { writeJsonFile, writeFileAtomic } from "./local_files";
import { getCodexConfigPath } from "./gateway/codex_config";
import { readClientToken } from "./gateway/client_auth_store";
import {
  clientProfileContents,
  configureClientProvider,
  getClientProvider,
  listClientProviders,
  type ClientProviderInfo,
  type ClientProviderOptions
} from "./client_config";

interface ClientState {
  name: string;
  configExisted: boolean;
  profileExisted: boolean;
  configInstalled: string;
  profileInstalled: string;
}

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readRegular(file: string): string | undefined {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error("Expected a regular file at " + file);
  const bytes = fs.readFileSync(file);
  const content = bytes.toString("utf8");
  if (!bytes.equals(Buffer.from(content))) throw new Error("Expected valid UTF-8 at " + file);
  return content;
}

function readState(file: string): ClientState | undefined {
  const raw = readRegular(file);
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<ClientState>;
    if (typeof value.name !== "string" || typeof value.configExisted !== "boolean" ||
        typeof value.profileExisted !== "boolean" || typeof value.configInstalled !== "string" ||
        typeof value.profileInstalled !== "string") throw new Error("invalid");
    return value as ClientState;
  } catch {
    throw new Error("Invalid CAO client state file: " + file);
  }
}

function writeNewBackup(file: string, contents: string | undefined): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, contents ?? "", { flag: "wx", mode: 0o600 });
}

function restoreFile(file: string, backup: string, existed: boolean): void {
  if (!existed) {
    fs.rmSync(file, { force: true });
    return;
  }
  const contents = readRegular(backup);
  if (contents === undefined) throw new Error("Missing CAO client backup: " + backup);
  writeFileAtomic(file, contents, 0o600);
}

export class ClientStore {
  private readonly configPath: string;

  constructor(configPath = getCodexConfigPath()) {
    this.configPath = configPath;
  }

  private profilePath(name: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error("Invalid client provider name.");
    return path.join(path.dirname(this.configPath), `${name}.config.toml`);
  }

  private statePath(): string {
    return this.configPath + ".cao-client.state";
  }

  private configBackup(): string {
    return this.configPath + ".cao-client.bak";
  }

  private profileBackup(name: string): string {
    return this.profilePath(name) + ".cao-client.bak";
  }

  add(options: ClientProviderOptions): void {
    readClientToken(options.tokenFile);
    const profilePath = this.profilePath(options.name);
    const current = readRegular(this.configPath);
    const currentProfile = readRegular(profilePath);
    const statePath = this.statePath();
    const previous = readState(statePath);
    const existing = listClientProviders(current ?? "");
    if (existing.length > 0 && !existing.some((provider) => provider.name === options.name)) {
      throw new Error("Only one CAO client provider can be installed. Remove the existing provider first.");
    }
    if (currentProfile !== undefined && currentProfile !== clientProfileContents(options.name) &&
        !previous) {
      throw new Error("Refusing to overwrite an unmanaged Codex profile: " + profilePath);
    }

    if (previous && previous.name !== options.name) throw new Error("A different CAO client is already installed.");
    if (previous && (fingerprint(current ?? "") !== previous.configInstalled ||
        fingerprint(currentProfile ?? "") !== previous.profileInstalled)) {
      throw new Error("Codex client configuration changed since the last CAO update.");
    }

    const updated = configureClientProvider(current ?? "", options);
    const profile = clientProfileContents(options.name);
    const configBackup = this.configBackup();
    const profileBackup = this.profileBackup(options.name);
    let configBackupCreated = false;
    let profileBackupCreated = false;
    try {
      if (!previous) {
        writeNewBackup(configBackup, current);
        configBackupCreated = true;
        writeNewBackup(profileBackup, currentProfile);
        profileBackupCreated = true;
      }
      writeFileAtomic(this.configPath, updated, 0o600);
      writeFileAtomic(profilePath, profile, 0o600);
      const state: ClientState = {
        name: options.name,
        configExisted: previous?.configExisted ?? current !== undefined,
        profileExisted: previous?.profileExisted ?? currentProfile !== undefined,
        configInstalled: fingerprint(updated),
        profileInstalled: fingerprint(profile)
      };
      writeJsonFile(statePath, state);
    } catch (error) {
      if (!previous) {
        if (configBackupCreated) {
          restoreFile(this.configPath, configBackup, current !== undefined);
          fs.rmSync(configBackup, { force: true });
        }
        if (profileBackupCreated) {
          restoreFile(profilePath, profileBackup, currentProfile !== undefined);
          fs.rmSync(profileBackup, { force: true });
        }
        fs.rmSync(statePath, { force: true });
      } else if (previous) {
        if (previous.configExisted) writeFileAtomic(this.configPath, current ?? "", 0o600);
        else fs.rmSync(this.configPath, { force: true });
        if (previous.profileExisted) writeFileAtomic(profilePath, currentProfile ?? "", 0o600);
        else fs.rmSync(profilePath, { force: true });
        writeJsonFile(statePath, previous);
      }
      throw error;
    }
  }

  remove(name: string): void {
    const statePath = this.statePath();
    const state = readState(statePath);
    if (!state || state.name !== name) throw new Error("No managed CAO client integration found for " + name);
    const current = readRegular(this.configPath);
    const profilePath = this.profilePath(name);
    const currentProfile = readRegular(profilePath);
    if (fingerprint(current ?? "") !== state.configInstalled ||
        fingerprint(currentProfile ?? "") !== state.profileInstalled) {
      throw new Error("Codex client configuration changed; refusing to remove it automatically.");
    }
    restoreFile(this.configPath, this.configBackup(), state.configExisted);
    restoreFile(profilePath, this.profileBackup(name), state.profileExisted);
    fs.rmSync(this.configBackup(), { force: true });
    fs.rmSync(this.profileBackup(name), { force: true });
    fs.rmSync(statePath, { force: true });
  }

  list(): ClientProviderInfo[] {
    return listClientProviders(readRegular(this.configPath) ?? "");
  }

  async test(name: string): Promise<number> {
    const provider = getClientProvider(readRegular(this.configPath) ?? "", name);
    if (!provider?.tokenFile) throw new Error("CAO client provider not found: " + name);
    const token = readClientToken(provider.tokenFile);
    const response = await fetch(provider.baseUrl.replace(/\/$/, "") + "/health", {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
      redirect: "error"
    });
    await response.body?.cancel();
    return response.status;
  }
}
