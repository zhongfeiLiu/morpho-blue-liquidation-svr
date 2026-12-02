# Base cbXRP/USDC SVR / Atlas 接入

## 当前状态

实现了独立于现有 liquidation polling/Flashblocks 的通道，**默认 observe，不读取旧钱包、不签名、不提交 bid、不部署或质押**。现有生产 bundle、launchd、钱包配置不变。

首个 scope 仅是 2026-09-24 漏单的 Base cbXRP/USDC market `0xd4a903dc6d949519060c7707f9604fdc9772c046e05c2e3a8fce0bd7196e4109`。不要把其他同名 token、feed 或全部已配置市场算作已覆盖。

- `apps/config/src/svrAtlas.ts`：独立无 dotenv 的配置 subpath、固定网络/feed 映射、限额。
- `apps/client/src/svr/gateway.ts`：官方 websocket 订阅、ACK、超时、重连；断线绝不自动重投。
- `protocol.ts`：chain/control/feed 白名单、rawReport 中位数和 forward/transmit 一致性、EIP-712/wire 格式。
- `strategy.ts`：API 预热临界账户，固定区块读取 Morpho 仓位/利息，以**竞拍新价格**筛选，双路径报价、显式 oracle override 预测。
- `economics.ts`：Morpho 债务向上舍入、Taylor interest、LIF 上限、分段清算上限、bid/gas/net-profit 预算。
- `engine.ts` / `safety.ts`：年龄/区块/并发/盈利/质押安全门、链上 typed-data hash 校验、签名前落盘风险账本。
- `contracts/atlas`：固定版本官方 SolverBase 衍生合约；Morpho callback → collateral/USDC swap → 还款 → USDC/WETH/ETH → Atlas bid/reconcile。

**不把“网关收到 bid”当成“赢得竞拍/已结算”。bounded session 已增加只读链上清算核验（见文末 2026-10-20 更新）；仍不把整笔 bundle 费用当作本 solver 的费用，不能依据 ACK 自动释放风险额度。**

## 安全地运行

从仓库根目录，Node.js **22+**：

```sh
pnpm svr:observe
```

默认运行 60 秒后停止。输出位于 `outputs/svr-atlas/*.jsonl`，最多保留 100 条入站公开竞拍。即使提供了 `PRIVATE_KEY` 或 `SVR_PRIVATE_KEY`，observe/shadow 也不会读取用于签名。RPC preflight 失败时 observe 仅记录 `observe-preflight-unverified` 后继续收公开通知；shadow/live 一律失败关闭。

可选独立环境文件（不是旧 `.env`）：

```sh
cp .env.svr.example .env.svr
# 编辑自己的 RPC/限额，保留 observe；不要粘贴私钥进聊天或日志。
pnpm build:config
node --env-file=.env.svr --import tsx apps/client/src/svr/script.ts
```

`svr:shadow` 需要另外部署、参数吻合的 solver 地址、owner 地址和两条固定路径，但**不需要私钥**。它会用 `eth_call(from=solver,to=solver)` 并给 oracle `price()` 返回代码显式 override，检验预测价格下的兑换/还款/利润路径。

这不是完整 Atlas 模拟：没有验证这次 report 的链上授权、Atlas 竞拍、bid/reconcile/费用结算；输出始终是 `forecastOnly: true`。不能将它或本地 mocks 写成上线验收通过。

## 执行与资金安全

- 独立 SolverOperation EIP-712：`AtlasVerification / 1.6.4 / 8453 / 0x6e1886aEca75160BAa5610B7c1D3a895198C61cf`。**verifyingContract 不是 Atlas 合约**。
- 签名者必须是新 solver 的 `owner()`。`maxFeePerGas` 原样继承 user operation；`deadline` 是区块号。
- 原生 ETH bid，solver `value=0`；不借 Atlas 资金，不允许 ERC20 bid。
- 本次新增利润承担 bid，既有 ETH/WETH/loan/collateral 不能补亏。合约只接受固定 market/path 和数量/利润限额。
- 净利判定扣除 bid 与 gas reserve。gas reserve 是配置的保守估计，不是 Base L1 data fee、Atlas surcharge 或失败扣费的数学保证；必须用完整 fork 和真实费用测量校准。失败 bid 仍可能损失 bonded gas。
- 读取的是 `balanceOfBonded(owner)`，不是普通 `balanceOf`。并发累计 gas reservation + 每 UTC 日 bid/gas 风险限额在签名前 fsync。未知结果不重试，不自动释放额度。
- 单个 signer 使用固定 `SVR_STATE_DIR`，不要改目录/删账本绕过预算，不得在另一机器并行复用同 signer。排他 lock 默认位于 `.svr-state`。异常退出遗留 lock 必须核对旧进程和未决竞拍后人工处理。
- `mkdir -p .svr-state && touch .svr-state/STOP` 可阻断下一次签名/提交；已送出的签名无法追回，应等待它过期并核对结算。
- 不发送 `eth_sendRawTransaction`；live 只向官方 solver gateway 提交签过名的 SolverOperation。

