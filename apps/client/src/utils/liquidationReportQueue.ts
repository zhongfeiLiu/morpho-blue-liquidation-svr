/**
 * Durable plain-text Telegram reports for submitted liquidations.
 *
 * Each transaction (positive chainId + lowercase hash) owns one versioned JSON record:
 * pending (sanitized context) -> ready (immutable report text) -> sent (kept as a dedupe marker).
 * Ready text is persisted before any HTTP request, and a record is marked sent only after Telegram
 * acknowledges it. Delivery is therefore at-least-once: a crash or an ambiguous acknowledgement can
 * resend the identical text. It is never exactly-once.
 *
 * Exactly one queue instance (one process) may use a directory; there is no cross-process lock.
 * The directory must be an absolute path whose existing components are real directories (no symlinks).
 * The worker only calls the injected read callbacks and the fixed Telegram endpoint. It never touches
 * wallets, nonces, broadcasting, process.env or config.
 */
import { randomBytes } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';

import { formatUnits, type Address, type Hex } from 'viem';

import { settleLiquidation, type SubmittedLiquidation, validateSubmittedLiquidation } from './receiptSettlement.js';

export type { SubmittedLiquidation } from './receiptSettlement.js';

export interface LiquidationReportQueueOptions {
  directory: string;
  botToken: string;
  chatId: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  warn?: (message: string) => void;
  fetchReceipt: (hash: Hex) => Promise<unknown>;
  fetchBlock: (hash: Hex) => Promise<{ hash: Hex; timestamp: bigint }>;
  fetchTokenMetadata: (token: Address) => Promise<{ decimals: number; symbol: string }>;
  getUsdPrices?: (token: Address) => Promise<{ loanUsd: number; ethUsd: number; observedAt: string } | undefined>;
}

const RECORD_VERSION = 1;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_RECORD_BYTES = 32 * 1024;
const MAX_REPORT_CHARS = 3_900;
const BASE_CHAIN_ID = 8453;
// Latest block time whose UTC+8 rendering stays within a four-digit year (inside the Date range).
const MAX_BLOCK_SECONDS = 253_402_271_999n;
const RECORD_FILE = /^liq-([1-9][0-9]{0,15})-(0x[0-9a-f]{64})\.json$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const UNSAFE_TEXT = /[^\p{L}\p{N}\p{Sc} .,:;_+\/()=-]/gu;
const { O_CREAT, O_EXCL, O_RDONLY, O_WRONLY } = fsConstants;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

type Settlement = NonNullable<ReturnType<typeof settleLiquidation>>;
type TokenMetadata = { decimals: number; symbol: string };
type UsdPrices = { loanUsd: number; ethUsd: number; observedAt: string };
type RecordKey = { chainId: number; hash: string };
type PendingRecord = { version: typeof RECORD_VERSION; state: 'pending'; context: SubmittedLiquidation };
type FinalRecord = {
  version: typeof RECORD_VERSION;
  state: 'ready' | 'sent';
  context: SubmittedLiquidation;
  text: string;
};
type StoredRecord = PendingRecord | FinalRecord;
type ReportInput = {
  context: SubmittedLiquidation;
  settlement: Settlement;
  gross: bigint | undefined;
  blockSeconds: bigint;
  token: TokenMetadata | undefined;
  prices: UsdPrices | undefined;
  observedAt: string;
};

export class LiquidationReportQueue {
  private readonly directory: string;
  private readonly sendUrl: string;
  private readonly chatId: string;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly warnSink: (message: string) => void;
  private readonly options: LiquidationReportQueueOptions;
  private readonly sentNames = new Set<string>();
  private readonly warned = new Set<string>();
  private controller = new AbortController();
  private stopped = false;
  private interval: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private queued: Promise<void> | undefined;
  private lock: Promise<unknown> = Promise.resolve();

