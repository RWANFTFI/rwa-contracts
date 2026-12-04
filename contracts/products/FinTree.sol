// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {IAdminContract} from "../interfaces/IAdminContract.sol";
import {IFinTree} from "../interfaces/IFinTree.sol";
import {IViewFacet} from "../diamond/interfaces/IViewFacet.sol";

/// @title FinTree
/// @notice Binary marketing tree of the FinPro line, shared by all its products. Users are keyed by the diamond
/// user id, so they keep their place after a wallet change.
/// @dev Transparent proxy, ERC-7201 storage. Only writers (product contracts) place users; SECURED_ROLE sets
/// writers, a writer may hand its rights to another contract. Roles are read from the diamond's AdminContract.
contract FinTree is Initializable, IFinTree {
    /// @notice Platform admin role: opens and closes registrations (`setActive`).
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    /// @notice Multisig: manages the writer set (`setWriter`).
    bytes32 public constant SECURED_ROLE = keccak256("SECURED_ROLE");

    /// @custom:storage-location erc7201:rwa.storage.FinTree
    struct TreeStorage {
        string name;
        uint64 root;
        uint64 totalUsers;
        bool active;
        mapping(address => bool) writers;
        mapping(uint64 => Node) nodes;
        IViewFacet diamond;
    }

    // keccak256(abi.encode(uint256(keccak256("rwa.storage.FinTree")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_LOCATION = 0x26647159a444fc742dee9ad5c2d998a37197acfcbe0488ccbe2783efa94db000;

    /// @dev The role is checked in the AdminContract of the diamond.
    modifier onlyRole(bytes32 role) {
        if (!_adminContract().hasRole(role, msg.sender)) revert MissingRole(role);
        _;
    }

    /// @dev A writer may place users only while the tree is active.
    modifier onlyWriter() {
        TreeStorage storage $ = _storage();
        if (!$.writers[msg.sender]) revert NotWriter(msg.sender);
        if (!$.active) revert TreeInactive();
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Places the root and gives the first writer its rights; the tree starts active.
    /// @dev The writer may be the deployer, who hands the rights to the product contract afterwards.
    /// @param diamond_ Main diamond: user ids and the AdminContract.
    /// @param treeName Tree name.
    /// @param rootUser Address of the root, must be a diamond user.
    /// @param writer First writer.
    function initialize(
        address diamond_,
        string calldata treeName,
        address rootUser,
        address writer
    ) external initializer {
        if (diamond_ == address(0) || writer == address(0)) revert ZeroAddress();
        TreeStorage storage $ = _storage();
        $.diamond = IViewFacet(diamond_);
        uint64 rootId = _userId(rootUser);

        $.name = treeName;
        $.root = rootId;
        $.totalUsers = 1;
        $.active = true;
        $.writers[writer] = true;
        $.nodes[rootId] = Node({
            up: 0,
            left: 0,
            right: 0,
            sponsor: 0,
            subtreeSize: 0,
            depth: 0,
            joinedAt: uint40(block.timestamp),
            exists: true
        });

        emit TreeInitialized(treeName, rootUser);
        emit WriterUpdated(writer, true);
        emit UserPlaced(rootUser, address(0), address(0), false);
    }

    /// @inheritdoc IFinTree
    function version() external pure returns (string memory) {
        return "1";
    }

    /// @inheritdoc IFinTree
    function register(address user, address sponsor) external onlyWriter returns (uint64 userId) {
        userId = _userId(user);
        _register(userId, _storage().diamond.getUserIdByAddress(sponsor));
    }

    /// @inheritdoc IFinTree
    function registerById(uint64 userId, uint64 sponsorId) external onlyWriter {
        if (userId == 0) revert UserNotExists(address(0));
        _register(userId, sponsorId);
    }

    /// @inheritdoc IFinTree
    function transferWriter(address newWriter) external {
        TreeStorage storage $ = _storage();
        if (!$.writers[msg.sender]) revert NotWriter(msg.sender);
        if (newWriter.code.length == 0) revert NotContract(newWriter);
        if ($.writers[newWriter]) revert WriterAlreadySet(newWriter);

        $.writers[msg.sender] = false;
        $.writers[newWriter] = true;

        emit WriterUpdated(msg.sender, false);
        emit WriterUpdated(newWriter, true);
    }

    /// @notice Gives or takes the right to place users.
    /// @param writer Account to update, may be any address.
    /// @param status True to give the rights, false to take them.
    function setWriter(address writer, bool status) external onlyRole(SECURED_ROLE) {
        if (writer == address(0)) revert ZeroAddress();
        _storage().writers[writer] = status;
        emit WriterUpdated(writer, status);
    }

    /// @notice Opens or closes registrations for all writers at once.
    /// @param status True to open, false to close.
    function setActive(bool status) external onlyRole(ADMIN_ROLE) {
        _storage().active = status;
        emit ActiveUpdated(status);
    }

    /// @notice AdminContract the roles are checked in.
    /// @return The AdminContract the diamond points at now.
    function adminContract() external view returns (IAdminContract) {
        return _adminContract();
    }

    /// @notice Main diamond: user ids and the AdminContract.
    /// @return Diamond address.
    function diamond() external view returns (IViewFacet) {
        return _storage().diamond;
    }

    /// @inheritdoc IFinTree
    function name() external view returns (string memory) {
        return _storage().name;
    }

    /// @inheritdoc IFinTree
    function root() external view returns (uint64) {
        return _storage().root;
    }

    /// @inheritdoc IFinTree
    function totalUsers() external view returns (uint64) {
        return _storage().totalUsers;
    }

    /// @inheritdoc IFinTree
    function active() external view returns (bool) {
        return _storage().active;
    }

    /// @inheritdoc IFinTree
    function isWriter(address account) external view returns (bool) {
        return _storage().writers[account];
    }

    /// @inheritdoc IFinTree
    function isUserExists(uint64 userId) external view returns (bool) {
        return _storage().nodes[userId].exists;
    }

    /// @inheritdoc IFinTree
    function isUserExistsByAddress(address user) external view returns (bool) {
        TreeStorage storage $ = _storage();
        uint64 userId = $.diamond.getUserIdByAddress(user);
        return userId != 0 && $.nodes[userId].exists;
    }

    /// @inheritdoc IFinTree
    function getNode(uint64 userId) external view returns (Node memory) {
        return _storage().nodes[userId];
    }

    /// @inheritdoc IFinTree
    function getNodeByAddress(address user) external view returns (Node memory) {
        TreeStorage storage $ = _storage();
        return $.nodes[$.diamond.getUserIdByAddress(user)];
    }

    /// @inheritdoc IFinTree
    function getNodes(uint64[] calldata userIds) external view returns (Node[] memory nodes) {
        TreeStorage storage $ = _storage();
        nodes = new Node[](userIds.length);
        for (uint256 i; i < userIds.length; i++) {
            nodes[i] = $.nodes[userIds[i]];
        }
    }

    /// @inheritdoc IFinTree
    function getSponsor(uint64 userId) external view returns (uint64) {
        return _storage().nodes[userId].sponsor;
    }

    /// @inheritdoc IFinTree
    function getUpperUsers(uint64 from, uint256 amount) external view returns (uint64[] memory out) {
        TreeStorage storage $ = _storage();
        out = new uint64[](amount);
        for (uint256 i; i < amount; i++) {
            from = $.nodes[from].up;
            if (from == 0) break;
            out[i] = from;
        }
    }

    function _register(uint64 userId, uint64 sponsorId) private {
        TreeStorage storage $ = _storage();
        if ($.nodes[userId].exists) revert UserExists();
        if (!$.nodes[sponsorId].exists) revert NoReferal();

        $.totalUsers++;
        (uint64 up, bool isLeft) = _findPosition($, sponsorId);
        _place($, userId, sponsorId, up, isLeft);
    }

    /// @dev Descends from the sponsor into the smaller subtree until a free slot is found, left on a tie.
    function _findPosition(TreeStorage storage $, uint64 sponsorId) private view returns (uint64 parent, bool isLeft) {
        parent = sponsorId;
        while (true) {
            Node storage node = $.nodes[parent];
            if (node.left == 0) return (parent, true);
            if (node.right == 0) return (parent, false);
            parent = $.nodes[node.left].subtreeSize <= $.nodes[node.right].subtreeSize ? node.left : node.right;
        }
    }

    /// @dev Writes the node into a free slot of `up` and counts it in every subtree above.
    function _place(TreeStorage storage $, uint64 userId, uint64 sponsorId, uint64 up, bool isLeft) private {
        Node storage parent = $.nodes[up];
        if (isLeft) parent.left = userId;
        else parent.right = userId;

        $.nodes[userId] = Node({
            up: up,
            left: 0,
            right: 0,
            sponsor: sponsorId,
            subtreeSize: 0,
            depth: parent.depth + 1,
            joinedAt: uint40(block.timestamp),
            exists: true
        });

        for (uint64 current = up; current != 0; current = $.nodes[current].up) {
            $.nodes[current].subtreeSize++;
        }

        IViewFacet diamond_ = $.diamond;
        emit UserPlaced(
            diamond_.getUserAddressById(userId),
            diamond_.getUserAddressById(sponsorId),
            diamond_.getUserAddressById(up),
            isLeft
        );
    }

    function _userId(address user) private view returns (uint64 userId) {
        userId = _storage().diamond.getUserIdByAddress(user);
        if (userId == 0) revert UserNotExists(user);
    }

    function _adminContract() private view returns (IAdminContract) {
        return _storage().diamond.getContracts().adminContract;
    }

    function _storage() private pure returns (TreeStorage storage $) {
        assembly {
            $.slot := STORAGE_LOCATION
        }
    }
}
