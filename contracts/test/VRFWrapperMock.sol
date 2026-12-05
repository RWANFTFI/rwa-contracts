// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// Tests only: the Chainlink VRF v2.5 wrapper, native payment. Takes the request like the real one (price, the native
/// extraArgs, the requester as the callback address) and answers when the test says, with the callback gas limit of
/// the request, recording the gas the callback used
contract VRFWrapperMock {
    struct Request {
        address consumer;
        uint32 callbackGasLimit;
        uint16 confirmations;
        uint32 numWords;
        uint256 paid;
    }

    uint256 public price = 0.0001 ether;
    uint256 public lastRequestId;
    mapping(uint256 => Request) public requests;

    event Requested(uint256 requestId, address consumer, uint32 callbackGasLimit, uint16 confirmations, uint32 numWords, uint256 paid);
    event Fulfilled(uint256 requestId, bool success, uint256 gasUsed);

    function setPrice(uint256 newPrice) external {
        price = newPrice;
    }

    function calculateRequestPriceNative(uint32, uint32) external view returns (uint256) {
        return price;
    }

    function requestRandomWordsInNative(
        uint32 callbackGasLimit,
        uint16 confirmations,
        uint32 numWords,
        bytes calldata extraArgs
    ) external payable returns (uint256 requestId) {
        require(msg.value >= price, "fee too low");
        // VRFV2PlusClient._argsToBytes(ExtraArgsV1({nativePayment: true}))
        require(extraArgs.length >= 36 && bytes4(extraArgs[:4]) == bytes4(keccak256("VRF ExtraArgsV1")), "extraArgs");
        require(extraArgs[35] == 0x01, "not native");
        requestId = ++lastRequestId;
        requests[requestId] = Request(msg.sender, callbackGasLimit, confirmations, numWords, msg.value);
        emit Requested(requestId, msg.sender, callbackGasLimit, confirmations, numWords, msg.value);
    }

    /// the answer: rawFulfillRandomWords on the requester with its gas limit; a failed callback is not repeated
    function fulfill(uint256 requestId, uint256 word) external returns (bool success) {
        uint256[] memory words = new uint256[](1);
        words[0] = word;
        return _fulfill(requestId, words);
    }

    /// an answer with any list of numbers, an empty one too
    function fulfillWords(uint256 requestId, uint256[] calldata words) external returns (bool success) {
        return _fulfill(requestId, words);
    }

    function _fulfill(uint256 requestId, uint256[] memory words) private returns (bool success) {
        Request memory r = requests[requestId];
        require(r.consumer != address(0), "request not found");
        delete requests[requestId];
        uint256 gasBefore = gasleft();
        (success, ) = r.consumer.call{gas: r.callbackGasLimit}(
            abi.encodeWithSignature("rawFulfillRandomWords(uint256,uint256[])", requestId, words)
        );
        emit Fulfilled(requestId, success, gasBefore - gasleft());
    }
}
