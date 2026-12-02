// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.28;

import {MorphoAtlasSolver, MarketParams, ISwapRouter02} from "../src/MorphoAtlasSolver.sol";
import {SolverBase} from "atlas/solver/SolverBase.sol";

interface Vm {
    function prank(address) external;
    function expectRevert(bytes4) external;
    function expectRevert() external;
    function deal(address, uint256) external;
    function roll(uint256) external;
}

contract TokenMock {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) internal {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

contract WethMock is TokenMock {
    uint256 public extraBurn;
    uint256 public underpay;

    function setMalice(uint256 burn, uint256 shortfall) external {
        extraBurn = burn;
        underpay = shortfall;
    }

    function withdraw(uint256 amount) external {
        balanceOf[msg.sender] -= amount + extraBurn;
        (bool ok,) = msg.sender.call{value: amount - underpay}("");
        require(ok);
    }
}

contract AtlasMock {
    uint256 public reconciled;
    address public reenterTarget;
    bytes public reenterData;
    bool public reenterSucceeded;

    function shortfall() external pure returns (uint256, uint256) {
        return (42, 0);
    }

    function reconcile(uint256 gasSpend) external payable returns (uint256) {
        require(gasSpend == 42 && msg.value == 0);
        if (reenterTarget != address(0)) (reenterSucceeded,) = reenterTarget.call(reenterData);
        ++reconciled;
        return 0;
    }

    function setReentry(address target, bytes calldata data) external {
        reenterTarget = target;
        reenterData = data;
    }

    function invoke(
        MorphoAtlasSolver solver,
        address signer,
        address env,
        address bidToken,
        uint256 bid,
        bytes calldata data
    ) external payable {
        solver.atlasSolverCall{value: msg.value}(signer, env, bidToken, bid, data, "");
    }
}

contract MorphoMock {
    uint256 public repay = 80 ether;
    uint256 public collateralShortfall;
    uint8 public mode;

    function setRepay(uint256 value) external {
        repay = value;
    }

    function setMode(uint8 value) external {
        mode = value;
    }

    function setShortfall(uint256 value) external {
        collateralShortfall = value;
    }

    function liquidate(MarketParams calldata m, address, uint256 seized, uint256 shares, bytes calldata data)
        external
        returns (uint256, uint256)
    {
        require(shares == 0);
        TokenMock(m.collateralToken).transfer(msg.sender, seized - collateralShortfall);
        if (mode != 1) {
            bytes memory callbackData = mode == 2 ? abi.encode("wrong") : data;
            MorphoAtlasSolver(payable(msg.sender)).onMorphoLiquidate(repay, callbackData);
            if (mode == 3) MorphoAtlasSolver(payable(msg.sender)).onMorphoLiquidate(repay, data);
        }
        TokenMock(m.loanToken).transferFrom(msg.sender, address(this), repay);
        return (mode == 4 ? seized + 1 : seized, repay);
    }
}

contract RouterMock is ISwapRouter02 {
    address public immutable collateral;
    uint256 public collateralNumerator = 100;
    uint256 public nativeNumerator = 1;
    bool public ignoreMinimum;
    bool public lieReturn;
    address public reenterTarget;
    bytes public reenterData;
    bool public reenterSucceeded;

    constructor(address c) {
        collateral = c;
    }

    function setRates(uint256 c, uint256 n) external {
        collateralNumerator = c;
        nativeNumerator = n;
    }

    function setIgnoreMinimum(bool x) external {
        ignoreMinimum = x;
    }

    function setLieReturn(bool x) external {
        lieReturn = x;
    }

    function setReentry(address target, bytes calldata data) external {
        reenterTarget = target;
        reenterData = data;
    }

    function exactInput(ExactInputParams calldata p) external payable returns (uint256 amountOut) {
        address first = address(bytes20(p.path[:20]));
        address last = address(bytes20(p.path[p.path.length - 20:]));
        TokenMock(first).transferFrom(msg.sender, address(this), p.amountIn);
        amountOut = p.amountIn * (first == collateral ? collateralNumerator : nativeNumerator) / 100;
        if (!ignoreMinimum) require(amountOut >= p.amountOutMinimum, "slippage");
        TokenMock(last).transfer(p.recipient, amountOut);
        if (reenterTarget != address(0)) (reenterSucceeded,) = reenterTarget.call(reenterData);
        return lieReturn ? type(uint128).max : amountOut;
    }
}

contract MorphoAtlasSolverTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    TokenMock private collateral;
    TokenMock private loan;
    WethMock private weth;
    AtlasMock private atlas;
    MorphoMock private morpho;
    RouterMock private router;
    MorphoAtlasSolver private solver;
    MarketParams private market;
    bytes private collateralPath;
    bytes private profitPath;
    address private constant ENV = address(0x7777);
    uint256 private constant BID = 0.1 ether;

    function setUp() public {
        collateral = new TokenMock();
        loan = new TokenMock();
        weth = new WethMock();
        atlas = new AtlasMock();
        morpho = new MorphoMock();
        router = new RouterMock(address(collateral));
        market = MarketParams(address(loan), address(collateral), address(0x11), address(0x22), 0.86 ether);
        collateralPath = abi.encodePacked(address(collateral), uint24(3000), address(weth), uint24(500), address(loan));
        profitPath = abi.encodePacked(address(loan), uint24(500), address(weth));
        solver = new MorphoAtlasSolver(
            address(weth),
            address(atlas),
            address(this),
            address(morpho),
            address(router),
            market,
            collateralPath,
            profitPath,
            MorphoAtlasSolver.Limits(200 ether, 100 ether, 1 ether, 0.02 ether)
        );
        collateral.mint(address(morpho), 1000 ether);
        loan.mint(address(router), 1000 ether);
        weth.mint(address(router), 1000 ether);
        vm.deal(address(weth), 1000 ether);
        // Deliberately prefund EVERY inventory: an unprofitable opportunity may never spend these.
        loan.mint(address(solver), 50 ether);
        collateral.mint(address(solver), 50 ether);
        weth.mint(address(solver), 50 ether);
        vm.deal(address(solver), 50 ether);
    }

    function _plan() private view returns (MorphoAtlasSolver.Plan memory) {
        return MorphoAtlasSolver.Plan(
            market,
            address(0x1234),
            100 ether,
            90 ether,
            collateralPath,
            profitPath,
            95 ether,
            0.15 ether,
            block.number + 3
        );
    }

    function _invoke(MorphoAtlasSolver.Plan memory p, uint256 bid) private {
        atlas.invoke(solver, address(this), ENV, address(0), bid, abi.encodeCall(solver.execute, (p)));
    }

    function _eq(uint256 x, uint256 y) private pure {
        require(x == y, "not equal");
    }

    function _inventoryUnchanged() private view {
        _eq(loan.balanceOf(address(solver)), 50 ether);
        _eq(collateral.balanceOf(address(solver)), 50 ether);
        _eq(weth.balanceOf(address(solver)), 50 ether);
    }

    function testFullAtlasLifecyclePaysBidRetainsProfitAndReconciles() public {
        _invoke(_plan(), BID);
        _eq(ENV.balance, BID);
        _eq(address(solver).balance, 50.1 ether);
        _eq(atlas.reconciled(), 1);
        _eq(loan.balanceOf(address(morpho)), 80 ether);
        _inventoryUnchanged();
        _eq(loan.allowance(address(solver), address(morpho)), 0);
        _eq(loan.allowance(address(solver), address(router)), 0);
        _eq(collateral.allowance(address(solver), address(router)), 0);
    }

    function testSelfCallForecastReturnsPreBidProfit() public {
        MorphoAtlasSolver.Plan memory p = _plan();
        vm.prank(address(solver));
        _eq(solver.execute(p), 0.2 ether);
        _eq(address(solver).balance, 50.2 ether);
        _eq(ENV.balance, 0);
        _eq(atlas.reconciled(), 0);
        _inventoryUnchanged();
    }

    function testNoPrefundingNeededForLiquidationOrBid() public {
        solver.withdraw(address(loan), address(this), 50 ether);
        solver.withdraw(address(collateral), address(this), 50 ether);
        solver.withdraw(address(weth), address(this), 50 ether);
        solver.withdraw(address(0), address(this), 50 ether);
        _invoke(_plan(), BID);
        _eq(address(solver).balance, 0.1 ether);
        _eq(ENV.balance, BID);
    }

    function testWrongAtlasCallerRejected() public {
        vm.expectRevert(SolverBase.InvalidEntry.selector);
        solver.atlasSolverCall(address(this), ENV, address(0), BID, abi.encodeCall(solver.execute, (_plan())), "");
    }

    function testWrongSignerRejected() public {
        vm.expectRevert(SolverBase.InvalidCaller.selector);
        atlas.invoke(solver, address(0xBAD), ENV, address(0), BID, abi.encodeCall(solver.execute, (_plan())));
    }

    function testDirectExecuteRejected() public {
        vm.expectRevert(MorphoAtlasSolver.Unauthorized.selector);
        solver.execute(_plan());
    }

    function testCallbackOutsideActiveLiquidationRejected() public {
        vm.prank(address(morpho));
        vm.expectRevert(MorphoAtlasSolver.InvalidCallback.selector);
        solver.onMorphoLiquidate(80 ether, "");
    }

    function testArbitraryAtlasCalldataRejected() public {
        vm.expectRevert(MorphoAtlasSolver.InvalidPlan.selector);
        atlas.invoke(
            solver,
            address(this),
            ENV,
            address(0),
            BID,
            abi.encodeCall(solver.withdraw, (address(0), address(this), 1 ether))
        );
    }

    function testErc20BidRejected() public {
        vm.expectRevert(MorphoAtlasSolver.UnsupportedBid.selector);
        atlas.invoke(solver, address(this), ENV, address(loan), BID, abi.encodeCall(solver.execute, (_plan())));
    }

    function testBorrowedAtlasValueRejected() public {
        vm.deal(address(this), 1 ether);
        vm.expectRevert(MorphoAtlasSolver.UnsupportedBid.selector);
        atlas.invoke{value: 1}(solver, address(this), ENV, address(0), BID, abi.encodeCall(solver.execute, (_plan())));
    }

    function testOverCapBidRejected() public {
        vm.expectRevert(MorphoAtlasSolver.UnsupportedBid.selector);
        _invoke(_plan(), 1 ether + 1);
    }

    function testBidCannotSpendExistingEthOrWeth() public {
        vm.expectRevert(MorphoAtlasSolver.InsufficientProfit.selector);
        _invoke(_plan(), 0.19 ether);
        _inventoryUnchanged();
        _eq(address(solver).balance, 50 ether);
        _eq(ENV.balance, 0);
    }

    function testUnprofitableLiquidationCannotSpendExistingLoanTokens() public {
        router.setRates(75, 1);
        router.setIgnoreMinimum(true);
        vm.expectRevert(MorphoAtlasSolver.InventoryConsumed.selector);
        _invoke(_plan(), BID);
        _inventoryUnchanged();
        _eq(address(solver).balance, 50 ether);
    }

    function testMissingCollateralCannotSpendExistingCollateral() public {
        morpho.setShortfall(1);
        vm.expectRevert(MorphoAtlasSolver.InventoryConsumed.selector);
        _invoke(_plan(), BID);
        _inventoryUnchanged();
    }

    function testSwapReturnValueIsNotTrusted() public {
        router.setRates(100, 0);
        router.setIgnoreMinimum(true);
        router.setLieReturn(true);
        vm.expectRevert(MorphoAtlasSolver.InsufficientProfit.selector);
        _invoke(_plan(), BID);
        _inventoryUnchanged();
        _eq(address(solver).balance, 50 ether);
    }

    function testRepaidAssetsOverSignedMaximumRejected() public {
        morpho.setRepay(91 ether);
        vm.expectRevert(MorphoAtlasSolver.InvalidCallback.selector);
        _invoke(_plan(), BID);
    }

    function testCollateralPathNotWhitelistedRejected() public {
        MorphoAtlasSolver.Plan memory p = _plan();
        p.collateralToLoanPath = abi.encodePacked(address(collateral), uint24(100), address(loan));
        vm.expectRevert(MorphoAtlasSolver.InvalidPlan.selector);
        _invoke(p, BID);
    }

    function testProfitPathNotWhitelistedRejected() public {
        MorphoAtlasSolver.Plan memory p = _plan();
        p.loanToWethPath = abi.encodePacked(address(loan), uint24(100), address(weth));
        vm.expectRevert(MorphoAtlasSolver.InvalidPlan.selector);
        _invoke(p, BID);
    }

    function testMarketNotWhitelistedRejected() public {
        MorphoAtlasSolver.Plan memory p = _plan();
        p.marketParams.oracle = address(0x999);
        vm.expectRevert(MorphoAtlasSolver.InvalidPlan.selector);
        _invoke(p, BID);
    }

    function testRepayCapRejected() public {
        MorphoAtlasSolver.Plan memory p = _plan();
        p.maxRepaidAssets = 101 ether;
        vm.expectRevert(MorphoAtlasSolver.InvalidPlan.selector);
        _invoke(p, BID);
    }

    function testSeizedCapRejected() public {
        MorphoAtlasSolver.Plan memory p = _plan();
        p.seizedAssets = 201 ether;
        vm.expectRevert(MorphoAtlasSolver.InvalidPlan.selector);
        _invoke(p, BID);
    }

    function testExpiredPlanRejected() public {
        MorphoAtlasSolver.Plan memory p = _plan();
        vm.roll(p.deadlineBlock + 1);
        vm.expectRevert(MorphoAtlasSolver.Expired.selector);
        _invoke(p, BID);
    }

    function testDeadlineBoundaryAccepted() public {
        MorphoAtlasSolver.Plan memory p = _plan();
        vm.roll(p.deadlineBlock);
        _invoke(p, BID);
    }

    function testWrongCallbackDataRejected() public {
        morpho.setMode(2);
        vm.expectRevert(MorphoAtlasSolver.InvalidCallback.selector);
        _invoke(_plan(), BID);
    }

    function testRepeatedMorphoCallbackRejected() public {
        morpho.setMode(3);
        vm.expectRevert(MorphoAtlasSolver.InvalidCallback.selector);
        _invoke(_plan(), BID);
    }

    function testMorphoReturnMismatchRejected() public {
        morpho.setMode(4);
        vm.expectRevert(MorphoAtlasSolver.InvalidCallback.selector);
        _invoke(_plan(), BID);
    }

    function testRouterCannotReenterCallback() public {
        router.setReentry(address(solver), abi.encodeCall(solver.onMorphoLiquidate, (1, bytes(""))));
        _invoke(_plan(), BID);
        require(!router.reenterSucceeded());
    }

    function testAtlasCannotReenterDuringReconcile() public {
        atlas.setReentry(
            address(solver),
            abi.encodeCall(
                solver.atlasSolverCall,
                (address(this), ENV, address(0), BID, abi.encodeCall(solver.execute, (_plan())), bytes(""))
            )
        );
        _invoke(_plan(), BID);
        require(!atlas.reenterSucceeded());
        _eq(atlas.reconciled(), 1);
    }

    function testNonOwnerCannotWithdraw() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(MorphoAtlasSolver.Unauthorized.selector);
        solver.withdraw(address(loan), address(0xBAD), 1);
    }

    function testOwnerCanWithdrawAfterSuccess() public {
        _invoke(_plan(), BID);
        uint256 before = address(this).balance;
        solver.withdraw(address(0), address(this), 0.1 ether);
        _eq(address(this).balance, before + 0.1 ether);
        _eq(address(solver).balance, 50 ether);
    }

    function testWethCannotBurnExistingInventory() public {
        weth.setMalice(1, 0);
        vm.expectRevert(MorphoAtlasSolver.InsufficientProfit.selector);
        _invoke(_plan(), BID);
        _inventoryUnchanged();
        _eq(address(solver).balance, 50 ether);
    }

    function testWethUnderpayRejectedDespiteExistingEth() public {
        weth.setMalice(0, 0.1 ether);
        vm.expectRevert(MorphoAtlasSolver.InsufficientProfit.selector);
        _invoke(_plan(), BID);
        _inventoryUnchanged();
        _eq(address(solver).balance, 50 ether);
    }

    function testMissingMorphoCallbackRollsBack() public {
        morpho.setMode(1);
        vm.expectRevert();
        _invoke(_plan(), BID);
        _inventoryUnchanged();
        _eq(address(solver).balance, 50 ether);
    }

    function testZeroProfitFloorRejected() public {
        MorphoAtlasSolver.Plan memory p = _plan();
        p.minNativeOut = 0;
        vm.expectRevert(MorphoAtlasSolver.InvalidPlan.selector);
        _invoke(p, BID);
    }

    function testZeroBidRejected() public {
        vm.expectRevert(MorphoAtlasSolver.UnsupportedBid.selector);
        _invoke(_plan(), 0);
    }

    function testConfigurationReadableForPreflight() public view {
        require(solver.owner() == address(this) && solver.atlas() == address(atlas));
        require(solver.MARKET_ID() == keccak256(abi.encode(market)));
        require(solver.COLLATERAL_PATH_HASH() == keccak256(collateralPath));
        require(solver.PROFIT_PATH_HASH() == keccak256(profitPath));
    }

    function testInvalidConstructorRouteRejected() public {
        vm.expectRevert(MorphoAtlasSolver.InvalidConfiguration.selector);
        new MorphoAtlasSolver(
            address(weth),
            address(atlas),
            address(this),
            address(morpho),
            address(router),
            market,
            profitPath,
            profitPath,
            MorphoAtlasSolver.Limits(200 ether, 100 ether, 1 ether, 0.02 ether)
        );
    }

    function testFuzzBidLeavesExistingInventoryUntouched(uint96 seed) public {
        uint256 bid = 1 + uint256(seed) % 0.18 ether;
        _invoke(_plan(), bid);
        _inventoryUnchanged();
        _eq(address(solver).balance, 50.2 ether - bid);
        _eq(ENV.balance, bid);
    }
    receive() external payable {}
}
