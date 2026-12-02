import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { isAbsolute, join, parse as parsePath, resolve, sep } from "node:path";

import dotenv from "dotenv";

import type { LiquidationReportsConfig } from "./types";

/** Environment source: `process.env` at runtime, explicit objects in tests. */
export type LiquidationReportsEnv = Readonly<Record<string, string | undefined>>;

export const DEFAULT_LIQUIDATION_REPORTS_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_LIQUIDATION_REPORTS_TIMEOUT_MS = 10_000;
/** Largest delay Node timers accept; larger values overflow to 1ms. */
export const MAX_LIQUIDATION_REPORTS_TIMER_MS = 2_147_483_647;
/** Largest accepted LIQUIDATION_REPORTS_TELEGRAM_ENV_FILE, in bytes. */
export const MAX_TELEGRAM_ENV_FILE_BYTES = 64 * 1024;

const ENABLED = "LIQUIDATION_REPORTS_ENABLED";
const DIRECTORY = "LIQUIDATION_REPORTS_DIR";
const POLL_INTERVAL = "LIQUIDATION_REPORTS_POLL_INTERVAL_MS";
const TIMEOUT = "LIQUIDATION_REPORTS_TIMEOUT_MS";
const ENV_FILE = "LIQUIDATION_REPORTS_TELEGRAM_ENV_FILE";
const MAX_PATH_LENGTH = 4096;
/** Positive decimal integer: no sign, exponent, separator, whitespace or leading zero. */
const TIMER_PATTERN = /^[1-9][0-9]{0,9}$/;

interface CredentialSpec {
  readonly name: "TELEGRAM_BOT_TOKEN" | "TELEGRAM_CHAT_ID";
  readonly pattern: RegExp;
  readonly format: string;
}

/** `<bot id>:<secret>`, limited to characters that are safe inside the Bot API URL path. */
const BOT_TOKEN: CredentialSpec = {
  name: "TELEGRAM_BOT_TOKEN",
  pattern: /^[0-9]{1,20}:[A-Za-z0-9_-]{1,256}$/,
  format: "expected <digits>:<letters, digits, _ or ->",
};

/** Signed integer chat id or public @username; no whitespace. */
const CHAT_ID: CredentialSpec = {
  name: "TELEGRAM_CHAT_ID",
  pattern: /^(?:-?[1-9][0-9]{0,19}|@[A-Za-z][A-Za-z0-9_]{3,31})$/,
  format: "expected a signed integer or @username",
};

/**
 * O_NOFOLLOW refuses a symlink as the final component; O_NONBLOCK and O_NOCTTY stop a FIFO
 * or terminal swapped in after the lstat check from blocking startup or attaching.
 */
const OPEN_FLAGS =
  constants.O_RDONLY |
  optionalFlag(constants.O_NOFOLLOW) |
  optionalFlag(constants.O_NONBLOCK) |
  optionalFlag(constants.O_NOCTTY);

/** Invalid reporting configuration. Messages are static: no values, paths or causes. */
export class LiquidationReportsConfigError extends Error {
  override name = "LiquidationReportsConfigError";
}

/**
 * Parses the optional Telegram liquidation-report settings.
 *
 * Returns `undefined` unless LIQUIDATION_REPORTS_ENABLED is exactly "true"; when it is absent
 * or "false" no other variable is read and no file is touched. Set-but-empty values are
 * rejected, never defaulted. TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID from `env` always win;
 * only a missing one is taken from LIQUIDATION_REPORTS_TELEGRAM_ENV_FILE, which is parsed as
 * data with dotenv.parse. That file is never sourced, executed, passed to dotenv.config or
 * copied into process.env, and every key other than the two Telegram keys is ignored.
 */
export function runtimeLiquidationReportsConfig(
  env: LiquidationReportsEnv = process.env,
): LiquidationReportsConfig | undefined {
  const enabled = env[ENABLED];
  if (enabled === undefined || enabled === "false") return undefined;
  if (enabled !== "true") fail(`${ENABLED} must be exactly "true" or "false"`);

  const rawDirectory = env[DIRECTORY];
  if (rawDirectory === undefined) fail(`${DIRECTORY} is required when ${ENABLED}=true`);
  const directory = parseAbsolutePath(rawDirectory, DIRECTORY);
  const pollIntervalMs = parseTimerMs(
    env[POLL_INTERVAL],
    POLL_INTERVAL,
    DEFAULT_LIQUIDATION_REPORTS_POLL_INTERVAL_MS,
  );
  const timeoutMs = parseTimerMs(env[TIMEOUT], TIMEOUT, DEFAULT_LIQUIDATION_REPORTS_TIMEOUT_MS);

  // A direct value that is set but invalid fails here; it is never silently replaced.
  let botToken = parseCredential(env[BOT_TOKEN.name], BOT_TOKEN, "");
  let chatId = parseCredential(env[CHAT_ID.name], CHAT_ID, "");

  if (botToken === undefined || chatId === undefined) {
    const rawEnvFile = env[ENV_FILE];
    if (rawEnvFile !== undefined) {
      const fromFile = readTelegramEnvFile(parseAbsolutePath(rawEnvFile, ENV_FILE));
      const source = ` from ${ENV_FILE}`;
      botToken ??= parseCredential(fromFile.botToken, BOT_TOKEN, source);
      chatId ??= parseCredential(fromFile.chatId, CHAT_ID, source);
    }
  }
  if (botToken === undefined) fail(missingCredential(BOT_TOKEN));
  if (chatId === undefined) fail(missingCredential(CHAT_ID));

  return Object.freeze({ directory, botToken, chatId, pollIntervalMs, timeoutMs });
}

