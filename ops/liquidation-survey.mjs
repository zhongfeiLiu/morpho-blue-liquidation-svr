// Usage: node ops/liquidation-survey.mjs outputs/survey/<name>.json <days>
// Read-only survey: every Morpho Blue liquidation on Base in a window, whether the
// price was pushed inside the liquidating transaction, who did it, through which
// entry contract, and what oracle each market uses. Sends no transactions.
import { createPublicClient, http, parseAbi, parseAbiItem, decodeEventLog } from "viem";
import { base } from "viem/chains";
import { writeFileSync, existsSync, readFileSync } from "node:fs";

const OUT = process.argv[2];
const DAYS = Number(process.argv[3] ?? 14);
const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const PRICE_TOPICS = new Set([
  "0x8d530b9ddc4b318d28fdd4c3a21fcfecece54c1a72a824f262985b99afef009b", // DualAggregator transmission (seen in SVR liquidations)
  "0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f", // AnswerUpdated
  "0xc797025feeeaf2cd924c99e9205acb8ec04d5cad21c41ce637a38fb6dee6016a", // NewTransmission
]);
const LOG_URLS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com"];
const CALL_URLS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://base.drpc.org"];
const mk = (u) => createPublicClient({ chain: base, transport: http(u, { retryCount: 0, timeout: 25000 }) });
const logClients = LOG_URLS.map(mk), callClients = CALL_URLS.map(mk);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let rr = 0;
async function withRetry(clients, fn, tries = 6) {
  let err;
  for (let i = 0; i < tries; i++) {
    const c = clients[(rr++) % clients.length];
    try { return await fn(c); } catch (e) { err = e; await sleep(400 * (i + 1)); }
  }
  throw err;
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

const liqEvent = parseAbiItem("event Liquidate(bytes32 indexed id, address indexed caller, address indexed borrower, uint256 repaidAssets, uint256 repaidShares, uint256 seizedAssets, uint256 badDebtAssets, uint256 badDebtShares)");
const head = await withRetry(callClients, (c) => c.getBlockNumber());
const headTs = Number((await withRetry(callClients, (c) => c.getBlock({ blockNumber: head }))).timestamp);
const span = BigInt(Math.round((DAYS * 86400) / 2));
const from0 = head - span;
const ranges = [];
for (let f = from0; f <= head; f += 2000n) ranges.push([f, f + 1999n > head ? head : f + 1999n]);
// Phase 1 checkpoint: the event scan is the slow part, so persist it and reuse on rerun.
const CK = `${OUT}.logs.json`;
let failed = [], logs;
if (existsSync(CK)) {
  const ck = JSON.parse(readFileSync(CK, "utf8"));
  logs = ck.logs.map((l) => ({ ...l, blockNumber: BigInt(l.blockNumber), logIndex: l.logIndex, args: { ...l.args, repaidAssets: BigInt(l.args.repaidAssets), seizedAssets: BigInt(l.args.seizedAssets), badDebtAssets: BigInt(l.args.badDebtAssets) } }));
  failed = ck.failed;
  console.error(`resumed ${logs.length} liquidations from checkpoint`);
} else {
  let done = 0;
  const logsNested = await pool(ranges, 3, async ([f, t]) => {
    try { return await withRetry(logClients, (c) => c.getLogs({ address: MORPHO, event: liqEvent, fromBlock: f, toBlock: t })); }
    catch { failed.push(`${f}-${t}`); return []; }
    finally { if (++done % 20 === 0) console.error(`getLogs ${done}/${ranges.length}`); }
  });
  logs = logsNested.flat();
  writeFileSync(CK, JSON.stringify({ failed, logs: logs.map((l) => ({ transactionHash: l.transactionHash, blockNumber: l.blockNumber.toString(), logIndex: l.logIndex, args: { id: l.args.id, caller: l.args.caller, borrower: l.args.borrower, repaidAssets: l.args.repaidAssets.toString(), seizedAssets: l.args.seizedAssets.toString(), badDebtAssets: l.args.badDebtAssets.toString() } })) }));
}
console.error(`logs: ${logs.length} liquidations in ${ranges.length} ranges, failed ranges: ${failed.length}`);

const hashes = [...new Set(logs.map((l) => l.transactionHash))];
const receipts = new Map();
let rdone = 0;
await pool(hashes, 3, async (h) => {
  try { receipts.set(h, await withRetry(callClients, (c) => c.getTransactionReceipt({ hash: h }))); } catch { /* recorded as missing */ }
  if (++rdone % 25 === 0) console.error(`receipts ${rdone}/${hashes.length}`);
});
console.error(`receipts: ${receipts.size}/${hashes.length}`);

const rows = logs.map((l) => {
  const r = receipts.get(l.transactionHash);
  const priorPriceWrites = r ? r.logs.filter((x) => x.logIndex < l.logIndex && PRICE_TOPICS.has(x.topics[0])) : null;
  return {
    market: l.args.id.toLowerCase(),
    caller: l.args.caller.toLowerCase(),
    borrower: l.args.borrower.toLowerCase(),
    repaidAssets: l.args.repaidAssets.toString(),
    seizedAssets: l.args.seizedAssets.toString(),
    badDebtAssets: l.args.badDebtAssets.toString(),
    block: Number(l.blockNumber),
    ts: headTs - (Number(head) - Number(l.blockNumber)) * 2,
    tx: l.transactionHash,
    txTo: r?.to?.toLowerCase() ?? null,
    txFrom: r?.from?.toLowerCase() ?? null,
    txIndex: r ? Number(r.transactionIndex) : null,
    atomic: priorPriceWrites === null ? null : priorPriceWrites.length > 0,
    priceWriters: priorPriceWrites ? [...new Set(priorPriceWrites.map((x) => x.address.toLowerCase()))] : null,
  };
});

// Market metadata from the Morpho API, in batches.
const marketIds = [...new Set(rows.map((r) => r.market))];
const meta = {};
for (let i = 0; i < marketIds.length; i += 50) {
  const q = `{ markets(first: 100, where:{chainId_in:[8453], uniqueKey_in:${JSON.stringify(marketIds.slice(i, i + 50))}}) { items { marketId lltv oracle { address } loanAsset { symbol decimals priceUsd address } collateralAsset { symbol decimals priceUsd address } state { borrowAssetsUsd supplyAssetsUsd } } } }`;
  const res = await fetch("https://api.morpho.org/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: q }) }).then((x) => x.json());
  for (const m of res.data?.markets?.items ?? []) meta[m.marketId.toLowerCase()] = m;
}

// Oracle classification from the feeds a MorphoChainlinkOracleV2 exposes.
const oAbi = parseAbi([
  "function BASE_FEED_1() view returns (address)", "function BASE_FEED_2() view returns (address)",
  "function QUOTE_FEED_1() view returns (address)", "function QUOTE_FEED_2() view returns (address)",
  "function BASE_VAULT() view returns (address)",
  "function aggregator() view returns (address)", "function description() view returns (string)",
  "function typeAndVersion() view returns (string)",
]);
const Z = "0x0000000000000000000000000000000000000000";
const safe = async (fn) => { try { return await withRetry(callClients, fn, 3); } catch { return null; } };
const oracles = [...new Set(Object.values(meta).map((m) => m.oracle?.address).filter(Boolean))];
const oracleInfo = {};
await pool(oracles, 2, async (o) => {
  const feeds = [];
  for (const fn of ["BASE_FEED_1", "BASE_FEED_2", "QUOTE_FEED_1", "QUOTE_FEED_2"]) {
    const f = await safe((c) => c.readContract({ address: o, abi: oAbi, functionName: fn }));
    if (!f || f === Z) continue;
    const desc = await safe((c) => c.readContract({ address: f, abi: oAbi, functionName: "description" }));
    const agg = await safe((c) => c.readContract({ address: f, abi: oAbi, functionName: "aggregator" }));
    const tv = await safe((c) => c.readContract({ address: agg ?? f, abi: oAbi, functionName: "typeAndVersion" }));
    feeds.push({ slot: fn, feed: f, desc, aggregator: agg, typeAndVersion: tv });
  }
  const vault = await safe((c) => c.readContract({ address: o, abi: oAbi, functionName: "BASE_VAULT" }));
  const selfTv = feeds.length ? null : await safe((c) => c.readContract({ address: o, abi: oAbi, functionName: "typeAndVersion" }));
  oracleInfo[o.toLowerCase()] = { feeds, baseVault: vault && vault !== Z ? vault : null, selfTypeAndVersion: selfTv };
});

writeFileSync(OUT, JSON.stringify({ head: Number(head), headTs, days: DAYS, failedRanges: failed, rows, meta, oracleInfo }, null, 1));
console.error(`written ${OUT}: ${rows.length} rows, ${Object.keys(meta).length} markets, ${oracles.length} oracles`);
