import fs from "node:fs";
import path from "node:path";

import { writeFileAtomic } from "../local_files";
import { createClientToken, makeClientConfig } from "./client_auth";
import { loadGatewayConfig, resolveGatewayConfig, saveGatewayConfig } from "./gateway_config";
import type { GatewayClientConfig } from "./gateway_config";

function validateId(id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Client ID must use letters, numbers, underscores, or hyphens.");
  return id;
}

export function clientTokenPath(baseDir: string, id: string): string {
  return path.join(baseDir, "clients", validateId(id) + ".key");
}

function assertRegularFile(file: string): void {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error("Expected a regular client credential file at " + file);
}

export function writeClientToken(baseDir: string, id: string, token: string): string {
  const file = clientTokenPath(baseDir, id);
  assertRegularFile(file);
  writeFileAtomic(file, token + "\n", 0o600);
  return file;
}

export function readClientToken(file: string): string {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry || !entry.isFile()) throw new Error("Client credential file not found: " + file);
  if (entry.mode & 0o077) throw new Error("Client credential file must be owner-only: " + file);
  const token = fs.readFileSync(file, "utf8").trim();
  if (!token || /\s/.test(token)) throw new Error("Client credential file is invalid: " + file);
  return token;
}

function saveClients(baseDir: string, clients: GatewayClientConfig[]): void {
  const current = loadGatewayConfig(baseDir);
  const next = { ...current, remote: true, clients };
  saveGatewayConfig(resolveGatewayConfig(next), baseDir);
}

export function addGatewayClient(baseDir: string, id: string, allowedIps: string[]): string {
  validateId(id);
  const current = loadGatewayConfig(baseDir);
  const clients = current.clients ?? [];
  if (clients.some((client) => client.id === id)) throw new Error("Client already exists: " + id);
  const token = createClientToken();
  const client = makeClientConfig(id, token, allowedIps);
  const file = writeClientToken(baseDir, id, token);
  try {
    saveClients(baseDir, [...clients, client]);
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
  return file;
}

export function rotateGatewayClient(baseDir: string, id: string): string {
  validateId(id);
  const current = loadGatewayConfig(baseDir);
  const clients = current.clients ?? [];
  const index = clients.findIndex((client) => client.id === id);
  if (index < 0) throw new Error("Client not found: " + id);
  const previous = clients[index]!;
  const token = createClientToken();
  const file = clientTokenPath(baseDir, id);
  const oldToken = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  writeClientToken(baseDir, id, token);
  const next = [...clients];
  next[index] = { ...previous, tokenHash: makeClientConfig(id, token, previous.allowedIps).tokenHash, revoked: undefined };
  try {
    saveClients(baseDir, next);
  } catch (error) {
    if (oldToken === undefined) fs.rmSync(file, { force: true });
    else writeFileAtomic(file, oldToken, 0o600);
    throw error;
  }
  return file;
}

export function revokeGatewayClient(baseDir: string, id: string): void {
  const current = loadGatewayConfig(baseDir);
  const clients = current.clients ?? [];
  const index = clients.findIndex((client) => client.id === id);
  if (index < 0) throw new Error("Client not found: " + id);
  const next = [...clients];
  next[index] = { ...next[index]!, revoked: true };
  saveClients(baseDir, next);
  fs.rmSync(clientTokenPath(baseDir, id), { force: true });
}

export function removeGatewayClient(baseDir: string, id: string): void {
  const current = loadGatewayConfig(baseDir);
  const clients = current.clients ?? [];
  if (!clients.some((client) => client.id === id)) throw new Error("Client not found: " + id);
  saveClients(baseDir, clients.filter((client) => client.id !== id));
  fs.rmSync(clientTokenPath(baseDir, id), { force: true });
}
