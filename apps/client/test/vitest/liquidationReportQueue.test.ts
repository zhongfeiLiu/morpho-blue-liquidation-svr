import { lstat, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { formatUnits, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import {
  LiquidationReportQueue,
  type LiquidationReportQueueOptions,
  type SubmittedLiquidation,
} from '../../src/utils/liquidationReportQueue.js';
import { settleLiquidation } from '../../src/utils/receiptSettlement.js';

vi.mock('../../src/utils/receiptSettlement.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/receiptSettlement.js')>()),
  settleLiquidation: vi.fn(),
}));

type Settlement = NonNullable<ReturnType<typeof settleLiquidation>>;
type StoredFile = { version: number; state: string; text?: string; context: SubmittedLiquidation };

const settle = vi.mocked(settleLiquidation);
const TOKEN = '123456:dummy-token';
const CHAT = '-100777';
const hex = (digit: string, length: number): Hex => `0x${digit.repeat(length)}`;
const HASH = hex('a', 64);
const HASH2 = hex('9', 64);
const HASH3 = hex('8', 64);
const ctx: SubmittedLiquidation = {
  chainId: 8453,
  hash: HASH,
  marketId: hex('c', 64),
  borrower: hex('1', 40),
  executor: hex('2', 40),
  treasury: hex('3', 40),
  morpho: hex('4', 40),
  loanToken: hex('5', 40),
  sender: hex('6', 40),
  submittedAt: '2026-10-16T08:00:00.000Z',
};

const settlement = (over: Partial<Settlement> = {}): Settlement => ({
  status: 'liquidated',
  hash: HASH,
  blockHash: hex('b', 64),
  blockNumber: 123n,
  repaidAssets: 10n,
  grossProfitAssets: 5n,
  fees: {
    l2ExecutionFeeWei: 7n,
    l1DataFeeWei: undefined,
    operatorFeeWei: undefined,
    knownFeeWei: 7n,
    missingComponents: ['l1DataFee', 'operatorFee'],
    complete: false,
    totalFeeWei: undefined,
  },
  ...over,
});
const reply = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const okFetch = (): Mock<typeof fetch> => vi.fn<typeof fetch>(async () => reply(200, { ok: true }));
const bodyOf = (mock: Mock<typeof fetch>, index: number): Record<string, unknown> & { text: string } =>
  JSON.parse(String(mock.mock.calls[index]?.[1]?.body)) as Record<string, unknown> & { text: string };
const useFakeTimers = (): void => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
};
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let base = '';
let dir = '';
const queues: LiquidationReportQueue[] = [];
const make = (over: Partial<LiquidationReportQueueOptions> = {}): LiquidationReportQueue => {
  const queue = new LiquidationReportQueue({
    directory: dir,
    botToken: TOKEN,
    chatId: CHAT,
    timeoutMs: 1_000,
    fetchImpl: okFetch(),
    warn: vi.fn(),
    fetchReceipt: vi.fn(async () => ({ transactionHash: HASH })),
    fetchBlock: vi.fn(async (hash: Hex) => ({ hash, timestamp: 1_700_000_000n })),
    fetchTokenMetadata: vi.fn(async () => ({ decimals: 6, symbol: 'USDC' })),
    ...over,
  });
  queues.push(queue);
  return queue;
};
const file = (hash: Hex = HASH): string => join(dir, `liq-8453-${hash}.json`);
const stored = async (hash: Hex = HASH): Promise<StoredFile> =>
  JSON.parse(await readFile(file(hash), 'utf8')) as StoredFile;
const seed = async (context: SubmittedLiquidation = ctx): Promise<void> => {
  const queue = make();
  queue.stop();
  await queue.track(context);
};

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'lrq-')));
  dir = join(base, 'reports');
  settle.mockReset();
  settle.mockImplementation(() => settlement());
});

afterEach(async () => {
  for (const queue of queues.splice(0)) queue.stop();
  vi.useRealTimers();
  await rm(base, { recursive: true, force: true });
});