## 覆盖/速度边界

候选来源为 Morpho API，默认 HF ≤ 1.1、最多 100 个、10 秒刷新、20 秒缓存有效期；API 索引延迟、新增借款或大幅跳价仍可能漏仓，不能声称全量覆盖。链上关键状态按同一区块读取，异步刷新不会混淆 borrower 和 position。

每次只选前三个候选顺序尝试报价，首个通过者生成一个 bid；不是批量扫掉全部仓位。默认每次还款上限 **2,500 USDC**，那笔 38,117 USDC 大单只可能尝试部分清算，不能按整笔毛利来估算收益。双路径必须有实际流动性；未来换路径/market 需另部署。

默认 bid 上限 **0.01 ETH** 低于截图中两笔大竞拍的历史 bid，安全接通不等于立刻有竞争力。不要在没有资金授权/收益测量前调高上限。

入站到提交默认最多 1.5 秒，过时直接跳过；公网 RPC 曾返回 429，只适合只读联调。当前链上读取/quote/forecast 包含多轮 RPC，需低延迟 RPC 和实测 end-to-end 时延后再评估竞拍能力，不能靠提高普通 gas 费代替 SVR 接入。

## 测试与证据

```sh
pnpm test:svr
pnpm test:atlas
pnpm --filter @morpho-blue-liquidation-bot/client typecheck
node ops/replay-svr-history.mjs
```

历史脚本读取本工作区 `outputs/diagnosis-20260925` 中已抓取的证据（不是下载器；新 checkout 需另附这些文件），验证 3 笔交易 / 10 个仓位、oracle-before-liquidation、旧价 healthy、新价数学触发、SDK sizing/rounding 与 256 次利息数学对照。缺少交易时刻历史 IRM rate，**不是完整利息、兑换和 Atlas fork 回放**；明确 `fullAtlasReplayPassed: false`。

2026-09-25 只读联调：

- Atlas/domain 链上 preflight 通过；control 报 solverGasLimit = 6,000,000。
- 本地 `hashTypedData` 与链上 `getSolverPayload` 一致，未产生真实钱包签名。
- 60 秒网关订阅取得 ACK、29 条公开竞拍（其中 Base 3 条，非目标 cbXRP feed）；没有匹配目标市场的实时竞拍，不能声称本次已验证目标市场实时 forecast。
- Morpho API 查询获得 11 个临界候选，无截断。
- 本次没有部署、质押、提交实盘 bid 或改动生产服务。

真实历史 Base fork 的补充验证也已完成：原竞对正控与我们的新 solver 都通过官方 `simSolverCall`，返回 `success=true / SimulationPassed / detail=0`。使用真实历史 oracle report 和 userOp，在独立本地 Anvil 部署/bond 测试账户后跑通 oracle 更新→Morpho 清算→兑换还款→Atlas bid/reconcile。**这次是 1 wei bid 的执行测试；官方 Simulator 放宽 auctioneer 认证，尚未证明生产报价扣费后的净利、真实网关选中或落账。** 没有把它伪装成 live acceptance；本地 Anvil 已退出。

完整复现和限制见 `contracts/atlas/FORK_REPLAY.md`；报告在 `outputs/svr-atlas/fork-20260925/our-official-simulator.json`。直接 cbXRP→USDC fee10000 + USDC→WETH fee500 在该历史状态下已验证可执行，但启用时必须重新报价，不默认修改生产路由。

最终验证：388 项 TypeScript 单元测试（其中 81 项新增 SVR）、38 项合约测试均通过，client typecheck、新增 TS 文件 lint、diff whitespace 检查通过。合约 suite 包括 256 次 fuzz；历史数学脚本另有 256 次 SDK 利息对照。

其余机器证据在 `outputs/svr-atlas-20260925/`；日志里的 `submission-ack-not-settlement` 不是收益通知。生产 `liquidator.cjs` SHA-256 仍为 `70de12427ee3552dd36f811f2528ee1553ac768a14d9732c28cd807da2b1df43`，与接入前一致。

## 未签名部署交接（不自动执行）

新增 `pnpm svr:prepare-deployment`：离线强制重编译，校验源码 metadata hash / ABI / 编译器，生成供人工核对的未签名 creation 交易。工具不导入钱包、不访问 RPC、不签名、不广播，也不会开启 live 或创建“已通过”的验收文件。

