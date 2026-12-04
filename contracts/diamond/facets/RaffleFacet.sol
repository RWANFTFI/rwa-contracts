// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibRaffleStorage as R} from "../storage/LibRaffleStorage.sol";
import {LibResolverStorage} from "../storage/LibResolverStorage.sol";
import {LibRaffleLogic} from "../libraries/LibRaffleLogic.sol";
import {LibConstants} from "../libraries/LibConstants.sol";
import {Modifiers} from "../libraries/Modifiers.sol";

/// @title RaffleFacet
/// @notice Raffles of Gift NFTs and vouchers, drawn with Chainlink VRF randomness.
/// @dev No txFee and no GiftPrice. Prizes stay at the creator's address, locked, until claimed or returned.
contract RaffleFacet is Modifiers {
    /// @notice State of a raffle place for the UI.
    struct PlaceView {
        uint256 tokenId;
        uint256 voucherValue; // current value, 0 for a Gift NFT
        R.PlaceStatus status; // also RETURNABLE when nobody can win the place (cancelled, too few participants)
        bool drawn; // `holder` is set
        uint256 holder; // participant index, when drawn
        uint256 claimUntil; // real-time claim end of the current holder, future pauses not counted; 0 if none
    }

    // ---- the creator ----

    /// @notice Opens a raffle campaign and locks its prizes.
    /// @dev Backend-signed over the caller, prizes, entry deadline and rules hash. One prize type, prizes in place
    /// order; new vouchers are paid from the caller's balance.
    /// @return raffleId New raffle id
    function createRaffle(
        R.CreateArgs calldata args,
        uint256 deadline,
        bytes calldata signature
    ) external notBanned nonReentrant returns (uint256 raffleId) {
        return LibRaffleLogic.create(args, deadline, signature);
    }

    /// @notice Returns to the creator the prizes of `places` that nobody can win any more.
    /// @dev Callable only by the creator's current wallet.
    function reclaimRafflePrizes(uint256 raffleId, uint256[] calldata places) external nonReentrant {
        LibRaffleLogic.reclaim(raffleId, places);
    }

    // ---- the backend ----

    /// @notice Writes the participant list after the entry deadline and requests VRF randomness.
    /// @dev Pays the VRF request from msg.value and refunds the rest; 0 participants cancels the campaign.
    /// @param root Merkle root of (raffleId, index, account)
    /// @param participants Number of participants
    /// @param listURI Location of the published list
    function commitRaffle(
        uint256 raffleId,
        bytes32 root,
        uint256 participants,
        string calldata listURI
    ) external payable onlyRole(LibConstants.RAFFLE_SERVICE_ROLE) nonReentrant {
        LibRaffleLogic.commit(raffleId, root, participants, listURI);
    }

    // ---- Chainlink VRF ----

    /// @notice Receives the VRF random number for a `commitRaffle` request.
    /// @dev Callable only by the VRF wrapper; never reverts after that check. A late answer cancels the raffle.
    function rawFulfillRandomWords(uint256 requestId, uint256[] calldata randomWords) external {
        LibRaffleLogic.fulfill(requestId, randomWords);
    }

    // ---- anyone ----

    /// @notice Cancels a raffle with no list within commitGrace or no VRF answer within vrfTimeout.
    function cancelRaffle(uint256 raffleId) external nonReentrant {
        LibRaffleLogic.cancel(raffleId);
    }

    /// @notice Draws up to `maxSteps` more first winners.
    /// @dev Optional: a claim draws the places it needs itself.
    function drawRaffle(uint256 raffleId, uint256 maxSteps) external nonReentrant {
        LibRaffleLogic.draw(raffleId, maxSteps);
    }

    /// @notice Sends the prize of `place` to the caller as its current winner.
    /// @dev Needs a Merkle proof of (raffleId, index, caller) and a backend signature that the conditions are met.
    /// @param index Caller's participant index in the list
    function claimRafflePrize(
        uint256 raffleId,
        uint256 place,
        uint256 index,
        bytes32[] calldata proof,
        uint256 deadline,
        bytes calldata signature
    ) external notBanned nonReentrant {
        LibRaffleLogic.claim(raffleId, place, index, proof, deadline, signature);
    }

    /// @notice Passes a place to the next pick, or makes its prize returnable when no pick fits.
    /// @dev EXPIRED: anyone, after the claim period. CONDITIONS: RAFFLE_SERVICE_ROLE, on a refusal of the conditions.
    /// Places are replaced in the order they were freed.
    function replaceRaffleWinner(uint256 raffleId, uint256 place, R.Reason reason) external nonReentrant {
        LibRaffleLogic.replace(raffleId, place, reason);
    }

    // ---- admin ----

    /// @notice Pauses every raffle action except the VRF answer.
    /// @dev Paused time does not count in raffle periods.
    function pauseRaffles() external onlyRole(LibConstants.RAFFLE_ADMIN_ROLE) {
        LibRaffleLogic.pause();
    }

    /// @notice Resumes raffles.
    function unpauseRaffles() external onlyRole(LibConstants.RAFFLE_ADMIN_ROLE) {
        LibRaffleLogic.unpause();
    }

    /// @notice Sets the raffle configuration.
    /// @dev The VRF wrapper may change only while no VRF request is pending.
    function setRaffleConfig(R.Config calldata config) external onlyRole(LibConstants.SECURED_ROLE) {
        LibRaffleLogic.setConfig(config);
    }

    // ---- views ----

    /// @notice Returns the raffle configuration.
    function getRaffleConfig() external view returns (R.Config memory) {
        return R.raffleStorage().config;
    }

    /// @notice Returns the global raffle state.
    /// @return paused Whether raffles are paused
    /// @return pausedAt Start of the current pause
    /// @return pausedTotal Seconds of finished pauses
    /// @return lastId Last raffle id
    /// @return pendingRequests VRF requests without an answer
    function getRafflesState()
        external
        view
        returns (bool paused, uint64 pausedAt, uint64 pausedTotal, uint256 lastId, uint256 pendingRequests)
    {
        R.RaffleStorage storage s = R.raffleStorage();
        return (s.paused, s.pausedAt, s.pausedTotal, s.lastId, s.pendingRequests);
    }

    /// @notice Returns raffle `raffleId`.
    function getRaffle(uint256 raffleId) external view returns (R.Raffle memory) {
        return R.raffleStorage().raffles[raffleId];
    }

    /// @notice Returns the state of a raffle place; empty for a place out of range.
    function getRafflePlace(uint256 raffleId, uint256 place) external view returns (PlaceView memory v) {
        R.RaffleStorage storage s = R.raffleStorage();
        R.Raffle storage r = s.raffles[raffleId];
        if (place == 0 || place > r.places) return v;
        R.Place storage pl = s.places[raffleId][place];
        v.tokenId = pl.tokenId;
        if (r.prizeType == R.PrizeType.VOUCHER) v.voucherValue = LibResolverStorage.resolverStorage().vouchers[pl.tokenId].value;
        v.status = R.isReturnable(r, place, pl) ? R.PlaceStatus.RETURNABLE : pl.status;
        v.drawn = pl.holder != 0;
        if (v.drawn) v.holder = pl.holder - 1;
        if (r.status == R.Status.DRAWN && v.status == R.PlaceStatus.PENDING) {
            uint256 start = pl.windowStart != 0 ? pl.windowStart : r.seededEff;
            // effective time back to real time at the current pause total; a running pause moves it further
            uint256 end = start + r.claimPeriod + s.pausedTotal;
            if (s.paused) end += block.timestamp - s.pausedAt;
            if (r.prizeType == R.PrizeType.VOUCHER) {
                uint256 cap = LibResolverStorage.resolverStorage().vouchers[pl.tokenId].timestamp +
                    LibConstants.VOUCHER_DECAY_TIME -
                    LibConstants.RAFFLE_VOUCHER_MARGIN;
                if (cap < end) end = cap;
            }
            v.claimUntil = end;
        }
    }

    /// @notice Returns the raffle and place a prize is locked for; (0, 0) if free.
    function getPrizeLock(R.PrizeType prizeType, uint256 tokenId) external view returns (uint256 raffleId, uint256 place) {
        R.RaffleStorage storage s = R.raffleStorage();
        uint256 lock = prizeType == R.PrizeType.GIFT ? s.giftLock[tokenId] : s.voucherLock[tokenId];
        return (lock >> 16, lock & 0xffff);
    }

    /// @notice Returns the creator's campaigns in progress, counted against Config.maxActive.
    function getActiveRaffles(uint64 creatorId) external view returns (uint256) {
        return R.raffleStorage().active[creatorId];
    }
}
