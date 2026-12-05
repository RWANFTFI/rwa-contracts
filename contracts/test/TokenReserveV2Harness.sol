// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {TokenReserveV2} from "../TokenReserveV2.sol";
import {IDepositTRv2} from "../interfaces/IDepositTRv2.sol";
import {LibTypes} from "../diamond/libraries/LibTypes.sol";
import {LibDaStorage} from "../tokenreserve/LibDaStorage.sol";

/// Test harness: the world of the reference model instead of the diamond (users, their NFTs, USDT balances and income
/// limits, the DA parameters of DAO, the node) and time as an argument, so test/DAv2TokenReserve.ts replays recorded
/// runs of scripts/sim/dav2/model.ts call by call, like test/DAv2Prototype.ts does with the prototype
contract TokenReserveV2Harness is TokenReserveV2 {
    error NotEnoughBalance();
    error NotAnUpgrade();
    error GiftNFT();

    struct Nft {
        uint128 price;
        uint16 multiplier;
        uint8 level;
        bool gift;
    }

    constructor(address reader_) TokenReserveV2(reader_) {}

    uint256 private time;
    uint64 private actor;
    uint8 private manualMin;
    uint8 private autoMin;
    uint16 private incomeCut; // per mille of the sold value
    uint16[3] private stagePercents;
    uint32 private claimDeadline; // seconds
    uint16 private ltv; // per mille of the collateral value
    uint16 private loanFee; // per mille of the loan
    uint16 private buyFee; // per mille of the purchase
    uint16 private sellFee; // per mille of the sold value
    uint16 private autoSellFee; // per mille of the value a stage sells
    uint256 public node; // USDT of the node
    mapping(uint64 => Nft) private nfts;
    mapping(uint64 => uint256) public balances; // USDT in the diamond
    mapping(uint64 => uint256) public incomeLimits; // NFT income limits in the diamond
    mapping(uint64 => uint256) private expiries; // NFT terms in the diamond, 0: none in the run (docs/DAv2-plan.md, 7.10)

    /// the pool of the reference: 1 USDT behind 1 DA, both switches open
    function setup(uint256 catchUpDays, uint8 manualMinLevel, uint8 autoMinLevel) external {
        LibDaStorage.TokenReserveV2Storage storage d = _d();
        d.multiplier = 300;
        d.maxCatchUpDays = catchUpDays;
        d.timing = LibDaStorage.Timing(1 days, 90, 210, 300, 390, 455, 7 days, 30); // the document's
        manualMin = manualMinLevel;
        autoMin = autoMinLevel;
        incomeCut = 100;
        stagePercents = [250, 400, 500];
        claimDeadline = 120 days;
        ltv = 800;
        loanFee = 150; // the loan fee of 01.12.2026
        buyFee = 100;
        sellFee = 150;
        autoSellFee = 200; // the fees of 25.11.2026, as the model
        d.liquidity = 1e18;
        d.supply = 1e18;
        d.minted = 1e18;
        _mint(address(this), 1e18);
        d.buyOpen = true;
        d.autobuyOpen = true;
    }

    /// another timing profile for the replay, before the first user (the demo profile of the testnet); the checks of the
    /// profile are the contract's own, tested in test/DAv2TokenReserveDiamond.ts
    function setTiming(LibDaStorage.Timing calldata timing_) external {
        _d().timing = timing_;
    }

    // ------------------------------------------------------------------ the calls of the reference

    function addUser(uint64 id, uint8 level, bool gift, uint128 nftPrice, uint16 limitMultiplier, uint256 balance, uint256 incomeLimit) external {
        nfts[id] = Nft(nftPrice, limitMultiplier, level, gift);
        balances[id] = balance;
        incomeLimits[id] = incomeLimit;
        _user(id);
    }

    /// DAO: the sale cut of the income limit, LTV and the fee of new loans, for batches opened from now on the stage
    /// percents and the deadline, and the fees of a purchase, a sale and the auto sale: buy, sell, auto sell
    function setParams(uint16 cut, uint16[3] calldata percents, uint32 deadline, uint16 loanLtv, uint16 fee, uint16[3] calldata fees) external {
        incomeCut = cut;
        stagePercents = percents;
        claimDeadline = deadline;
        ltv = loanLtv;
        loanFee = fee;
        buyFee = fees[0];
        sellFee = fees[1];
        autoSellFee = fees[2];
    }

    /// the income limit changes in the diamond: marketing earnings, rebuy, upgrade
    function setIncomeLimit(uint64 id, uint256 value) external {
        incomeLimits[id] = value;
    }

    /// a tranche of the diamond's pool accounting to the node
    function tranche(uint256 amount) external {
        node += amount;
    }

    /// the node pours into the pool without minting DA; the amount is the reference's, DepositTRv2 has its own tests
    function pour(uint256 amount) external {
        node -= amount;
        _d().liquidity += amount;
    }

    function autosellAt(uint64 id, uint256 timestamp) external {
        time = timestamp;
        _runBatches(id, false);
    }

    /// DAO opens or closes the issue of new loans
    function setLoansAs(bool open) external {
        _setLoans(open);
    }

    function addPromo(uint8 level, uint128 bonus, uint64 start, uint64 end) external {
        _addPromo(level, bonus, start, end);
    }

    function tickAt(uint256 k, uint256 timestamp) external {
        time = timestamp;
        _tick(k);
    }

    /// A user action of the reference: the actor and the time, then the call of the contract itself (buy, enable, topUp,
    /// withdraw, cancel, claimPromo, claim, sell, loan, repay, refreshLimit); a revert comes back as it is
    function act(uint64 id, uint256 timestamp, bytes calldata call) external {
        _as(id, timestamp);
        (bool ok, bytes memory ret) = address(this).call(call);
        if (!ok)
            assembly {
                revert(add(ret, 32), mload(ret))
            }
    }

    /// The NFT changes in the diamond: an upgrade to `level` (0: a rebuy of the same level) starts the new limit at once, an
    /// auto rebuy in somebody else's transaction only marks it; the checks are the diamond's before it calls TokenReserve
    function nftAt(uint64 id, uint256 timestamp, uint8 level, bool auto_, uint128 nftPrice, uint16 limitMultiplier) external {
        Nft storage n = nfts[id];
        if (level == 0 && n.gift) revert GiftNFT();
        if (level != 0) {
            if (level <= n.level && !n.gift) revert NotAnUpgrade();
            n.level = level;
            n.gift = false;
        }
        n.price = nftPrice;
        n.multiplier = limitMultiplier;
        time = timestamp;
        delete expiries[id]; // a purchase writes a new term before the new limit, past the run
        if (auto_) _markNewLimit(id);
        else _newLimit(id);
    }

    /// the end of the user's NFT term in the diamond, as TestingFacet.setExpiry sets it; nothing is placed again
    function setExpiryOf(uint64 id, uint256 expiresAt) external {
        expiries[id] = expiresAt;
    }

    function _as(uint64 id, uint256 timestamp) private {
        actor = id;
        time = timestamp;
    }

    // ------------------------------------------------------------------ hooks

    function _now() internal view override returns (uint256) {
        return time;
    }

    function _userIdOf(address) internal view override returns (uint64) {
        return actor;
    }

    /// the reference has no ban
    function _userOf(address) internal view override returns (uint64, bool) {
        return (actor, false);
    }

    function _accountOf(uint64 userId) internal pure override returns (address) {
        return address(uint160(0x10000 + uint256(userId)));
    }

    function _nft(uint64 userId) internal view override returns (uint256, uint256, bool) {
        Nft storage n = nfts[userId];
        return (n.price, n.level, !n.gift);
    }

    function _expiry(uint64 userId) internal view override returns (uint256) {
        uint256 e = expiries[userId];
        return e == 0 ? type(uint256).max : e;
    }

    function _limitFor(uint64 userId, uint256 nftPrice) internal view override returns (uint256) {
        return (nftPrice * nfts[userId].multiplier) / 100;
    }

    function _param(LibTypes.ParameterField field, uint256 index) internal view override returns (uint256) {
        if (field == LibTypes.ParameterField.BuyFee) return buyFee;
        if (field == LibTypes.ParameterField.SellFee) return sellFee;
        if (field == LibTypes.ParameterField.AutoSellFee) return autoSellFee;
        if (field == LibTypes.ParameterField.ManualMinLevel) return manualMin;
        if (field == LibTypes.ParameterField.AutoMinLevel) return autoMin;
        if (field == LibTypes.ParameterField.AutoSellPercents) return stagePercents[index];
        if (field == LibTypes.ParameterField.ClaimDeadline) return claimDeadline;
        if (field == LibTypes.ParameterField.LoanLtv) return ltv;
        if (field == LibTypes.ParameterField.LoanFee) return loanFee;
        revert("no such parameter in the harness");
    }

    function _takeBalance(uint64 userId, uint256 amount, LibTypes.Action) internal override {
        if (amount > balances[userId]) revert NotEnoughBalance();
        balances[userId] -= amount;
    }

    function _toBalance(uint64 userId, uint256 amount, string memory) internal override {
        balances[userId] += amount;
    }

    /// PaymentFacet.chargeSaleLimit: the income limit loses the cut of the value; if it covers only a part of the
    /// cut, the same part of the payout reaches the balance and the rest goes to the node
    function _salePayout(uint64 userId, uint256 value, uint256 payout) internal override returns (uint256 toBalance) {
        uint256 limit = incomeLimits[userId];
        uint256 cut = (value * incomeCut) / 1000;
        toBalance = payout;
        if (limit < cut) {
            toBalance = (payout * limit) / cut;
            cut = limit;
        }
        incomeLimits[userId] = limit - cut;
        balances[userId] += toBalance;
        if (payout > toBalance) _toNode(payout - toBalance, IDepositTRv2.Source.SALE_OVER_LIMIT);
    }

    function _toNode(uint256 amount, IDepositTRv2.Source) internal override {
        node += amount;
    }

    function _payFee() internal override {}
}
