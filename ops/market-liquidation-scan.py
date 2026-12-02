#!/usr/bin/env python3
"""Report every Morpho `Liquidate` event in the markets the bot watches.

The bot's own nonce only says whether *we* liquidated. This answers the other
half of "did anything happen": whether someone else took a liquidation in our
markets, and whether they did it by pushing the oracle price in the same
transaction (an SVR-style atomic update we cannot race by reading chain state).

Market ids and our executor address are read from the bot's startup log, not
from any secrets file, so a market change is picked up automatically.

Prints a Telegram-ready HTML fragment on stdout, or nothing. Never advances the
scan cursor past a block range it failed to read, so a flaky RPC delays an alert
instead of silently dropping it. Python 3.9 compatible (macOS /usr/bin/python3).
"""
import html
import json
import os
import re
import sys
import time
import urllib.request

MORPHO = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb"
LIQUIDATE_TOPIC = "0xa4946ede45d0c6f06a0f5ce92c9ad3b4751452d2fe0e25010783bcab57a67e41"
LOG_RPCS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com"]
CALL_RPCS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://base.drpc.org"]
CHUNK = 2000            # mainnet.base.org rejects eth_getLogs ranges above 2,000 blocks
MAX_CHUNKS = 200        # ~9 days of 2s blocks; older gaps are reported, not scanned
MAX_LISTED = 8

SEL = {
    "idToMarketParams": "0x2c3c9157",
    "BASE_FEED_1": "0xf50a4718",
    "BASE_FEED_2": "0xdc53858c",
    "QUOTE_FEED_1": "0x56095e11",
    "QUOTE_FEED_2": "0xacfbd39e",
    "aggregator": "0x245a7bfc",
    "decimals": "0x313ce567",
    "symbol": "0x95d89b41",
}


def rpc(urls, method, params):
    last = None
    for url in urls:
        for attempt in range(3):
            try:
                req = urllib.request.Request(
                    url,
                    data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(),
                    headers={"content-type": "application/json", "user-agent": "curl/8"},
                )
                body = json.load(urllib.request.urlopen(req, timeout=20))
                if "error" in body:
                    raise RuntimeError(body["error"])
                time.sleep(0.2)
                return body["result"]
            except Exception as exc:  # noqa: BLE001 - any endpoint failure falls through to the next
                last = exc
                time.sleep(1.0 + attempt)
    raise RuntimeError("{} failed on every endpoint: {}".format(method, last))


def call(to, data):
    return rpc(CALL_RPCS, "eth_call", [{"to": to, "data": data}, "latest"])


def word(hexdata, i):
    return hexdata[2 + 64 * i: 2 + 64 * (i + 1)]


def as_addr(w):
    return "0x" + w[-40:]


def symbol(token):
    try:
        raw = call(token, SEL["symbol"])
        n = int(word(raw, 1), 16)
        return bytes.fromhex(raw[2 + 128: 2 + 128 + 2 * n]).decode(errors="replace")
    except Exception:  # noqa: BLE001 - a missing symbol is cosmetic
        return token[:8]


def watched_markets(log_path):
    """Market ids and executor from the most recent bot startup banner."""
    markets, executor = [], None
    with open(log_path, "r", errors="replace") as fh:
        for line in fh:
            if "[市场白名单]" in line:
                markets = re.findall(r"0x[0-9a-fA-F]{64}", line)
            elif "[启动] EOA=" in line:
                m = re.search(r"executor=(0x[0-9a-fA-F]{40})", line)
                if m:
                    executor = m.group(1).lower()
    return [m.lower() for m in markets], executor


def market_info(market_id):
    raw = call(MORPHO, SEL["idToMarketParams"] + market_id[2:])
    loan, coll, oracle = as_addr(word(raw, 0)), as_addr(word(raw, 1)), as_addr(word(raw, 2))
    lltv = int(word(raw, 4), 16) / 1e18
    lif = min(1.15, 1 / (1 - 0.3 * (1 - lltv)))
    aggregators = set()
    for fn in ("BASE_FEED_1", "BASE_FEED_2", "QUOTE_FEED_1", "QUOTE_FEED_2"):
        try:
            feed = as_addr(word(call(oracle, SEL[fn]), 0))
        except Exception:  # noqa: BLE001 - not every oracle exposes every feed slot
            continue
        if int(feed, 16) == 0:
            continue
        aggregators.add(feed)
        try:
            aggregators.add(as_addr(word(call(feed, SEL["aggregator"]), 0)))
        except Exception:  # noqa: BLE001
            pass
    return {
        "name": html.escape("{}/{}".format(symbol(coll), symbol(loan))),
        "loan_decimals": int(call(loan, SEL["decimals"]), 16),
        "loan_symbol": html.escape(symbol(loan)),
        "lif": lif,
        "price_writers": aggregators | {oracle},
    }


