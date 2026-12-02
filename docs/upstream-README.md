# Morpho Blue Liquidation Bot

## Current Base safety profile and verification

This fork's executable supports **Base (8453) only**, with explicit market and
asset allowlists. The upstream multi-chain instructions below do not override
the runtime safety checks.

- `pnpm test:unit` builds workspace packages and runs isolated unit tests without
  loading `.env`, spawning fork nodes, or accessing a wallet.
- `pnpm test:base-fork` is a separate network-dependent acceptance test. It uses
  disposable Anvil accounts, dynamically creates a liquidatable position, and
  requires reduced debt/collateral and increased treasury balance. Set
  `RPC_URL_8453` to a fork-capable endpoint; `BASE_FORK_BLOCK` optionally pins the
  block. An unavailable RPC, unmined transaction, or timeout is **not a pass**.
- A healthy `/health/ready` response proves scanner liveness, **not settlement**.
  A candidate hit or submission ACK is not a successful liquidation receipt.
- Build/test commands do not deploy or restart the existing runtime bundle.

### Race-path latency safeguards

- Pool discovery batches fee tiers and coalesces duplicate requests. Periodic
  warmup is single-flight, warms at most four markets concurrently, and prepares
  all adapters without performing conversions or submitting transactions.
- On Base, each exact-amount Quoter route has its own 1,000,000-gas budget inside
  one pending `eth_simulateV1` request. A gas-exhausting route cannot consume the
  entire quote batch. Only successful, decoded, positive quotes are eligible;
  no valid Base quote means no unpriced raw-pool fallback. Complex routes over
  the budget may be skipped, rather than stalling the opportunity.
- Completed quotes are not cached across pending states. Only identical
  in-flight quotes on the same client are shared. The final liquidation still
  requires its own pending simulation and dynamic atomic profit-floor check.
- Fee reads overlap simulation; a slow simulation does not extend the fee TTL.
  Allowlist, repayment cap, fee cap, final-calldata simulation and nonce gates
  are not bypassed for speed.
- `[Flashblocks][阶段耗时]` logs completed route, simulation, fee and submission
  stages; `[Flashblocks][执行耗时]` summarizes the attempt. Stages can overlap, so
  their durations must not be summed. The earlier `[教学][路由]` log merely means
  an adapter was selected, **not** that its quote or encoding has completed.

These changes reduce avoidable waiting; they cannot guarantee ordering ahead
of other liquidators. Validate provider latency, pending/WSS availability and
fork settlement separately before deploying a candidate bundle.

### Explicit market expansion profiles

Two non-secret **review/dry-run overlays**, neither loaded by the live service:

| Profile | Markets | Candidate ceiling | Extra per-transaction repayment cap |
| --- | --- | --- | --- |
| `ops/candidates/base-kta.env` | Original WETH/USDC, cbBTC/USDC + KTA/USDC | 75 | None; existing global cap remains |
| `ops/candidates/base-expanded.env` | Above + cbDOGE/USDC | 100 | cbDOGE: USD 10, never above the global cap |

`MARKET_MAX_REPAY_USD_8453` only tightens a market already in the explicit
allowlist. It is applied to ranking, partial-liquidation sizing, and the exact
on-chain repayment allowance. It does not authorize a new asset/market, raise
the global cap, or impose a daily/cumulative spending budget. Startup prints the
resolved caps so a bundle/config mismatch can be detected.

Both overlays intentionally contain `LIVE_TRADING=false` and a separate health
port (`39002`). **Do not replace the runtime `.env` with either overlay.** A
reviewed operator switch changes only market IDs, asset IDs, candidate count and
per-market caps, preserving the wallet, RPCs, global risk limits, LIVE setting
and existing health port. The old runtime bundle cannot enforce the new cap;
deploying an overlay alone is not sufficient.

`pnpm run test:base-expansion` builds and runs five disposable Base fork cases:
two actual local settlements, high-fee and legacy-Anvil-tip cbDOGE rejections,
and a KTA dust rejection. The runner isolates its environment, pins a public
upstream block, refuses to overwrite prior reports, and cleans up only its own
process group. `--block <number>` can reproduce a fixed height. It never reads a
wallet `.env`, controls launchd, or broadcasts to a public RPC. All fixture
writes are preceded by loopback, Anvil, chain and test-account checks.

The positive fixtures use explicitly frozen public fee observations and test
USD valuations; the negative fixtures retain the expensive assumptions that
previously caused a legitimate skip. Production fee/profit protection is not
relaxed. A safe skip is **not** counted as a settlement, and local receipts do
not establish actual mainnet net profit, sequencer priority or future returns.

Operator-only release tooling is `ops/market-expansion-switch.py`. Its `check`
and `preflight` actions are read-only; activation and rollback require an
interactive operator and exact confirmation. It checks bundle/config drift,
execution liveness and unsettled nonces, and creates private original-config
backups only after confirmation. On a failed switch it restores files but
leaves the service stopped rather than restarting across an uncertain trade.
Use the manifest and instructions in a verified release package; build/test
commands never activate it automatically.

A simple, fast, and easily deployable liquidation bot for the **Morpho Blue** protocol. This bot is entirely based on **RPC calls** and is designed to be **easy to configure**, **customizable**, and **ready to deploy** on any EVM-compatible chain.

## Features

- Automatically detects liquidatable positions and executes the liquidations.
- Multi-chain compatible.
- Modular architecture with pluggable [data providers](./apps/data-providers/README.md), [liquidity venues](./apps/liquidity-venues/README.md), and [pricers](./apps/pricers/README.md).
- Profit evaluation thanks to configurable pricers.
- Minimal setup and dependencies (RPC-only, no extra infra required).

