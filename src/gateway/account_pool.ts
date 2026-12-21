import fs from "fs";
import path from "path";

import { type AccountFile, isAccountFile } from "../account_file";
import { loadAccountStatusRegistry, updateAccountStatus } from "../account_status_store";
import { writeJsonFile } from "../local_files";
import { assertAccountPath, getAccountDir, isAccountPathUsable } from "../paths";
import { loadRegistry } from "../registry_store";
import { getAccountOrder } from "../account_manager";
import { TokenPair, deriveTokenDetails, isTokenFresh } from "./token_utils";

const MAX_ASSIGNMENTS = 4096;

export interface AccountState {
  name: string;
  accountDir: string;
  tokens: TokenPair;
  cooldownUntilMs: number;
  lastError?: string;
  consecutiveFailures: number;
}

export class AccountPool {
  private readonly baseDir: string;
  private readonly accounts: AccountState[];
  private readonly sessionAssignments = new Map<string, string>();

  constructor(baseDir: string, accounts: AccountState[]) {
    this.baseDir = baseDir;
    this.accounts = accounts;
  }

  static loadFromRegistry(baseDir: string): AccountPool {
    const registry = loadRegistry(baseDir);
    const orderedAccounts = getAccountOrder(registry);
    const { statuses } = loadAccountStatusRegistry(baseDir);
    const accounts: AccountState[] = [];

    for (const name of orderedAccounts) {
      const accountDir = getAccountDir(baseDir, name);
      if (!isAccountPathUsable(accountDir)) continue;
      const tokens = loadTokens(accountDir);

      if (!tokens) {
        continue;
      }

      accounts.push({
        name,
        accountDir,
        tokens,
        cooldownUntilMs: statuses[name]?.cooldownUntilMs ?? 0,
        consecutiveFailures: statuses[name]?.consecutiveFailures ?? 0,
        lastError: statuses[name]?.lastError
      });
    }

    return new AccountPool(baseDir, accounts);
  }

  getAccounts(): AccountState[] {
    return this.accounts;
  }

  getBaseDir(): string {
    return this.baseDir;
  }

  getStickyAccount(sessionKey: string): AccountState | undefined {
    const assigned = this.sessionAssignments.get(sessionKey);

    if (!assigned) {
      return undefined;
    }

    return this.accounts.find((account) => account.name === assigned);
  }

  assignAccount(sessionKey: string, accountName: string): void {
    if (this.sessionAssignments.size >= MAX_ASSIGNMENTS && !this.sessionAssignments.has(sessionKey)) {
      const oldest = this.sessionAssignments.keys().next().value;
      if (oldest !== undefined) this.sessionAssignments.delete(oldest);
    }
    this.sessionAssignments.set(sessionKey, accountName);
  }

  clearAssignment(sessionKey: string): void {
    this.sessionAssignments.delete(sessionKey);
  }

  pickNextAvailable(excluded: Set<string>): AccountState | undefined {
    const now = Date.now();

    for (const account of this.accounts) {
      if (excluded.has(account.name)) {
        continue;
      }

      if (account.cooldownUntilMs > now) {
        continue;
      }

      return account;
    }

    return undefined;
  }

  markAttempt(account: AccountState): void {
    const attemptAtMs = Date.now();

    updateAccountStatus(this.baseDir, account.name, (previous) => ({
      ...previous,
      lastAttemptAtMs: attemptAtMs
    }));
  }

  markQuota(account: AccountState, cooldownSeconds: number, resetsAtMs?: number): void {
    const quotaAtMs = Date.now();
    account.consecutiveFailures += 1;
    account.lastError = "usage_limit_reached";
    const until =
      resetsAtMs && resetsAtMs > quotaAtMs ? resetsAtMs : quotaAtMs + cooldownSeconds * 1000;
    account.cooldownUntilMs = until;

    updateAccountStatus(this.baseDir, account.name, (previous) => ({
      ...previous,
      lastAttemptAtMs: quotaAtMs,
      lastQuotaAtMs: quotaAtMs,
      cooldownUntilMs: until,
      consecutiveFailures: (previous.consecutiveFailures ?? 0) + 1,
      lastError: "usage_limit_reached"
    }));
  }

  markAuthFailure(account: AccountState, message: string): void {
    const failureAtMs = Date.now();
    const cooldownUntilMs = failureAtMs + 60 * 1000;
    account.consecutiveFailures += 1;
    account.lastError = message;
    account.cooldownUntilMs = cooldownUntilMs;

    updateAccountStatus(this.baseDir, account.name, (previous) => ({
      ...previous,
      lastAttemptAtMs: failureAtMs,
      cooldownUntilMs,
      consecutiveFailures: (previous.consecutiveFailures ?? 0) + 1,
      lastError: message
    }));
  }

  markSuccess(account: AccountState): void {
    const successAtMs = Date.now();
    // A concurrent request may have recorded a cooldown while this stream was open.
    if (account.cooldownUntilMs > successAtMs) return;
    account.cooldownUntilMs = 0;
    account.consecutiveFailures = 0;
    account.lastError = undefined;

    updateAccountStatus(this.baseDir, account.name, (previous) => ({
      ...previous,
      lastAttemptAtMs: successAtMs,
      lastSuccessAtMs: successAtMs,
      consecutiveFailures: 0,
      cooldownUntilMs: undefined,
      lastError: undefined
    }));
  }

  updateTokens(account: AccountState, tokens: TokenPair): void {
    // A local credential update does not mean the request has succeeded.
    persistTokens(account.accountDir, tokens);
    account.tokens = tokens;
  }

  isTokenFresh(account: AccountState, bufferSeconds: number): boolean {
    return isTokenFresh(account.tokens.expiresAtMs, bufferSeconds);
  }
}

function loadTokens(accountDir: string): TokenPair | undefined {
  const authPath = path.join(accountDir, "auth.json");

  if (!fs.existsSync(authPath)) {
    return undefined;
  }

  let data: unknown;

  try {
    data = JSON.parse(fs.readFileSync(authPath, "utf8"));
  } catch {
    process.stderr.write(
      `Warning: auth.json for ${accountDir} is invalid and will be skipped.\n`
    );
    return undefined;
  }
  if (!isAccountFile(data)) {
    return undefined;
  }
  const tokens = data.tokens;
  if (!tokens.refresh_token?.trim()) {
    return undefined;
  }

  const details = deriveTokenDetails(tokens.access_token, tokens.id_token ?? undefined);

  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    idToken: tokens.id_token ?? undefined,
    accountId: tokens.account_id ?? details.chatgptAccountId,
    ...details
  };
}

function persistTokens(accountDir: string, tokens: TokenPair): void {
  assertAccountPath(accountDir);
  const authPath = path.join(accountDir, "auth.json");
  const data: AccountFile = {
    OPENAI_API_KEY: null,
    tokens: {
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      id_token: tokens.idToken,
      account_id: tokens.accountId
    },
    last_refresh: new Date().toISOString()
  };

  if (!isAccountFile(data) || !data.tokens.refresh_token?.trim() || !fs.existsSync(authPath)) {
    throw new Error("Cannot safely update the local account file.");
  }
  writeJsonFile(authPath, data);
}
