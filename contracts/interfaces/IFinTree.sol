// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title FinPro marketing tree
/// @notice Binary tree of the FinPro line, shared by all its products. Users are identified by the
/// diamond user id, not by the address.
/// @dev Consumers (product contracts, backend) depend on this interface only.
interface IFinTree {
    /// @notice Place of a user in the tree.
    /// @dev Own layout, independent of the diamond types: changing LibTypes never shifts tree storage.
    /// New fields may be appended at the end in later versions.
    struct Node {
        uint64 up; // parent in the tree, 0 for the root
        uint64 left; // left child, 0 while the slot is free
        uint64 right; // right child, 0 while the slot is free
        uint64 sponsor; // who invited the user, may stand above `up`; 0 for the root
        // second slot
        uint64 subtreeSize; // users below the node, the node itself excluded
        uint32 depth; // distance from the root, the root has 0
        uint40 joinedAt; // timestamp of the placement
        bool exists; // the user stands in the tree
    }

    /// @notice The tree is set up, the root is placed.
    /// @param name Tree name.
    /// @param root Address of the root user.
    event TreeInitialized(string name, address indexed root);

    /// @notice A writer got or lost the right to place users.
    /// @param writer Writer address.
    /// @param status True if the writer may place users now.
    event WriterUpdated(address indexed writer, bool status);

    /// @notice Registrations were opened or closed.
    /// @param active True if registrations are open now.
    event ActiveUpdated(bool active);

    /// @notice A user took a place in the tree. The root comes with sponsor = up = 0x0.
    /// @dev Same shape as the main tree event, so the backend can reuse the indexer. Addresses are the
    /// ones of the moment; resolve them to ids, a wallet change moves the id to another address.
    /// @param user Address of the placed user.
    /// @param sponsor Address of the sponsor.
    /// @param up Address of the parent the user was placed under.
    /// @param isLeft True if the user took the left slot of `up`.
    event UserPlaced(address indexed user, address sponsor, address up, bool isLeft);

    /// @notice The caller lacks the role in the AdminContract of the diamond.
    /// @param role Required role.
    error MissingRole(bytes32 role);

    /// @notice A required address is zero.
    error ZeroAddress();

    /// @notice The caller is not a writer of the tree.
    /// @param caller Caller address.
    error NotWriter(address caller);

    /// @notice Writer rights may be handed over to a contract only.
    /// @param account Address without code.
    error NotContract(address account);

    /// @notice The new writer already has the rights.
    /// @param writer Writer address.
    error WriterAlreadySet(address writer);

    /// @notice Registrations are closed.
    error TreeInactive();

    /// @notice The user already stands in the tree.
    error UserExists();

    /// @notice The user is not registered in the diamond.
    /// @param user User address, zero when the call passed the id 0.
    error UserNotExists(address user);

    /// @notice The sponsor does not stand in the tree.
    error NoReferal();

    /// @notice Version of the implementation behind the proxy.
    /// @return Version string.
    function version() external pure returns (string memory);

    /// @notice Places a user under a sponsor, both resolved to diamond ids; writers only, while the tree is active.
    /// @param user Address of the user to place.
    /// @param sponsor Address of the sponsor, must stand in the tree.
    /// @return userId Diamond id of the placed user.
    function register(address user, address sponsor) external returns (uint64 userId);

    /// @notice Same as `register`, for writers that already resolved the ids.
    /// @param userId Diamond id of the user to place.
    /// @param sponsorId Diamond id of the sponsor, must stand in the tree.
    function registerById(uint64 userId, uint64 sponsorId) external;

    /// @notice Hands the writer rights of the caller over to another contract; the caller loses them.
    /// @dev Works while the tree is inactive as well, so a broken product can still be replaced.
    /// @param newWriter Contract that becomes a writer.
    function transferWriter(address newWriter) external;

    /// @notice Tree name.
    /// @return Name set on initialization.
    function name() external view returns (string memory);

    /// @notice Diamond id of the root user.
    /// @return Root id.
    function root() external view returns (uint64);

    /// @notice Number of users in the tree, the root included.
    /// @return Users count.
    function totalUsers() external view returns (uint64);

    /// @notice Whether registrations are open.
    /// @return True if writers may place users.
    function active() external view returns (bool);

    /// @notice Whether the account may place users.
    /// @param account Address to check.
    /// @return True for a writer.
    function isWriter(address account) external view returns (bool);

    /// @notice Whether the user stands in the tree.
    /// @param userId Diamond id.
    /// @return True if the user is placed.
    function isUserExists(uint64 userId) external view returns (bool);

    /// @notice Whether the user stands in the tree, by the current address of the diamond id.
    /// @param user User address.
    /// @return True if the user is placed.
    function isUserExistsByAddress(address user) external view returns (bool);

    /// @notice Node of the user.
    /// @param userId Diamond id.
    /// @return Node, empty if the user is not placed.
    function getNode(uint64 userId) external view returns (Node memory);

    /// @notice Node of the user, by the current address of the diamond id.
    /// @param user User address.
    /// @return Node, empty if the user is not placed.
    function getNodeByAddress(address user) external view returns (Node memory);

    /// @notice Nodes of several users in one call, for exporting the tree.
    /// @param userIds Diamond ids.
    /// @return nodes Nodes in the order of `userIds`, empty for users not placed.
    function getNodes(uint64[] calldata userIds) external view returns (Node[] memory nodes);

    /// @notice Sponsor of the user.
    /// @param userId Diamond id.
    /// @return Diamond id of the sponsor, 0 for the root and for users not placed.
    function getSponsor(uint64 userId) external view returns (uint64);

    /// @notice Uplines of the user by `up`, nearest first.
    /// @param from Diamond id to start from, not included in the result.
    /// @param amount Number of levels to read.
    /// @return Diamond ids, zero filled once the root is passed.
    function getUpperUsers(uint64 from, uint256 amount) external view returns (uint64[] memory);
}
