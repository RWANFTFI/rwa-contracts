// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IAdminContract} from "../interfaces/IAdminContract.sol";
import {IFinTree} from "../interfaces/IFinTree.sol";
import {IViewFacet} from "../diamond/interfaces/IViewFacet.sol";
import {IResolverFacet} from "../diamond/interfaces/IResolverFacet.sol";
import {LibTypes} from "../diamond/libraries/LibTypes.sol";

/// @title FinCoreInvest
/// @notice Claim spot of the FinPro tree: a user with an NFT of the main platform takes a place under a sponsor
/// by a backend signature. No deposits, holds no funds.
/// @dev Not upgradeable. Every join needs a FINCORE_SIGNER_ROLE signature, used once (the deadline serves as the
/// nonce); entry rules and sanctions are checked by the backend before signing.
contract FinCoreInvest is EIP712 {
    using ECDSA for bytes32;

    /// @notice Multisig: hands the tree writer rights to the next product contract.
    bytes32 public constant SECURED_ROLE = keccak256("SECURED_ROLE");
    /// @notice Backend key that signs joins; the diamond's SIGNER_ROLE does not fit.
    bytes32 public constant FINCORE_SIGNER_ROLE = keccak256("FINCORE_SIGNER_ROLE");

    bytes32 private constant JOIN_TYPEHASH =
        keccak256("Join(address sender,address sponsor,uint256 deadline)");

    /// @notice FinPro tree the users are placed in.
    IFinTree public immutable tree;
    /// @notice Main diamond: user ids, NFTs and the AdminContract.
    address public immutable diamond;

    /// @notice EIP-712 digests of the used join signatures.
    mapping(bytes32 => bool) public usedSignatures;

    /// @notice A user took a place in the tree through this contract.
    /// @param user User address.
    /// @param sponsor Sponsor address from the signature.
    /// @param userId Diamond id of the user.
    event Joined(address indexed user, address indexed sponsor, uint64 userId);

    /// @notice The tree writer rights went to the next product contract, joins here stop working.
    /// @param newWriter Contract that got the rights.
    event TreeWriterTransferred(address indexed newWriter);

    /// @notice The caller lacks the role in the AdminContract of the diamond.
    /// @param role Required role.
    error MissingRole(bytes32 role);

    /// @notice A constructor address is zero.
    error ZeroAddress();

    /// @notice The user is not registered in the diamond.
    /// @param user User address.
    error UserNotExists(address user);

    /// @notice The user has no NFT of the main platform.
    /// @param user User address.
    error NoNFT(address user);

    /// @notice The signature deadline has passed.
    error DeadlineExpired();

    /// @notice The signer lacks FINCORE_SIGNER_ROLE, or the signed fields differ from the call.
    error WrongSignature();

    /// @notice The signature was already used by a successful join.
    error SignatureUsed();

    /// @dev The role is checked in the AdminContract of the diamond.
    modifier onlyRole(bytes32 role) {
        if (!adminContract().hasRole(role, msg.sender)) revert MissingRole(role);
        _;
    }

    /// @param _diamond Main diamond.
    /// @param _tree FinPro tree; this contract has to become its writer.
    constructor(address _diamond, address _tree) EIP712("FinCoreInvest", "1") {
        if (_diamond == address(0) || _tree == address(0)) revert ZeroAddress();

        diamond = _diamond;
        tree = IFinTree(_tree);
    }

    /// @notice Places the caller in the tree under `sponsor`.
    /// @dev Needs any NFT of the main platform, regular or gift; other rules are the backend's, hence the signature.
    /// Tree errors (NotWriter, TreeInactive, UserExists, NoReferal) come from FinTree.
    /// @param sponsor Sponsor address, bound by the signature.
    /// @param deadline Last valid timestamp of the signature.
    /// @param signature EIP-712 `Join(sender, sponsor, deadline)`, sender = caller.
    /// @return userId Diamond id of the caller.
    function join(
        address sponsor,
        uint256 deadline,
        bytes calldata signature
    ) external returns (uint64 userId) {
        if (block.timestamp > deadline) revert DeadlineExpired();

        bytes32 structHash = keccak256(abi.encode(JOIN_TYPEHASH, msg.sender, sponsor, deadline));
        _verifySignature(structHash, signature);

        userId = IViewFacet(diamond).getUserIdByAddress(msg.sender);
        if (userId == 0) revert UserNotExists(msg.sender);
        if (!_hasNFT(userId)) revert NoNFT(msg.sender);

        tree.registerById(userId, IViewFacet(diamond).getUserIdByAddress(sponsor));
        emit Joined(msg.sender, sponsor, userId);
    }

    /// @notice Hands the tree writer rights to the next product contract; joins here stop working.
    /// @param newWriter Next product contract.
    function transferTreeWriter(address newWriter) external onlyRole(SECURED_ROLE) {
        tree.transferWriter(newWriter);
        emit TreeWriterTransferred(newWriter);
    }

    /// @notice AdminContract the roles are checked in.
    /// @return The AdminContract the diamond points at now.
    function adminContract() public view returns (IAdminContract) {
        return IViewFacet(diamond).getContracts().adminContract;
    }

    /// @dev Both regular and gift NFT are allowed, level 0 is the fake token of the tree root.
    function _hasNFT(uint64 userId) private view returns (bool) {
        LibTypes.UserTokenInfo memory token = IResolverFacet(diamond).getUserTokenInfo(userId);
        return token.tokenId != 0 && token.level != 0;
    }

    /// @dev Used once, keyed by the digest, so another encoding of the same signature can not bypass the registry.
    function _verifySignature(bytes32 structHash, bytes calldata signature) private {
        bytes32 digest = _hashTypedDataV4(structHash);
        if (usedSignatures[digest]) revert SignatureUsed();
        address signer = digest.recover(signature);
        if (!adminContract().hasRole(FINCORE_SIGNER_ROLE, signer)) revert WrongSignature();
        usedSignatures[digest] = true;
    }
}
