# 真实历史 Base fork：官方 Atlas Simulator 执行验证

2026-09-25 的有界本地验证结果：**原竞对正控与新 MorphoAtlasSolver 均返回 `success=true, result=6 (SimulationPassed), detail=0`**。

这比 oracle state-override 的 forecast 更完整：在真实历史状态上，保留原始 userOp、oracle report 和签名，由真实 Atlas Simulator 运行 oracle 更新、solver、Morpho 清算、交换、bid 与 reconcile 的执行路径。

**仍不是实盘验收，不生成 acceptance：**

- 官方 Simulator 有意放宽 auctioneer/callChainHash 验证，因此不证明新 solver 获得真实网关/auctioneer 的认证与选中。
- 原交易 `userOp.callConfig=41732` 包含 `verifyCallChainHash`。直接替换 solverOps 后，原 dAppOp 签名不能用于普通 metacall；本脚本未伪造或绕改该签名。
- 此次使用 **1 wei bid、2 wei minNativeOut、1 wei合约minProfit** 只验证执行路径，不代表生产报价，不证明扣除真实 gas/bid 后盈利。
- Simulator 内部回滚执行，不能把本地 receipt 当作真实清算落账或盈利。
- 尚需库存/gas/net-profit 的 trace 验证、生产资金/报价上限、许可及人工上线授权；live 保持关闭。

## 重现

从仓库根目录，先编译（不部署）：

```sh
forge build --root contracts/atlas --offline
```

终端一启动**仅监听回环地址**的独立 fork。上游只有公开 Base RPC，Anvil 向它读取历史数据：

```sh
anvil --host 127.0.0.1 --port 18547 --chain-id 8453 --fork-chain-id 8453 \
  --fork-url https://mainnet.base.org --fork-block-number 51725967 \
  --timeout 10000 --retries 1 --no-storage-caching --silent
```

终端二运行：

```sh
node ops/replay-svr-atlas-fork.mjs \
  --local-rpc http://127.0.0.1:18547 \
  --collateral-path 0xcb585250f852c6c6bf90434ab21a00f02833a4af002710833589fcd6edb6e08f4c7c32d4f71b54bda02913 \
  --profit-path 0x833589fcd6edb6e08f4c7c32d4f71b54bda029130001f44200000000000000000000000000000000000006
```

结束后关闭**这个独立 Anvil**。本次已关闭。

安全边界：脚本只允许 `http://127.0.0.1:PORT`，并验证 `web3_clientVersion` 为 Anvil、chainId 为 8453、起始区块精确等于历史 block-1。默认不传 `--local-rpc` 时只解码文件，完全不发 RPC。部署/资金/bond 使用新生成的内存测试私钥，测试 key 不打印、不保存，不读取 `.env` 或生产钱包。脚本从未向上游发送交易。再次完整重跑需重新启动/还原到 block-1，不能随意修改已签 userOp 的 deadline。

历史官方 Simulator 地址由 `Atlas.SIMULATOR()` 实际查询得到：`0x3BF81d7D921E7a6A1999ce3dfa3B348c50fE8DFd`。接口参照固定 Atlas commit `083dccd05a2c92e0e9cae90ac404504f741bc493` 的 `src/contracts/helpers/Simulator.sol` / `interfaces/ISimulator.sol`。

## 实测路由和结果位置

- `SwapRouter02.factory()`：`0x33128a8fC17869897dcE68Ed026d694621f6FDfD`。
- 直接 cbXRP→USDC fee 10000：池 `0x3733cbB1402C788900A0A152e61c9aA31888FB95`。历史输入 `1472454771` collateral base units 的报价为 `2130002387` USDC base units，覆盖本次约 1942.92 USDC 上限。
- 利润路径 USDC→WETH fee 500：池 `0xd0b53D9277642d899DF5C87A3966A349A798F224`。
- cbXRP→USDC fee 100/500 无池，3000 报价 `SPL`；不能把池存在等同于流动性足够。
- 首次冷加载的 20 秒 RPC 超时不代表 archive 不支持；同节点缓存后以 120 秒上限完成。没有穷举其他上游。

报告保存在 `outputs/svr-atlas/fork-20260925/`：

- `our-official-simulator.json`：新 solver 与原竞对正控的实际成功结果，以及明确的非验收标志。
- `original-positive-control.json`、`cold-start-timeout.json`：原正控和先前冷加载超时。
- `selected-paths.json`、`direct-route-probes.json`：选定路径和有界只读报价证据。

这些报告的 `kind` 不匹配实盘验收 schema，且 `fullAtlasReplayPassed=false`、`deployableAcceptance=false`；不得改字段冒充已通过的生产验收。