  constructor(options: LiquidationReportQueueOptions) {
    // Validation messages never echo option values: the token and chat id are secrets.
    if (typeof options.directory !== 'string' || !isAbsolute(options.directory)) {
      fail('directory must be an absolute path');
    }
    if (typeof options.botToken !== 'string' || !/^[A-Za-z0-9:_-]+$/.test(options.botToken)) {
      fail('botToken must be a non-empty bot token');
    }
    if (
      typeof options.chatId !== 'string' ||
      options.chatId.trim().length === 0 ||
      options.chatId.length > 128 ||
      /\p{Cc}/u.test(options.chatId)
    ) {
      fail('chatId must be a non-empty chat id');
    }
    for (const name of ['fetchReceipt', 'fetchBlock', 'fetchTokenMetadata'] as const) {
      if (typeof options[name] !== 'function') fail(`${name} must be a function`);
    }
    for (const name of ['fetchImpl', 'warn', 'getUsdPrices'] as const) {
      if (options[name] !== undefined && typeof options[name] !== 'function') {
        fail(`${name} must be a function when provided`);
      }
    }
    this.pollIntervalMs = positiveMs(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 'pollIntervalMs');
    this.timeoutMs = positiveMs(options.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs');
    this.directory = resolve(options.directory);
    this.sendUrl = `https://api.telegram.org/bot${options.botToken}/sendMessage`;
    this.chatId = options.chatId;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.warnSink = options.warn ?? ((message: string) => console.warn(message));
    this.options = options;
  }

  /** Durably records a pending report (idempotent per chainId + hash), then triggers a detached drain. */
  async track(context: SubmittedLiquidation): Promise<void> {
    const clean = validateSubmittedLiquidation(context);
    if (clean === undefined) throw new Error('LiquidationReportQueue: invalid liquidation context');
    const name = recordName(clean.chainId, clean.hash);
    const key = parseRecordName(name);
    if (key === undefined) throw new Error('LiquidationReportQueue: invalid liquidation context');
    await this.exclusive(async () => {
      await this.ensureDirectory();
      const existing = await this.readRecord(name, key);
      if (existing === 'corrupt') {
        throw new Error('LiquidationReportQueue: existing report record is unreadable or unsafe; left untouched');
      }
      // An existing record is never regressed and its stored context is never replaced.
      if (existing !== undefined) return;
      await this.writeRecord(name, { version: RECORD_VERSION, state: 'pending', context: clean });
      this.sentNames.delete(name);
    });
    this.kick();
  }

  start(): void {
    if (this.interval !== undefined) return;
    this.stopped = false;
    if (this.controller.signal.aborted) this.controller = new AbortController();
    const interval = setInterval(() => this.kick(), this.pollIntervalMs);
    unrefTimer(interval);
    this.interval = interval;
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    if (this.interval !== undefined) clearInterval(this.interval);
    this.interval = undefined;
    this.controller.abort();
  }

  /** Awaits one drain pass that starts after any in-flight pass. Never rejects; a no-op while stopped. */
  drainOnce(): Promise<void> {
    if (this.running === undefined) {
      this.running = this.runPass().finally(() => {
        this.running = undefined;
      });
      return this.running;
    }
    this.queued ??= this.running.then(() => {
      this.queued = undefined;
      return this.drainOnce();
    });
    return this.queued;
  }

  private kick(): void {
    if (this.stopped) return;
    void this.drainOnce().catch(() => this.warn('liquidation report drain failed'));
  }

  private async runPass(): Promise<void> {
    const signal = this.controller.signal;
    if (this.stopped || signal.aborted) return;
    try {
      const names = await this.exclusive(async () => {
        await this.ensureDirectory();
        return readdir(this.directory);
      });
      for (const name of names.sort()) {
        const key = parseRecordName(name);
        if (key === undefined || this.sentNames.has(name)) continue;
        if (signal.aborted) return;
        try {
          await this.processRecord(name, key, signal);
        } catch {
          this.warnOnce(name, 'liquidation report record could not be processed; it will be retried');
        }
      }
    } catch {
      this.warnOnce('', 'liquidation report directory is unavailable or unsafe');
    }
  }

  private async processRecord(name: string, key: RecordKey, signal: AbortSignal): Promise<void> {
    const stored = await this.exclusive(() => this.readRecord(name, key));
    if (stored === undefined) return;
    if (stored === 'corrupt') {
      this.warnOnce(name, 'liquidation report record is unreadable or unsafe; left untouched');
      return;
    }
    let record: FinalRecord;
    if (stored.state === 'pending') {
      const text = await this.buildReport(name, stored.context, signal);
      if (text === undefined) return;
      record = { version: RECORD_VERSION, state: 'ready', context: stored.context, text };
      // The immutable text is persisted before any HTTP attempt.
      if (!(await this.transition(name, key, stored, record))) return;
    } else {
      record = stored;
    }
    if (record.state === 'ready') {
      if (!(await this.send(name, record.text, signal))) return;
      if (!(await this.transition(name, key, record, { ...record, state: 'sent' }))) return;
    }
    this.sentNames.add(name);
  }

  private async buildReport(name: string, context: SubmittedLiquidation, signal: AbortSignal): Promise<string | undefined> {
    let receipt: unknown;
    let block: unknown;
    try {
      receipt = await this.bounded(signal, async () => this.options.fetchReceipt(context.hash));
    } catch {
      return undefined;
    }
    if (receipt === undefined || receipt === null) return undefined;
    const settlement = settleLiquidation(context, receipt);
    if (settlement === undefined) {
      this.warnOnce(name, 'liquidation receipt does not match its submitted context; record kept pending');
      return undefined;
    }
    try {
      block = await this.bounded(signal, async () => this.options.fetchBlock(settlement.blockHash));
    } catch {
      return undefined;
    }
    const blockSeconds = blockTimestamp(block, settlement.blockHash);
    if (blockSeconds === undefined) {
      this.warnOnce(name, 'liquidation block lookup returned an invalid block; record kept pending');
      return undefined;
    }
    const token = await this.optional(signal, async () => this.options.fetchTokenMetadata(context.loanToken), tokenMetadata);
    const gross = grossProceeds(settlement);
    const prices =
      gross !== undefined &&
      settlement.fees.complete &&
      settlement.fees.totalFeeWei !== undefined &&
      this.options.getUsdPrices !== undefined
        ? await this.optional(signal, async () => this.options.getUsdPrices?.(context.loanToken), usdPrices)
        : undefined;
    if (signal.aborted) return undefined;
    return formatReport({ context, settlement, gross, blockSeconds, token, prices, observedAt: new Date().toISOString() });
  }

  private async send(name: string, text: string, signal: AbortSignal): Promise<boolean> {
    const fetchImpl = this.fetchImpl;
    const body = JSON.stringify({ chat_id: this.chatId, text, disable_web_page_preview: true });
    try {
      // The deadline covers both the request and reading the response body.
      const acknowledged = await this.bounded(signal, async (abortSignal) => {
        const response = await fetchImpl(this.sendUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: abortSignal,
        });
        if (!response.ok) {
          discardBody(response);
          return false;
        }
        const payload: unknown = await response.json();
        return isRecord(payload) && payload.ok === true;
      });
      if (acknowledged) return true;
    } catch {
      // Network failure, timeout, stop or unreadable body: the ready record is retried later.
    }
    if (!signal.aborted) this.warnOnce(name, 'telegram did not acknowledge a liquidation report; it will be retried');
    return false;
  }

