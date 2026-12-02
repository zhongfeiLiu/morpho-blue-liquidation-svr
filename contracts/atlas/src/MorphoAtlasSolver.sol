// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {SolverBase, IWETH9} from "atlas/solver/SolverBase.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";

struct MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
}

interface IERC20Balance {
    function balanceOf(address account) external view returns (uint256);
}

interface IMorphoLiquidate {
    function liquidate(
        MarketParams calldata marketParams,
        address borrower,
        uint256 seizedAssets,
        uint256 repaidShares,
        bytes calldata data
    ) external returns (uint256, uint256);
}

/// @dev Uniswap SwapRouter02 ABI, NOT the legacy router's deadline-bearing tuple.
interface ISwapRouter02 {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }
    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

/// @notice Dedicated, native-bid-only Morpho solver. Single immutable market + two immutable routes.
/// @dev All deployment inputs are supplied by the operator; no chain-specific addresses are embedded.
/// Unsupported: rebasing/fee-on-transfer tokens, loan or collateral == WETH, ERC20 Atlas bids,
/// Atlas value borrowing, arbitrary calls, mutable router/market/path allowlists.
contract MorphoAtlasSolver is SolverBase {
    using SafeTransferLib for address;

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

    struct Limits {
        uint256 maxSeizedAssets;
        uint256 maxRepaidAssets;
        uint256 maxBidWei;
        uint256 minProfitWei;
    }

    address public immutable MORPHO;
    address public immutable ROUTER;
    address public immutable LOAN_TOKEN;
    address public immutable COLLATERAL_TOKEN;
    bytes32 public immutable MARKET_ID;
    bytes32 public immutable COLLATERAL_PATH_HASH;
    bytes32 public immutable PROFIT_PATH_HASH;
    uint256 public immutable MAX_SEIZED_ASSETS;
    uint256 public immutable MAX_REPAID_ASSETS;
    uint256 public immutable MAX_BID_WEI;
    uint256 public immutable MIN_PROFIT_WEI;

    enum Phase {
        Idle,
        AwaitingCallback,
        InCallback,
        CallbackDone
    }
    Phase private _phase;
    bool private _atlasBusy;
    uint256 private _activeBid;
    uint256 private _loanBefore;
    uint256 private _collateralBefore;
    uint256 private _repaid;
    bytes32 private _callbackHash;

    error Unauthorized();
    error Reentrancy();
    error InvalidConfiguration();
    error InvalidPlan();
    error Expired();
    error InvalidCallback();
    error InventoryConsumed();
    error InsufficientProfit();
    error UnsupportedBid();

    event LiquidationExecuted(
        bytes32 indexed marketId,
        address indexed borrower,
        uint256 seizedAssets,
        uint256 repaidAssets,
        uint256 nativeProfitBeforeBid
    );

    constructor(
        address weth,
        address atlasAddress,
        address ownerAddress,
        address morpho,
        address router,
        MarketParams memory marketParams,
        bytes memory collateralToLoanPath,
        bytes memory loanToWethPath,
        Limits memory limits
    ) SolverBase(weth, atlasAddress, ownerAddress) {
        if (
            weth.code.length == 0 || atlasAddress.code.length == 0 || ownerAddress == address(0)
                || morpho.code.length == 0 || router.code.length == 0 || marketParams.loanToken.code.length == 0
                || marketParams.collateralToken.code.length == 0 || marketParams.oracle == address(0)
                || marketParams.irm == address(0) || marketParams.lltv == 0 || marketParams.lltv >= 1e18
                || marketParams.loanToken == marketParams.collateralToken || marketParams.loanToken == weth
                || marketParams.collateralToken == weth || limits.maxSeizedAssets == 0 || limits.maxRepaidAssets == 0
                || limits.maxBidWei == 0 || limits.minProfitWei == 0
        ) revert InvalidConfiguration();
        _validatePath(collateralToLoanPath, marketParams.collateralToken, marketParams.loanToken);
        _validatePath(loanToWethPath, marketParams.loanToken, weth);
        MORPHO = morpho;
        ROUTER = router;
        LOAN_TOKEN = marketParams.loanToken;
        COLLATERAL_TOKEN = marketParams.collateralToken;
        MARKET_ID = keccak256(abi.encode(marketParams));
        COLLATERAL_PATH_HASH = keccak256(collateralToLoanPath);
        PROFIT_PATH_HASH = keccak256(loanToWethPath);
        MAX_SEIZED_ASSETS = limits.maxSeizedAssets;
        MAX_REPAID_ASSETS = limits.maxRepaidAssets;
        MAX_BID_WEI = limits.maxBidWei;
        MIN_PROFIT_WEI = limits.minProfitWei;
    }

    /// @dev Original Atlas modifiers preserve protocol reconciliation and authentication semantics.
    /// The outer guard checks inventory AFTER both bid payment and reconciliation have finished.
    function atlasSolverCall(
        address solverOpFrom,
        address executionEnvironment,
        address bidToken,
        uint256 bidAmount,
        bytes calldata solverOpData,
        bytes calldata
    )
        external
        payable
        override
        protectInventory(bidToken, bidAmount)
        safetyFirst(executionEnvironment, solverOpFrom)
        payBids(executionEnvironment, bidToken, bidAmount)
    {
        if (solverOpData.length < 4 || bytes4(solverOpData[:4]) != this.execute.selector) revert InvalidPlan();
        (bool success, bytes memory result) = address(this).call(solverOpData);
        if (!success) {
            // Preserve the actual liquidation/slippage failure for local simulations.
            assembly ("memory-safe") { revert(add(result, 32), mload(result)) }
        }
    }

    modifier protectInventory(address bidToken, uint256 bidAmount) {
        if (_atlasBusy || _phase != Phase.Idle) revert Reentrancy();
        if (bidToken != address(0) || msg.value != 0 || bidAmount == 0 || bidAmount > MAX_BID_WEI) {
            revert UnsupportedBid();
        }
        uint256 nativeBefore = address(this).balance;
        uint256 wethBefore = _balance(WETH_ADDRESS);
        _atlasBusy = true;
        _activeBid = bidAmount;
        _;
        if (address(this).balance < nativeBefore + MIN_PROFIT_WEI || _balance(WETH_ADDRESS) < wethBefore) {
            revert InventoryConsumed();
        }
        _activeBid = 0;
        _atlasBusy = false;
    }

    /// @notice May be eth_call simulated with from=this, but only Atlas can trigger it on-chain.
    /// @param plan minNativeOut is the native profit BEFORE Atlas bid and bonded gas deductions.
    /// The off-chain bidder must include bid + worst-case gas + net-profit reserve in this floor.
    function execute(Plan calldata plan) external returns (uint256 nativeProfitBeforeBid) {
        if (msg.sender != address(this)) revert Unauthorized();
        if (_phase != Phase.Idle) revert Reentrancy();
        if (block.number > plan.deadlineBlock) revert Expired();
        if (
            keccak256(abi.encode(plan.marketParams)) != MARKET_ID || plan.borrower == address(0)
                || plan.seizedAssets == 0 || plan.seizedAssets > MAX_SEIZED_ASSETS || plan.maxRepaidAssets == 0
                || plan.maxRepaidAssets > MAX_REPAID_ASSETS || plan.minLoanOut == 0 || plan.minNativeOut == 0
                || keccak256(plan.collateralToLoanPath) != COLLATERAL_PATH_HASH
                || keccak256(plan.loanToWethPath) != PROFIT_PATH_HASH
        ) revert InvalidPlan();

        _loanBefore = _balance(LOAN_TOKEN);
        _collateralBefore = _balance(COLLATERAL_TOKEN);
        uint256 wethBefore = _balance(WETH_ADDRESS);
        uint256 nativeBefore = address(this).balance;
        bytes memory callbackData = abi.encode(plan);
        _callbackHash = keccak256(callbackData);
        _phase = Phase.AwaitingCallback;
        (uint256 seized, uint256 repaid) =
            IMorphoLiquidate(MORPHO).liquidate(plan.marketParams, plan.borrower, plan.seizedAssets, 0, callbackData);
        if (_phase != Phase.CallbackDone || seized != plan.seizedAssets || repaid != _repaid) {
            revert InvalidCallback();
        }
        LOAN_TOKEN.safeApprove(MORPHO, 0);
        if (_balance(COLLATERAL_TOKEN) < _collateralBefore || _balance(LOAN_TOKEN) < _loanBefore) {
            revert InventoryConsumed();
        }

        uint256 loanProfit = _balance(LOAN_TOKEN) - _loanBefore;
        if (loanProfit == 0) revert InsufficientProfit();
        // Only newly earned loan tokens may be spent for the ETH bid/profit conversion.
        _swap(LOAN_TOKEN, plan.loanToWethPath, loanProfit, plan.minNativeOut);
        if (_balance(LOAN_TOKEN) < _loanBefore || _balance(WETH_ADDRESS) < wethBefore) {
            revert InventoryConsumed();
        }
        uint256 wethProfit = _balance(WETH_ADDRESS) - wethBefore;
        if (wethProfit < plan.minNativeOut || wethProfit < _activeBid + MIN_PROFIT_WEI) {
            revert InsufficientProfit();
        }
        IWETH9(WETH_ADDRESS).withdraw(wethProfit);
        nativeProfitBeforeBid = address(this).balance - nativeBefore;
        if (
            nativeProfitBeforeBid < plan.minNativeOut || nativeProfitBeforeBid < _activeBid + MIN_PROFIT_WEI
                || _balance(WETH_ADDRESS) < wethBefore
        ) revert InsufficientProfit();
        emit LiquidationExecuted(MARKET_ID, plan.borrower, seized, repaid, nativeProfitBeforeBid);
        _phase = Phase.Idle;
        _callbackHash = bytes32(0);
        _repaid = 0;
    }

    /// @dev Morpho sends collateral before this callback, then pulls exactly repaidAssets afterwards.
    function onMorphoLiquidate(uint256 repaidAssets, bytes calldata data) external {
        if (msg.sender != MORPHO || _phase != Phase.AwaitingCallback || keccak256(data) != _callbackHash) {
            revert InvalidCallback();
        }
        _phase = Phase.InCallback;
        Plan memory plan = abi.decode(data, (Plan));
        if (repaidAssets == 0 || repaidAssets > plan.maxRepaidAssets) revert InvalidCallback();
        if (_balance(COLLATERAL_TOKEN) < _collateralBefore + plan.seizedAssets) revert InventoryConsumed();
        _swap(COLLATERAL_TOKEN, plan.collateralToLoanPath, plan.seizedAssets, plan.minLoanOut);
        if (
            _balance(COLLATERAL_TOKEN) < _collateralBefore || _balance(LOAN_TOKEN) < _loanBefore + repaidAssets
                || _balance(LOAN_TOKEN) < _loanBefore + plan.minLoanOut
        ) revert InventoryConsumed();
        LOAN_TOKEN.safeApproveWithRetry(MORPHO, repaidAssets);
        _repaid = repaidAssets;
        _phase = Phase.CallbackDone;
    }

    function owner() external view returns (address) {
        return _owner;
    }

    function atlas() external view returns (address) {
        return _atlas;
    }

    function withdraw(address token, address recipient, uint256 amount) external {
        if (msg.sender != _owner || recipient == address(0)) revert Unauthorized();
        if (_atlasBusy || _phase != Phase.Idle) revert Reentrancy();
        if (token == address(0)) SafeTransferLib.safeTransferETH(recipient, amount);
        else token.safeTransfer(recipient, amount);
    }

    function _swap(address tokenIn, bytes memory path, uint256 amount, uint256 minimum) private {
        tokenIn.safeApproveWithRetry(ROUTER, amount);
        ISwapRouter02(ROUTER).exactInput(ISwapRouter02.ExactInputParams(path, address(this), amount, minimum));
        tokenIn.safeApprove(ROUTER, 0);
    }

    function _balance(address token) private view returns (uint256) {
        return IERC20Balance(token).balanceOf(address(this));
    }

    function _validatePath(bytes memory path, address tokenIn, address tokenOut) private pure {
        if (path.length < 43 || (path.length - 20) % 23 != 0) revert InvalidConfiguration();
        address first;
        address last;
        assembly ("memory-safe") {
            first := shr(96, mload(add(path, 32)))
            last := shr(96, mload(add(add(path, 32), sub(mload(path), 20))))
        }
        if (first != tokenIn || last != tokenOut) revert InvalidConfiguration();
    }

    receive() external payable {
        if (msg.sender != WETH_ADDRESS) revert Unauthorized();
    }
}
