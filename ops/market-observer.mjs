#!/usr/bin/env node
// Read-only Base Morpho market observer. No env, wallet, signer, or transaction methods.
import fs from 'node:fs/promises';
import path from 'node:path';
import { decodeEventLog, parseAbi, toEventSelector } from 'viem';

const argv = process.argv.slice(2);
if (argv.length !== 1) throw Error('Usage: node ops/market-observer.mjs /absolute/path/to/config.json');
const configPath = path.resolve(argv[0]);
const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
const idRe = /^0x[0-9a-f]{64}$/i;
if (config.chainId !== 8453 || config.monitorOnly !== true || !Array.isArray(config.markets) || !config.markets.length) throw Error('Invalid read-only Base market config');
if (config.markets.some(m => !idRe.test(m.id) || typeof m.name !== 'string' || !m.name || m.name.length > 80)) throw Error('Invalid market entry');
const names = new Map(config.markets.map(m => [m.id.toLowerCase(), m.name]));
if (names.size !== config.markets.length) throw Error('Duplicate market id');
const statePath = path.resolve(config.statePath);
const outputDir = path.resolve(config.outputDir);
const endpoint = 'https://mainnet.base.org';
const apiEndpoint = 'https://api.morpho.org/graphql';
const morpho = '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb';
const abi = parseAbi(['event Liquidate(bytes32 indexed id,address indexed caller,address indexed borrower,uint256 repaidAssets,uint256 repaidShares,uint256 seizedAssets,uint256 badDebtAssets,uint256 badDebtShares)']);
const topic = toEventSelector(abi[0]);
const hex = n => `0x${n.toString(16)}`;
const delay = ms => new Promise(r => setTimeout(r, ms));
let rpcId = 0;
async function rpc(method, params) {
  if (!['eth_chainId', 'eth_getBlockByNumber', 'eth_getLogs'].includes(method)) throw Error('Forbidden RPC method');
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (attempt) await delay(900 * attempt);
      const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      const value = await response.json();
      if (value.error || !Object.hasOwn(value, 'result')) throw Error(JSON.stringify(value.error ?? 'No result'));
      return value.result;
    } catch (error) { if (attempt === 3) throw error; }
  }
}
async function getLogs(from, to) {
  try {
    return await rpc('eth_getLogs', [{ address: morpho, fromBlock: hex(from), toBlock: hex(to), topics: [topic, [...names.keys()]] }]);
  } catch (error) {
    if (!/413/.test(String(error)) || from === to) throw error;
    const mid = Math.floor((from + to) / 2);
    return [...await getLogs(from, mid), ...await getLogs(mid + 1, to)];
  }
}
const gql = `query($chainId:Int!,$marketIds:[String!],$maxHealthFactor:Float!,$skip:Int,$first:Int){marketPositions(skip:$skip,first:$first,where:{chainId_in:[$chainId],marketUniqueKey_in:$marketIds,healthFactor_lte:$maxHealthFactor},orderBy:HealthFactor,orderDirection:Asc){pageInfo{count countTotal limit skip}items{healthFactor user{address} market{marketId} state{borrowShares collateral}}}}`;
async function nearRisk(market) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (attempt) await delay(1100 * attempt);
      const response = await fetch(apiEndpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: gql, variables: { chainId: 8453, marketIds: [market.id], maxHealthFactor: config.maxHealthFactor ?? 1.1, skip: 0, first: config.maxPositionsPerMarket ?? 30 } }), signal: AbortSignal.timeout(12000) });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      const value = await response.json();
      if (value.errors?.length || !value.data?.marketPositions) throw Error(JSON.stringify(value.errors ?? 'No marketPositions'));
      const positions = value.data.marketPositions;
      if (!Array.isArray(positions.items) || !positions.pageInfo) throw Error('Malformed API positions');
      if (positions.items.some(x => x.market?.marketId?.toLowerCase() !== market.id.toLowerCase())) throw Error('Wrong market returned by API');
      return { countTotal: positions.pageInfo.countTotal, returned: positions.items.length, truncated: positions.pageInfo.countTotal > positions.items.length, minApiHealthFactor: positions.items[0]?.healthFactor ?? null, belowOne: positions.items.filter(x => x.healthFactor !== null && x.healthFactor <= 1).length, positions: positions.items.map(x => ({ borrower: x.user.address, apiHealthFactor: x.healthFactor, borrowShares: x.state?.borrowShares ?? null, collateral: x.state?.collateral ?? null })) };
    } catch (error) { if (attempt === 2) throw error; }
  }
}
async function atomicJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  try { await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); await fs.rename(temp, file); }
  finally { await fs.rm(temp, { force: true }); }
}
await fs.mkdir(outputDir, { recursive: true });
const lockPath = `${statePath}.lock`;
const lock = await fs.open(lockPath, 'wx', 0o600);
const report = { observedAt: new Date().toISOString(), mode: 'read-only', chainId: 8453, monitoredMarkets: config.markets, complete: false, events: [], apiCandidates: {}, errors: [] };
try {
  if (Number(await rpc('eth_chainId', [])) !== 8453) throw Error('Wrong chain');
  let state;
  try { state = JSON.parse(await fs.readFile(statePath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (state && (!Number.isInteger(state.lastBlock) || typeof state.lastHash !== 'string')) throw Error('Invalid state file');
  if (state) { const old = await rpc('eth_getBlockByNumber', [hex(state.lastBlock), false]); if (old?.hash !== state.lastHash) throw Error('Cursor block hash changed; manual review required'); }
  const latest = await rpc('eth_getBlockByNumber', ['latest', false]);
  const end = Number(latest.number) - 3;
  const endBlock = await rpc('eth_getBlockByNumber', [hex(end), false]);
  const start = state ? state.lastBlock + 1 : Number(config.startBlock) + 1;
  if (!Number.isSafeInteger(start) || start < 0 || start > end + 1) throw Error('Invalid or future start block');
  report.coverage = { startBlock: start, endBlock: end, endHash: endBlock.hash, endAt: new Date(Number(endBlock.timestamp) * 1000).toISOString(), pages: 0 };
  for (let from = start; from <= end; from += 500) {
    const to = Math.min(end, from + 499);
    const logs = await getLogs(from, to);
    for (const item of logs) {
      if (item.removed || Number(item.blockNumber) < from || Number(item.blockNumber) > to || item.address.toLowerCase() !== morpho.toLowerCase()) throw Error('Unexpected event log');
      const { args } = decodeEventLog({ abi, data: item.data, topics: item.topics });
      const id = args.id.toLowerCase();
      if (!names.has(id)) throw Error('Unexpected market event');
      report.events.push({ marketId: id, market: names.get(id), block: Number(item.blockNumber), tx: item.transactionHash, logIndex: Number(item.logIndex), caller: args.caller, borrower: args.borrower, repaidAssets: args.repaidAssets.toString(), seizedAssets: args.seizedAssets.toString() });
    }
    report.coverage.pages++;
  }
  for (const market of config.markets) { report.apiCandidates[market.id.toLowerCase()] = await nearRisk(market); await delay(250); }
  report.complete = true;
  await atomicJson(statePath, { lastBlock: end, lastHash: endBlock.hash, updatedAt: new Date().toISOString() });
} catch (error) { report.errors.push(String(error)); process.exitCode = 1; }
finally {
  report.finishedAt = new Date().toISOString();
  const stamp = report.finishedAt.replace(/[:.]/g, '-');
  await atomicJson(path.join(outputDir, `observation-${stamp}.json`), report);
  console.log(JSON.stringify({ complete: report.complete, coverage: report.coverage, events: report.events.length, apiMarkets: Object.keys(report.apiCandidates).length, errors: report.errors }));
  await lock.close(); await fs.rm(lockPath, { force: true });
}
