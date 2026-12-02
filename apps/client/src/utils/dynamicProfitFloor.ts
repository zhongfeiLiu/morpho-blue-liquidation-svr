export function dynamicGrossProfitFloorUsd(minNetProfitUsd: number, estimatedGasUsd: number) {
  if (
    !Number.isFinite(minNetProfitUsd) ||
    minNetProfitUsd < 0 ||
    !Number.isFinite(estimatedGasUsd) ||
    estimatedGasUsd < 0
  ) {
    return undefined;
  }
  return minNetProfitUsd + estimatedGasUsd;
}

/** Share of the required floor added as convergence headroom on a rebuild (10%). */
const REBUILD_FLOOR_PAD_DIVISOR = 10n;

/**
 * Floor to encode when the calls are rebuilt. The fee estimate is recomputed on
 * every simulation and creeps up between rounds (a refreshed fee quote, a moved
 * ETH price, L1 data fee on the new calldata), so rebuilding at exactly the
 * required floor makes the next round demand yet another rebuild. Pad by 10% of
 * the floor, but never past half of the simulated margin: the other half stays
 * as headroom for state drift before inclusion.
 */
export function paddedRebuildFloor(requiredFloor: bigint, simulatedGrossProfit: bigint) {
  if (simulatedGrossProfit <= requiredFloor) return requiredFloor;
  const pad = requiredFloor / REBUILD_FLOOR_PAD_DIVISOR;
  const halfMargin = (simulatedGrossProfit - requiredFloor) / 2n;
  return requiredFloor + (pad < halfMargin ? pad : halfMargin);
}
