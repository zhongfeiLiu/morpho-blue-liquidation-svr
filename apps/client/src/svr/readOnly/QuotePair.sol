// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IQuotePairQuoter {
    function quoteExactInput(bytes memory path, uint256 amountIn)
        external returns (uint256, uint160[] memory, uint32[] memory, uint256);
}

/// @notice Used only as creation bytecode inside eth_call. Never deployed or funded.
/// @dev Both original Quoter calls execute against one pinned block. The Quoter's
///      simulated swaps revert internally, so the second quote sees unchanged pool state.
contract QuotePair {
    error InvalidQuoteInput();

    function quotePair(
        address quoter,
        bytes memory collateralToLoan,
        bytes memory loanToNative,
        uint256 seizedAssets,
        uint256 maxRepaidAssets,
        uint256 slippageBps
    ) external returns (uint256 loanOut, uint256 nativeOut) {
        if (quoter == address(0) || seizedAssets == 0 || maxRepaidAssets == 0 || slippageBps > 10_000)
            revert InvalidQuoteInput();
        (loanOut,,,) = IQuotePairQuoter(quoter).quoteExactInput(collateralToLoan, seizedAssets);
        // Exact floor(x * factor / 10000), without overflow even at uint256.max.
        uint256 factor = 10_000 - slippageBps;
        uint256 minLoanOut = (loanOut / 10_000) * factor + ((loanOut % 10_000) * factor) / 10_000;
        // Match the original client: do not quote the second leg without debt coverage.
        if (minLoanOut <= maxRepaidAssets) return (loanOut, 0);
        (nativeOut,,,) = IQuotePairQuoter(quoter).quoteExactInput(loanToNative, minLoanOut - maxRepaidAssets);
    }
}