def main():
    state_path, log_path = sys.argv[1], sys.argv[2]
    markets, executor = watched_markets(log_path)
    if not markets:
        print("no market allowlist found in bot log", file=sys.stderr)
        return
    head = int(rpc(CALL_RPCS, "eth_blockNumber", []), 16)

    state = {}
    if os.path.exists(state_path):
        with open(state_path) as fh:
            state = json.load(fh)
    if "lastBlock" not in state:
        # First run: establish a cursor without replaying history as fresh alerts.
        state["lastBlock"] = head
        with open(state_path, "w") as fh:
            json.dump(state, fh)
        return

    start = state["lastBlock"] + 1
    skipped = 0
    if head - start + 1 > CHUNK * MAX_CHUNKS:
        skipped = head - CHUNK * MAX_CHUNKS + 1 - start
        start = head - CHUNK * MAX_CHUNKS + 1

    topics = [LIQUIDATE_TOPIC, markets]
    events, cursor = [], start - 1
    for lo in range(start, head + 1, CHUNK):
        hi = min(lo + CHUNK - 1, head)
        try:
            logs = rpc(LOG_RPCS, "eth_getLogs", [{"address": MORPHO, "topics": topics, "fromBlock": hex(lo), "toBlock": hex(hi)}])
        except Exception as exc:  # noqa: BLE001
            print("getLogs {}-{} failed, will retry next run: {}".format(lo, hi, exc), file=sys.stderr)
            break
        events.extend(logs)
        cursor = hi

    lines = []
    if events:
        infos = {}
        ours, theirs = [], []
        for ev in events:
            mid = ev["topics"][1].lower()
            if mid not in infos:
                infos[mid] = market_info(mid)
            info = infos[mid]
            caller = as_addr(ev["topics"][2]).lower()
            repaid = int(word(ev["data"], 0), 16) / 10 ** info["loan_decimals"]
            bad_debt = int(word(ev["data"], 3), 16) / 10 ** info["loan_decimals"]
            receipt = rpc(CALL_RPCS, "eth_getTransactionReceipt", [ev["transactionHash"]])
            my_index = int(ev["logIndex"], 16)
            atomic = any(
                l["address"].lower() in info["price_writers"] and int(l["logIndex"], 16) < my_index
                for l in receipt["logs"]
            )
            block = rpc(CALL_RPCS, "eth_getBlockByNumber", [ev["blockNumber"], False])
            when = time.strftime("%m-%d %H:%M", time.gmtime(int(block["timestamp"], 16)))
            row = {
                "text": "{} UTC  <b>{}</b>  还款 {:,.2f} {}  毛利≈{:,.2f}{}\n清算者 <code>{}</code>{}\nhttps://basescan.org/tx/{}".format(
                    when, info["name"], repaid, info["loan_symbol"], repaid * (info["lif"] - 1),
                    "  坏账 {:,.2f}".format(bad_debt) if bad_debt > 0 else "",
                    caller, "\n⚡ 同一笔交易里先推送了价格（原子清算，读链上状态抢不到）" if atomic else "",
                    ev["transactionHash"],
                ),
            }
            (ours if executor and caller == executor else theirs).append(row)
        if theirs:
            lines.append("👀 <b>我们的市场里有 {} 笔清算被别人拿走</b>\n".format(len(theirs)))
            lines += [r["text"] + "\n" for r in theirs[:MAX_LISTED]]
            if len(theirs) > MAX_LISTED:
                lines.append("…另外 {} 笔省略\n".format(len(theirs) - MAX_LISTED))
        if ours:
            lines.append("✅ <b>链上确认：其中 {} 笔是我们的</b>\n".format(len(ours)))
            lines += [r["text"] + "\n" for r in ours[:MAX_LISTED]]
    if skipped:
        lines.append("（监控中断过太久，跳过了更早的 {} 个区块）\n".format(skipped))

    state["lastBlock"] = cursor
    with open(state_path, "w") as fh:
        json.dump(state, fh)
    if lines:
        sys.stdout.write("\n".join(lines))


if __name__ == "__main__":
    main()