  private transition(name: string, key: RecordKey, from: StoredRecord, to: FinalRecord): Promise<boolean> {
    return this.exclusive(async () => {
      await this.ensureDirectory();
      const current = await this.readRecord(name, key);
      // Only the exact record that was read may advance; anything else is left untouched.
      if (current === undefined || current === 'corrupt' || JSON.stringify(current) !== JSON.stringify(from)) {
        return false;
      }
      await this.writeRecord(name, to);
      return true;
    });
  }

  private async readRecord(name: string, key: RecordKey): Promise<StoredRecord | 'corrupt' | undefined> {
    const path = join(this.directory, name);
    const info = await lstatIfExists(path);
    if (info === undefined) return undefined;
    if (!info.isFile() || info.size > MAX_RECORD_BYTES) return 'corrupt';
    const handle = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > MAX_RECORD_BYTES) return 'corrupt';
      return parseRecord(await handle.readFile('utf8'), key) ?? 'corrupt';
    } finally {
      await handle.close();
    }
  }

  private async writeRecord(name: string, record: StoredRecord): Promise<void> {
    const data = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(data, 'utf8') > MAX_RECORD_BYTES) throw new Error('report record too large');
    const temp = join(this.directory, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
    const handle = await open(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try {
      try {
        await handle.chmod(0o600);
        await handle.writeFile(data, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, join(this.directory, name));
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
    await syncDirectory(this.directory);
  }

  private async ensureDirectory(): Promise<void> {
    const { root } = parse(this.directory);
    let current = root;
    for (const part of this.directory.slice(root.length).split(sep)) {
      if (part.length === 0) continue;
      current = join(current, part);
      let info = await lstatIfExists(current);
      if (info === undefined) {
        await mkdir(current, { mode: 0o700 }).catch((error: unknown) => {
          if (!isErrno(error, 'EEXIST')) throw error;
        });
        info = await lstat(current);
      }
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('unsafe report directory');
    }
    if (((await lstat(this.directory)).mode & 0o777) !== 0o700) await chmod(this.directory, 0o700);
  }

  /** Bounds a callback by timeoutMs and by stop(), even when it ignores its AbortSignal. */
  private bounded<T>(signal: AbortSignal, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(new Error('stopped'));
    const local = new AbortController();
    return new Promise<T>((resolvePromise, rejectPromise) => {
      let active = true;
      const close = (): boolean => {
        if (!active) return false;
        active = false;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        return true;
      };
      const abandon = (reason: string): void => {
        if (!close()) return;
        local.abort();
        rejectPromise(new Error(reason));
      };
      const onAbort = (): void => abandon('stopped');
      const timer = setTimeout(() => abandon('timeout'), this.timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      let pending: Promise<T>;
      try {
        pending = task(local.signal);
      } catch (error) {
        pending = Promise.reject(error);
      }
      // Late settlements after a timeout or stop are absorbed here.
      pending.then(
        (value) => {
          if (close()) resolvePromise(value);
        },
        (error: unknown) => {
          if (close()) rejectPromise(error);
        },
      );
    });
  }

  private async optional<T>(
    signal: AbortSignal,
    task: () => Promise<unknown>,
    validate: (value: unknown) => T | undefined,
  ): Promise<T | undefined> {
    try {
      return validate(await this.bounded(signal, task));
    } catch {
      return undefined;
    }
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.lock.then(task);
    this.lock = result.catch(() => undefined);
    return result;
  }

  private warn(message: string): void {
    try {
      this.warnSink(message);
    } catch {
      // A failing warn sink must never break the queue.
    }
  }

  private warnOnce(scope: string, message: string): void {
    const id = `${scope}|${message}`;
    if (this.warned.has(id)) return;
    this.warned.add(id);
    this.warn(message);
  }
}

function fail(reason: string): never {
  throw new Error(`LiquidationReportQueue: ${reason}`);
}

function positiveMs(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_TIMER_MS) {
    fail(`${name} must be a finite positive number of milliseconds`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrno(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

async function lstatIfExists(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw error;
  }
}

async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Directory fsync is best effort; the record file itself was already fsynced.
  }
}

function unrefTimer(timer: unknown): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
    timer.unref();
  }
}

function discardBody(response: Response): void {
  try {
    response.body?.cancel().catch(() => undefined);
  } catch {
    // Mocked or already-consumed bodies need no cleanup.
  }
}

function recordName(chainId: number, hash: string): string {
  return `liq-${chainId}-${hash.toLowerCase()}.json`;
}

function parseRecordName(name: string): RecordKey | undefined {
  const match = RECORD_FILE.exec(name);
  const digits = match?.[1];
  const hash = match?.[2];
  if (digits === undefined || hash === undefined) return undefined;
  const chainId = Number(digits);
  return Number.isSafeInteger(chainId) ? { chainId, hash } : undefined;
}

function parseRecord(raw: string, key: RecordKey): StoredRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value.version !== RECORD_VERSION) return undefined;
  const context = validateSubmittedLiquidation(value.context);
  if (context === undefined || context.chainId !== key.chainId || context.hash.toLowerCase() !== key.hash) {
    return undefined;
  }
  const { state, text } = value;
  if (state === 'pending') return text === undefined ? { version: RECORD_VERSION, state, context } : undefined;
  if ((state === 'ready' || state === 'sent') && typeof text === 'string' && text.length > 0 && text.length <= MAX_REPORT_CHARS) {
    return { version: RECORD_VERSION, state, context, text };
  }
  return undefined;
}