- 必须明确设置新 owner 的 **公开地址** `SVR_SIGNER_ADDRESS`，不能复用 fork 测试地址。不要提供私钥。
- 另设 `SVR_DEPLOYER_ADDRESS` 可填写部署付款地址；省略时不擅自假定它等于 owner。
- 默认不猜路由。`SVR_DEPLOYMENT_USE_HISTORICAL_ROUTES=true` 仅用于明确选用已测历史路径，输出仍标记当前流动性未验证。
- 缺 owner 或路径时，输出 `missing-public-inputs` 和 `transaction:null`；不会生成含占位 owner 的危险部署交易。
- 输出在 `outputs/svr-atlas/deployment/`，任何状态均 `readyToBroadcast:false`，因为尚需当前链模拟、gas/nonce/费用与所有权核验；这些字段不伪造填充。
- 编码器必须拒绝 zero owner、四项 cap 为 0、零 fee tier、ABI/源码与编译产物不一致。实际提交由操作者在钱包完成；部署不等于实盘竞拍已开启。

审查清单见 `contracts/atlas/DEPLOYMENT_REVIEW.md`。原观察/投标配置、安全门和生产服务均未改变。

## 开启 live 的必要条件（尚未完成）

### 2026-10-01 修复与部署状态

- 2026-09-25 18:36:41 至 2026-10-01 10:43:43（UTC+8），Morpho 全合约有 20 笔清算，全部不在当前四个 LIVE market ID 内。其他 WETH/USDC 市场也不能因为 token 相同自动加入白名单，必须核验其不同 oracle 并单独回放。
- 普通扫描新增逐市场候选刷新结果、失败市场缓存保留、成功空结果清理、全失败退避及逐市场缓存时间；签名前、取 nonce 后及广播前新增 pending 模拟新鲜度检查。这些是源码修复，**尚未替换生产 `liquidator.cjs`**，未放宽还款、gas、利润、资产或市场限额。
- 新增纯公开订阅入口 `pnpm svr:public-observe`，默认持续运行，`--once` 仅运行配置时长。该入口不导入钱包、策略、签名或资金代码，不读取 `.env`。每条匹配目标 feed 的公开竞拍都记录，日志按 8 MiB / 文件、最多 8 个文件轮换；收到通知不等于参与或结算。
- 独立只读服务 `dev.morpho.svr-public-observer` 已安装并收到订阅 ACK 和公开通知，生产清算服务保持原样。状态文件包含 PID、时间、连接及计数，状态命令要求当前 launchd PID 一致、报告不超过 30 秒且网关已订阅；不能只看旧文件里的 `running:true`。

```sh
ops/install-svr-observer.sh status
# 若需安装/卸载，只影响公开 observer，保留记录，不修改 LIVE 服务：
ops/install-svr-observer.sh install
ops/install-svr-observer.sh uninstall
```

证据和限度：

- 431 项 TypeScript 单元测试、38 项合约测试通过；client typecheck 及本次修改的 lint 通过。候选失败隔离补丁另经过 Claude Code 的脱敏独立审阅。
- 普通 Base 完整 fork 验收在仓位发现后的 UniswapV3 报价阶段三次超时，**没有通过，也没有完成本地结算断言**。主路径、preconf 和 PublicNode 的冷 fork 均保留失败日志，没有删路由或跳过断言让测试变绿。相同 20 条、每条 1M gas 的报价直接通过 PublicNode `eth_simulateV1` 约 0.8 秒返回，而其历史 `eth_call` / `eth_getStorageAt` 明确要求 archive token。
- 独立 retry=0 的一次报价代理诊断定位到冷 fork 首个 fee100 池的串行 storage 读取：18 秒请求预算结束时尚未推进后续路线，29 条实际转发的只读请求均 HTTP 200 且无 RPC 错误。该代理用 curl 逐读建立 TLS 连接，存在观测开销；另有 3 个 metadata 快捷方法被代理拒绝后走标准读取。**不能把三次失败统一归因 archive 拒绝、429 或生产报价不可执行**；仍需稳定低延迟的历史状态上游、缓存和可重现 fork 时钟验证。诊断子进程已关闭，未修改生产路由。
- PublicNode 上的当前 Atlas/domain 只读 preflight 通过，未更换生产 RPC。网关接通、合约单测或 1 wei 历史执行回放仍不是完整生产净利/费用验收。
- 用户允许“小额开通”，但未填写部署加质押总额度、单次及每日最大亏损、钱包公开地址。没有采用默认限额代替授权，没有部署、质押或实盘 bid。

本次证据目录：`outputs/remediation-20261001/`；持续公开状态及日志：`outputs/svr-public-observer/`。实盘接通仍须完成以下门槛。

