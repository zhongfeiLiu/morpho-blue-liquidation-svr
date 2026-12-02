import type { SvrConfig } from "@morpho-blue-liquidation-bot/config/svrAtlas";
const WAD = 10n ** 18n;
export function ceilDiv(x: bigint, y: bigint) {
  if (x < 0n || y <= 0n) throw new Error("Invalid unsigned division");
  return (x + y - 1n) / y;
}
export function accruedBorrowAssets(assets: bigint, rate: bigint, elapsed: bigint) {
  if (rate < 0n || elapsed < 0n) throw new Error("Invalid accrual");
  const first = rate * elapsed,
    second = (first * first) / (2n * WAD),
    third = (second * first) / (3n * WAD);
  return assets + (assets * (first + second + third)) / WAD;
}
export function liquidationSize(
  p: { borrowShares: bigint; collateral: bigint },
  market: { totalBorrowAssets: bigint; totalBorrowShares: bigint },
  price: bigint,
  lltv: bigint,
  cap: bigint,
) {
  if (price <= 0n || cap <= 0n || lltv <= 0n || lltv >= WAD)
    throw new Error("Invalid sizing inputs");
  const debt = ceilDiv(
    p.borrowShares * (market.totalBorrowAssets + 1n),
    market.totalBorrowShares + 1000000n,
  );
  const maxBorrow = (((p.collateral * price) / 10n ** 36n) * lltv) / WAD;
  if (!debt || debt <= maxBorrow) return undefined;
  const calculatedLif = (WAD * WAD) / (WAD - (3n * 10n ** 17n * (WAD - lltv)) / WAD);
  const lif = calculatedLif < (115n * WAD) / 100n ? calculatedLif : (115n * WAD) / 100n;
  const maxRepaidAssets = debt < cap ? debt : cap;
  // Seize 99% of the debt/cap-sized amount, leaving room for shares round-up.
  let seizedAssets = (((((maxRepaidAssets * 99n) / 100n) * lif) / WAD) * 10n ** 36n) / price;
  if (seizedAssets > p.collateral) seizedAssets = p.collateral;
  if (!seizedAssets) return undefined;
  return { seizedAssets, maxRepaidAssets, debt, maxBorrow };
}
/** Same conservative envelope for the early local gate and the final bid. Never substitute a cheaper RPC gas quote. */
export function auctionGasReserve(
  maxFeePerGas: bigint,
  userGas: bigint,
  cfg: Pick<
    SvrConfig,
    "solverGas" | "gasOverhead" | "gasReserveMultiplierBps" | "extraGasReserveWei"
  >,
) {
  if (
    maxFeePerGas <= 0n ||
    userGas < 0n ||
    cfg.solverGas <= 0n ||
    cfg.gasOverhead < 0n ||
    cfg.gasReserveMultiplierBps < 10000n ||
    cfg.extraGasReserveWei < 0n
  )
    throw new Error("invalid-gas-envelope");
  return (
    ceilDiv(
      (cfg.solverGas + userGas + cfg.gasOverhead) * maxFeePerGas * cfg.gasReserveMultiplierBps,
      10000n,
    ) + cfg.extraGasReserveWei
  );
}
export function bidBudget(
  nativeOut: bigint,
  maxFeePerGas: bigint,
  userGas: bigint,
  cfg: Pick<
    SvrConfig,
    | "solverGas"
    | "gasOverhead"
    | "gasReserveMultiplierBps"
    | "extraGasReserveWei"
    | "maxGasReserveWei"
    | "maxAuctionRiskWei"
    | "minNetProfitWei"
    | "maxBidWei"
    | "bidBps"
    | "trial"
  >,
) {
  const gasReserve = auctionGasReserve(maxFeePerGas, userGas, cfg);
  if (gasReserve > cfg.maxGasReserveWei) throw new Error("gas-reserve-cap");
  if (typeof cfg.maxAuctionRiskWei !== "bigint" || cfg.maxAuctionRiskWei <= gasReserve)
    throw new Error("per-auction-risk-no-bid-space");
  const riskBidCap = cfg.maxAuctionRiskWei - gasReserve;
  // An explicitly bounded trial may spend bonded gas to exercise the pipeline.
  // Bid still comes only from NEW proceeds above the contract's positive profit floor.
  const profitGasDeduction = cfg.trial?.allowGasLoss ? 0n : gasReserve;
  const available = nativeOut - profitGasDeduction - cfg.minNetProfitWei;
  if (available <= 0n) throw new Error("nonprofitable-after-costs");
  const raw = (available * cfg.bidBps) / 10000n;
  const bidCap = cfg.maxBidWei < riskBidCap ? cfg.maxBidWei : riskBidCap;
  const bid = raw < bidCap ? raw : bidCap;
  if (bid <= 0n) throw new Error("zero-bid");
  return { bid, gasReserve, minNet: nativeOut - bid - gasReserve };
}
