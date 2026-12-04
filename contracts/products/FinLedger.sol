// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {EIP712Upgradeable} from "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IAdminContract} from "../interfaces/IAdminContract.sol";
import {IFinProduct} from "../interfaces/IFinProduct.sol";
import {IFinClaim} from "../interfaces/IFinClaim.sol";
import {IFinProFacet} from "../diamond/interfaces/IFinProFacet.sol";
import {IViewFacet} from "../diamond/interfaces/IViewFacet.sol";
import {IAccountFacet} from "../diamond/interfaces/IAccountFacet.sol";

/// @title FinLedger
/// @notice FinPro ledger: spends the NFT income limit in the diamond and credits exactly the spent amount to the
/// marketing balances of the products. Holds no funds; users are keyed by the diamond user id.
/// @dev Transparent proxy, ERC-7201 storage. Sole caller of the diamond limit spend, FinClaim requests and product
/// position hooks; trusts the relayer for batch amounts and the backend signer for user actions.
contract FinLedger is Initializable, EIP712Upgradeable {
    using ECDSA for bytes32;

    /// @notice Multisig: pause, daily caps, product and claim contracts.
    bytes32 public constant FINPRO_ADMIN_ROLE = keccak256("FINPRO_ADMIN_ROLE");
    /// @notice Backend relayer: marketing and compound batches, closing positions.
    bytes32 public constant FINPRO_RELAYER_ROLE = keccak256("FINPRO_RELAYER_ROLE");
    /// @notice Backend key that signs user actions.
    bytes32 public constant FINPRO_SIGNER_ROLE = keccak256("FINPRO_SIGNER_ROLE");

    bytes32 private constant REINVEST_TYPEHASH =
        keccak256("Reinvest(address sender,uint32 productId,uint256 positionId,uint256 amount,uint256 deadline)");
    bytes32 private constant AUTO_COMPOUND_TYPEHASH =
        keccak256("SetAutoCompound(address sender,uint32 productId,bool enabled,uint256 deadline)");
    bytes32 private constant WITHDRAW_TYPEHASH =
        keccak256("RequestWithdraw(address sender,uint32 productId,uint256 amount,uint256 deadline)");
    bytes32 private constant PASSIVE_WITHDRAW_TYPEHASH =
        keccak256(
            "RequestPassiveWithdraw(address sender,uint64 userId,uint32 productId,uint256 amount,uint256 expectedUsed,uint256 deadline)"
        );
    bytes32 private constant PASSIVE_REINVEST_TYPEHASH =
        keccak256(
            "ReinvestPassive(address sender,uint64 userId,uint32 productId,uint256 positionId,uint256 amount,uint256 expectedUsed,uint256 deadline)"
        );
    bytes32 private constant PASSIVE_COMPOUND_TYPEHASH =
        keccak256("SetPassiveCompound(address sender,uint32 productId,uint16 percent,uint256 deadline)");
    bytes32 private constant REFUND_TYPEHASH =
        keccak256(
            "RequestRefund(address sender,uint32 productId,uint256 positionId,uint256 amount,uint256 deadline)"
        );

    uint256 private constant BPS = 10000;

    /// @notice Product share of a marketing row.
    struct Share {
        uint32 productId;
        uint256 weight; // relative weight; the row amount is split between the products by it
    }

    /// @notice Marketing row of one recipient.
    struct Entry {
        uint64 userId;
        uint256 maximumCredit; // most the backend allows to credit after the earn caps
        Share[] products;
    }

    /// @notice Row of a compound batch.
    struct CompoundEntry {
        uint64 userId;
        uint256 positionId; // target position, 0 opens a new one
        uint256 amount; // counted by the backend
    }

    /// @notice Amount spent within a day; a new day resets it lazily.
    struct Spent {
        uint32 day;
        uint224 amount;
    }

    /// @custom:storage-location erc7201:rwa.storage.FinLedger
    struct LedgerStorage {
        address diamond;
        IFinClaim claim;
        bool paused;
        uint224 userDailyCap;
        uint224 totalDailyCap;
        Spent totalSpent;
        mapping(uint64 => Spent) userSpent;
        mapping(bytes32 => uint256) batchBlock; // block a batch id was recorded in
        mapping(uint32 => IFinProduct) productContracts;
        mapping(uint64 => mapping(uint32 => uint256)) credited; // all marketing ever credited
        mapping(uint32 => uint256) creditedByProduct;
        mapping(uint64 => mapping(uint32 => uint256)) balances; // marketing not yet reinvested or withdrawn
        mapping(uint64 => mapping(uint32 => bool)) autoCompound;
        mapping(uint64 => uint40) marketerSince; // time of the first non-zero credit
        mapping(bytes32 => bool) usedSignatures;
        mapping(uint64 => mapping(uint32 => uint256)) passiveUsed; // withdrawn and compounded
        mapping(uint64 => mapping(uint32 => uint16)) passiveCompound; // percent in bps
    }

    // keccak256(abi.encode(uint256(keccak256("rwa.storage.FinLedger")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION = 0x56b0da67420957903af8539ede698eb77e5864f4bfa4d2b58ec5dfee09108700;

    /// @notice A recipient row of a marketing batch.
    /// @param requested maximumCredit cut by the daily caps
    /// @param payed Spent from the NFT limit and credited
    event RecipientRecorded(
        bytes32 indexed batchId,
        uint64 indexed userId,
        uint256 maximumCredit,
        uint256 requested,
        uint256 payed
    );
    /// @notice Marketing credited to the balance of one product.
    event MarketingRecorded(
        bytes32 indexed batchId,
        uint64 indexed userId,
        uint32 indexed productId,
        uint256 weight,
        uint256 amount
    );
    event BatchRecorded(bytes32 indexed batchId, uint256 recipients, uint256 totalPayed, bytes32 entriesHash);
    event AutoCompoundUpdated(uint64 indexed userId, uint32 indexed productId, bool enabled);
    /// @notice A row of a marketing compound batch.
    /// @param positionId Target position; the opened one for a row with 0
    /// @param amount Amount of the backend row
    /// @param compounded Amount cut by the balance; 0 with the auto compound off or a skipped target
    event MarketingCompounded(
        bytes32 indexed batchId,
        uint64 indexed userId,
        uint32 indexed productId,
        uint256 positionId,
        uint256 amount,
        uint256 compounded
    );
    event MarketingCompoundRecorded(
        bytes32 indexed batchId,
        uint32 indexed productId,
        uint256 rows,
        uint256 totalCompounded,
        bytes32 entriesHash
    );
    /// @notice The target of a compound row takes no money (own position not open, or NFT expired); row skipped.
    event CompoundSkipped(bytes32 indexed batchId, uint64 indexed userId, uint32 indexed productId, uint256 positionId);
    event Reinvested(uint64 indexed userId, uint32 indexed productId, uint256 indexed positionId, uint256 amount);
    event WithdrawRequested(
        uint64 indexed userId,
        uint32 indexed productId,
        uint256 indexed requestId,
        uint256 amount
    );
    event PassiveWithdrawRequested(
        uint64 indexed userId,
        uint32 indexed productId,
        uint256 indexed requestId,
        uint256 amount,
        uint256 passiveUsed
    );
    event PassiveReinvested(
        uint64 indexed userId,
        uint32 indexed productId,
        uint256 indexed positionId,
        uint256 amount,
        uint256 passiveUsed
    );
    event PassiveCompoundUpdated(uint64 indexed userId, uint32 indexed productId, uint16 percent);
    /// @notice A row of a passive compound batch.
    /// @param positionId Target position; the opened one for a row with 0
    /// @param amount Amount of the backend row
    /// @param compounded Amount cut by the daily caps; 0 with the compound off or a skipped target
    event PassiveCompounded(
        bytes32 indexed batchId,
        uint64 indexed userId,
        uint32 indexed productId,
        uint256 positionId,
        uint256 amount,
        uint16 percent,
        uint256 compounded
    );
    event PassiveCompoundRecorded(
        bytes32 indexed batchId,
        uint32 indexed productId,
        uint256 rows,
        uint256 totalCompounded,
        bytes32 entriesHash
    );
    event RefundRequested(
        uint64 indexed userId,
        uint32 indexed productId,
        uint256 indexed requestId,
        uint256 positionId,
        uint256 amount
    );
    event PausedUpdated(bool paused);
    event DailyCapsUpdated(uint256 userDailyCap, uint256 totalDailyCap);
    event ProductContractUpdated(uint32 indexed productId, address indexed investContract);
    event ClaimUpdated(address indexed claim);

    error MissingRole(bytes32 role);
    error ZeroAddress();
    error ZeroAmount();
    error Paused();
    error EmptyBatch();
    error BatchUsed(bytes32 batchId);
    error EntriesNotSorted(uint256 index);
    error NoProducts(uint256 index);
    error DuplicateProduct(uint256 index, uint32 productId);
    error UnknownProduct(uint32 productId);
    error WrongProductContract(uint32 productId, address investContract);
    error WrongCap();
    /// @notice The diamond returned a wrong number of rows, or more than requested for a row.
    error WrongPayed(uint256 index);
    error UserNotExists(address user);
    error DeadlineExpired();
    error WrongSignature();
    error SignatureUsed();
    error NotEnoughBalance(uint256 available, uint256 requested);
    error ClaimNotSet();
    error ClaimAlreadySet(address claim);
    /// @notice Marketing withdrawal while the auto compound is on.
    error AutoCompoundOn(uint32 productId);
    /// @notice The passive counter differs from the one the backend signed against.
    error PassiveUsedChanged(uint256 passiveUsed, uint256 expectedUsed);
    error DailyCapExceeded(uint256 left, uint256 amount);
    error WrongPercent(uint256 percent);

    /// @dev Checks the role in the AdminContract the diamond points at now.
    modifier onlyRole(bytes32 role) {
        if (!_adminContract().hasRole(role, msg.sender)) revert MissingRole(role);
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Sets the diamond and the daily caps.
    function initialize(address diamond_, uint256 userDailyCap_, uint256 totalDailyCap_) external initializer {
        if (diamond_ == address(0)) revert ZeroAddress();
        __EIP712_init("FinLedger", "1");
        LedgerStorage storage $ = _storage();
        $.diamond = diamond_;
        _setDailyCaps(userDailyCap_, totalDailyCap_);
    }

    /// @notice Returns the implementation version.
    function version() external pure returns (string memory) {
        return "1";
    }

    /// @notice Spends the NFT income limits in the diamond and credits the spent amounts to the marketing balances.
    /// @dev Rows go by userId strictly ascending, so a user appears once; each row is cut by the daily caps first.
    /// @param batchId Unique batch id
    /// @return payed Amount spent and credited per row
    function recordBatch(
        Entry[] calldata entries,
        bytes32 batchId
    ) external onlyRole(FINPRO_RELAYER_ROLE) returns (uint256[] memory payed) {
        LedgerStorage storage $ = _storage();
        _startBatch(batchId, entries.length);

        uint32 day = uint32(block.timestamp / 1 days);
        uint256 totalLeft = _left($.totalSpent, $.totalDailyCap, day);

        // cut every row by the caps and reserve it, the unspent part is released after the diamond call
        uint64[] memory userIds = new uint64[](entries.length);
        uint256[] memory requested = new uint256[](entries.length);
        for (uint256 i; i < entries.length; i++) {
            Entry calldata entry = entries[i];
            if (i > 0 && entry.userId <= entries[i - 1].userId) revert EntriesNotSorted(i);
            _checkShares(entry.products, i);

            Spent storage spent = $.userSpent[entry.userId];
            uint256 amount = _min(entry.maximumCredit, _min(_left(spent, $.userDailyCap, day), totalLeft));
            _add(spent, day, amount);
            totalLeft -= amount;
            userIds[i] = entry.userId;
            requested[i] = amount;
        }

        payed = IFinProFacet($.diamond).consumeLimitForFinPro(userIds, requested, batchId);
        if (payed.length != entries.length) revert WrongPayed(payed.length);

        uint256 total;
        for (uint256 i; i < entries.length; i++) {
            Entry calldata entry = entries[i];
            uint256 value = payed[i];
            if (value > requested[i]) revert WrongPayed(i);
            $.userSpent[entry.userId].amount -= uint224(requested[i] - value);
            if (value > 0) {
                if ($.marketerSince[entry.userId] == 0) $.marketerSince[entry.userId] = uint40(block.timestamp);
                total += value;
            }
            emit RecipientRecorded(batchId, entry.userId, entry.maximumCredit, requested[i], value);
            _creditShares(batchId, entry.userId, entry.products, value);
        }
        _add($.totalSpent, day, total);
        emit BatchRecorded(batchId, entries.length, total, keccak256(abi.encode(entries)));
    }

    /// @notice Moves marketing balance into a position of the product; positionId 0 opens a new one.
    /// @dev Signed by the backend signer for the caller.
    /// @return Target position id
    function reinvest(
        uint32 productId,
        uint256 positionId,
        uint256 amount,
        uint256 deadline,
        bytes calldata signature
    ) external returns (uint256) {
        _checkDeadline(deadline);
        if (amount == 0) revert ZeroAmount();
        _verifySignature(
            keccak256(abi.encode(REINVEST_TYPEHASH, msg.sender, productId, positionId, amount, deadline)),
            signature
        );
        uint64 userId = _userId(msg.sender);
        IFinProduct product = _product(productId);
        _spend(userId, productId, amount);
        positionId = product.reinvestInto(userId, positionId);
        emit Reinvested(userId, productId, positionId, amount);
        return positionId;
    }

    /// @notice Switches the marketing auto compound; while on, the relayer compounds the balance, withdrawal reverts.
    /// @dev Signed by the backend signer for the caller; no funds move.
    function setAutoCompound(uint32 productId, bool enabled, uint256 deadline, bytes calldata signature) external {
        _checkDeadline(deadline);
        _verifySignature(
            keccak256(abi.encode(AUTO_COMPOUND_TYPEHASH, msg.sender, productId, enabled, deadline)),
            signature
        );
        uint64 userId = _userId(msg.sender);
        _product(productId);
        _storage().autoCompound[userId][productId] = enabled;
        emit AutoCompoundUpdated(userId, productId, enabled);
    }

    /// @notice Compounds marketing balances by the backend amounts, one row per user, userId strictly ascending.
    /// @dev Amounts are cut by the balance. Auto compound off or a target that takes no money skips the row;
    /// a foreign or unknown target reverts the batch.
    /// @return compounded Amount compounded per row
    function compoundMarketing(
        uint32 productId,
        CompoundEntry[] calldata entries,
        bytes32 batchId
    ) external onlyRole(FINPRO_RELAYER_ROLE) returns (uint256[] memory compounded) {
        LedgerStorage storage $ = _storage();
        _startBatch(batchId, entries.length);
        IFinProduct product = _product(productId);

        uint256 total;
        compounded = new uint256[](entries.length);
        for (uint256 i; i < entries.length; i++) {
            CompoundEntry calldata entry = entries[i];
            if (i > 0 && entry.userId <= entries[i - 1].userId) revert EntriesNotSorted(i);
            uint256 positionId = entry.positionId;
            uint256 amount;
            if ($.autoCompound[entry.userId][productId]) {
                amount = _min(entry.amount, $.balances[entry.userId][productId]);
            }
            if (amount > 0 && _closed(product, entry.userId, positionId)) {
                emit CompoundSkipped(batchId, entry.userId, productId, positionId);
                amount = 0;
            }
            if (amount > 0) {
                $.balances[entry.userId][productId] -= amount;
                total += amount;
                positionId = product.reinvestInto(entry.userId, positionId);
            }
            compounded[i] = amount;
            emit MarketingCompounded(batchId, entry.userId, productId, positionId, entry.amount, amount);
        }
        emit MarketingCompoundRecorded(batchId, productId, entries.length, total, keccak256(abi.encode(entries)));
    }

    /// @notice Moves marketing balance into a FinClaim withdrawal request.
    /// @dev Signed by the backend signer for the caller; reverts while the auto compound is on.
    function requestWithdraw(
        uint32 productId,
        uint256 amount,
        uint256 deadline,
        bytes calldata signature
    ) external returns (uint256 requestId) {
        _checkDeadline(deadline);
        if (amount == 0) revert ZeroAmount();
        _verifySignature(
            keccak256(abi.encode(WITHDRAW_TYPEHASH, msg.sender, productId, amount, deadline)),
            signature
        );
        IFinClaim claim_ = _claim();
        uint64 userId = _userId(msg.sender);
        if (_storage().autoCompound[userId][productId]) revert AutoCompoundOn(productId);
        _spend(userId, productId, amount);
        requestId = claim_.createRequest(userId, productId, amount, IFinClaim.Kind.MARKETING);
        emit WithdrawRequested(userId, productId, requestId, amount);
    }

    /// @notice Turns the passive counted by the backend into a FinClaim withdrawal request.
    /// @dev The amount must fit the daily caps; expectedUsed must equal passiveUsed, so a passive leaves once.
    /// @param expectedUsed passiveUsed the backend signed against
    function requestPassiveWithdraw(
        uint32 productId,
        uint256 amount,
        uint256 expectedUsed,
        uint256 deadline,
        bytes calldata signature
    ) external returns (uint256 requestId) {
        _whenNotPaused();
        _checkDeadline(deadline);
        if (amount == 0) revert ZeroAmount();
        uint64 userId = _userId(msg.sender);
        _verifySignature(
            keccak256(abi.encode(PASSIVE_WITHDRAW_TYPEHASH, msg.sender, userId, productId, amount, expectedUsed, deadline)),
            signature
        );
        IFinClaim claim_ = _claim();
        _product(productId);
        uint256 used = _usePassive(userId, productId, amount, expectedUsed);
        requestId = claim_.createRequest(userId, productId, amount, IFinClaim.Kind.PASSIVE);
        emit PassiveWithdrawRequested(userId, productId, requestId, amount, used);
    }

    /// @notice Puts the passive counted by the backend into a position; positionId 0 opens a new one.
    /// @dev expectedUsed and the daily caps as in requestPassiveWithdraw.
    /// @return Target position id
    function reinvestPassive(
        uint32 productId,
        uint256 positionId,
        uint256 amount,
        uint256 expectedUsed,
        uint256 deadline,
        bytes calldata signature
    ) external returns (uint256) {
        _whenNotPaused();
        _checkDeadline(deadline);
        if (amount == 0) revert ZeroAmount();
        uint64 userId = _userId(msg.sender);
        _verifySignature(
            keccak256(
                abi.encode(
                    PASSIVE_REINVEST_TYPEHASH,
                    msg.sender,
                    userId,
                    productId,
                    positionId,
                    amount,
                    expectedUsed,
                    deadline
                )
            ),
            signature
        );
        IFinProduct product = _product(productId);
        uint256 used = _usePassive(userId, productId, amount, expectedUsed);
        positionId = product.reinvestInto(userId, positionId);
        emit PassiveReinvested(userId, productId, positionId, amount, used);
        return positionId;
    }

    /// @notice Sets the share of the passive to compound, in bps; 0 switches the compound off.
    /// @dev On chain only zero or non-zero matters; the backend counts the amounts by the share.
    function setPassiveCompound(
        uint32 productId,
        uint16 percent,
        uint256 deadline,
        bytes calldata signature
    ) external {
        _checkDeadline(deadline);
        if (percent > BPS) revert WrongPercent(percent);
        _verifySignature(
            keccak256(abi.encode(PASSIVE_COMPOUND_TYPEHASH, msg.sender, productId, percent, deadline)),
            signature
        );
        uint64 userId = _userId(msg.sender);
        _product(productId);
        _storage().passiveCompound[userId][productId] = percent;
        emit PassiveCompoundUpdated(userId, productId, percent);
    }

    /// @notice Puts the backend passive amounts into positions, one row per user, userId strictly ascending.
    /// @dev Amounts are cut by the daily caps. Compound off or a target that takes no money skips the row;
    /// a foreign or unknown target reverts the batch.
    /// @return compounded Amount compounded per row
    function recordPassiveCompound(
        uint32 productId,
        CompoundEntry[] calldata entries,
        bytes32 batchId
    ) external onlyRole(FINPRO_RELAYER_ROLE) returns (uint256[] memory compounded) {
        LedgerStorage storage $ = _storage();
        _startBatch(batchId, entries.length);
        IFinProduct product = _product(productId);

        uint32 day = uint32(block.timestamp / 1 days);
        uint256 totalLeft = _left($.totalSpent, $.totalDailyCap, day);
        uint256 total;
        compounded = new uint256[](entries.length);
        for (uint256 i; i < entries.length; i++) {
            CompoundEntry calldata entry = entries[i];
            if (i > 0 && entry.userId <= entries[i - 1].userId) revert EntriesNotSorted(i);
            uint16 percent = $.passiveCompound[entry.userId][productId];
            uint256 positionId = entry.positionId;
            uint256 amount = percent == 0 ? 0 : entry.amount;
            if (amount > 0 && _closed(product, entry.userId, positionId)) {
                emit CompoundSkipped(batchId, entry.userId, productId, positionId);
                amount = 0;
            }
            Spent storage spent = $.userSpent[entry.userId];
            amount = _min(amount, _min(_left(spent, $.userDailyCap, day), totalLeft));
            if (amount > 0) {
                _add(spent, day, amount);
                totalLeft -= amount;
                total += amount;
                $.passiveUsed[entry.userId][productId] += amount;
                positionId = product.reinvestInto(entry.userId, positionId);
            }
            compounded[i] = amount;
            emit PassiveCompounded(batchId, entry.userId, productId, positionId, entry.amount, percent, amount);
        }
        _add($.totalSpent, day, total);
        emit PassiveCompoundRecorded(batchId, productId, entries.length, total, keccak256(abi.encode(entries)));
    }

    /// @notice Marks the position refunded and moves its body into a FinClaim request.
    /// @dev The backend checks the right, the locks and the amount before signing; the amount must fit the daily caps.
    function requestRefund(
        uint32 productId,
        uint256 positionId,
        uint256 amount,
        uint256 deadline,
        bytes calldata signature
    ) external returns (uint256 requestId) {
        _whenNotPaused();
        _checkDeadline(deadline);
        if (amount == 0) revert ZeroAmount();
        _verifySignature(
            keccak256(abi.encode(REFUND_TYPEHASH, msg.sender, productId, positionId, amount, deadline)),
            signature
        );
        IFinClaim claim_ = _claim();
        uint64 userId = _userId(msg.sender);
        IFinProduct product = _product(productId);
        _spendCaps(userId, amount);
        product.refund(userId, positionId);
        requestId = claim_.createRequest(userId, productId, amount, IFinClaim.Kind.BODY);
        emit RefundRequested(userId, productId, requestId, positionId, amount);
    }

    /// @notice Closes positions whose earn cap is over; they take no money, the body may still be refunded.
    /// @dev Positions not open are left as they are; an unknown position reverts.
    function closePositions(
        uint32 productId,
        uint256[] calldata positionIds
    ) external onlyRole(FINPRO_RELAYER_ROLE) {
        _whenNotPaused();
        _product(productId).closePositions(positionIds);
    }

    /// @notice Pauses or resumes the batches, passive withdrawals and reinvests, refunds and closing positions.
    function setPaused(bool paused_) external onlyRole(FINPRO_ADMIN_ROLE) {
        _storage().paused = paused_;
        emit PausedUpdated(paused_);
    }

    /// @notice Sets the daily caps per user and in total, shared by the marketing, the passive and refunds.
    /// @dev Requires 0 < userDailyCap_ <= totalDailyCap_ <= type(uint224).max.
    function setDailyCaps(uint256 userDailyCap_, uint256 totalDailyCap_) external onlyRole(FINPRO_ADMIN_ROLE) {
        _setDailyCaps(userDailyCap_, totalDailyCap_);
    }

    /// @notice Connects the invest contract of a product; it must report the same productId.
    function setProductContract(uint32 productId, address investContract) external onlyRole(FINPRO_ADMIN_ROLE) {
        if (investContract == address(0)) revert ZeroAddress();
        if (IFinProduct(investContract).productId() != productId)
            revert WrongProductContract(productId, investContract);
        _storage().productContracts[productId] = IFinProduct(investContract);
        emit ProductContractUpdated(productId, investContract);
    }

    /// @notice Sets the FinClaim contract, once.
    /// @dev FinClaim takes the ledger address in its initializer, so the claim is set afterwards; replacing it
    /// needs an upgrade of the ledger.
    function setClaim(address claim_) external onlyRole(FINPRO_ADMIN_ROLE) {
        if (claim_ == address(0)) revert ZeroAddress();
        LedgerStorage storage $ = _storage();
        if (address($.claim) != address(0)) revert ClaimAlreadySet(address($.claim));
        $.claim = IFinClaim(claim_);
        emit ClaimUpdated(claim_);
    }

    /// @notice Returns the AdminContract the diamond points at now.
    function adminContract() external view returns (IAdminContract) {
        return _adminContract();
    }

    /// @notice Returns the main diamond.
    function diamond() external view returns (address) {
        return _storage().diamond;
    }

    /// @notice Returns the FinClaim contract.
    function claim() external view returns (IFinClaim) {
        return _storage().claim;
    }

    /// @notice Returns the invest contract of a product, zero if not connected.
    function productContract(uint32 productId) external view returns (IFinProduct) {
        return _storage().productContracts[productId];
    }

    /// @notice Returns whether the ledger is paused.
    function paused() external view returns (bool) {
        return _storage().paused;
    }

    /// @notice Returns the daily caps.
    function dailyCaps() external view returns (uint256 userDailyCap, uint256 totalDailyCap) {
        LedgerStorage storage $ = _storage();
        return ($.userDailyCap, $.totalDailyCap);
    }

    /// @notice Returns what is left of the daily caps today.
    /// @return user Left for the user
    /// @return total Left in total
    function dailyLeft(uint64 userId) external view returns (uint256 user, uint256 total) {
        LedgerStorage storage $ = _storage();
        uint32 day = uint32(block.timestamp / 1 days);
        return (_left($.userSpent[userId], $.userDailyCap, day), _left($.totalSpent, $.totalDailyCap, day));
    }

    /// @notice Returns the block a batch was recorded in, 0 if not recorded.
    /// @dev Lets the relayer recover after an RPC timeout.
    function batchBlock(bytes32 batchId) external view returns (uint256) {
        return _storage().batchBlock[batchId];
    }

    /// @notice Returns the marketing balance available for reinvest, compound and withdrawal.
    function balance(uint64 userId, uint32 productId) external view returns (uint256) {
        return _storage().balances[userId][productId];
    }

    /// @notice Returns all marketing ever credited to the user in the product.
    function credited(uint64 userId, uint32 productId) external view returns (uint256) {
        return _storage().credited[userId][productId];
    }

    /// @notice Returns all marketing ever credited in the product.
    function creditedByProduct(uint32 productId) external view returns (uint256) {
        return _storage().creditedByProduct[productId];
    }

    /// @notice Returns whether the marketing auto compound is on.
    function autoCompound(uint64 userId, uint32 productId) external view returns (bool) {
        return _storage().autoCompound[userId][productId];
    }

    /// @notice Returns the passive withdrawn and compounded; it never goes down.
    function passiveUsed(uint64 userId, uint32 productId) external view returns (uint256) {
        return _storage().passiveUsed[userId][productId];
    }

    /// @notice Returns the share of the passive to compound, in bps; 0 means off.
    function passiveCompound(uint64 userId, uint32 productId) external view returns (uint16) {
        return _storage().passiveCompound[userId][productId];
    }

    /// @notice Returns the time of the first marketing credit, 0 for a plain investor.
    /// @dev The marketing bonus of the earn cap starts here.
    function marketerSince(uint64 userId) external view returns (uint40) {
        return _storage().marketerSince[userId];
    }

    /// @notice Returns whether an EIP-712 digest was already used.
    function usedSignatures(bytes32 digest) external view returns (bool) {
        return _storage().usedSignatures[digest];
    }

    /// @dev At least one product, each connected, none twice.
    function _checkShares(Share[] calldata shares, uint256 index) private view {
        if (shares.length == 0) revert NoProducts(index);
        for (uint256 j; j < shares.length; j++) {
            uint32 productId = shares[j].productId;
            _product(productId);
            for (uint256 k; k < j; k++) {
                if (shares[k].productId == productId) revert DuplicateProduct(index, productId);
            }
        }
    }

    /// @dev Splits by weight rounding down; the rest goes to the first largest weight, so parts sum to the amount.
    function _creditShares(bytes32 batchId, uint64 userId, Share[] calldata shares, uint256 amount) private {
        uint256 total;
        uint256 largest;
        for (uint256 j; j < shares.length; j++) {
            total += shares[j].weight;
            if (shares[j].weight > shares[largest].weight) largest = j;
        }
        uint256[] memory parts = new uint256[](shares.length);
        uint256 rest = amount;
        if (total > 0) {
            for (uint256 j; j < shares.length; j++) {
                parts[j] = Math.mulDiv(amount, shares[j].weight, total);
                rest -= parts[j];
            }
        }
        parts[largest] += rest;
        for (uint256 j; j < shares.length; j++) _credit(batchId, userId, shares[j], parts[j]);
    }

    function _credit(bytes32 batchId, uint64 userId, Share calldata share, uint256 amount) private {
        emit MarketingRecorded(batchId, userId, share.productId, share.weight, amount);
        if (amount == 0) return;
        LedgerStorage storage $ = _storage();
        $.credited[userId][share.productId] += amount;
        $.creditedByProduct[share.productId] += amount;
        $.balances[userId][share.productId] += amount;
    }

    /// @dev Checks the passive counter against the signed one, spends the daily caps and grows the counter.
    function _usePassive(
        uint64 userId,
        uint32 productId,
        uint256 amount,
        uint256 expectedUsed
    ) private returns (uint256 used) {
        LedgerStorage storage $ = _storage();
        used = $.passiveUsed[userId][productId];
        if (used != expectedUsed) revert PassiveUsedChanged(used, expectedUsed);
        _spendCaps(userId, amount);
        used += amount;
        $.passiveUsed[userId][productId] = used;
    }

    /// @dev True if the target takes no money: an own position not open, or a new one with the NFT expired.
    function _closed(IFinProduct product, uint64 userId, uint256 positionId) private view returns (bool) {
        if (positionId == 0) return !IAccountFacet(_storage().diamond).isMembershipActive(userId);
        (uint64 owner, IFinProduct.Status status) = product.positionState(positionId);
        return owner == userId && status != IFinProduct.Status.OPEN;
    }

    function _startBatch(bytes32 batchId, uint256 rows) private {
        LedgerStorage storage $ = _storage();
        _whenNotPaused();
        if (rows == 0) revert EmptyBatch();
        if ($.batchBlock[batchId] != 0) revert BatchUsed(batchId);
        $.batchBlock[batchId] = block.number;
    }

    /// @dev Spends the daily caps for the whole amount or reverts.
    function _spendCaps(uint64 userId, uint256 amount) private {
        LedgerStorage storage $ = _storage();
        uint32 day = uint32(block.timestamp / 1 days);
        uint256 left = _min(
            _left($.userSpent[userId], $.userDailyCap, day),
            _left($.totalSpent, $.totalDailyCap, day)
        );
        if (amount > left) revert DailyCapExceeded(left, amount);
        _add($.userSpent[userId], day, amount);
        _add($.totalSpent, day, amount);
    }

    function _spend(uint64 userId, uint32 productId, uint256 amount) private {
        LedgerStorage storage $ = _storage();
        uint256 available = $.balances[userId][productId];
        if (available < amount) revert NotEnoughBalance(available, amount);
        $.balances[userId][productId] = available - amount;
    }

    function _product(uint32 productId) private view returns (IFinProduct product) {
        product = _storage().productContracts[productId];
        if (address(product) == address(0)) revert UnknownProduct(productId);
    }

    function _claim() private view returns (IFinClaim claim_) {
        claim_ = _storage().claim;
        if (address(claim_) == address(0)) revert ClaimNotSet();
    }

    function _whenNotPaused() private view {
        if (_storage().paused) revert Paused();
    }

    function _setDailyCaps(uint256 userDailyCap_, uint256 totalDailyCap_) private {
        if (userDailyCap_ == 0 || userDailyCap_ > totalDailyCap_ || totalDailyCap_ > type(uint224).max) revert WrongCap();
        LedgerStorage storage $ = _storage();
        $.userDailyCap = uint224(userDailyCap_);
        $.totalDailyCap = uint224(totalDailyCap_);
        emit DailyCapsUpdated(userDailyCap_, totalDailyCap_);
    }

    function _left(Spent storage spent, uint224 cap, uint32 day) private view returns (uint256) {
        if (spent.day != day) return cap;
        return spent.amount >= cap ? 0 : cap - spent.amount;
    }

    function _add(Spent storage spent, uint32 day, uint256 amount) private {
        if (spent.day != day) {
            spent.day = day;
            spent.amount = 0;
        }
        spent.amount += uint224(amount);
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }

    function _checkDeadline(uint256 deadline) private view {
        if (block.timestamp > deadline) revert DeadlineExpired();
    }

    function _userId(address user) private view returns (uint64 userId) {
        userId = IViewFacet(_storage().diamond).getUserIdByAddress(user);
        if (userId == 0) revert UserNotExists(user);
    }

    /// @dev Used once, keyed by the digest, so another encoding of the same signature can not bypass the registry.
    function _verifySignature(bytes32 structHash, bytes calldata signature) private {
        LedgerStorage storage $ = _storage();
        bytes32 digest = _hashTypedDataV4(structHash);
        if ($.usedSignatures[digest]) revert SignatureUsed();
        address signer = digest.recover(signature);
        if (!_adminContract().hasRole(FINPRO_SIGNER_ROLE, signer)) revert WrongSignature();
        $.usedSignatures[digest] = true;
    }

    function _adminContract() private view returns (IAdminContract) {
        return IViewFacet(_storage().diamond).getContracts().adminContract;
    }

    function _storage() private pure returns (LedgerStorage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }
}
