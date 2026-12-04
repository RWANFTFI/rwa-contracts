// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {IAdminContract} from "../interfaces/IAdminContract.sol";
import {IFinParams} from "../interfaces/IFinParams.sol";
import {IViewFacet} from "../diamond/interfaces/IViewFacet.sol";

/// @title FinParams
/// @notice FinPro marketing parameters that affect payouts: the backend computes the marketing off chain with
/// these values, the contract stores, validates and versions them.
/// @dev Transparent proxy, ERC-7201 storage. Changes by FINPRO_ADMIN_ROLE only, effective in their block. Rules share
/// one version counter (history in events); each product keeps an append-only list of earn cap versions.
contract FinParams is Initializable, IFinParams {
    /// @notice Multisig: changes the parameters.
    bytes32 public constant FINPRO_ADMIN_ROLE = keccak256("FINPRO_ADMIN_ROLE");

    /// @notice Bps denominator of percents and earn caps: 500 = 5%, 25000 = 250% of the position body.
    uint256 public constant DENOMINATOR = 10000;
    /// @notice Most marketing levels; also caps the depth of a tier.
    uint256 public constant MAX_LEVELS = 22;

    struct DepthTier {
        uint96 minDeposit; // payment token wei, the lower bound belongs to the tier
        uint32 depth;
    }

    struct ProductInit {
        uint32 productId;
        string name;
        uint32 baseCap;
        uint32 marketingBonus;
    }

    /// @custom:storage-location erc7201:rwa.storage.FinParams
    struct ParamsStorage {
        address diamond;
        uint16 directPercent;
        uint32 rulesVersion;
        uint40 rulesUpdatedAt;
        uint16[] levelPercents;
        DepthTier[] depthTiers;
        address company;
        uint32[] productIds;
        mapping(uint32 => string) productNames;
        mapping(uint32 => ProductVersion[]) productVersions;
        uint16 matchingPercent; // 0: the Matching Bonus is off
    }

    // keccak256(abi.encode(uint256(keccak256("rwa.storage.FinParams")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION = 0x39f95ec5caf57fec290d6ccbbbbf4492271ad8a611fc2f41aa9861738671c400;

    event RulesVersionUpdated(uint32 indexed version, uint40 effectiveAt);
    event DirectPercentUpdated(uint16 percent);
    event LevelPercentsUpdated(uint16[] percents);
    event MatchingPercentUpdated(uint16 percent);
    event DepthTiersUpdated(DepthTier[] tiers);
    event CompanyUpdated(address indexed company);
    event ProductUpdated(
        uint32 indexed productId,
        uint32 indexed version,
        string name,
        uint32 baseCap,
        uint32 marketingBonus,
        uint40 effectiveAt
    );

    error MissingRole(bytes32 role);
    error ZeroAddress();
    error WrongLevelsCount(uint256 count);
    error PercentsOverflow(uint256 total);
    error WrongDepthTiers();
    error WrongProduct(uint32 productId);
    error UnknownProduct(uint32 productId);
    error UnknownVersion(uint32 productId, uint32 version);

    /// @dev Checks the role in the AdminContract the diamond points at now.
    modifier onlyRole(bytes32 role) {
        if (!_adminContract().hasRole(role, msg.sender)) revert MissingRole(role);
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Sets the launch values as rules version 1 and the first version of each product.
    /// @dev The Matching Bonus is not set here and stays 0 until setMatchingPercent.
    function initialize(
        address diamond_,
        uint16 directPercent_,
        uint16[] calldata levelPercents_,
        DepthTier[] calldata depthTiers_,
        address company_,
        ProductInit[] calldata products_
    ) external initializer {
        if (diamond_ == address(0)) revert ZeroAddress();
        _storage().diamond = diamond_;
        _setPercents(directPercent_, levelPercents_);
        _setDepthTiers(depthTiers_);
        _setCompany(company_);
        _bumpRules();
        for (uint256 i; i < products_.length; i++) {
            ProductInit calldata p = products_[i];
            _setProduct(p.productId, p.name, p.baseCap, p.marketingBonus);
        }
    }

    /// @notice Returns the implementation version.
    function version() external pure returns (string memory) {
        return "1";
    }

    /// @notice Sets the Direct Sale and level percents together; their sum must not exceed 100%.
    /// @dev Percents of the downline passive; 1 to MAX_LEVELS levels. Bumps the rules version.
    function setPercents(uint16 directPercent_, uint16[] calldata levelPercents_) external onlyRole(FINPRO_ADMIN_ROLE) {
        _setPercents(directPercent_, levelPercents_);
        _bumpRules();
    }

    /// @notice Sets the Matching Bonus: a percent of the marketing credited to personal invitees, paid to the sponsor.
    /// @dev Not part of the Direct and levels sum; 0 turns it off. Bumps the rules version.
    function setMatchingPercent(uint16 matchingPercent_) external onlyRole(FINPRO_ADMIN_ROLE) {
        if (matchingPercent_ > DENOMINATOR) revert PercentsOverflow(matchingPercent_);
        _storage().matchingPercent = matchingPercent_;
        emit MatchingPercentUpdated(matchingPercent_);
        _bumpRules();
    }

    /// @notice Replaces the depth tiers; bumps the rules version.
    function setDepthTiers(DepthTier[] calldata depthTiers_) external onlyRole(FINPRO_ADMIN_ROLE) {
        _setDepthTiers(depthTiers_);
        _bumpRules();
    }

    /// @notice Sets the company address; bumps the rules version.
    function setCompany(address company_) external onlyRole(FINPRO_ADMIN_ROLE) {
        _setCompany(company_);
        _bumpRules();
    }

    /// @notice Adds a new earn cap version of the product; earlier versions stay for the history.
    /// @dev Applies to all open positions; a position only records the version it was opened with.
    function setProduct(
        uint32 productId,
        string calldata name_,
        uint32 baseCap,
        uint32 marketingBonus
    ) external onlyRole(FINPRO_ADMIN_ROLE) {
        _setProduct(productId, name_, baseCap, marketingBonus);
    }

    /// @notice Returns the AdminContract the diamond points at now.
    function adminContract() external view returns (IAdminContract) {
        return _adminContract();
    }

    /// @notice Returns the main diamond.
    function diamond() external view returns (address) {
        return _storage().diamond;
    }

    /// @notice Returns the rules version and the time it took effect.
    function rulesVersion() external view returns (uint32 version_, uint40 effectiveAt) {
        ParamsStorage storage $ = _storage();
        return ($.rulesVersion, $.rulesUpdatedAt);
    }

    /// @notice Returns the Direct Sale percent, bps.
    function directPercent() external view returns (uint16) {
        return _storage().directPercent;
    }

    /// @notice Returns the level percents, bps.
    function levelPercents() external view returns (uint16[] memory) {
        return _storage().levelPercents;
    }

    /// @notice Returns the Matching Bonus percent, bps; 0 means off.
    function matchingPercent() external view returns (uint16) {
        return _storage().matchingPercent;
    }

    /// @notice Returns the depth tiers, ascending by minDeposit.
    function depthTiers() external view returns (DepthTier[] memory) {
        return _storage().depthTiers;
    }

    /// @notice Returns the company address.
    function company() external view returns (address) {
        return _storage().company;
    }

    /// @notice Returns the ids of all products ever set.
    function productIds() external view returns (uint32[] memory) {
        return _storage().productIds;
    }

    /// @notice Returns the product name.
    function productName(uint32 productId) external view returns (string memory) {
        return _storage().productNames[productId];
    }

    /// @notice Returns a product version; versions are numbered from 1.
    function productVersion(uint32 productId, uint32 version_) external view returns (ProductVersion memory) {
        ProductVersion[] storage versions = _storage().productVersions[productId];
        if (version_ == 0 || version_ > versions.length) revert UnknownVersion(productId, version_);
        return versions[version_ - 1];
    }

    /// @notice Returns the product version in force and its number; reverts for an unknown product.
    function currentProductVersion(uint32 productId) external view returns (uint32 version_, ProductVersion memory) {
        ProductVersion[] storage versions = _storage().productVersions[productId];
        if (versions.length == 0) revert UnknownProduct(productId);
        return (uint32(versions.length), versions[versions.length - 1]);
    }

    /// @notice Returns the depth of the highest tier the deposit reaches, 0 below the first tier.
    /// @param deposit Amount in payment token wei
    function depthFor(uint256 deposit) external view returns (uint32 depth) {
        DepthTier[] storage tiers = _storage().depthTiers;
        for (uint256 i; i < tiers.length && deposit >= tiers[i].minDeposit; i++) {
            depth = tiers[i].depth;
        }
    }

    function _bumpRules() private {
        ParamsStorage storage $ = _storage();
        $.rulesVersion++;
        $.rulesUpdatedAt = uint40(block.timestamp);
        emit RulesVersionUpdated($.rulesVersion, uint40(block.timestamp));
    }

    function _setPercents(uint16 directPercent_, uint16[] calldata levelPercents_) private {
        if (levelPercents_.length == 0 || levelPercents_.length > MAX_LEVELS)
            revert WrongLevelsCount(levelPercents_.length);
        uint256 total = directPercent_;
        for (uint256 i; i < levelPercents_.length; i++) total += levelPercents_[i];
        if (total > DENOMINATOR) revert PercentsOverflow(total);

        ParamsStorage storage $ = _storage();
        $.directPercent = directPercent_;
        $.levelPercents = levelPercents_;
        emit DirectPercentUpdated(directPercent_);
        emit LevelPercentsUpdated(levelPercents_);
    }

    /// @dev Tiers go up by minDeposit strictly; depth never goes down and fits MAX_LEVELS.
    function _setDepthTiers(DepthTier[] calldata depthTiers_) private {
        ParamsStorage storage $ = _storage();
        delete $.depthTiers;
        for (uint256 i; i < depthTiers_.length; i++) {
            DepthTier calldata tier = depthTiers_[i];
            if (tier.depth > MAX_LEVELS) revert WrongDepthTiers();
            if (i > 0 && (tier.minDeposit <= depthTiers_[i - 1].minDeposit || tier.depth < depthTiers_[i - 1].depth))
                revert WrongDepthTiers();
            $.depthTiers.push(tier);
        }
        emit DepthTiersUpdated(depthTiers_);
    }

    function _setCompany(address company_) private {
        if (company_ == address(0)) revert ZeroAddress();
        _storage().company = company_;
        emit CompanyUpdated(company_);
    }

    function _setProduct(uint32 productId, string calldata name_, uint32 baseCap, uint32 marketingBonus) private {
        if (productId == 0 || baseCap == 0) revert WrongProduct(productId);
        ParamsStorage storage $ = _storage();
        ProductVersion[] storage versions = $.productVersions[productId];
        if (versions.length == 0) $.productIds.push(productId);
        $.productNames[productId] = name_;
        versions.push(
            ProductVersion({baseCap: baseCap, marketingBonus: marketingBonus, effectiveAt: uint40(block.timestamp)})
        );
        emit ProductUpdated(productId, uint32(versions.length), name_, baseCap, marketingBonus, uint40(block.timestamp));
    }

    function _adminContract() private view returns (IAdminContract) {
        return IViewFacet(_storage().diamond).getContracts().adminContract;
    }

    function _storage() private pure returns (ParamsStorage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }
}
