// Read-only: price impact of selling the collateral a liquidation of each size
// seizes, through the bot's UniswapV3 route (4 fee tiers, direct or via WETH).
// Usage: node ops/measure-swap-depth.mjs SYMBOL:LLTV:size1,size2,... [...]
import { createPublicClient, http, parseAbi, encodePacked, parseUnits, formatUnits } from "viem";
import { base } from "viem/chains";
const c = createPublicClient({ chain: base, transport: http("https://base.drpc.org", { retryCount: 3, retryDelay: 1500, timeout: 20000 }) });
const Q = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", WETH = "0x4200000000000000000000000000000000000006";
const ADDR = { WETH, cbBTC: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", cbXRP: "0xcb585250f852C6c6bf90434AB21A00f02833a4af", SOL: "0x311935Cd80B76769bF2ecC9D8Ab7635b2139cf82" };
const qAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256,uint160,uint32,uint256)",
  "function quoteExactInput(bytes path,uint256 amountIn) returns (uint256,uint160[],uint32[],uint256)",
]);
const eAbi = parseAbi(["function decimals() view returns (uint8)"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function best(token, amountIn) {
  let out = 0n;
  for (const fee of [100, 500, 3000, 10000]) {
    try { const r = await c.simulateContract({ address: Q, abi: qAbi, functionName: "quoteExactInputSingle", args: [{ tokenIn: token, tokenOut: USDC, amountIn, fee, sqrtPriceLimitX96: 0n }] }); if (r.result[0] > out) out = r.result[0]; } catch {}
    await sleep(100);
  }
  if (token !== WETH) for (const f1 of [100, 500, 3000, 10000]) for (const f2 of [100, 500]) {
    try { const r = await c.simulateContract({ address: Q, abi: qAbi, functionName: "quoteExactInput", args: [encodePacked(["address", "uint24", "address", "uint24", "address"], [token, f1, WETH, f2, USDC]), amountIn] }); if (r.result[0] > out) out = r.result[0]; } catch {}
    await sleep(100);
  }
  return out;
}
const pr = await fetch("https://api.morpho.org/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: `{ assets(where:{chainId_in:[8453], address_in:${JSON.stringify(Object.values(ADDR))}}) { items { address priceUsd } } }` }) }).then((r) => r.json());
const px = Object.fromEntries(pr.data.assets.items.map((a) => [a.address.toLowerCase(), a.priceUsd]));
for (const arg of process.argv.slice(2)) {
  const [sym, lltvRaw, sizesRaw] = arg.split(":");
  const lltv = Number(lltvRaw), token = ADDR[sym], p = px[token.toLowerCase()];
  const dec = await c.readContract({ address: token, abi: eAbi, functionName: "decimals" });
  const lif = Math.min(1.15, 1 / (1 - 0.3 * (1 - lltv)));
  console.log(`\n== ${sym}/USDC LLTV ${lltv * 100}% incentive ${((lif - 1) * 100).toFixed(2)}%`);
  for (const repay of sizesRaw.split(",").map(Number)) {
    const seized = repay * lif;
    const out = Number(formatUnits(await best(token, parseUnits((seized / p).toFixed(Number(dec)), dec)), 6));
    const impact = out ? (1 - out / seized) * 100 : 100;
    console.log(`ROW ${sym} ${repay} ${impact.toFixed(2)} ${(out - repay).toFixed(0)}`);
  }
}
console.log("DONE");