function readTelegramEnvFile(filePath: string): {
  botToken: string | undefined;
  chatId: string | undefined;
} {
  const parsed = parseEnvData(readBoundedRegularFile(filePath));
  // Whitelist: LIVE_TRADING, private keys, NODE_OPTIONS and every other key are dropped here.
  return { botToken: ownValue(parsed, BOT_TOKEN.name), chatId: ownValue(parsed, CHAT_ID.name) };
}

function parseEnvData(content: string): Readonly<Record<string, string>> {
  try {
    // Data-only parsing: no shell, no interpolation and no process.env writes.
    return dotenv.parse(content);
  } catch {
    return fail(`${ENV_FILE} could not be parsed`);
  }
}

function readBoundedRegularFile(filePath: string): string {
  let fd: number | undefined;
  try {
    const expected = lstatWithoutSymlinks(filePath);
    if (!expected.isFile()) fail(`${ENV_FILE} must be a regular file`);
    fd = openSync(filePath, OPEN_FLAGS);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) {
      fail(`${ENV_FILE} changed while it was being opened`);
    }
    if (opened.size > MAX_TELEGRAM_ENV_FILE_BYTES) fail(fileTooLarge());
    // Read one byte past the limit so a file that grows after fstat is still refused.
    const buffer = Buffer.alloc(MAX_TELEGRAM_ENV_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const bytesRead = readSync(fd, buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_TELEGRAM_ENV_FILE_BYTES) fail(fileTooLarge());
    return buffer.toString("utf8", 0, length);
  } catch (error) {
    if (error instanceof LiquidationReportsConfigError) throw error;
    // fs errors embed the path; replace them with a static message and no cause.
    return fail(`${ENV_FILE} could not be read`);
  } finally {
    if (fd !== undefined) closeQuietly(fd);
  }
}

/** lstat every component so neither the file nor any parent directory may be a symlink. */
function lstatWithoutSymlinks(filePath: string): Stats {
  const { root } = parsePath(filePath);
  let current = root;
  let stats: Stats | undefined;
  for (const segment of filePath.slice(root.length).split(sep)) {
    if (segment.length === 0) continue;
    current = join(current, segment);
    stats = lstatSync(current);
    if (stats.isSymbolicLink()) fail(`${ENV_FILE} must not be or pass through a symbolic link`);
  }
  if (stats === undefined) return fail(`${ENV_FILE} must be a regular file`);
  return stats;
}

function parseAbsolutePath(raw: string, name: string): string {
  if (!isSafeAbsolutePath(raw)) {
    fail(
      `${name} must be an absolute path without "." or ".." segments, surrounding whitespace or control characters`,
    );
  }
  return resolve(raw);
}

function isSafeAbsolutePath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_PATH_LENGTH &&
    value.trim() === value &&
    !hasControlCharacter(value) &&
    isAbsolute(value) &&
    !value.split(sep).some((segment) => segment === "." || segment === "..")
  );
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function parseTimerMs(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = TIMER_PATTERN.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value > MAX_LIQUIDATION_REPORTS_TIMER_MS) {
    fail(`${name} must be a decimal integer from 1 to ${MAX_LIQUIDATION_REPORTS_TIMER_MS}`);
  }
  return value;
}

function parseCredential(
  raw: string | undefined,
  spec: CredentialSpec,
  source: string,
): string | undefined {
  if (raw === undefined) return undefined;
  if (!spec.pattern.test(raw)) fail(`${spec.name}${source} is invalid (${spec.format})`);
  return raw;
}

function missingCredential(spec: CredentialSpec): string {
  return `${spec.name} is required when ${ENABLED}=true (set it directly or in ${ENV_FILE})`;
}

function fileTooLarge(): string {
  return `${ENV_FILE} exceeds ${MAX_TELEGRAM_ENV_FILE_BYTES} bytes`;
}

function ownValue(values: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(values, key) ? values[key] : undefined;
}

/** Platform-specific open(2) flags may be absent; an absent flag contributes nothing. */
function optionalFlag(flag: number | undefined): number {
  return flag ?? 0;
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Closing a read-only descriptor cannot change what was already read.
  }
}

function fail(message: string): never {
  throw new LiquidationReportsConfigError(message);
}
