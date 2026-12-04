// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibErrors} from "../libraries/LibErrors.sol";
import {LibEvents} from "../libraries/LibEvents.sol";
import {LibTypes} from "../libraries/LibTypes.sol";

/// @title LibRaffleStorage
/// @notice Diamond storage for raffles of Gift NFTs and vouchers: campaigns, places, prizes locked on the creator's
/// address and the pause clock; plus the guards that keep a locked prize from being sent, spent or activated.
/// @dev Own fixed slot; append new fields only, never reorder.
library LibRaffleStorage {
    bytes32 constant RAFFLE_STORAGE_POSITION = keccak256("diamond.standard.raffle.storage");

    enum PrizeType {
        GIFT,
        VOUCHER
    }

    enum Status {
        NONE,
        OPEN, // prizes locked, the backend collects participants
        COMMITTED, // participant list written, VRF request sent
        DRAWN, // random number written; places drawn by the formula, claims open
        CANCELLED // no draw: every prize goes back to the creator
    }

    enum PlaceStatus {
        PENDING, // waits for a winner (or for the draw)
        CLAIMED,
        RETURNABLE, // no winner left: the creator may take the prize back
        RETURNED,
        BURNED // a voucher that expired before the creator took it back
    }

    /// Why a place passes to the next pick
    enum Reason {
        EXPIRED, // the claim period ran out; anyone may call
        CONDITIONS // the backend got a clear refusal of the conditions
    }

    /// One prize, in place order. Gift NFT: `tokenId`. Voucher: an existing one by `tokenId`, or a new one paid from
    /// the main balance by `voucherValue` with `tokenId` 0
    struct PrizeInput {
        uint256 tokenId;
        uint256 voucherValue;
    }

    struct CreateArgs {
        uint8 prizeType;
        PrizeInput[] prizes;
        uint64 entryDeadline;
        bytes32 rulesHash;
    }

    /// Set by the secured role (the multisig). Timings are copied into a campaign at creation
    struct Config {
        address vrfWrapper;
        uint32 callbackGasLimit;
        uint16 requestConfirmations;
        uint32 claimPeriod; // seconds, within RAFFLE_CLAIM_PERIOD_MIN..MAX
        uint32 commitGrace; // seconds after the entry deadline to write the list
        uint32 vrfTimeout; // seconds after the list to get the random number
        uint16 maxPrizes; // per campaign
        uint16 maxActive; // campaigns in progress per creator
    }

    struct Raffle {
        uint64 creator; // user id: a wallet change does not cut the creator off
        PrizeType prizeType;
        Status status;
        uint16 places; // one prize per place
        uint16 openPlaces; // places still waiting for a winner; set when the random number arrives
        uint16 drawn; // first winners written so far
        uint32 claimPeriod;
        uint32 commitGrace;
        uint32 vrfTimeout;
        uint64 entryDeadline; // real time
        uint64 entryDeadlineEff; // effective time (pauses excluded), as of creation
        uint64 committedEff;
        uint64 seededEff; // the first winners' claim period starts here
        uint32 participants;
        uint32 backups; // picks used after the first winners
        bytes32 rulesHash;
        bytes32 root;
        uint256 requestId;
        uint256 seed;
    }

    struct Place {
        uint256 tokenId;
        uint32 holder; // participant index + 1; 0 — not drawn yet
        PlaceStatus status;
        uint64 windowStart; // effective time of the last replacement; 0 — first winner, period from `seededEff`
    }

    /// Append new fields only, never reorder
    struct RaffleStorage {
        Config config;
        bool paused;
        uint64 pausedAt;
        uint64 pausedTotal; // seconds of all finished pauses
        uint256 lastId;
        uint256 pendingRequests; // VRF requests without an answer; the wrapper may change only at 0
        mapping(uint256 => Raffle) raffles;
        mapping(uint256 => mapping(uint256 => Place)) places; // raffle => place (from 1) => place
        mapping(uint256 => mapping(uint256 => uint256)) perm; // raffle => position => participant index + 1
        mapping(uint256 => uint256) requestRaffle; // VRF request id => raffle
        mapping(uint256 => uint256) giftLock; // Gift NFT id => raffle << 16 | place
        mapping(uint256 => uint256) voucherLock; // voucher id => raffle << 16 | place
        mapping(uint64 => uint256) active; // creator => campaigns in progress
    }

    function raffleStorage() internal pure returns (RaffleStorage storage s) {
        bytes32 position = RAFFLE_STORAGE_POSITION;
        assembly {
            s.slot := position
        }
    }

    /// @dev Time without pauses; frozen while paused, so no period runs out during a pause.
    function effectiveNow(RaffleStorage storage s) internal view returns (uint64) {
        return uint64((s.paused ? s.pausedAt : block.timestamp) - s.pausedTotal);
    }

    /// @dev True if the creator may take the prize back: no winner left, campaign cancelled, or the place is beyond
    /// the participant count.
    function isReturnable(Raffle storage r, uint256 place, Place storage pl) internal view returns (bool) {
        if (pl.status == PlaceStatus.RETURNABLE) return true;
        if (pl.status != PlaceStatus.PENDING) return false;
        if (r.status == Status.CANCELLED) return true;
        return r.status == Status.DRAWN && place > r.participants;
    }

    function requireGiftFree(uint256 tokenId) internal view {
        if (raffleStorage().giftLock[tokenId] != 0) revert LibErrors.PrizeReserved();
    }

    function requireVoucherFree(uint256 tokenId) internal view {
        if (raffleStorage().voucherLock[tokenId] != 0) revert LibErrors.PrizeReserved();
    }

    /// @dev Called before an expired voucher is burned. A locked voucher may burn only when its place is returnable;
    /// the place becomes BURNED.
    function releaseBurnedVoucher(uint256 tokenId) internal {
        RaffleStorage storage s = raffleStorage();
        uint256 lock = s.voucherLock[tokenId];
        if (lock == 0) return;
        uint256 id = lock >> 16;
        uint256 place = lock & 0xffff;
        Place storage pl = s.places[id][place];
        if (!isReturnable(s.raffles[id], place, pl)) revert LibErrors.PrizeReserved();
        pl.status = PlaceStatus.BURNED;
        delete s.voucherLock[tokenId];
        emit LibEvents.RafflePrize(id, LibTypes.RafflePrizeAction.BURNED, place, tokenId, 0, 0, false);
    }
}
