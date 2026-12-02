#!/usr/bin/env python3
"""Set per-market repay caps from measured swap depth, touching nothing else.

Only MAX_REPAY_USD and MARKET_MAX_REPAY_USD_8453 are changed. Every market in
MARKET_IDS_8453 gets an explicit cap, so a market added later can never inherit
a higher global limit by accident; MAX_REPAY_USD is set to the largest cap.

Before writing, the proposed values are run through the bot's own config parser
(apps/config/src/runtimeSafety.ts, the source the runtime bundle is built from)
-- the exact check that crash-looped the bot when a market id and its cap once
disagreed. Nothing is written unless that parse succeeds.

Usage:
  python3 ops/update-repay-caps.py            # show the change and preflight it
  python3 ops/update-repay-caps.py --apply    # back up .env, then write

Only the two cap keys are ever printed; no other .env value leaves this process.
"""
import argparse
import datetime
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile

PROJECT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_ENV = pathlib.Path.home() / "Library/Application Support/MorphoBlueLiquidator/.env"

# Measured 2026-09-24 with ops/measure-swap-depth.mjs (the bot's UniswapV3
# route: QuoterV2, 4 fee tiers, direct or via WETH). The bot sizes a liquidation
# up to the cap without consulting DEX depth and skips it -- it does not shrink
# it -- when slippage eats the profit. So each cap is the largest measured size
# whose price impact + fees stay within 1/3 of the liquidation incentive; the
# other 2/3 is margin for crash-time liquidity, oracle/DEX divergence and gas.
#   WETH/USDC  (86%, 4.38%):  $250k -> 0.37%
#   cbBTC/USDC (86%, 4.38%):  $250k -> 0.44%
#   SOL/USDC   (62.5%, 12.68%): $15k -> 3.53%  ($25k -> 6.63%)
#   cbXRP/USDC (62.5%, 12.68%):  $5k -> 3.84%  ($7.5k -> 6.47%)
MARKET_CAPS = {
    "0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda": ("WETH/USDC", 250_000),
    "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836": ("cbBTC/USDC", 250_000),
    "0x7dc02ff6c536b1d49d7fba770438d79f5bd1f1c78884629b7d1aaee19675782b": ("SOL/USDC", 15_000),
    "0xd4a903dc6d949519060c7707f9604fdc9772c046e05c2e3a8fce0bd7196e4109": ("cbXRP/USDC", 5_000),
}
# A market without a measurement gets the old conservative cap.
DEFAULT_CAP_USD = 2_500
NAMES = {market: name for market, (name, _cap) in MARKET_CAPS.items()}

LINE = re.compile(r"^(?P<key>[A-Za-z_][A-Za-z0-9_]*)=(?P<value>.*)$")


def parse_env(text):
    values = {}
    for line in text.splitlines():
        m = LINE.match(line.strip())
        if m:
            value = m.group("value").strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                value = value[1:-1]
            values[m.group("key")] = value
    return values


def patch_env(text, updates):
    """Replace keys in place, append any that are missing, keep every other line verbatim."""
    seen, out = set(), []
    for line in text.splitlines():
        m = LINE.match(line.strip())
        if m and m.group("key") in updates:
            key = m.group("key")
            out.append(f"{key}={updates[key]}")
            seen.add(key)
        else:
            out.append(line)
    for key, value in updates.items():
        if key not in seen:
            out.append(f"{key}={value}")
    return "\n".join(out) + "\n"


def preflight(env_values):
    """Parse the proposed safety config with the bot's own code; return (ok, message)."""
    # The source the runtime bundle is built from; dist/ uses extensionless ESM
    # imports that plain node cannot load, so tsx runs the parser directly.
    script = (
        "import('./apps/config/src/runtimeSafety.ts').then((m) => {"
        "  const s = m.runtimeSafetyConfig(8453);"
        "  process.stdout.write(JSON.stringify({ maxRepayUsd: s.maxRepayUsd, marketMaxRepayUsd: s.marketMaxRepayUsd }));"
        "}).catch((e) => { process.stdout.write(JSON.stringify({ error: String(e && e.message || e) })); process.exitCode = 1; });"
    )
    tsx = PROJECT / "node_modules/.bin/tsx"
    if not tsx.exists():
        return False, f"{tsx} not found; run pnpm install in {PROJECT}"
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.environ.get("HOME", "")}
    env.update(env_values)
    proc = subprocess.run([str(tsx), "-e", script], cwd=PROJECT, env=env, capture_output=True, text=True, timeout=120)
    # Fail closed: anything short of a parsed config with a repay cap is a refusal.
    try:
        result = json.loads(proc.stdout)
    except json.JSONDecodeError:
        detail = (proc.stderr or "").strip().splitlines()[-1:] or ["no output"]
        return False, f"config parser produced no readable result ({detail[0][:200]})"
    if "error" in result:
        return False, result["error"]
    if "maxRepayUsd" not in result:
        return False, "config parser returned no repay cap"
    return True, result


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--apply", action="store_true", help="back up and write the runtime .env")
    ap.add_argument("--env", type=pathlib.Path, default=DEFAULT_ENV, help=argparse.SUPPRESS)
    args = ap.parse_args()

    env_path = args.env
    if env_path.is_symlink():
        sys.exit("refusing to edit a symlinked .env")
    original = env_path.read_text()
    current = parse_env(original)

    market_ids = [m.strip().lower() for m in current.get("MARKET_IDS_8453", "").split(",") if m.strip()]
    if not market_ids:
        sys.exit("MARKET_IDS_8453 is empty; nothing to cap")
    caps = {m: MARKET_CAPS[m][1] if m in MARKET_CAPS else DEFAULT_CAP_USD for m in market_ids}
    updates = {
        "MAX_REPAY_USD": str(max(caps.values())),
        "MARKET_MAX_REPAY_USD_8453": json.dumps(caps, separators=(",", ":")),
    }

    print("将要修改（只改这两项）:")
    for key in updates:
        print(f"  {key}")
        print(f"    旧: {current.get(key, '(未设置)')}")
        print(f"    新: {updates[key]}")

    ok, result = preflight({**current, **updates})
    if not ok:
        sys.exit(f"\n✗ 预检失败，未写入任何内容: {result}")
    print("\n✓ 预检通过（bot 自己的配置解析器）:")
    print(f"  maxRepayUsd = {result['maxRepayUsd']}")
    for mid, cap in (result.get("marketMaxRepayUsd") or {}).items():
        print(f"  {NAMES.get(mid, mid[:10] + '…'):<12} 上限 ${cap:,}")

    if not args.apply:
        print("\n这是预览。确认无误后加 --apply 写入。")
        return

    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = env_path.with_name(f".env.bak-{stamp}")
    backup.write_text(original)
    os.chmod(backup, 0o600)
    fd, tmp = tempfile.mkstemp(dir=env_path.parent, prefix=".env.tmp-")
    with os.fdopen(fd, "w") as fh:
        fh.write(patch_env(original, updates))
    os.chmod(tmp, 0o600)
    os.replace(tmp, env_path)
    print(f"\n✓ 已写入 {env_path}")
    print(f"  备份: {backup}")
    print("  重启 bot 后生效。")


if __name__ == "__main__":
    main()
