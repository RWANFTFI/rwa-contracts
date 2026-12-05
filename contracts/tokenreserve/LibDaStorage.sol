// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title LibDaStorage
/// @notice Storage of TokenReserveV2 in its ERC-7201 slot, with the timing profile getters.
/// @dev Fields are only appended.
library LibDaStorage {
    uint256 internal constant E18 = 1e18;
    uint256 internal constant SLOTS = 144; // slots in a DA day
    uint256 internal constant MAX_MINTED = 21_000_000 * E18; // cap on DA minted over all time
    uint256 internal constant PERMILLE = 1000;
    uint32 internal constant NONE = type(uint32).max; // unset day; no slot in the reader's userView

    /// A purchase slot: one shared purchase a DA day at its time of day.
    struct Slot {
        uint96 rate; // sum of the daily amounts on the last processed day
        uint96 acc; // running DA per 1 USDT of the daily amount, 18 decimals
        uint32 next; // first unprocessed day
        uint32 pendingUntil; // no deltas after this day
    }

    /// Schedule as placed: day s buys f, days s+1 .. e-1 buy q, day e buys r (when e > s); empty when s > e.
    struct User {
        uint128 limit;
        uint128 bought; // at the last settle
        uint128 step; // opened a window day
        uint128 promoOpened; // opened by the promo claim day
        uint128 promoStep; // opened a day after the promo claim
        uint128 budget; // at the last settle
        uint128 f;
        uint128 q;
        uint128 r;
        uint32 day0; // DA day of the cycle's first purchase, NONE before it
        uint32 promoDay; // window day of the promo claim, NONE without one
        uint32 coveredDay; // day already bought outside the slot
        uint32 s;
        uint32 e;
        uint32 from; // first day not settled
        uint8 slot;
        bool hasSlot;
        bool subOn;
        bool promoClaimed;
        bool started; // the cycle is set from the NFT
        uint16 batchCount; // batches opened, the last one is the current
        uint16 live; // batches before this one are sold out
        uint96 unclaimed; // settled DA of the current batch not claimed yet, still in `held`
        bool limitPending; // the NFT was auto rebought: the next action with the limit or the budget starts a new cycle
        uint64 loanAfter; // no new loan before this time
        uint8 level; // NFT level the current cycle started with; 0 for cycles started before the field
    }

    /// One batch per limit, opened by its first purchase; the auto sale percents and the claim deadline are fixed then.
    /// A loan moves free DA to the collateral on the TokenReserve address.
    struct Batch {
        uint128 free; // claimed DA not pledged, on the user's balance
        uint128 collateral; // pledged DA, on the TokenReserve address
        uint128 debt; // USDT lent against the collateral, every loan of the batch together
        uint32 day0; // day of the first purchase
        uint32 deadline; // stages planned from this day on burn the unclaimed DA
        uint16 percent1; // stages 1-3, per mille of the rest; stage 4 sells all of it
        uint16 percent2;
        uint16 percent3;
        uint8 stagesDone;
    }

    struct Promo {
        uint128 bonus;
        uint64 start;
        uint64 end;
    }

    /// DA durations, set once at initialization. BSC mainnet takes only: a 24-hour day, a 90-day window, stages on days
    /// 210, 300, 390 and 455 of the batch, 7 days between loans, no loan 30 days before a stage.
    struct Timing {
        uint32 day; // seconds in a DA day, a multiple of SLOTS
        uint16 window; // days of the opening window; its last day opens the rest of the limit
        uint16 stage1; // auto sale stages, days from day 0 of the batch
        uint16 stage2;
        uint16 stage3;
        uint16 stage4; // sells everything; from this day the batch takes no purchases and no promo
        uint32 loanInterval; // seconds between the new loans of a user
        uint16 loanCutoff; // days before the next stage of the batch with no new loan
    }

    /// @custom:storage-location erc7201:rwa.storage.TokenReserveV2
    struct TokenReserveV2Storage {
        address payment; // USDT
        address diamond;
        address node; // DepositTRv2
        uint256 multiplier; // limit, percent of the NFT price; no setter
        uint256 maxCatchUpDays; // max days with purchases one call processes in a slot; no setter
        uint256 liquidity; // pool money, the loans out included
        uint256 supply; // all DA: settled ones and the ones held for subscribers
        uint256 minted; // DA minted over all time
        uint256 held; // DA bought by slots and not claimed yet
        uint256 reserved; // autobuy budgets: USDT here, not in the pool
        bool buyOpen;
        bool autobuyOpen;
        mapping(uint256 => Slot) slots;
        mapping(uint256 => mapping(uint256 => int256)) delta; // slot => day => change of the daily amount
        mapping(uint256 => mapping(uint256 => uint256)) accInc; // slot => day => acc << 128 | inc
        mapping(uint64 => User) users;
        mapping(uint256 => Promo[]) promos; // level => promos one after another
        uint256 debt; // USDT lent out of the pool, counted in `liquidity`
        mapping(uint64 => mapping(uint256 => Batch)) batches; // user => batch index => batch
        Timing timing;
        bool loansClosed; // DAO stopped the issue of new loans; the loans out go on
        uint256 predeposit; // DA minted to this contract at initialization; 0 for pools initialized before the field
    }

    // keccak256(abi.encode(uint256(keccak256("rwa.storage.TokenReserveV2")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant SLOT = 0xa8d838843c1fd1404838a4cf0a94b7fefbe8250ea6b75093e8259f191a76f600;

    function data() internal pure returns (TokenReserveV2Storage storage d) {
        assembly {
            d.slot := SLOT
        }
    }

    // ------------------------------------------------------------------ the durations of the profile

    function day() internal view returns (uint256) {
        return data().timing.day;
    }

    function slotSeconds() internal view returns (uint256) {
        return data().timing.day / SLOTS;
    }

    function window() internal view returns (uint256) {
        return data().timing.window;
    }

    /// @dev Last window day; it opens the rest of the limit.
    function last() internal view returns (uint256) {
        return data().timing.window - 1;
    }

    /// @dev Day of stage k (0..3) from day 0 of the batch.
    function stageDay(uint256 k) internal view returns (uint256) {
        Timing storage tm = data().timing;
        if (k == 0) return tm.stage1;
        if (k == 1) return tm.stage2;
        if (k == 2) return tm.stage3;
        return tm.stage4;
    }
}
