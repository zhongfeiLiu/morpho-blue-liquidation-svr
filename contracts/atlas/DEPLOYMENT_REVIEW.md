# 未签名部署交接审查（不是已部署）

本审查仅核对仓库源码、编译产物及 `svrConfig({})` 的显式空环境默认值；没有读取 `.env` / 生产密钥，没有签名、广播、质押或开启 live。生成 creation calldata 不代表已部署，也不代表资金或竞拍验收通过。

## 构造参数与默认上限

严格顺序：

```text
weth, atlasAddress, ownerAddress, morpho, router,
marketParams(loanToken, collateralToken, oracle, irm, lltv),
collateralToLoanPath, loanToWethPath,
limits(maxSeizedAssets, maxRepaidAssets, maxBidWei, minProfitWei)
```

| Limits 字段 | 当前默认建议映射 | 原始整数 |
|---|---|---:|
| maxSeizedAssets | 10,000 cbXRP，6 decimals | 10000000000 |
| maxRepaidAssets | 2,500 USDC，6 decimals | 2500000000 |
| maxBidWei | 0.01 ETH / 次 | 10000000000000000 |
| minProfitWei | 0.0001 ETH 的 bid 后留存底限 | 100000000000000 |

最后一项取配置 `minNetProfitWei`；但合约只保障 bid 后留存，**不能保障扣除 Atlas bonded gas 后的净利润**，因此客户端仍须将 gas reserve 加入报价 floor。默认最大 gas reserve 为 0.001 ETH / 次、daily risk 为 0.02 ETH；这两项在客户端，不是 constructor caps，也不是本次已授权支付的额度。

四个 constructor cap 均必须 `0 < n < 2**256`。`maxBidWei=0` 会直接在部署构造中 `InvalidConfiguration`，不是可部署的“暂时禁投”选项；当前通用配置解析允许 0，部署编码器必须额外拒绝。不可复制 fork 测试的 `1 wei` 底限或 `10**30` 抵押品上限。

## 编码前硬校验

- **owner 必须显式指定非零公开地址**，并由操作者确认它是用于 Atlas SolverOperation 的 EOA 签名身份；不能自动采用 fork 测试地址。owner 永久不可更换，也是唯一提现主体。部署付款地址可以与 owner 不同，但以后 bonding 必须记到 owner 签名账户。仅知道公开地址不证明控制权；未签名阶段应标记未验证。
- 固定 Base `chainId=8453`，所有协议/代币地址应与 `SVR_BASE` 当前 profile 完全匹配。`oracle`、`irm` 不得为零；`0 < lltv < 1e18`，当前为 `625000000000000000`。loan/collateral 必须不同，二者均不得等于 WETH。
- 使用 ABI 标准编码而非 packed 编码计算 market hash，必须等于 `0xd4a903dc6d949519060c7707f9604fdc9772c046e05c2e3a8fce0bd7196e4109`。不能只按 `cbXRP/USDC` 符号推断 market。
- 路径必须为严格偶数字节 hex，长度至少 43 bytes 且 `(length-20)%23==0`；抵押路径起止为 cbXRP→USDC，利润路径为 USDC→WETH。检查每个 fee 是完整 uint24、非零；限制为已审查 hops/路径。构造函数只检查结构和端点，**不会检查池是否存在、流动性或滑点**。两条路径 hash 都是不可变白名单，部署后无法修改。
- Router 必须是 profile 的 **SwapRouter02**，不能 legacy SwapRouter；本合约 exactInput tuple 没有 deadline 参数。将来 execute 的 deadlineBlock 为区块号，不是 timestamp。
- 地址有代码等部署条件需要签名前在正确链上做只读检查。构造要求 WETH/Atlas/Morpho/router/loan/collateral 有代码；oracle/IRM 在构造中只检查非零，因此交接流程不能省略它们的代码及 market/oracle/feed 映射核验。离线编码只能标记这些检查尚未完成，不能冒称已验证。

历史 fork 已执行成功的 cbXRP→USDC fee10000 和 USDC→WETH fee500 路径，hash 分别为：

```text
COLLATERAL_PATH_HASH = 0xf12039b60108cbce1c62caf6dd6e00ee19eeda0b8d8d3b88beb391f49f4ca6d3
PROFIT_PATH_HASH     = 0x9038365004cf431a1e77cd9c36a62fb2d056fa3d0c19b94a047c082cc3b21d4d
```

这些是历史成功路径，不是当前流动性/盈利承诺；来源见 [FORK_REPLAY.md](FORK_REPLAY.md)。

## 编译产物与 unsigned transaction

- 从已审查源码执行离线构建和测试；验证 vendor manifest。锁定 solc `0.8.28+commit.7893614a`、EVM `cancun`、`viaIR=true`、optimizer enabled / runs 200、正确 compilationTarget/remappings。
- 编译 ABI 必须与 `MorphoAtlasSolver.abi.json` 一致，constructor tuple 字段顺序须严格核对；检查 metadata 中所有 source keccak 与磁盘源文件一致。本次核对 8 个 source 均匹配。metadata 一致不能替代可重现编译与字节码审查。
- creation **bytecode** 必须为非空合法 hex、没有未链接 library placeholders / linkReferences；禁止使用 deployedBytecode。当前 creation 为 8,418 bytes，未带构造参数的 keccak 为 `0x6aa13650e8cb576dccc4e7bf43b2a298023d1977929382f182f34c3d37857afc`。源码/编译设置变化后应重新审核，不继续沿用旧 hash。
- unsigned 交易使用 `chainId=8453`、`value=0`、`to` **省略或 null**（不是零地址），`data=creationBytecode || abi.encode(constructorArgs)`。constructor 非 payable。nonce、gas、费用及付款账户需由签名前流程从实时链状态独立确认，不能把猜测值当作已批准费用。
- 输出应同时包含人可读参数、market/path hash、artifact/source/code/calldata hash、`unsigned=true`、`broadcast=false`、待完成检查清单。不要输出私钥/签名，不要预填验收通过，不要因生成文件而改变 `SVR_MODE`、验收文件或 kill switch。
- 带 immutable 的实际 runtime code hash 与未替换的 artifact deployedBytecode hash 不同；部署后须读取真实 runtime，并复核 owner()/atlas()/其余 immutable getters。仅用 creation calldata 或一个预测地址不能宣称已部署。

生产使用前的许可核对、实际费用参数/库存/净利验收及人工授权仍未被本文件替代；原官方 Simulator 的执行通过不能解除这些门槛。
