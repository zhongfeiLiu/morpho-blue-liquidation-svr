# Morpho Atlas solver（隔离验证版本，未实盘部署）

用途：单个白名单 Morpho Blue market 的 SVR/Atlas 原子清算。独立于普通清算 executor；不加载 `.env`、不使用生产钱包、不向真实链广播，未在真实链存入或质押 ETH。已通过本地 mocks、10 个历史仓位数学回放，以及首笔事件在真实 Base 历史 fork 上的官方 Atlas Simulator 执行测试（原竞对正控与我们的 solver 均返回 `SimulationPassed`）。重现命令与证据见 [FORK_REPLAY.md](FORK_REPLAY.md)。fork 仅使用新生成的内存测试账户、本地资金和本地部署；Simulator 认证放宽及 1 wei 执行测试 bid **不等同于生产经济参数、真实竞拍或上线验收**，live 仍应关闭。

## 可复现测试

从仓库根目录：

```sh
bash ops/test-atlas-contracts.sh
```

需要 Foundry 和 solc 0.8.28。依赖源码全部固定并随仓库保存，不使用浮动 Git 标签。脚本以 `forge --offline` 运行，不访问链上；若编译器尚未缓存，先运行 `forge build --root contracts/atlas` 下载指定编译器（此命令仍不部署合约）。

单独命令：

```sh
forge test --root contracts/atlas --offline -vv
forge inspect --root contracts/atlas MorphoAtlasSolver abi --json
```

`MorphoAtlasSolver.abi.json` 是编译器产出的 ABI；测试脚本验证源码/ABI一致及所有 vendored 文件 SHA-256。

## 执行链

1. 官方 Atlas 调用 `atlasSolverCall`；原版 `SolverBase.safetyFirst` 校验 Atlas caller 与 owner signer。
2. 外层锁记录已有 ETH/WETH，禁止非原生币 bid、零 bid、超上限 bid、任何 `msg.value`（不借 Atlas 资金）。仅接受 `execute` selector。
3. 合约 self-call `execute(plan)`。检查固定 market ID、两条固定路径 hash、清算数量/还款上限、区块截止与报价 floor。
4. 调用 `Morpho.liquidate(market, borrower, seizedAssets, 0, callbackData)`；指定 seizedAssets 模式，不混用 repaidShares。
5. Morpho 先转入抵押物再回调。回调仅接受 Morpho、严格状态机及原始 data hash；只卖本次收到的抵押物，以 SwapRouter02 `exactInput` 换 loan token。
6. 本次增量 loan token 足以还款才批准 Morpho 拉款；授权精确值，结束清零。
7. 只把本次偿债后的 loan token 增量兑换 WETH，解包成本次 ETH 利润。检查 `minNativeOut` 和 `bid + MIN_PROFIT_WEI`。
8. 原版 `payBids` 支付到 executionEnvironment；原版 `safetyFirst` 向 Atlas reconcile。
9. 外层再检查已有 ETH/WETH 未被消耗；至少留下 `MIN_PROFIT_WEI` 本次 ETH。每个交易阶段都受重入保护。成功和失败后的 ERC20 原有库存不被补亏。

收益留在 solver，owner 可以在非执行期间 `withdraw`。这不是“随便调用任意 router”的通用 executor；没有可变白名单或任意 calldata 入口。

## ABI 与报价约定

```solidity
struct MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}
struct Plan {
    MarketParams marketParams;
    address borrower;
    uint256 seizedAssets;
    uint256 maxRepaidAssets;
    bytes collateralToLoanPath;
    bytes loanToWethPath;
    uint256 minLoanOut;
    uint256 minNativeOut;
    uint256 deadlineBlock;
}
function execute(Plan calldata plan) external returns (uint256 nativeProfitBeforeBid);
```

- `execute` 仅允许 `msg.sender == address(this)`。本地 `eth_call` 使用 `from=solver,to=solver` 可用于预测；真实链上不能用账户伪造这个 sender。
- `deadlineBlock` 是区块号，等于当前区块仍有效；不是 Unix 时间戳。
- `minLoanOut` 是抵押品 exactInput 的 loan-token 输出下限，单位为 loan 原始 decimals。
- `maxRepaidAssets` 是 Morpho 回调还款金额上限。份额转换/利息舍入由 bidder 向安全方向处理，超过即回滚。
- `minNativeOut` 是还款后利润兑换 ETH 的输出下限，单位 wei。必须覆盖 **bid + 最坏总 gas 预算 + 最低净利**，而不是单独覆盖 bid。
- 返回值是 **bid 前 ETH 利润**。真实 Atlas bid 和 bonded gas 还没扣；不能把它当作净利润。
- 合约额外要求本次利润不少于真实 callback bid + 不可变 `MIN_PROFIT_WEI`。`MIN_PROFIT_WEI` 是 bid 后 ETH 留存底限，**不能限制外部 Atlas bonded 余额的 gas 扣款**，因此 off-chain 必须正确计算总 gas reserve。
- Oracle `price()` state override 只证明预测价格下 liquidation 路径可行；不证明完整 oracle report/Atlas/gateway执行会成功。禁止据此单独开启 live。