function blockTimestamp(block: unknown, expectedHash: Hex): bigint | undefined {
  if (!isRecord(block)) return undefined;
  const { hash, timestamp } = block;
  if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash) || hash.toLowerCase() !== expectedHash.toLowerCase()) {
    return undefined;
  }
  return typeof timestamp === 'bigint' && timestamp >= 0n && timestamp <= MAX_BLOCK_SECONDS ? timestamp : undefined;
}

function tokenMetadata(value: unknown): TokenMetadata | undefined {
  if (!isRecord(value)) return undefined;
  const { decimals, symbol } = value;
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return undefined;
  const clean = typeof symbol === 'string' ? sanitizeText(symbol, 24) : '';
  return { decimals, symbol: clean.length > 0 ? clean : '(no symbol)' };
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function usdPrices(value: unknown): UsdPrices | undefined {
  if (!isRecord(value)) return undefined;
  const { loanUsd, ethUsd, observedAt } = value;
  return isPositiveNumber(loanUsd) &&
    isPositiveNumber(ethUsd) &&
    typeof observedAt === 'string' &&
    ISO_TIMESTAMP.test(observedAt) &&
    Number.isFinite(Date.parse(observedAt))
    ? { loanUsd, ethUsd, observedAt }
    : undefined;
}

/** Gross proceeds come only from the settlement: reverted is zero, unverified is unknown. */
function grossProceeds(settlement: Settlement): bigint | undefined {
  if (settlement.status === 'reverted') return 0n;
  return settlement.status === 'liquidated' ? settlement.grossProfitAssets : undefined;
}

function estimateNetUsd(
  gross: bigint | undefined,
  fees: Settlement['fees'],
  token: TokenMetadata | undefined,
  prices: UsdPrices | undefined,
): string | undefined {
  if (gross === undefined || prices === undefined || !fees.complete || fees.totalFeeWei === undefined) return undefined;
  let grossUsd = 0;
  if (gross !== 0n) {
    if (token === undefined) return undefined;
    grossUsd = Number(formatUnits(gross, token.decimals)) * prices.loanUsd;
  }
  const net = grossUsd - Number(formatUnits(fees.totalFeeWei, 18)) * prices.ethUsd;
  if (!Number.isFinite(net) || Math.abs(net) >= 1e15) return undefined;
  return `${net < 0 ? '-' : ''}$${Math.abs(net).toFixed(2)}`;
}

function sanitizeText(value: string, maxChars: number): string {
  const chars = Array.from(value.slice(0, maxChars * 2).replace(UNSAFE_TEXT, '?'));
  const cut = chars.slice(0, maxChars).join('');
  return chars.length > maxChars || value.length > maxChars * 2 ? `${cut}...` : cut;
}

function formatWei(value: bigint | undefined): string {
  return value === undefined ? 'unknown' : `${formatUnits(value, 18)} ETH (${value} wei)`;
}

function formatTokenAmount(raw: bigint, token: TokenMetadata | undefined): string {
  return token === undefined
    ? `${raw} raw units (token metadata unavailable)`
    : `${formatUnits(raw, token.decimals)} ${token.symbol} (${raw} raw units)`;
}

function formatSgt(seconds: bigint): string {
  const iso = new Date(Number(seconds) * 1_000 + 8 * 3_600_000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} SGT (UTC+8)`;
}

function boundText(text: string): string {
  if (text.length <= MAX_REPORT_CHARS) return text;
  return `${text.slice(0, MAX_REPORT_CHARS - 12).replace(/[\uD800-\uDBFF]$/, '')}\n[truncated]`;
}

function formatReport(input: ReportInput): string {
  const { context, settlement, gross, token, prices } = input;
  const { fees } = settlement;
  const missing = fees.missingComponents.slice(0, 5).map((item) => sanitizeText(item, 40)).join(', ') || 'unspecified';
  const net = estimateNetUsd(gross, fees, token, prices);
  const lines = [
    'Morpho Blue liquidation report',
    `Status: ${settlement.status}`,
    ...(settlement.reason === undefined ? [] : [`Reason: ${sanitizeText(settlement.reason, 160)}`]),
    `Chain: ${context.chainId}`,
    `Transaction: ${context.hash}`,
    context.chainId === BASE_CHAIN_ID
      ? `Explorer: https://basescan.org/tx/${context.hash}`
      : 'Explorer: not linked for this chain',
    `Block: ${settlement.blockNumber} (1 receipt confirmation: included, not final)`,
    `Block time: ${formatSgt(input.blockSeconds)} (on-chain unix ${input.blockSeconds})`,
    `Submitted at (local clock): ${context.submittedAt}`,
    `Report observed at (local clock): ${input.observedAt}`,
    `Market: ${context.marketId}`,
    `Borrower: ${context.borrower}`,
    `Loan token: ${context.loanToken}`,
    `Gross token proceeds (from settlement): ${gross === undefined ? 'unknown' : formatTokenAmount(gross, token)}`,
    'Actual gas paid (ETH):',
    `  L2 execution: ${formatWei(fees.l2ExecutionFeeWei)}`,
    `  L1 data: ${formatWei(fees.l1DataFeeWei)}`,
    `  Operator: ${formatWei(fees.operatorFeeWei)}`,
    fees.complete && fees.totalFeeWei !== undefined
      ? `  Total: ${formatWei(fees.totalFeeWei)}`
      : `  Total: unknown (missing ${missing}); known ${formatWei(fees.knownFeeWei)} is only a lower bound, not full gas`,
    net === undefined || prices === undefined
      ? 'Estimated net USD: unknown'
      : `Estimated net USD at report-time prices (not historical, not exact): ${net}\nUSD prices observed at ${prices.observedAt}: loan token ${prices.loanUsd}, ETH ${prices.ethUsd}`,
  ];
  return boundText(lines.join('\n'));
}