1. 核对依赖许可与安全审阅；Atlas vendored 源码为 BUSL-1.1，详见 `contracts/atlas/README.md`，不推断自动拥有生产许可。
2. 在真实 Base fork 上验证完整 oracle report → Atlas → 新 solver → bid/reconcile、库存不变、净利为正和 gas 总费用；不能用 oracle override 或 mocks 代替。
3. 人工批准新部署、独立 signer、路径和资金限额；新 solver 部署与 signer bonding 是单独资金动作，本次未执行。
4. 生成并审阅有真实回放证据的验收记录，再显式提供 dedicated `SVR_PRIVATE_KEY` 和 `SVR_ENABLE_LIVE`。本仓库**不提供自动把未通过结果变成通过的验收生成器**。
5. 再跑 shadow/时延测量，核对报告后小额度启动。未满足时只能观察，不应声称已经能替用户抢单。

验收文件字段：`schema:1`、`authorized:true`、`fullAtlasReplayPassed:true`、`chainId:8453`、与 live 配置一致的 `configFingerprint`、`solver`、`solverCodeHash`、`expiresAt`（毫秒，未来且最多 24 小时）、`replayEvidenceFile`（相对验收文件）、`replayEvidenceSha256`。

证据必须是经过审阅的 `kind:"full-atlas-fork-replay"`、相同 solver/code hash、`passed:true`、`forecastOnly:false`，并列出至少一个 `solverSuccess/inventoryPreserved/netProfitPositive` 均为 true 的 case。格式检查只保护配置/文件一致性，**不能证明操作者自行写的断言为真**；独立审阅和可重放日志仍然必需。有效期、STOP 和配置绑定会在签名前及提交前再次检查。

## 官方参考

- [Chainlink SVR / Atlas Searcher Onboarding](https://docs.chain.link/data-feeds/svr-feeds/searcher-onboarding-atlas)
- [固定 Atlas 源码](https://github.com/FastLane-Labs/atlas/tree/083dccd05a2c92e0e9cae90ac404504f741bc493)

## 2026-10-20：有限总预算内持续参与与链上结果核验

本次修复不修改正在运行的 observer 模式、不加载钱包、不部署、不质押、不发实盘 bid。

- 报价先将 bid 裁剪到 `min(rawBid, maxBid, maxAuctionRisk - gasReserve)`，不再因可裁剪的报价过大而整单跳过。
- `SVR_TRIAL_ID` + `SVR_TRIAL_TOTAL_RISK_ETH` 建立固定总风险 session；`SVR_TRIAL_MAX_ATTEMPTS=0` 表示可以连续尝试，不限制为一单。默认省略时仍为 1。**用户本轮选择的是 0，不是默认一单。**
- 全部 reservation 按 session ID 跨重启、跨午夜累计。未知提交不自动退额度，改日期不会获得新额度；不要换 ID 或删账本绕过预算。总预算是承诺的风险上限，不能把已预留但结果未明的费用说成实际损失。
- `SVR_TRIAL_ALLOW_GAS_LOSS=true` 仅在显式 session 下放宽“扣 gas 后必须盈利”；bid 仍须来自本次新增收益，库存、还款和合约正收益保护不变。gas reserve 仍是估计，不是全费用上界的数学证明。
- 策略按剩余 session 预算进一步裁剪 bid。接线逐笔处理；签名前同步落盘，ACK/超时后进行只读对账，再继续下一次。
- 新增 `settlement.ts`：默认最多 45 秒、2 次区块确认。核对 metacall 中精确 operation hash，再关联 Atlas 结果、solver `LiquidationExecuted` 和 Morpho `Liquidate`；检验 receipt/block hash 和日志顺序、金额。仅三项齐全才报告 `liquidation-confirmed`。
- 没有事件/RPC失败只报 `unconfirmed`；不是“没抢到”的证明。费用与扣费净收益暂为 null，不把整笔 Atlas bundle gas 当成本 bot 的费用，也不将 ACK 当成收益。
- 旧 full-Atlas acceptance 没有伪造或被自动跳过；历史 Simulator 仍明确不是网关选中或实盘结算。

本轮用户同意当前钱包可全部亏损、不只一单；2026-10-20 22:20 SGT 公开查询余额为 0.021384936124071829 ETH。该数值是固定钱包总预算，部署及 bonding 交易手续费应先扣除后才能填 session 的可用投标/gas额度。两家 RPC 的 Atlas bonded 余额均为 0，计划 solver 地址当前 code 为 0x。真实资金动作由操作者执行，本轮未执行。

离线测试使用 `node_modules/.bin/vitest run --no-cache --config vitest.unit.config.ts apps/client/test/vitest/svr*.test.ts`；历史回放新增 `--bid-wei`（最大本地 0.001 ETH）和直接 polling receipt，避免自动挖块与 block watcher 的时序导致已挖出本地部署被误判超时。仅接受 loopback Anvil，仍不生成 live acceptance。
