# Sealed bids with native CNPY settlement

Two players lock equal stakes on a Canopy chain running this fork's Go plugin. Each submits one encrypted unsigned 64-bit bid from a designated EVM wallet. CoFHE compares the bids. The higher bidder receives the entire pot. Equal bids go to the first listed player, regardless of submission order. Bids are scores in this demonstration. The stake is the amount at risk and is public.

## Run the local demo

Use Go 1.26+, Node.js 22.12+ or 24, npm, Python 3 and a Canopy binary built from this checkout. From the repository root on macOS or Linux, run these commands.

```sh
make build/canopy
(cd fhenix && npm ci)
CANOPY_BIN="$HOME/go/bin/canopy" python3 fhenix/demo.py
```

The demo starts a temporary single-validator Canopy node with funded test keys and runs the SDK, Solidity contract and relay against Hardhat's CoFHE mocks. It verifies CNPY account balances before the locks, after settlement and after unattended refunds for partially and fully funded auctions. It also checks the tie rule, access permissions and threshold-signature verification. Canopy's upstream Go plugin launcher uses a host-wide socket under `/tmp/plugin`. Use a host or container with that socket available. The demo removes its temporary chain and keys on exit.

For the EVM suite alone, run `npm test` from this directory. For plugin checks, run `go test ./...` in `plugin/go`. The local Fhenix mocks store plaintext internally. Use disposable test bids in the demo. On a supported CoFHE network, the client encrypts the bid locally and sends the contract a ciphertext handle and a proof bound to the signer and consuming contract. [CoFHE SDK](https://github.com/FhenixProtocol/cofhesdk)

## Run a round on a CoFHE testnet

1. **Prepare Canopy.** Build the plugin and signer from the repository root. Start a dedicated Canopy network with the plugin enabled on every validator. Use the same trusted Canopy relayer address in each node's `config.json`. Each player's Canopy account needs its stake plus the transaction fee. The relayer's Canopy account pays the open and settlement fees.

   ```sh
   (cd plugin/go && make build && go build -o ../../fhenix/auction-sign ./cmd/auction-sign)
   ```

   Merge these fields into the node configuration, replacing the relayer address. Run `canopy start --data-dir /path/to/auction-chain` from the repo root so Canopy can locate `plugin/go/pluginctl.sh`. Use the locally built plugin binary on each validator.

   ```json
   {
     "plugin": "go",
     "pluginConfig": { "auctionRelayer": "YOUR_40_HEX_DIGIT_CANOPY_ADDRESS" }
   }
   ```

   `AUCTION_RPC_ADDRESS` sets the plugin's read-only HTTP listen address. For a local operator, `127.0.0.1:50010` works. The signer reads a hex-encoded Canopy BLS private scalar from `CANOPY_KEY_FILE`. Run `./auction-sign address` in this directory to print that key's public address. Use dedicated test keys with owner-only file permissions. The EVM side reads a hex private key from `EVM_KEY_FILE`.

2. **Set public terms.** In this directory, copy `round.example.json` to `round.local.json`. Set the Canopy endpoints and IDs, an EVM RPC for Ethereum Sepolia, Arbitrum Sepolia or Base Sepolia, and the two EVM wallets and corresponding Canopy recipients in the same order. Set `stake` and `fee` in micro-CNPY and `expiry` to an absolute future **Canopy block height**. Use decimal strings. Allow time for EVM deployment finality, both joins, bids, threshold decryption, EVM result finality and Canopy inclusion. The EVM RPC must serve the `finalized` tag and EIP-1898 block-hash queries.

3. **Deploy and relay.** The EVM deployer activates the contract after both deposits commit and pays gas for publishing the result. Each bidder pays for its own bid transaction. Set `EVM_KEY_FILE` to the funded operator key and `CANOPY_KEY_FILE` to the configured relayer key. Run the following in this directory. Copy the printed deployment address into `contract` in the round file before starting the relay.

   ```sh
   npm ci
   npm run compile
   npm run auction -- deploy round.local.json
   npm run auction -- relay round.local.json
   ```

   Keep the relay running through settlement. It validates the deployed runtime bytecode against this build, checks the Canopy destination, opens the escrow and polls both chains. Restart it with the same file and keys to resume from committed state.

4. **Join and bid.** Give both players the public round file. Each player checks its wallet pairing, stake and expiry, sets its own key-file paths and submits a join. Once both joins commit and the operator enables bidding, submit a bid from standard input. The bid file contains only a decimal integer. Use a private input file outside the checkout.

   ```sh
   npm run auction -- join round.local.json
   npm run auction -- bid round.local.json < /path/to/private-bid
   npm run auction -- status round.local.json
   ```

   The status response includes both recipients, stake, expiry, deposit bitmap and status. The low bit represents the first player. The next bit represents the second. `SETTLED` includes the winner and the finalized EVM block hash used by the relayer. The HTTP endpoint uses protobuf JSON, which encodes byte fields as base64.

## What enforces settlement

| Step | Enforcement |
| --- | --- |
| Lock | Canopy checks each player's signature, eligibility, spendable balance, exact stake and one-time deposit. The transaction moves native CNPY into pool `4294967296` and records the deposit in the same state transition. |
| Compare | The contract accepts one verified encrypted input per designated EVM signer. It grants itself permission to use those inputs. After the second bid it grants public decryption permission only to the comparison bit. |
| Reveal | Anyone can publish the winner bit with a valid threshold-network signature. The contract verifies it against this auction's result handle and records the corresponding Canopy recipient once. |
| Relay | The operator reads the result at a canonical finalized EVM block and signs a Canopy settlement for the source EVM chain ID and contract address. Canopy trusts that relayer's attestation. A compromised relayer can select either funded player. |
| Pay | Canopy requires both stakes, an open escrow, a registered winner and inclusion strictly before expiry. It debits the escrow pool and credits the winner atomically. Terminal records prevent reuse of a contract or a second payout. |
| Refund | At expiry Canopy rejects further joins and settlements. Its end-block hook refunds each actual depositor without a relayer or claim. It processes the oldest 16 due auctions per block and carries any backlog forward. Transaction fees remain paid. |

The result exposes the winner and its implied ordering. Wallets, recipient mapping, fixed stake and transaction timing are public. The Canopy state and the escrow pool should be backed up together. The upstream JSON genesis export does not include these custom auction records.
