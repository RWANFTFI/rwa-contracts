// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {LibRaffleStorage as R} from "../storage/LibRaffleStorage.sol";
import {LibResolverStorage} from "../storage/LibResolverStorage.sol";
import {LibMarketingStorage} from "../storage/LibMarketingStorage.sol";
import {LibParametersStorage} from "../storage/LibParametersStorage.sol";
import {LibDiamond} from "./LibDiamond.sol";
import {LibConstants} from "./LibConstants.sol";
import {LibErrors} from "./LibErrors.sol";
import {LibEvents} from "./LibEvents.sol";
import {LibTypes} from "./LibTypes.sol";
import {LibSignatureLogic} from "./LibSignatureLogic.sol";
import {LibVoucherLogic} from "./LibVoucherLogic.sol";
import {LibPaymentLogic} from "./LibPaymentLogic.sol";
import {LibTreeLogic} from "./LibTreeLogic.sol";
import {IVRFV2PlusWrapper} from "../../interfaces/IVRFV2PlusWrapper.sol";

/// @title LibRaffleLogic
/// @notice Raffles of Gift NFTs and vouchers: prizes stay locked on the creator's address, one Chainlink VRF number
/// picks winners and backups, winners claim with a Merkle proof and a backend signature; unclaimed prizes return.
/// @dev The backend writes the participant Merkle root after the entry deadline. No fees are taken.
library LibRaffleLogic {
    using LibParametersStorage for LibParametersStorage.ParametersStorage;

    /// @dev Tag of VRFV2PlusClient ExtraArgsV1; encoded with nativePayment = true to pay the request in BNB.
    bytes4 private constant EXTRA_ARGS_V1_TAG = bytes4(keccak256("VRF ExtraArgsV1"));
    uint256 private constant NO_INDEX = type(uint256).max;

    // ---- create ----

    /// @dev Creates a raffle by backend signature and locks its prizes; new vouchers are paid from the main balance.
    function create(R.CreateArgs calldata a, uint256 deadline, bytes calldata signature) internal returns (uint256 id) {
        R.RaffleStorage storage s = R.raffleStorage();
        _notPaused(s);
        _verifyCreate(a, deadline, signature);

        uint64 creator = LibMarketingStorage.marketingStorage().identity.userToId[msg.sender];
        if (creator == 0) revert LibErrors.UserNotExists();
        R.Config memory c = s.config;
        if (c.vrfWrapper == address(0)) revert LibErrors.RaffleWrongConfig();
        uint256 count = a.prizes.length;
        if (count == 0 || count > c.maxPrizes || a.prizeType > uint8(R.PrizeType.VOUCHER)) revert LibErrors.RaffleWrongPrizes();
        if (s.active[creator] >= c.maxActive) revert LibErrors.RaffleTooManyActive();
        if (a.entryDeadline <= block.timestamp) revert LibErrors.RaffleWrongDeadline();

        id = ++s.lastId;
        s.active[creator]++;
        R.Raffle storage r = s.raffles[id];
        r.creator = creator;
        r.prizeType = R.PrizeType(a.prizeType);
        r.status = R.Status.OPEN;
        r.places = uint16(count);
        r.claimPeriod = c.claimPeriod;
        r.commitGrace = c.commitGrace;
        r.vrfTimeout = c.vrfTimeout;
        r.entryDeadline = a.entryDeadline;
        r.entryDeadlineEff = a.entryDeadline - s.pausedTotal;
        r.rulesHash = a.rulesHash;
        emit LibEvents.RaffleCreated(id, creator, msg.sender, a.prizeType, count, a.entryDeadline, c.claimPeriod, a.rulesHash);

        // a won voucher must stay valid RAFFLE_VOUCHER_MARGIN past the first winners' claim period, which starts by
        // entryDeadline + commitGrace + vrfTimeout at the latest (without pauses)
        uint256 voucherUntil = uint256(a.entryDeadline) + c.commitGrace + c.vrfTimeout + c.claimPeriod;
        uint256 newVouchers;
        for (uint256 i; i < count; i++) {
            uint256 place = i + 1;
            R.PrizeInput calldata p = a.prizes[i];
            uint256 tokenId = p.tokenId;
            if (r.prizeType == R.PrizeType.GIFT) {
                if (tokenId == 0 || p.voucherValue != 0) revert LibErrors.RaffleWrongPrizes();
                uint32 level = _lockGift(s, id, place, tokenId);
                emit LibEvents.RafflePrize(id, LibTypes.RafflePrizeAction.LOCKED, place, tokenId, 0, level, false);
            } else {
                bool isNew = tokenId == 0;
                if (isNew) {
                    if (p.voucherValue < LibConstants.VOUCHER_MIN_VALUE) revert LibErrors.VoucherTooSmall();
                    tokenId = LibVoucherLogic.createVoucher(p.voucherValue);
                    newVouchers += p.voucherValue;
                } else if (p.voucherValue != 0) revert LibErrors.RaffleWrongPrizes();
                uint256 value = _lockVoucher(s, id, place, tokenId, voucherUntil);
                emit LibEvents.RafflePrize(id, LibTypes.RafflePrizeAction.LOCKED, place, tokenId, value, 0, isNew);
            }
            s.places[id][place].tokenId = tokenId;
        }
        if (newVouchers > 0) LibPaymentLogic.paymentForVouchers(creator, newVouchers);
    }

    function _verifyCreate(R.CreateArgs calldata a, uint256 deadline, bytes calldata signature) private {
        bytes32[] memory hashes = new bytes32[](a.prizes.length);
        for (uint256 i; i < hashes.length; i++) {
            hashes[i] = keccak256(
                abi.encode(LibSignatureLogic.RAFFLE_PRIZE_TYPEHASH, a.prizes[i].tokenId, a.prizes[i].voucherValue)
            );
        }
        bytes32 structHash = keccak256(
            abi.encode(
                LibSignatureLogic.RAFFLE_CREATE_TYPEHASH,
                msg.sender,
                a.prizeType,
                keccak256(abi.encodePacked(hashes)),
                a.entryDeadline,
                a.rulesHash,
                deadline
            )
        );
        LibSignatureLogic.verify(structHash, deadline, signature);
    }

    /// @dev Locks the caller's Gift NFT: not activated (an active one is the caller's own NFT), not in another raffle.
    function _lockGift(R.RaffleStorage storage s, uint256 id, uint256 place, uint256 tokenId) private returns (uint32) {
        LibTypes.RegisteredNFT storage nft = LibResolverStorage.resolverStorage().registeredTokens[tokenId];
        if (LibDiamond.diamondStorage().contracts.giftContract.ownerOf(tokenId) != msg.sender) revert LibErrors.NotAnOwner();
        if (nft.typeNFT != LibTypes.TypeNFT.GIFT) revert LibErrors.WrongType();
        if (nft.isActive) revert LibErrors.GiftActive();
        if (s.giftLock[tokenId] != 0) revert LibErrors.PrizeReserved();
        s.giftLock[tokenId] = (id << 16) | place;
        return nft.level;
    }

    /// @dev Locks the caller's voucher: not in another raffle, valid until `until` + RAFFLE_VOUCHER_MARGIN.
    function _lockVoucher(
        R.RaffleStorage storage s,
        uint256 id,
        uint256 place,
        uint256 tokenId,
        uint256 until
    ) private returns (uint256 value) {
        if (LibDiamond.diamondStorage().contracts.voucherContract.ownerOf(tokenId) != msg.sender) revert LibErrors.NotAnOwner();
        LibTypes.Voucher storage v = LibResolverStorage.resolverStorage().vouchers[tokenId];
        value = v.value;
        if (value == 0) revert LibErrors.ZeroValue();
        if (_voucherCap(v.timestamp) < until) revert LibErrors.VoucherTooShort(tokenId);
        if (s.voucherLock[tokenId] != 0) revert LibErrors.PrizeReserved();
        s.voucherLock[tokenId] = (id << 16) | place;
    }

    // ---- the list and the random number ----

    /// @dev Writes the participant root after the entry deadline and requests VRF, paying its exact price from
    /// msg.value and refunding the rest. No participants cancels the raffle.
    function commit(uint256 id, bytes32 root, uint256 count, string calldata listURI) internal {
        R.RaffleStorage storage s = R.raffleStorage();
        _notPaused(s);
        R.Raffle storage r = s.raffles[id];
        if (r.status != R.Status.OPEN) revert LibErrors.RaffleWrongStatus();
        if (block.timestamp < r.entryDeadline) revert LibErrors.RaffleTooEarly();
        uint64 now_ = R.effectiveNow(s);
        if (now_ > r.entryDeadlineEff + r.commitGrace) revert LibErrors.RaffleTooLate();

        uint256 price;
        if (count == 0) {
            _cancel(s, id, r, LibTypes.RaffleEndReason.NO_PARTICIPANTS);
        } else {
            if (root == bytes32(0) || count > type(uint32).max) revert LibErrors.RaffleWrongPrizes();
            r.root = root;
            r.participants = uint32(count);
            r.committedEff = now_;
            r.status = R.Status.COMMITTED;
            emit LibEvents.RaffleCommitted(id, root, count, listURI);

            R.Config memory c = s.config;
            IVRFV2PlusWrapper wrapper = IVRFV2PlusWrapper(c.vrfWrapper);
            price = wrapper.calculateRequestPriceNative(c.callbackGasLimit, 1);
            if (msg.value < price) revert LibErrors.RaffleFeeTooLow(price);
            uint256 requestId = wrapper.requestRandomWordsInNative{value: price}(
                c.callbackGasLimit,
                c.requestConfirmations,
                1,
                abi.encodeWithSelector(EXTRA_ARGS_V1_TAG, true)
            );
            r.requestId = requestId;
            s.requestRaffle[requestId] = id;
            s.pendingRequests++;
            emit LibEvents.RaffleRandomness(id, LibTypes.RaffleRandomnessAction.REQUESTED, requestId, price);
        }
        if (msg.value > price) {
            (bool ok, ) = payable(msg.sender).call{value: msg.value - price}("");
            require(ok, "Send failed");
        }
    }

    /// @dev VRF callback: stores the number, or cancels the raffle if it came after vrfTimeout. Never reverts after
    /// the sender check: Chainlink does not retry a failed answer, and the number would already be public.
    function fulfill(uint256 requestId, uint256[] calldata words) internal {
        R.RaffleStorage storage s = R.raffleStorage();
        if (msg.sender != s.config.vrfWrapper) revert LibErrors.OnlyVRFWrapper(msg.sender);
        uint256 id = s.requestRaffle[requestId];
        if (id == 0) return;
        delete s.requestRaffle[requestId];
        s.pendingRequests--;
        R.Raffle storage r = s.raffles[id];
        if (r.status != R.Status.COMMITTED || words.length == 0) return;
        // a late number is never used, so it cannot race with cancelRaffle
        if (R.effectiveNow(s) > r.committedEff + r.vrfTimeout) {
            _cancel(s, id, r, LibTypes.RaffleEndReason.VRF_TIMEOUT);
            return;
        }
        r.seed = words[0];
        r.seededEff = R.effectiveNow(s);
        r.status = R.Status.DRAWN;
        r.openPlaces = uint16(_firstWinners(r));
        emit LibEvents.RaffleRandomness(id, LibTypes.RaffleRandomnessAction.FULFILLED, requestId, words[0]);
    }

    /// @dev Anyone may cancel once the list missed commitGrace or the number missed vrfTimeout; no second VRF request.
    function cancel(uint256 id) internal {
        R.RaffleStorage storage s = R.raffleStorage();
        _notPaused(s);
        R.Raffle storage r = s.raffles[id];
        uint64 now_ = R.effectiveNow(s);
        if (r.status == R.Status.OPEN) {
            if (now_ <= r.entryDeadlineEff + r.commitGrace) revert LibErrors.RaffleTooEarly();
            _cancel(s, id, r, LibTypes.RaffleEndReason.COMMIT_TIMEOUT);
        } else if (r.status == R.Status.COMMITTED) {
            if (now_ <= r.committedEff + r.vrfTimeout) revert LibErrors.RaffleTooEarly();
            // an answer without a number took the request off already and left the raffle committed
            if (s.requestRaffle[r.requestId] == id) {
                delete s.requestRaffle[r.requestId];
                s.pendingRequests--;
            }
            _cancel(s, id, r, LibTypes.RaffleEndReason.VRF_TIMEOUT);
        } else revert LibErrors.RaffleWrongStatus();
    }

    function _cancel(R.RaffleStorage storage s, uint256 id, R.Raffle storage r, LibTypes.RaffleEndReason reason) private {
        r.status = R.Status.CANCELLED;
        s.active[r.creator]--;
        emit LibEvents.RaffleEnded(id, reason);
    }

    // ---- the formula ----

    /// @dev Writes up to `maxSteps` first winners; anyone may call, a claim draws what it needs itself.
    function draw(uint256 id, uint256 maxSteps) internal {
        R.RaffleStorage storage s = R.raffleStorage();
        _notPaused(s);
        R.Raffle storage r = s.raffles[id];
        if (r.status != R.Status.DRAWN) revert LibErrors.RaffleWrongStatus();
        uint256 left = _firstWinners(r) - r.drawn;
        _drawUpTo(s, id, r, r.drawn + (maxSteps < left ? maxSteps : left));
    }

    function _drawUpTo(R.RaffleStorage storage s, uint256 id, R.Raffle storage r, uint256 place) private {
        for (uint256 k = r.drawn; k < place; k++) {
            uint256 index = _pick(s, id, r, k);
            s.places[id][k + 1].holder = uint32(index + 1);
            emit LibEvents.RaffleWinner(id, LibTypes.RaffleWinnerAction.SELECTED, k + 1, NO_INDEX, index);
        }
        if (place > r.drawn) r.drawn = uint16(place);
    }

    /// @dev Pick k, a Fisher–Yates step over participant indexes: j = k + keccak256(seed, k) mod (n − k), the pick is
    /// a[j], then a[j] = a[k]. Picks 0..k−1 must be done first; a[x] is x until written.
    function _pick(R.RaffleStorage storage s, uint256 id, R.Raffle storage r, uint256 k) private returns (uint256 index) {
        uint256 n = r.participants;
        uint256 j = k + (uint256(keccak256(abi.encode(r.seed, k))) % (n - k));
        mapping(uint256 => uint256) storage a = s.perm[id];
        uint256 vj = a[j];
        index = vj == 0 ? j : vj - 1;
        if (j != k) {
            uint256 vk = a[k];
            a[j] = vk == 0 ? k + 1 : vk;
        }
        if (a[k] != 0) delete a[k]; // position k is never read again
    }

    /// @dev Places that get a first winner: min(places, participants).
    function _firstWinners(R.Raffle storage r) private view returns (uint256) {
        return r.participants < r.places ? r.participants : r.places;
    }

    // ---- claims and replacements ----

    /// @dev Winner `index` claims `place` with a Merkle proof and a backend signature within its claim period.
    function claim(
        uint256 id,
        uint256 place,
        uint256 index,
        bytes32[] calldata proof,
        uint256 deadline,
        bytes calldata signature
    ) internal {
        R.RaffleStorage storage s = R.raffleStorage();
        _notPaused(s);
        R.Raffle storage r = s.raffles[id];
        if (r.status != R.Status.DRAWN) revert LibErrors.RaffleWrongStatus();
        if (place == 0 || place > _firstWinners(r)) revert LibErrors.RaffleWrongPlace(place);
        _drawUpTo(s, id, r, place);
        R.Place storage pl = s.places[id][place];
        if (pl.status != R.PlaceStatus.PENDING) revert LibErrors.RafflePlaceClosed(place);
        if (pl.holder != index + 1) revert LibErrors.RaffleNotWinner();
        if (_windowOver(s, r, pl)) revert LibErrors.RaffleClaimExpired();
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(id, index, msg.sender))));
        if (!MerkleProof.verifyCalldata(proof, r.root, leaf)) revert LibErrors.RaffleBadProof();
        LibSignatureLogic.verify(
            keccak256(abi.encode(LibSignatureLogic.RAFFLE_CLAIM_TYPEHASH, msg.sender, id, place, deadline)),
            deadline,
            signature
        );

        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        uint256 tokenId = pl.tokenId;
        uint256 value;
        pl.status = R.PlaceStatus.CLAIMED;
        _closePlace(s, id, r);
        if (r.prizeType == R.PrizeType.GIFT) {
            // a full gift limit reverts but keeps the place: the winner may free room until the claim period ends
            uint256 holdLimit = LibParametersStorage.parametersStorage().get(LibTypes.ParameterField.GiftHoldLimit);
            if (ds.contracts.giftContract.balanceOf(msg.sender) >= holdLimit) revert LibErrors.TooManyGifts();
            delete s.giftLock[tokenId];
            ds.contracts.giftContract.sendGift(msg.sender, tokenId);
        } else {
            value = LibResolverStorage.resolverStorage().vouchers[tokenId].value;
            delete s.voucherLock[tokenId];
            ds.contracts.voucherContract.send(msg.sender, tokenId);
        }
        emit LibEvents.RafflePrizeClaimed(id, place, index, msg.sender, tokenId, value, LibTreeLogic.isUserExists(msg.sender));
    }

    /// @dev Passes the place to the next pick: EXPIRED by anyone after the claim period, CONDITIONS by
    /// RAFFLE_SERVICE_ROLE. With no pick left, or no full claim period left on a voucher, the place becomes returnable.
    function replace(uint256 id, uint256 place, R.Reason reason) internal {
        R.RaffleStorage storage s = R.raffleStorage();
        _notPaused(s);
        R.Raffle storage r = s.raffles[id];
        if (r.status != R.Status.DRAWN) revert LibErrors.RaffleWrongStatus();
        uint256 first = _firstWinners(r);
        if (place == 0 || place > first) revert LibErrors.RaffleWrongPlace(place);
        _drawUpTo(s, id, r, first); // backups come after all first winners
        R.Place storage pl = s.places[id][place];
        if (pl.status != R.PlaceStatus.PENDING) revert LibErrors.RafflePlaceClosed(place);
        if (reason == R.Reason.EXPIRED) {
            if (!_windowOver(s, r, pl)) revert LibErrors.RaffleNotExpired();
        } else if (!LibDiamond.diamondStorage().contracts.adminContract.hasRole(LibConstants.RAFFLE_SERVICE_ROLE, msg.sender)) {
            revert LibErrors.MissingRole(LibConstants.RAFFLE_SERVICE_ROLE);
        }
        _requireReplaceOrder(s, id, r, place, first);

        uint256 oldIndex = pl.holder - 1;
        uint256 k = first + r.backups;
        bool fits = k < r.participants &&
            (r.prizeType == R.PrizeType.GIFT ||
                block.timestamp + r.claimPeriod <= _voucherCap(LibResolverStorage.resolverStorage().vouchers[pl.tokenId].timestamp));
        uint256 newIndex = NO_INDEX;
        if (fits) {
            newIndex = _pick(s, id, r, k);
            r.backups++;
            pl.holder = uint32(newIndex + 1);
            pl.windowStart = R.effectiveNow(s);
        } else {
            pl.status = R.PlaceStatus.RETURNABLE;
            _closePlace(s, id, r);
        }
        emit LibEvents.RaffleWinner(
            id,
            reason == R.Reason.EXPIRED ? LibTypes.RaffleWinnerAction.EXPIRED : LibTypes.RaffleWinnerAction.CONDITIONS,
            place,
            oldIndex,
            newIndex
        );
    }

    /// @dev Replacements go in the order places were freed (earlier period start, then lower place), so a backup who
    /// knows its turn from the public seed cannot choose its prize. A refusal goes after every expired place.
    function _requireReplaceOrder(R.RaffleStorage storage s, uint256 id, R.Raffle storage r, uint256 place, uint256 first)
        private
        view
    {
        uint64 start = _windowStart(r, s.places[id][place]);
        for (uint256 q = 1; q <= first; q++) {
            if (q == place) continue;
            R.Place storage other = s.places[id][q];
            if (other.status != R.PlaceStatus.PENDING) continue;
            uint64 otherStart = _windowStart(r, other);
            if (otherStart > start || (otherStart == start && q > place)) continue;
            if (_windowOver(s, r, other)) revert LibErrors.RaffleReplaceOrder(q);
        }
    }

    /// @dev Effective start of the current holder's claim period: the draw (first winners) or the last replacement.
    function _windowStart(R.Raffle storage r, R.Place storage pl) private view returns (uint64) {
        return pl.windowStart != 0 ? pl.windowStart : r.seededEff;
    }

    /// @dev True once the holder's claim period is over (pauses excluded); for a voucher also from
    /// RAFFLE_VOUCHER_MARGIN before its expiry.
    function _windowOver(R.RaffleStorage storage s, R.Raffle storage r, R.Place storage pl) private view returns (bool) {
        if (R.effectiveNow(s) >= _windowStart(r, pl) + r.claimPeriod) return true;
        return
            r.prizeType == R.PrizeType.VOUCHER &&
            block.timestamp > _voucherCap(LibResolverStorage.resolverStorage().vouchers[pl.tokenId].timestamp);
    }

    function _closePlace(R.RaffleStorage storage s, uint256 id, R.Raffle storage r) private {
        if (--r.openPlaces == 0) {
            s.active[r.creator]--;
            emit LibEvents.RaffleEnded(id, LibTypes.RaffleEndReason.CLOSED);
        }
    }

    function _voucherCap(uint256 createdAt) private pure returns (uint256) {
        return createdAt + LibConstants.VOUCHER_DECAY_TIME - LibConstants.RAFFLE_VOUCHER_MARGIN;
    }

    // ---- back to the creator ----

    /// @dev The creator takes back returnable prizes; after a wallet change they move to the current wallet (a Gift NFT
    /// within GiftHoldLimit).
    function reclaim(uint256 id, uint256[] calldata places) internal {
        R.RaffleStorage storage s = R.raffleStorage();
        _notPaused(s);
        R.Raffle storage r = s.raffles[id];
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        if (r.creator == 0 || LibMarketingStorage.marketingStorage().identity.idToUser[r.creator] != msg.sender) {
            revert LibErrors.RaffleNotCreator();
        }
        uint256 holdLimit = LibParametersStorage.parametersStorage().get(LibTypes.ParameterField.GiftHoldLimit);
        for (uint256 i; i < places.length; i++) {
            uint256 place = places[i];
            R.Place storage pl = s.places[id][place];
            if (place == 0 || place > r.places || !R.isReturnable(r, place, pl)) revert LibErrors.RaffleNotReturnable(place);
            pl.status = R.PlaceStatus.RETURNED;
            uint256 tokenId = pl.tokenId;
            uint256 value;
            if (r.prizeType == R.PrizeType.GIFT) {
                delete s.giftLock[tokenId];
                if (ds.contracts.giftContract.ownerOf(tokenId) != msg.sender) {
                    if (ds.contracts.giftContract.balanceOf(msg.sender) >= holdLimit) revert LibErrors.TooManyGifts();
                    ds.contracts.giftContract.sendGift(msg.sender, tokenId);
                }
            } else {
                delete s.voucherLock[tokenId];
                value = LibResolverStorage.resolverStorage().vouchers[tokenId].value;
                if (ds.contracts.voucherContract.ownerOf(tokenId) != msg.sender) {
                    ds.contracts.voucherContract.send(msg.sender, tokenId);
                }
            }
            emit LibEvents.RafflePrize(id, LibTypes.RafflePrizeAction.RETURNED, place, tokenId, value, 0, false);
        }
    }

    // ---- pause and settings ----

    function pause() internal {
        R.RaffleStorage storage s = R.raffleStorage();
        _notPaused(s);
        s.paused = true;
        s.pausedAt = uint64(block.timestamp);
        emit LibEvents.RafflesPauseSet(true, 0);
    }

    function unpause() internal {
        R.RaffleStorage storage s = R.raffleStorage();
        if (!s.paused) revert LibErrors.RaffleWrongStatus();
        uint64 pausedFor = uint64(block.timestamp) - s.pausedAt;
        s.pausedTotal += pausedFor;
        s.paused = false;
        emit LibEvents.RafflesPauseSet(false, pausedFor);
    }

    function setConfig(R.Config calldata c) internal {
        R.RaffleStorage storage s = R.raffleStorage();
        if (
            c.vrfWrapper == address(0) ||
            c.callbackGasLimit == 0 ||
            c.requestConfirmations == 0 ||
            c.claimPeriod < LibConstants.RAFFLE_CLAIM_PERIOD_MIN ||
            c.claimPeriod > LibConstants.RAFFLE_CLAIM_PERIOD_MAX ||
            c.commitGrace == 0 ||
            c.vrfTimeout == 0 ||
            c.maxPrizes == 0 ||
            c.maxPrizes > LibConstants.RAFFLE_MAX_PRIZES ||
            c.maxActive == 0
        ) revert LibErrors.RaffleWrongConfig();
        // a pending request is answered by the wrapper it was sent to, so the wrapper changes only with none pending
        if (c.vrfWrapper != s.config.vrfWrapper && s.pendingRequests != 0) revert LibErrors.RaffleWrongConfig();
        s.config = c;
        emit LibEvents.RaffleConfigUpdated(
            c.vrfWrapper,
            c.callbackGasLimit,
            c.requestConfirmations,
            c.claimPeriod,
            c.commitGrace,
            c.vrfTimeout,
            c.maxPrizes,
            c.maxActive
        );
    }

    function _notPaused(R.RaffleStorage storage s) private view {
        if (s.paused) revert LibErrors.RafflesPaused();
    }
}