### ⚠️ Disclaimer

This bot is provided as-is, without any warranty. The **Morpho Association is not responsible** for any potential loss of funds resulting from the use of this bot, including (but not limited to) gas fees, failed transactions, or liquidations on malicious or misconfigured markets (although the market whitelisting mechanism is designed to protect against unsafe liquidations).

Use at your own risk.

## Packages

| Package                                            | Description                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------------ |
| [`apps/config`](./apps/config)                     | Chain configurations, module registrations, and all tunable parameters   |
| [`apps/client`](./apps/client)                     | Bot orchestration, on-chain execution, and transaction management        |
| [`apps/data-providers`](./apps/data-providers)     | Data provider implementations for fetching market and position data      |
| [`apps/hyperindex`](./apps/hyperindex)             | Envio HyperIndex indexer for self-hosted on-chain data                   |
| [`apps/liquidity-venues`](./apps/liquidity-venues) | Liquidity venue implementations for converting collateral to loan tokens |
| [`apps/pricers`](./apps/pricers)                   | Pricer implementations for USD pricing and profitability checks          |

## Requirements

- Node.js >= 20
- [pnpm](https://pnpm.io/) (this repo uses `pnpm` as package manager)
- A valid RPC URL (via Alchemy, Infura, etc)
- The private key of an EOA with enough funds to pay for gas.
- An executor contract deployed for this EOA (see [Executor Contract Deployment](#executor-contract-deployment)).

## Installation

```bash
git clone https://github.com/morpho-org/morpho-blue-liquidation-bot.git
cd morpho-blue-liquidation-bot
pnpm install
```

## Chain Configuration

The bot can be configured to run on any EVM-compatible chain where the Morpho stack has been deployed. The chain configuration is done in the `apps/config/src/config.ts` file.

For each chain, here are the parameters that need to be configured:

### Chain Wrapped Native Asset

- `wNative`: The chain's wrapped native asset (ex: WETH's address on Ethereum mainnet).

### Options

- `options.dataProvider`: The [data provider](./apps/data-providers/README.md) to use for fetching market and position data. Currently supported: `"morphoApi"`, `"hyperIndex"`.

- `options.vaultWhitelist`: List of MetaMorpho vault addresses. All the markets listed by those vaults will be whitelisted. Can also be set to `"morpho-api"` to dynamically resolve whitelisted vaults.

- `options.additionalMarketsWhitelist`: List of market IDs to whitelist (even if they are not listed by any vault).

- `options.liquidityVenues`: Array of [liquidity venue](./apps/liquidity-venues/README.md) names. The order is the order in which venues will be tried.

- `options.pricers` (optional): Array of [pricer](./apps/pricers/README.md) names. The order is the fallback order when pricing assets. Leave undefined or empty to disable profit checks.

- `options.treasuryAddress` (optional): Address to receive liquidation profits. Defaults to the bot's EOA.

- `options.useFlashbots`: Set to `true` to use Flashbots (requires `FLASHBOTS_PRIVATE_KEY` env var).

- `options.liquidationBufferBps` (optional): Buffer in basis points to reduce seizable collateral, protecting against price movements before execution. Default: 10 bps. Not applied when realizing bad debt.

- `options.blockInterval` (optional): Run liquidation checks every N blocks. Default: every block.

- `options.watchBlocksRetryDelayMs` (optional): Delay in milliseconds before restarting the block watcher after an RPC error. Default: 5000.

### Secrets

Secrets are set in the `.env` file at the root of the repository, with the following keys:

- `RPC_URL_<chainId>` — RPC URL for the chain.
- `EXECUTOR_ADDRESS_<chainId>` — Address of the deployed executor contract.
- `LIQUIDATION_PRIVATE_KEY_<chainId>` — Private key of the EOA.
- `FLASHBOTS_PRIVATE_KEY` (optional) — Flashbots private key, only if using Flashbots.

Example for mainnet (chainId 1):

```
RPC_URL_1=https://eth-mainnet.g.alchemy.com/v2/<your-api-key>
EXECUTOR_ADDRESS_1=0x...
LIQUIDATION_PRIVATE_KEY_1=0x...
```

### Cooldown Mechanisms

- `MARKETS_FETCHING_COOLDOWN_PERIOD`: Cooldown (in seconds) between vault market re-fetches. Configured in `apps/config/src/config.ts`.
- `POSITION_LIQUIDATION_COOLDOWN_ENABLED` / `POSITION_LIQUIDATION_COOLDOWN_PERIOD`: Optional cooldown before retrying a failed liquidation. Useful when venues rely on rate-limited APIs.

### Bad Debt Realization

Set `ALWAYS_REALIZE_BAD_DEBT` to `true` in `apps/config/src/config.ts` to always fully liquidate bad debt positions, even if not profitable.

## Executor Contract Deployment

The bot uses an executor contract to execute liquidations ([executor repository](https://github.com/Rubilmax/executooor)). These contracts are gated (only callable by the owner), so you need to deploy your own.

Set `RPC_URL_<chainId>` and `LIQUIDATION_PRIVATE_KEY_<chainId>` in `.env`, then:

```bash
pnpm deploy:executor
```

You can also deploy via [this interface](https://rubilmax.github.io/executooor/).

## Run the bot

```bash
pnpm liquidate
```

### Claim Profit

Liquidation profits are held by the Executor Contract. To transfer them:

```bash
pnpm skim --chainId 1 --token 0x... --recipient 0x...
```

- `chainId` (required): Chain ID where the tokens are held.
- `token` (required): Token address to claim.
- `recipient` (optional): Recipient address. Defaults to the bot's EOA.

## Liquidation Process

![Process](./img/liquidation-process-high-level.png)