describe('LiquidationReportQueue', () => {
  it('validates options without echoing secrets and starts no work in the constructor', () => {
    const fetchImpl = okFetch();
    make({ fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    const invalid: Partial<LiquidationReportQueueOptions>[] = [
      { directory: 'relative/reports' },
      { botToken: '' },
      { botToken: `${TOKEN}/x` },
      { chatId: '  ' },
      { pollIntervalMs: 0 },
      { timeoutMs: Number.NaN },
    ];
    for (const over of invalid) {
      let message = '';
      try {
        make(over);
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain('LiquidationReportQueue');
      expect(message).not.toContain(TOKEN);
      expect(message).not.toContain(CHAT);
    }
  });

  it('keeps pending across missing receipts, callback errors, bad blocks and restart, then sends once', async () => {
    await seed();
    await make({ fetchReceipt: vi.fn(async () => undefined) }).drainOnce();
    await make({ fetchReceipt: vi.fn(async () => Promise.reject(new Error('transaction not found'))) }).drainOnce();
    await make({ fetchBlock: vi.fn(async () => ({ hash: hex('d', 64), timestamp: 1n })) }).drainOnce();
    expect(await stored()).toMatchObject({ version: 1, state: 'pending', context: ctx });
    const fetchImpl = okFetch();
    const restarted = make({ fetchImpl });
    await restarted.drainOnce();
    expect((await stored()).state).toBe('sent');
    await restarted.track({ ...ctx, submittedAt: '2026-10-16T09:00:00.000Z' });
    await restarted.drainOnce();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await stored()).context.submittedAt).toBe(ctx.submittedAt);
  });

  it('persists ready text before delivery and retries identical text after restart', async () => {
    await seed();
    const warn = vi.fn<(message: string) => void>(() => {
      throw new Error('sink');
    });
    const failing = vi.fn<typeof fetch>(async () => Promise.reject(new Error(`boom ${TOKEN} ${CHAT}`)));
    await make({ fetchImpl: failing, warn }).drainOnce();
    const ready = await stored();
    expect(ready.state).toBe('ready');
    expect(bodyOf(failing, 0).text).toBe(ready.text);
    const fetchReceipt = vi.fn(async () => undefined);
    const fetchImpl = okFetch();
    await make({ fetchImpl, fetchReceipt }).drainOnce();
    expect(fetchReceipt).not.toHaveBeenCalled();
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(bodyOf(fetchImpl, 0)).toEqual({ chat_id: CHAT, text: ready.text, disable_web_page_preview: true });
    expect(await stored()).toMatchObject({ state: 'sent', text: ready.text });
    expect(warn).toHaveBeenCalled();
    for (const [message] of warn.mock.calls) expect(message).not.toMatch(/boom|dummy-token|100777|telegram\.org/);
  });

  it('keeps ready on HTTP 200 ok:false, 429 and 5xx without rebuilding the report', async () => {
    await seed();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(reply(200, { ok: false }))
      .mockResolvedValueOnce(reply(429, { ok: false, parameters: { retry_after: 3 } }))
      .mockResolvedValueOnce(reply(502, {}))
      .mockImplementation(async () => reply(200, { ok: true }));
    const queue = make({ fetchImpl });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await queue.drainOnce();
      expect((await stored()).state).toBe('ready');
    }
    await queue.drainOnce();
    expect((await stored()).state).toBe('sent');
    expect(new Set(fetchImpl.mock.calls.map((_call, index) => bodyOf(fetchImpl, index).text)).size).toBe(1);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('bounds callbacks and response bodies that ignore abort, then makes progress', async () => {
    useFakeTimers();
    await seed();
    const receiptCalled = deferred();
    const metadataCalled = deferred();
    const bodyCalled = deferred();
    const fetchReceipt = vi
      .fn<(hash: Hex) => Promise<unknown>>()
      .mockImplementationOnce(() => {
        receiptCalled.resolve();
        return never();
      })
      .mockImplementation(async () => ({ transactionHash: HASH }));
    const fetchTokenMetadata = vi.fn(() => {
      metadataCalled.resolve();
      return never<{ decimals: number; symbol: string }>();
    });
    const hanging = {
      ok: true,
      status: 200,
      json: () => {
        bodyCalled.resolve();
        return never();
      },
    } as unknown as Response;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(hanging)
      .mockImplementation(async () => reply(200, { ok: true }));
    const queue = make({ fetchReceipt, fetchTokenMetadata, fetchImpl });

    const first = queue.drainOnce();
    await receiptCalled.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    await first;
    expect((await stored()).state).toBe('pending');

    const second = queue.drainOnce();
    await metadataCalled.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    await bodyCalled.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    await second;
    const ready = await stored();
    expect(ready.state).toBe('ready');
    expect(ready.text).toContain('5 raw units (token metadata unavailable)');

    await queue.drainOnce();
    expect((await stored()).state).toBe('sent');
    expect(bodyOf(fetchImpl, 1).text).toBe(ready.text);
  });

  it('stop aborts waits, prevents later network until start, and start is idempotent', async () => {
    useFakeTimers();
    const sendCalled = deferred();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => {
        sendCalled.resolve();
        return never<Response>();
      })
      .mockImplementation(async () => reply(200, { ok: true }));
    const queue = make({ fetchImpl });
    queue.start();
    queue.start();
    await queue.track(ctx);
    await sendCalled.promise;
    queue.stop();
    await queue.track({ ...ctx, hash: HASH2 });
    await queue.drainOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await stored()).state).toBe('ready');
    expect((await stored(HASH2)).state).toBe('pending');

    queue.start();
    await queue.drainOnce();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect((await stored()).state).toBe('sent');
    expect((await stored(HASH2)).state).toBe('sent');
    expect(bodyOf(fetchImpl, 0).text).toBe((await stored()).text);
  });

  it('serializes same-key track with an in-flight delivery and never resends sent records', async () => {
    const sendCalled = deferred();
    const ack = deferred<Response>();
    const fetchImpl = vi.fn<typeof fetch>(() => {
      sendCalled.resolve();
      return ack.promise;
    });
    const queue = make({ fetchImpl });
    await queue.track(ctx);
    await sendCalled.promise;
    await queue.track({ ...ctx, submittedAt: '2026-10-16T09:00:00.000Z' });
    expect(await stored()).toMatchObject({ state: 'ready', context: { submittedAt: ctx.submittedAt } });
    ack.resolve(reply(200, { ok: true }));
    await queue.drainOnce();
    await queue.track(ctx);
    await queue.drainOnce();
    expect(await stored()).toMatchObject({ state: 'sent', context: { submittedAt: ctx.submittedAt } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('uses private modes, refuses symlinks and leaves corrupt or unrelated files untouched', async () => {
    await seed();
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(file())).mode & 0o777).toBe(0o600);
    const outside = join(base, 'outside.txt');
    await writeFile(outside, 'outside');
    await writeFile(file(HASH2), '{corrupt');
    await symlink(outside, file(HASH3));
    await writeFile(join(dir, 'notes.txt'), 'keep');
    const warn = vi.fn<(message: string) => void>();
    const queue = make({ warn });
    await expect(queue.track({ ...ctx, hash: HASH2 })).rejects.toThrow(/unreadable/);
    await expect(queue.track({ ...ctx, hash: HASH3 })).rejects.toThrow(/unreadable/);
    await queue.drainOnce();
    expect((await stored()).state).toBe('sent');
    expect(await readFile(file(HASH2), 'utf8')).toBe('{corrupt');
    expect((await lstat(file(HASH3))).isSymbolicLink()).toBe(true);
    expect(await readFile(outside, 'utf8')).toBe('outside');
    expect(await readFile(join(dir, 'notes.txt'), 'utf8')).toBe('keep');
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(warn).toHaveBeenCalled();
    const linked = join(base, 'linked');
    await symlink(dir, linked);
    await expect(make({ directory: join(linked, 'nested') }).track(ctx)).rejects.toThrow();
  });

  it('formats a bounded plain-text report from settlement values only', async () => {
    const gross = 123_456_789_012_345_678_901_234_567n;
    settle.mockImplementation(() => settlement({ grossProfitAssets: gross, reason: `bad\u202e<b>${'x'.repeat(5_000)}` }));
    const getUsdPrices = vi.fn(async () => ({ loanUsd: 1, ethUsd: 2_000, observedAt: ctx.submittedAt }));
    const fetchImpl = okFetch();
    await seed();
    const fetchTokenMetadata = vi.fn(async () => ({ decimals: 18, symbol: 'W\u0007ETH\u202e' }));
    await make({ fetchImpl, getUsdPrices, fetchTokenMetadata }).drainOnce();
    const { text } = bodyOf(fetchImpl, 0);
    expect(text.length).toBeLessThan(4_096);
    for (const part of [
      'Status: liquidated',
      '2023-11-15 06:13:20 SGT',
      `https://basescan.org/tx/${HASH}`,
      `${formatUnits(gross, 18)} W?ETH? (${gross} raw units)`,
      'Block: 123 (1 receipt confirmation',
      'L1 data: unknown',
      'Operator: unknown',
      'lower bound, not full gas',
      'Estimated net USD: unknown',
      ctx.submittedAt,
    ]) {
      expect(text).toContain(part);
    }
    expect(text).not.toMatch(/[\u0007\u202e<>]/);
    expect(getUsdPrices).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledWith(ctx, { transactionHash: HASH });
  });

  it('adds a report-time USD estimate only with known gross, complete fees and valid prices', async () => {
    settle.mockImplementation(() =>
      settlement({
        grossProfitAssets: 2_000_000n,
        fees: {
          l2ExecutionFeeWei: 1_000_000_000_000_000n,
          l1DataFeeWei: 200_000_000_000_000n,
          operatorFeeWei: 0n,
          knownFeeWei: 1_200_000_000_000_000n,
          missingComponents: [],
          complete: true,
          totalFeeWei: 1_200_000_000_000_000n,
        },
      }),
    );
    const observedAt = '2026-10-16T08:05:00.000Z';
    const getUsdPrices = vi.fn(async () => ({ loanUsd: 1, ethUsd: 2_500, observedAt }));
    const fetchImpl = okFetch();
    await seed({ ...ctx, chainId: 10 });
    await make({ fetchImpl, getUsdPrices }).drainOnce();
    const { text } = bodyOf(fetchImpl, 0);
    for (const part of [
      '-$1.00',
      'report-time prices (not historical, not exact)',
      observedAt,
      '2 USDC (2000000 raw units)',
      'Total: 0.0012 ETH (1200000000000000 wei)',
      `Transaction: ${HASH}`,
    ]) {
      expect(text).toContain(part);
    }
    expect(text).not.toContain('basescan');
    expect(getUsdPrices).toHaveBeenCalledTimes(1);
  });

  it('reports reverted gross as zero and unverified gross as unknown', async () => {
    settle.mockImplementation((context) =>
      context.hash === HASH
        ? settlement({ status: 'reverted', grossProfitAssets: 0n })
        : settlement({ status: 'unverified', reason: 'no unique Liquidate event' }),
    );
    const fetchImpl = okFetch();
    await seed();
    await seed({ ...ctx, hash: HASH2 });
    await make({ fetchImpl }).drainOnce();
    const texts = fetchImpl.mock.calls.map((_call, index) => bodyOf(fetchImpl, index).text);
    const reverted = texts.find((text) => text.includes(HASH)) ?? '';
    const unverified = texts.find((text) => text.includes(HASH2)) ?? '';
    expect(reverted).toContain('Status: reverted');
    expect(reverted).toContain('Gross token proceeds (from settlement): 0 USDC (0 raw units)');
    expect(unverified).toContain('Status: unverified');
    expect(unverified).toContain('Gross token proceeds (from settlement): unknown');
    expect(unverified).toContain('Reason: no unique Liquidate event');
  });
});