## 生产部署配置（无生产部署或广播）

构造顺序：`weth, atlasAddress, ownerAddress, morpho, router, marketParams, collateralToLoanPath, loanToWethPath, limits`。

`Limits` 顺序：`maxSeizedAssets, maxRepaidAssets, maxBidWei, minProfitWei`，均须大于零；地址/market/路径不硬编码。

- `router` 必须是 **Uniswap SwapRouter02**，其 `exactInput((bytes,address,uint256,uint256))` 参数**不包含 deadline**。不能误用 legacy SwapRouter ABI。截止由 solver 的 block deadline 校验。
- 两条路径为 packed Uniswap V3 path（token + uint24 fee + token，可多跳）。构造时检查起止币种与结构，执行时检查完整 hash；费率与池存在性必须经链上 preflight/报价验证。
- 单固定 market；需要其他 market、router 或 route 时部署独立实例，不通过无限权限做动态路由。
- 当前特意拒绝 loanToken==collateralToken、loanToken==WETH、collateralToken==WETH，以保持四类库存互不重叠；首个 cbXRP/USDC 场景不受影响。
- 不支持 fee-on-transfer/rebasing tokens，必须预先确认借贷币和抵押币标准语义。
- EOA signer 必须等于 `owner()`，且 Atlas bonding 必须由这个 EOA 完成；`atlas()`、`MORPHO()`、`ROUTER()`、market/path hash 和 caps 都能被 preflight 查询。

真实 Base fork 的官方 Simulator 执行路径已通过，细节见 [FORK_REPLAY.md](FORK_REPLAY.md)。上线前仍必须：生产费用参数下完整库存/gas/净利润 trace 验收、真实竞拍认证与网关流程验证、检查 gas 上限/fees/Oracle cap与feed联动、外部安全审阅、确认许可、人工批准新部署和资金限额。不要因为 mocks 或执行专用 Simulator 测试通过而开启实盘。

## 来源和许可

- [Atlas v1.6.4 固定源码](https://github.com/FastLane-Labs/atlas/tree/083dccd05a2c92e0e9cae90ac404504f741bc493)，最小 transitive imports 原文保存在 `vendor/atlas`。
- Solady 固定为 Atlas 当时 gitlink 的 `42af395e631fcc9d640eddf11c57c6f1ca3f9103`；这里只保存 SafeTransferLib 与原文 license。
- `vendor/manifest.json` 记录 repository/commit/path/SHA-256；没有修改官方 `SolverBase`。
- Atlas 原仓 LICENSE 为 **BUSL-1.1**，列出 Change Date `2027-07-01`，文件中未列 Additional Use Grant。本次仅非生产本地实现/验证；生产使用前需核对适用授权，不应把官方教程的技术示例理解为自动取得生产许可。原文见 `vendor/atlas/LICENSE`。派生 solver 同样标记 BUSL-1.1。
- [Chainlink Atlas Searcher Onboarding](https://docs.chain.link/data-feeds/svr-feeds/searcher-onboarding-atlas) 是接入参考；地址/费率等必须在实际部署前再次核验。


## 显式有限预算实测入口

默认 `SVR_ACCEPTANCE_POLICY=full` 的完整回放要求不变。另提供必须由操作者显式选择的 `bounded-trial`：部署和质押完成后，操作者运行 `apps/client/src/svr/prepareTrial.ts --plan /absolute/unsigned-plan.json --ack-bounded-risk`，读取自己的专用公开配置。该入口只使用只读 RPC，核对当前编译源码/创建参数、部署代码、immutable、bond 和余额；生成的记录明确 `fullAtlasReplayPassed=false`，不证明网关会接受、赢标、盈利或结算。

配置仍必须提供固定的 `SVR_TRIAL_ID` 和正数总风险预算；`SVR_TRIAL_MAX_ATTEMPTS=0` 允许连续尝试，不能绕过总预算或持久日志。部署及质押手续费应先从总额度扣除。入场记录 23 小时有效；重启不得删除日志、更换 session ID 或自动扩大预算。启动、部署、质押以及签名均须由操作者本人执行；准备代码不会改变原有 launchd 服务。
