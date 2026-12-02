# Direct liquidation mode and Telegram liquidation reports

Status: opt-in configuration guidance; this document does not record what any deployment has enabled. Change a default (live trading, `direct` execution, reporting) only after testing and an explicit, reviewed deployment. Defaults stay unchanged: live trading off, `simulated` execution, reporting off. Never commit secret values.

## Direct execution (explicit opt-in)

- `direct` must be selected explicitly together with `DIRECT_GAS_LIMIT` (integer 21000..5000000).
- Derive the limit from offline evidence for the expected routes (for example traced gas of comparable liquidations plus a margin). No value is recommended blindly.
- Only `direct` skips the whole-transaction pending pre-simulation. Swap route quotes are still obtained, including routes priced by internal quoter simulations, and the on-chain profit floor still applies: the transaction reverts atomically unless at least a minimum loan-token amount is transferred to the treasury. The floor guarantees only that loan-token amount. The minimum is derived from fee and price estimates, and the actual fee and prices can differ, so a positive actual USD net result is not guaranteed. A reverted transaction still costs gas.

## Reporting configuration (default off)

| Variable | Default | Rule |
| --- | --- | --- |
| `LIQUIDATION_REPORTS_ENABLED` | unset = off | exactly `true` or `false`; when off nothing below is read |
| `LIQUIDATION_REPORTS_DIR` | none | required absolute path; no working-directory default |
| `TELEGRAM_BOT_TOKEN` | none | `<digits>:<letters, digits, _ or ->` |
| `TELEGRAM_CHAT_ID` | none | signed integer or `@username` |
| `LIQUIDATION_REPORTS_POLL_INTERVAL_MS` | `5000` | decimal integer 1..2147483647 |
| `LIQUIDATION_REPORTS_TIMEOUT_MS` | `10000` | decimal integer 1..2147483647 |
| `LIQUIDATION_REPORTS_TELEGRAM_ENV_FILE` | none | optional absolute fallback for the two Telegram values |

- Set-but-empty values are rejected, not defaulted; omit a variable to use its default.
- Direct values win. A direct value that is set but invalid is an error and is never replaced from the fallback file.
- The fallback file is read only when reporting is enabled and the token or chat id is missing. It is parsed as data (`dotenv.parse`); only `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are used and every other key (`LIVE_TRADING`, private keys, `NODE_OPTIONS`, ...) is ignored. Nothing is sourced, executed or written to `process.env`, and the file is never modified or chmod-ed. It must be a regular file of at most 64 KiB with no symbolic link anywhere in its path (on macOS `/tmp` and `/var` are symlinks).
- Errors name the variable only, never values, paths or file content.
- The `ops/runtime-launcher.sh` template passes only `LIQUIDATION_REPORTS_DIR` and `LIQUIDATION_REPORTS_TELEGRAM_ENV_FILE`. Node's `--env-file` does not override variables that are already set, so these two paths win over `runtime/.env`. To opt in, add `LIQUIDATION_REPORTS_ENABLED=true` to `runtime/.env` yourself.

## Report contents

- Proceeds are taken from the receipt only when it contains exactly one `Liquidate` event, the repaid amount matches exactly and post-repayment token flows are accounted for. Old skim (balances left in the executor by earlier transactions) is excluded.
- Unknown fees are shown as unknown, never as zero.
- Net USD is a report-time estimate, not a historical execution-time value.
- Block time is shown in SGT (UTC+8) after one receipt confirmation, which is not finality.

## Delivery

- Reports are persisted as pending, ready and sent; delivery is at least once.
- Duplicates are possible when Telegram's acknowledgement is lost, or when the process stops after the acknowledgement but before `sent` reaches disk.
- Separately from that Telegram duplicate window, reports can be missing. A liquidation is tracked only after its broadcast is acknowledged, so a transaction whose broadcast acknowledgement was lost is never reported even if it was mined, and a crash between that acknowledgement and the pending report reaching disk loses the report. Reports are therefore not a complete audit ledger; reconcile with the on-chain history of the sender and executor when completeness matters.
- Run one reporting process per reports directory.
- Reporting failures never resubmit or change transactions.
- The existing 2-hour ops watcher may notify separately; keep it enabled.
