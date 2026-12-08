// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {FHE, euint64, ebool, externalEuint64} from "@fhenixprotocol/cofhe-contracts/FHE.sol";

/// One contest per deployment. The position in bidders binds an EVM signer to a Canopy recipient.
contract SealedBid {
    address public operator;
    address[2] public bidders;
    bytes20[2] public recipients;
    uint64 public canopyNetwork;
    uint64 public canopyChain;
    uint64 public stake;
    uint64 public expiry; // Canopy block height, enforced by Canopy
    bool public active;
    bool[2] public submitted;
    euint64[2] private bids;
    ebool public secondWins;
    bytes20 public winner;

    event Activated();
    event Result(bytes20 indexed winner);

    constructor(address[2] memory wallets, bytes20[2] memory players, uint64 network,
                uint64 chain, uint64 entryStake, uint64 refundHeight) {
        require(wallets[0] != address(0) && wallets[1] != address(0) && wallets[0] != wallets[1], "bidders");
        require(players[0] != 0 && players[1] != 0 && players[0] != players[1], "recipients");
        require(entryStake > 0 && entryStake <= type(uint64).max / 2 && refundHeight > 0, "terms");
        operator = msg.sender;
        bidders = wallets;
        recipients = players;
        canopyNetwork = network;
        canopyChain = chain;
        stake = entryStake;
        expiry = refundHeight;
    }

    function activate() external {
        require(msg.sender == operator && !active, "activation");
        active = true;
        emit Activated();
    }

    function bid(externalEuint64 handle, bytes calldata proof) external {
        require(active, "awaiting deposits");
        uint256 slot = msg.sender == bidders[0] ? 0 : 1;
        require(msg.sender == bidders[slot] && !submitted[slot], "ineligible");
        euint64 value = FHE.asEuint64(handle, proof);
        FHE.allowThis(value);
        bids[slot] = value;
        submitted[slot] = true;
        if (submitted[1-slot]) {
            secondWins = FHE.gt(bids[1], bids[0]);
            FHE.allowThis(secondWins);
            FHE.allowPublic(secondWins);
        }
    }

    function publish(bool second, bytes calldata signature) external {
        require(submitted[0] && submitted[1] && winner == 0, "no pending result");
        require(FHE.verifyDecryptResult(secondWins, second, signature), "invalid result");
        winner = recipients[second ? 1 : 0];
        emit Result(winner);
    }
}
