// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ITokenReserveV2} from "../interfaces/ITokenReserveV2.sol";
import {LibDaStorage} from "./LibDaStorage.sol";
import {LibDaSettlement} from "./LibDaSettlement.sol";

/// @title LibDaBatch
/// @notice Batches, the auto sale and loans. A batch holds the DA bought from one limit; the stages sell a share of its
/// rest on the stage days, the last one all of it. A manual sale takes the oldest batch first.
/// @dev External library over TokenReserveV2 storage: no calls out, no block time; the caller passes the fees (per
/// mille) and mints, burns, moves and pays what `run`, `sell`, `loan` and `repay` return.
library LibDaBatch {
    uint256 private constant STAGES = 4;
    uint256 private constant MIN_COLLATERAL = 100 * LibDaStorage.E18; // USDT at the current price
    uint256 private constant DOCUMENT_CLAIM_DAYS = 120; // days from the window end to stage 1 in the mainnet profile

    /// What the caller applies after `run`: mints the claimed DA, burns the sold DA from the user and the burned
    /// collateral from the TokenReserve address, pays the sale through the income limit, sends `toNode` to the node.
    struct Outcome {
        uint256 mint; // DA claimed by the stages before the deadline and by the claim at the end
        uint256 burn; // DA sold by the stages
        uint256 value; // their value at the rates of the stages
        uint256 payout; // the value less the auto sale fee
        uint256 toNode; // USDT: the payout of the unclaimed DA burned after the deadline
        uint256 pledged; // collateral DA burned by the stages, on the TokenReserve address
    }

    // ------------------------------------------------------------------ internal, inlined into the contract

    /// @dev Opens the batch of a new limit with the auto sale percents and the claim deadline in force now.
    function open(
        LibDaStorage.TokenReserveV2Storage storage d,
        uint64 id,
        LibDaStorage.User storage u,
        uint16[3] memory percents,
        uint256 claimDeadline
    ) internal {
        uint256 i = u.batchCount;
        uint256 window = LibDaStorage.window();
        uint256 gap = LibDaStorage.stageDay(0) - window;
        // `claimDeadline` is seconds after the window end in the mainnet profile; other profiles scale it by their gap
        uint256 deadline = uint256(u.day0) + window + (claimDeadline * gap) / (DOCUMENT_CLAIM_DAYS * 1 days);
        LibDaStorage.Batch storage b = d.batches[id][i];
        b.day0 = u.day0;
        b.deadline = uint32(deadline);
        b.percent1 = percents[0];
        b.percent2 = percents[1];
        b.percent3 = percents[2];
        u.batchCount = uint16(i + 1);
        emit ITokenReserveV2.BatchOpened(id, i, u.day0, deadline);
    }

    /// @dev True from the day of the cycle batch's last stage (batch day 0 = cycle day 0): no purchases, no promo.
    function closed(LibDaStorage.User storage u, uint256 today) internal view returns (bool) {
        return u.day0 != LibDaStorage.NONE && today >= uint256(u.day0) + LibDaStorage.stageDay(STAGES - 1);
    }

    /// @dev DA bought in the user's transaction go to the current batch.
    function add(LibDaStorage.TokenReserveV2Storage storage d, uint64 id, LibDaStorage.User storage u, uint256 amount) internal {
        d.batches[id][u.batchCount - 1].free += uint128(amount);
    }

    // ------------------------------------------------------------------ external

    /// @notice Runs the due stages of every batch, oldest first, after settling slot purchases; then claims if `claim`.
    /// @dev `fee` is the current auto sale fee for every share a stage sells, burned unclaimed DA included.
    function run(LibDaStorage.TokenReserveV2Storage storage d, uint64 id, uint256 timestamp, bool claim, uint256 fee) external returns (Outcome memory o) {
        LibDaStorage.User storage u = d.users[id];
        LibDaSettlement.settle(d, id, u);
        uint256 n = u.batchCount;
        uint256 today = timestamp / LibDaStorage.day();
        for (uint256 i = u.live; i < n; i++) _due(d, id, u, i, today, fee, o);
        _skipSoldOut(d, id, u, n);
        if (claim && u.unclaimed > 0) o.mint += _claim(d, id, u);
    }

    /// @notice Takes `amount` free DA from the batches, oldest first, and sells them at the current price less `fee`.
    function sell(LibDaStorage.TokenReserveV2Storage storage d, uint64 id, uint256 amount, uint256 fee) external returns (uint256 value, uint256 payout) {
        LibDaStorage.User storage u = d.users[id];
        uint256 rest = amount;
        for (uint256 i = u.live; i < u.batchCount && rest > 0; i++) {
            LibDaStorage.Batch storage b = d.batches[id][i];
            uint256 take = b.free < rest ? b.free : rest;
            b.free -= uint128(take);
            rest -= take;
        }
        if (amount == 0 || rest > 0) revert ITokenReserveV2.AboveBalance();
        (value, payout) = _sale(d, amount, fee);
    }

    /// @notice Pledges `collateral` free DA of batch `i` for a debt of `ltv` per mille of their current value.
    /// @dev Called after `run`. The debt stays in `liquidity`, so the price does not move; `fee` = `feePermille` of it.
    function loan(
        LibDaStorage.TokenReserveV2Storage storage d,
        uint64 id,
        uint256 i,
        uint256 collateral,
        uint256 timestamp,
        uint256 ltv,
        uint256 feePermille
    ) external returns (uint256 debt, uint256 fee) {
        LibDaStorage.User storage u = d.users[id];
        if (i >= u.batchCount) revert ITokenReserveV2.AboveBalance();
        LibDaStorage.Batch storage b = d.batches[id][i];
        if (collateral == 0 || collateral > b.free) revert ITokenReserveV2.AboveBalance();
        if (timestamp < u.loanAfter) revert ITokenReserveV2.LoanTooEarly();
        uint256 done = b.stagesDone;
        if (done == STAGES || uint256(b.day0) + LibDaStorage.stageDay(done) < timestamp / LibDaStorage.day() + d.timing.loanCutoff)
            revert ITokenReserveV2.AutoSaleSoon();
        uint256 value = _value(d, collateral);
        if (value < MIN_COLLATERAL) revert ITokenReserveV2.CollateralTooSmall();
        debt = _part(value, ltv);
        fee = _part(debt, feePermille);
        if (d.liquidity - d.debt < debt) revert ITokenReserveV2.NotEnoughLiquidity();
        b.free -= uint128(collateral);
        b.collateral += uint128(collateral);
        b.debt += uint128(debt);
        d.debt += debt;
        u.loanAfter = uint64(timestamp + d.timing.loanInterval);
        emit ITokenReserveV2.Loan(id, i, collateral, debt, fee);
    }

    /// @notice Repays `amount` of the debt of batch `i`; the same share of its collateral goes back to free DA.
    /// @dev Loans of a batch are repaid together, at their average.
    function repay(LibDaStorage.TokenReserveV2Storage storage d, uint64 id, uint256 i, uint256 amount) external returns (uint256 released) {
        if (i >= d.users[id].batchCount) revert ITokenReserveV2.LoanOverpayment();
        LibDaStorage.Batch storage b = d.batches[id][i];
        uint256 debt = b.debt;
        if (amount == 0 || amount > debt) revert ITokenReserveV2.LoanOverpayment();
        released = amount == debt ? b.collateral : (uint256(b.collateral) * amount) / debt;
        b.collateral -= uint128(released);
        b.free += uint128(released);
        b.debt = uint128(debt - amount);
        d.debt -= amount;
        emit ITokenReserveV2.Repaid(id, i, amount, released, debt - amount);
    }

    /// @notice Reverts with WrongTiming unless the profile is consistent: whole slots a day, window, stages in order.
    /// @dev On BSC mainnet (chain id 56) only the mainnet profile passes.
    function checkTiming(LibDaStorage.Timing calldata timing, uint256 chainId) external pure {
        bool ok = timing.day >= LibDaStorage.SLOTS &&
            timing.day % LibDaStorage.SLOTS == 0 &&
            timing.window >= 2 &&
            timing.window < timing.stage1 &&
            timing.stage1 < timing.stage2 &&
            timing.stage2 < timing.stage3 &&
            timing.stage3 < timing.stage4 &&
            timing.loanInterval > 0;
        if (chainId == 56)
            ok =
                ok &&
                timing.day == 1 days &&
                timing.window == 90 &&
                timing.stage1 == 210 &&
                timing.stage2 == 300 &&
                timing.stage3 == 390 &&
                timing.stage4 == 455 &&
                timing.loanInterval == 7 days &&
                timing.loanCutoff == 30;
        if (!ok) revert ITokenReserveV2.WrongTiming();
    }

    // ------------------------------------------------------------------ internals

    /// @dev Due stages of batch `i`; DA found in it after the last stage are sold whole (a safety net, stage 0).
    function _due(LibDaStorage.TokenReserveV2Storage storage d, uint64 id, LibDaStorage.User storage u, uint256 i, uint256 today, uint256 fee, Outcome memory o) private {
        LibDaStorage.Batch storage b = d.batches[id][i];
        uint256 done = b.stagesDone;
        uint256 was = done;
        while (done < STAGES) {
            uint256 day = uint256(b.day0) + LibDaStorage.stageDay(done);
            if (today < day) break;
            _stage(d, id, u, i, done + 1, _percent(b, done), day, fee, o);
            done++;
        }
        if (done != was) b.stagesDone = uint8(done);
        if (done == STAGES && (b.free > 0 || b.collateral > 0 || (i + 1 == u.batchCount && u.unclaimed > 0)))
            _stage(d, id, u, i, 0, LibDaStorage.PERMILLE, today, fee, o);
    }

    /// @dev One stage, three shares in turn, each `percent` of its amount: unclaimed (current batch), free, pledged.
    function _stage(
        LibDaStorage.TokenReserveV2Storage storage d,
        uint64 id,
        LibDaStorage.User storage u,
        uint256 i,
        uint256 stage,
        uint256 percent,
        uint256 stageDay,
        uint256 fee,
        Outcome memory o
    ) private {
        LibDaStorage.Batch storage b = d.batches[id][i];
        // the order changes only the price each next share goes at
        uint256 burned = i + 1 == u.batchCount ? _unclaimedShare(d, id, u, b, percent, stageDay, fee, o) : 0;
        (uint256 sold, uint256 payout) = _freeShare(d, b, percent, fee, o);
        uint256 pledged = _pledgedShare(d, b, percent, o);
        emit ITokenReserveV2.AutoSale(id, i, stage, sold, payout, burned, pledged);
    }

    /// @dev Unclaimed DA: claimed if the planned stage day is before the deadline, else a share burns for the node.
    function _unclaimedShare(
        LibDaStorage.TokenReserveV2Storage storage d,
        uint64 id,
        LibDaStorage.User storage u,
        LibDaStorage.Batch storage b,
        uint256 percent,
        uint256 stageDay,
        uint256 fee,
        Outcome memory o
    ) private returns (uint256 burned) {
        if (u.unclaimed == 0) return 0;
        if (stageDay < b.deadline) {
            o.mint += _claim(d, id, u);
            return 0;
        }
        burned = _part(u.unclaimed, percent);
        u.unclaimed -= uint96(burned);
        d.held -= burned;
        (, uint256 payout) = _sale(d, burned, fee);
        o.toNode += payout;
    }

    /// @dev Sells the stage's share of the free DA for the user.
    function _freeShare(
        LibDaStorage.TokenReserveV2Storage storage d,
        LibDaStorage.Batch storage b,
        uint256 percent,
        uint256 fee,
        Outcome memory o
    ) private returns (uint256 sold, uint256 payout) {
        sold = _part(b.free, percent);
        if (sold == 0) return (0, 0);
        b.free -= uint128(sold);
        uint256 value;
        (value, payout) = _sale(d, sold, fee);
        o.burn += sold;
        o.value += value;
        o.payout += payout;
    }

    /// @dev Burns the stage's share of the collateral with the same share of the debt: that money left with the loan.
    function _pledgedShare(
        LibDaStorage.TokenReserveV2Storage storage d,
        LibDaStorage.Batch storage b,
        uint256 percent,
        Outcome memory o
    ) private returns (uint256 burned) {
        burned = _part(b.collateral, percent);
        uint256 writtenOff = _part(b.debt, percent);
        if (burned == 0 && writtenOff == 0) return 0;
        b.collateral -= uint128(burned);
        b.debt -= uint128(writtenOff);
        d.supply -= burned;
        d.debt -= writtenOff;
        d.liquidity -= writtenOff;
        o.pledged += burned;
    }

    /// @dev Value of `amount` DA at the current price.
    function _value(LibDaStorage.TokenReserveV2Storage storage d, uint256 amount) private view returns (uint256) {
        return (amount * ((d.liquidity * LibDaStorage.E18) / d.supply)) / LibDaStorage.E18;
    }

    /// @dev DA leave the pool for their value less the fee (per mille); the fee stays in the pool.
    function _sale(LibDaStorage.TokenReserveV2Storage storage d, uint256 amount, uint256 fee) private returns (uint256 value, uint256 payout) {
        value = _value(d, amount);
        payout = (value * (LibDaStorage.PERMILLE - fee)) / LibDaStorage.PERMILLE;
        d.liquidity -= payout;
        d.supply -= amount;
    }

    /// @dev Moves the unclaimed DA to the current batch; the caller mints them.
    function _claim(LibDaStorage.TokenReserveV2Storage storage d, uint64 id, LibDaStorage.User storage u) private returns (uint256 amount) {
        amount = u.unclaimed;
        u.unclaimed = 0;
        d.held -= amount;
        d.batches[id][u.batchCount - 1].free += uint128(amount);
        emit ITokenReserveV2.Claimed(id, amount);
    }

    /// @dev Moves `live` past empty batches before the current one that passed the last stage; they never get DA again.
    function _skipSoldOut(LibDaStorage.TokenReserveV2Storage storage d, uint64 id, LibDaStorage.User storage u, uint256 n) private {
        uint256 i = u.live;
        while (i + 1 < n) {
            LibDaStorage.Batch storage b = d.batches[id][i];
            if (b.stagesDone < STAGES || b.free > 0 || b.collateral > 0) break;
            i++;
        }
        if (i != u.live) u.live = uint16(i);
    }

    function _percent(LibDaStorage.Batch storage b, uint256 k) private view returns (uint256) {
        if (k == 0) return b.percent1;
        if (k == 1) return b.percent2;
        if (k == 2) return b.percent3;
        return LibDaStorage.PERMILLE;
    }

    /// @dev `permille` of `x`; 1000 or more gives `x` whole.
    function _part(uint256 x, uint256 permille) private pure returns (uint256) {
        return permille >= LibDaStorage.PERMILLE ? x : (x * permille) / LibDaStorage.PERMILLE;
    }
}
