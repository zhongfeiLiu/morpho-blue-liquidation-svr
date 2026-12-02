# Morpho Blue Liquidation Bot — Base fork with Chainlink SVR / Atlas integration

A fork of [`morpho-org/morpho-blue-liquidation-bot`](https://github.com/morpho-org/morpho-blue-liquidation-bot) hardened for **Base (chainId 8453)**, extended with a **Chainlink SVR** solver (FastLane Atlas) and a set of safety controls that were built and tuned against live mainnet data.

This repository is published as an **engineering reference**, not as a profitable trading product. Real results are documented in [What actually happened](#what-actually-happened-real-numbers) below — read that section before deploying anything.

## What is in this fork

| Area | What was added |
| --- | --- |
| **Direct execution path** | Flashblocks-driven scanner (Base 200 ms previews), multi-RPC broadcast, dynamic profit floor, execution lease, pending-snapshot freshness checks |
| **Waste protection** | `MIN_LIQUIDATION_REPAY_USD` dust filter and `5m / 30m / 24h` per-position backoff after a revert, persisted across restarts |
| **Liquidation reports** | Per-submission plain-text report (status, repaid, proceeds, gas) written to disk and optionally delivered to Telegram |
| **SVR / Atlas solver** | `MorphoAtlasSolver.sol` plus EIP-712 bid signing, gateway subscription, risk journal, bounded-trial admission, deployment-proof verification |
| **Ops tooling** | Runtime bundle build, launchd packaging, emergency stop, market-switch with rollback, per-market repay caps derived from measured swap depth |

Key directories:

```
apps/client/src/svr/         SVR engine: gateway, strategy, economics, safety, settlement
apps/client/src/utils/       direct-path safety (backoff, lease, freshness, broadcast)
apps/config/src/             runtime configuration and validation
contracts/atlas/             MorphoAtlasSolver + pinned Atlas/Solady sources (hash-checked)
ops/                         build/install/stop scripts, fork replays, acceptance tests
docs/                        SVR integration and direct-execution docs
```

## What actually happened (real numbers)

Both bots were run live on Base between **2026-11-12 and 2026-12-02**. Funds were withdrawn at the end of that period.

### Direct liquidation bot

| Metric | Value |
| --- | ---: |
| Broadcast transactions | 495 |
| Successful liquidations | 4 |
| Reverted on-chain | 491 |
| Success rate | 0.8 % |
| Total repaid | 0.356152 USDC |
| Gross proceeds (before gas) | 0.013865 USDC |
| Gas burned on reverts | ≈ 0.00102 ETH |

Markets monitored: WETH/USDC, cbBTC/USDC, cbXRP/USDC, SOL/USDC. Over the same period those four markets saw roughly **135 M USDC** of liquidations; this bot captured 0.356 USDC of it.

Why it lost money:

1. **Only dust was reachable.** Each successful liquidation repaid 0.004–0.13 USDC. The large positions were always taken by better-capitalised liquidators.
2. **Expected value per transaction was negative.** `MIN_NET_PROFIT_USD=0` only asks "is this profitable *if* it lands"; it ignores the revert probability. With a 0.8 % success rate and a ~0.0000007 ETH revert cost, every broadcast lost money in expectation.
3. **Tips were capped too low to win ordering.** `FLASHBLOCKS_MAX_PRIORITY_FEE_GWEI=0.25` kept gas cheap but also kept the transaction at the back of the block.
4. **No capital.** The wallet held ~0.004 ETH; a large position could not be repaid even if it was seen first.

The dust filter and backoff added on 2026-11-15 cut reverts from hundreds per day to a handful per week, but they only stop the bleeding — they do not create positive-expectation trades.

### SVR (Chainlink) bot

| Metric | Value |
| --- | ---: |
| Auctions received | 47 |
| Bids signed | 0 |
| Transactions submitted | 0 |
| Confirmed liquidations | 0 |

The SVR path is designed to avoid the ordering race entirely: solvers sign bids off-chain, the gateway picks one, Atlas settles it, and losing bids never touch the chain. In principle the expected value of a bid is non-negative as long as the bid is below the liquidation reward.

It never placed a bid because of one configuration mismatch:

- `SVR_MAX_GAS_RESERVE_ETH=0.001`
- `auctionGasReserve()` ≈ `(1.0 M + 0.5 M + 0.6 M) gas × 15 gwei × 2.0 + 0.00001 ETH` ≈ **0.063 ETH**

`requiredGasReserve > maxGasReserveWei` → every auction was rejected locally with `gas-reserve-cap` before signing. The cap had been set at the direct bot's gas scale (10⁻⁶ ETH); SVR's worst-case reserve is four to five orders of magnitude larger. A real Atlas settlement observed on-chain cost 857,422 gas ≈ 0.0129 ETH against a 0.01 ETH bond.

The SVR bot was also limited to the cbXRP/USDC market only, the third-largest of the four by liquidation volume.

## Architecture

```
                    ┌──────────────────────────────┐
 Base flashblocks ─┤ Direct bot                    ├──► multi-RPC broadcast ──► Executor contract
 (ws, 200 ms)       │  scan → price → simulate     │                              └► Morpho Blue liquidate
                    │  backoff / dust filter       │
                    └──────────────────────────────┘
                    ┌──────────────────────────────┐
 Chainlink SVR  ────┤ SVR bot                       ├──► EIP-712 signed bid ──► SVR gateway
 gateway (wss)      │  candidate snapshot           │                              └► Atlas metacall ──► Solver contract
                    │  economics / risk journal     │                                                   └► Morpho Blue liquidate
                    └──────────────────────────────┘
```

Both paths end in Morpho Blue's `liquidate`; they differ in **who wins the right to execute** and **who pays for a lost race**.

## Getting started

### Requirements

- Node.js ≥ 22, pnpm
- Foundry (`forge`, `cast`) for the Atlas contracts
- A Base RPC endpoint; a WebSocket provider that serves flashblocks is needed for the fast path

### Install

```sh
pnpm install --frozen-lockfile
pnpm build
forge build --root contracts/atlas --offline   # required before unit tests and SVR scripts
```

### Test

```sh
pnpm test:unit        # 1063 isolated unit tests, no .env, no wallet, no network
pnpm test:svr         # SVR engine, gateway, economics, safety
pnpm test:atlas       # vendor hash check + forge test + ABI check
```

### Configuration

Copy `.env.example` to `.env` for the direct bot. Every field is required; there are no defaults for keys or addresses. `.env.svr.example` documents the SVR bot and must be kept as a separate file — the SVR runtime never reads the direct bot's key.

```sh
cp .env.example .env
# edit: RPC_URL_8453, EXECUTOR_ADDRESS_8453, LIQUIDATION_PRIVATE_KEY_8453, MARKET_IDS_8453, ALLOWED_ASSETS_8453
```

`ops/candidates/*.env` are example market profiles (all with `LIVE_TRADING=false`).

### Observe before trading

```sh
pnpm svr:public-observe     # subscribe to the public SVR feed; no wallet loaded
pnpm svr:observe             # SVR bot in observe mode (shadow candidate evaluation)
ops/install-svr-observer.sh install   # run the public observer as a launchd service (macOS)
```

### Direct bot

```sh
ops/build-runtime.sh                  # bundle liquidator.cjs into a runtime directory
ops/run-liquidator.sh                 # or run from source: pnpm liquidate
ops/emergency-stop.sh                 # bootout the launchd agent and force LIVE_TRADING=false
```

Runtime directory defaults to `$HOME/Library/Application Support/MorphoBlueLiquidator`; override with `LIQUIDATOR_RUNTIME_ROOT`. launchd label defaults to `dev.morpho.liquidator`; override with `LIQUIDATOR_LABEL`.

### SVR bot

SVR runs in three modes. Do not skip steps.

1. **observe** — subscribe, record auctions, never sign.
2. **shadow** — evaluate candidates and economics locally, never sign.
3. **live** — requires a deployed solver, an Atlas bond, and an admission file produced by a human-acknowledged bounded trial.

```sh
pnpm svr:prepare-deployment                       # writes an unsigned deployment plan; sign it yourself
pnpm build:config && tsx apps/client/src/svr/prepareTrial.ts \
  --plan /absolute/path/to/unsigned-plan.json --ack-bounded-risk
```

Before going live, check that `SVR_MAX_GAS_RESERVE_ETH` is **above** the reserve the current auction format demands; otherwise every auction is rejected with `gas-reserve-cap` (see the table above). `docs/svr-atlas.md` has the full checklist.

## Safety model

- **Append-only risk journal.** Every bid reserves risk *before* signing. Reservations survive restarts and are never refunded on unknown outcomes.
- **Bounded trial.** `SVR_TRIAL_TOTAL_RISK_ETH` is a hard cap that does not reset at midnight or on wallet top-up. Admission expires and must be renewed by an explicit human start.
- **Deployment proof.** The admission file binds the live solver code hash to a fresh creation simulation; a redeployed or modified solver invalidates admission.
- **No implicit live mode.** `.env.svr` must say `SVR_MODE=observe`; live is selected per process and gated by `SVR_ENABLE_LIVE`.
- **Direct path.** A position that reverted is backed off 5 min → 30 min → 24 h; dust below `MIN_LIQUIDATION_REPAY_USD` is skipped; a stale pending snapshot aborts before signing.

## Repository layout

```
apps/
  client/          direct bot entry, SVR engine, safety utilities
  config/          env parsing and validation (single source of truth)
  data-providers/  Morpho API and on-chain readers
  liquidity-venues/ DEX adapters (Uniswap V3, 0x, 1inch, …)
  pricers/         price oracles
contracts/atlas/  MorphoAtlasSolver.sol, tests, pinned vendor sources
docs/              SVR integration, direct-execution reporting, upstream README
ops/               build / install / stop / market-switch / acceptance tests
```

## Attribution and license

Upstream: [morpho-org/morpho-blue-liquidation-bot](https://github.com/morpho-org/morpho-blue-liquidation-bot), MIT, © 2025 Morpho Association. The original README is kept at `docs/upstream-README.md`.

Atlas and Solady sources under `contracts/atlas/vendor/` are pinned by commit and verified by SHA-256 in `contracts/atlas/vendor/manifest.json`; see their respective license files.

This fork is distributed under the same MIT license.

## Status

**Archived as a reference.** The live deployment this fork was built against was shut down on 2026-12-02 and the wallets were drained. The code builds and the test suites pass, but no one is running it in production. If you want to build on it, start from the list of reasons above for why it lost money — the bugs in strategy are more instructive than the code that implements them.
