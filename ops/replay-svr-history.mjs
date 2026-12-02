#!/usr/bin/env node
/**
 * Offline fixture arithmetic regression, NOT a fork or full Atlas simulation.
 * Reads captured evidence + imports the actual sizing helper. No RPC, .env,
 * wallet, signatures, acceptance records or fixture mutations.
 * Run: node ops/replay-svr-history.mjs [--cap-usdc 2500]
 * stdout is a JSON report; redirect it explicitly if an output file is wanted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { tsImport } from 'tsx/esm/api';
import { decodeAbiParameters, parseAbiParameters, parseUnits, formatUnits } from 'viem';
import { MarketUtils, MathLib } from '@morpho-org/blue-sdk';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = path.join(root, 'outputs/diagnosis-20260925');
const sourceFiles = [
  path.join(fixtureDir, 'incident/multicall-report.json'),
  path.join(fixtureDir, 'chain-preceding/chain-report.json'),
];
const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 2 && args[0] === '--cap-usdc'), 'Usage: node ops/replay-svr-history.mjs [--cap-usdc 2500]');
assert(args.length === 0 || /^\d+(\.\d{1,6})?$/.test(args[1]), 'Invalid cap-usdc');
const cap = parseUnits(args[1] ?? '2500', 6);
assert(cap > 0n, 'cap-usdc must be positive');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = sourceFiles.map(p => fs.readFileSync(p));
const [incident, chain] = bytes.map(b => JSON.parse(b.toString()));
const { liquidationSize, accruedBorrowAssets } = await tsImport('../apps/client/src/svr/economics.ts', import.meta.url);
const WAD = 10n ** 18n;
assert.equal(chain.complete, true, 'Chain evidence must be complete');
assert.equal(chain.crossCheck.exactLogsMatch, true, 'Need stored cross-provider log agreement');
assert.equal(incident.cases.length, 3, 'Unexpected incident transaction count');
const params = { ...incident.params, lltv: BigInt(incident.params.lltv) };
assert.equal(MarketUtils.getMarketId(params), incident.market, 'Market params/hash mismatch');
const pick = (state, name, borrower) => {
  const rows = state.results.filter(r => r.name === name && (!borrower || r.borrower?.toLowerCase() === borrower.toLowerCase()));
  assert.equal(rows.length, 1, `Ambiguous/missing ${name} ${borrower ?? ''}`);
  return rows[0];
};
const revertReason = row => {
  assert.equal(row.success, false, 'Expected captured eth_call failure');
  assert.equal(row.returnData.slice(0, 10), '0x08c379a0', 'Expected Error(string) revert');
  return decodeAbiParameters(parseAbiParameters('string'), `0x${row.returnData.slice(10)}`)[0];
};
const marketOf = state => {
  const r = pick(state, 'market'); assert.equal(r.success, true);
  return { totalBorrowAssets: BigInt(r.value[2]), totalBorrowShares: BigInt(r.value[3]) };
};
const positions = [];
for (const tx of incident.cases) {
  const before = tx.states.find(s => s.block === tx.block - 1);
  const after = tx.states.find(s => s.block === tx.block);
  assert(before && after, 'Missing block-boundary snapshots');
  const priorPrice = BigInt(pick(before, 'price').value);
  const updatedPrice = BigInt(pick(after, 'price').value);
  const beforeMarket = marketOf(before);
  const update = tx.events.filter(e => e.eventName === 'SecondaryRoundIdUpdated');
  assert.equal(update.length, 1, 'Expected one captured secondary oracle update');
  const latest = pick(after, 'latestRoundData');
  assert.equal(BigInt(latest.value[0]) % (1n << 64n), BigInt(update[0].args.secondaryRoundId), 'After snapshot is not the captured secondary round');
  assert.equal(updatedPrice, BigInt(latest.value[1]) * 10n ** 28n, 'Feed/oracle decimal scaling changed');
  const liquidations = tx.events.filter(e => e.eventName === 'Liquidate');
  for (const event of liquidations) {
    assert(update[0].index < event.index, 'Oracle update must precede liquidation event');
    const e = event.args;
    assert.equal(e.id, incident.market);
    const matching = chain.events.filter(x => x.tx === tx.hash && x.logIndex === event.index);
    assert.equal(matching.length, 1, 'Receipt event missing in cross-checked chain report');
    for (const key of ['id', 'borrower', 'repaidAssets', 'repaidShares', 'seizedAssets'])
      assert.equal(String(matching[0][key]).toLowerCase(), String(e[key]).toLowerCase(), `Receipt mismatch: ${key}`);
    assert.equal(matching[0].receiptStatus, '0x1');
    const p0 = pick(before, 'position', e.borrower), p1 = pick(after, 'position', e.borrower);
    assert(p0.success && p1.success);
    const p = { borrowShares: BigInt(p0.value[1]), collateral: BigInt(p0.value[2]) };
    assert.equal(p.borrowShares - BigInt(p1.value[1]), BigInt(e.repaidShares), 'Borrow-share delta mismatch');
    assert.equal(p.collateral - BigInt(p1.value[2]), BigInt(e.seizedAssets), 'Collateral delta mismatch');
    assert.equal(revertReason(pick(before, 'liquidate', e.borrower)), 'position is healthy');
    assert.equal(revertReason(pick(after, 'liquidate', e.borrower)), 'position is healthy');
    assert.equal(liquidationSize(p, beforeMarket, priorPrice, params.lltv, cap), undefined, 'Old price should not trigger sizing');
    const size = liquidationSize(p, beforeMarket, updatedPrice, params.lltv, cap);
    assert(size, 'Updated price should identify prior position as liquidatable');
    const lif = MarketUtils.getLiquidationIncentiveFactor(params);
    const expectedRawSeized = size.maxRepaidAssets * 99n / 100n * lif / WAD * (10n ** 36n) / updatedPrice;
    assert.equal(size.seizedAssets, expectedRawSeized < p.collateral ? expectedRawSeized : p.collateral, 'Sizing/LIF disagrees with SDK');
    const shares = MarketUtils.getLiquidationRepaidShares(size.seizedAssets, { ...beforeMarket, price: updatedPrice }, params);
    const repay = MarketUtils.toBorrowAssets(shares, beforeMarket, 'Up');
    assert(shares <= p.borrowShares, 'Size would repay excess shares');
    assert(repay <= size.maxRepaidAssets && size.maxRepaidAssets <= cap, 'Round-up exceeds repay/cap limit');
    const hfBefore = MarketUtils.getHealthFactor(p, { ...beforeMarket, price: priorPrice }, params);
    const hfWithUpdatedPrice = MarketUtils.getHealthFactor(p, { ...beforeMarket, price: updatedPrice }, params);
    assert(hfBefore >= WAD && hfWithUpdatedPrice < WAD);
    positions.push({
      tx: tx.hash, block: tx.block, borrower: e.borrower,
      priorBlockEthCall: 'position is healthy', afterBlockEthCall: 'position is healthy',
      oldPriceStoredDebtHealthFactor: formatUnits(hfBefore, 18),
      updatedPricePriorPositionStoredDebtHealthFactor: formatUnits(hfWithUpdatedPrice, 18),
      candidateSeizedAssets: size.seizedAssets, maxRepaidAssets: size.maxRepaidAssets,
      storedStateSdkRepaidAssets: repay, historicalCompetitorRepaidAssets: BigInt(e.repaidAssets),
    });
  }
}
assert.equal(positions.length, 10, 'Expected all ten captured liquidations');
// Independent SDK parity for the 3-term Solidity Taylor accrual expression.
for (let i = 0n; i < 256n; ++i) {
  const assets = 1n + i * i * 123456789n;
  const rate = i * 54321n, elapsed = i * 71n;
  const expected = assets + MathLib.wMulDown(assets, MathLib.wTaylorCompounded(rate, elapsed));
  assert.equal(accruedBorrowAssets(assets, rate, elapsed), expected, 'Accrual disagrees with Morpho SDK math');
}
console.log(JSON.stringify({
  kind: 'historical-fixture-arithmetic-replay', forecastOnly: true, fullAtlasReplayPassed: false,
  deployableAcceptance: false, assertionsPassed: true, transactions: incident.cases.length,
  positionsVerified: positions.length, accrualParityCases: 256, maxRepayAssets: cap,
  limitations: [
    'No RPC/Anvil/EVM/fork simulation was executed; no wallet, signature, bid submission or acceptance record was created.',
    'Old/end-block healthy status uses previously captured read-only eth_call reverts, not a new network check.',
    'Updated-price trigger holds the prior position and stored market debt fixed. Missing IRM historical rate means additional interest is not reconstructed.',
    'Sizing uses stored debt and is checked against SDK share-rounding math, not an actual Morpho callback with accrued transaction state.',
    'No swap liquidity/slippage, full oracle report authentication, Atlas signature/permission/bonding/bid/reconcile or net-profit guarantee is established.',
  ],
  sources: sourceFiles.map((p, i) => ({ path: path.relative(root, p), sha256: sha256(bytes[i]) })),
  positions,
}, (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2));
