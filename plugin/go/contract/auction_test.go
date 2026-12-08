package contract

import (
	"bytes"
	"math"
	"testing"
)

func TestAuctionAuthorization(t *testing.T) {
	relay := bytes.Repeat([]byte{1}, 20)
	player := bytes.Repeat([]byte{2}, 20)
	opponent := bytes.Repeat([]byte{3}, 20)
	source := append(formatUint64(11155111), opponent...)
	c := &Contract{plugin: &Plugin{Settings: &PluginSettings{relayer: relay}}}
	terms := &MessageOpenAuction{Source: source, First: player, Second: opponent, Stake: 100, Expiry: 20}
	addr, err := c.signer(&Transaction{MessageType: "openAuction"}, terms, 10)
	if err != nil || !bytes.Equal(addr, relay) {
		t.Fatalf("unexpected open signer %x: %v", addr, err)
	}
	settle := &MessageSettleAuction{Source: source, Winner: player, FinalizedBlock: bytes.Repeat([]byte{1}, 32)}
	addr, err = c.signer(&Transaction{MessageType: "settleAuction"}, settle, 10)
	if err != nil || !bytes.Equal(addr, relay) {
		t.Fatalf("unexpected settlement signer %x: %v", addr, err)
	}
	join := &MessageJoinAuction{Source: source, Player: player, Stake: 100}
	addr, err = c.signer(&Transaction{MessageType: "joinAuction"}, join, 10)
	if err != nil || !bytes.Equal(addr, player) {
		t.Fatalf("unexpected join signer %x: %v", addr, err)
	}
	if _, err = c.signer(&Transaction{MessageType: "joinAuction"}, settle, 10); err == nil {
		t.Fatal("accepted mismatched transaction type")
	}
	terms.Stake = math.MaxUint64
	if _, err = c.signer(&Transaction{MessageType: "openAuction"}, terms, 10); err == nil {
		t.Fatal("accepted overflowing pot")
	}
}

func TestAuctionTerminalAndDepositChecks(t *testing.T) {
	source := append(formatUint64(1), bytes.Repeat([]byte{9}, 20)...)
	first, second := bytes.Repeat([]byte{1}, 20), bytes.Repeat([]byte{2}, 20)
	terms := &MessageOpenAuction{Source: source, First: first, Second: second, Stake: 20, Expiry: 11}
	for _, tc := range []struct {
		name     string
		deposits uint32
		status   Auction_Status
		height   uint64
		winner   []byte
	}{
		{"partial", 1, Auction_OPEN, 10, first},
		{"other winner", 3, Auction_OPEN, 10, bytes.Repeat([]byte{3}, 20)},
		{"at expiry", 3, Auction_OPEN, 11, first},
		{"settled", 3, Auction_SETTLED, 10, first},
		{"refunded", 3, Auction_REFUNDED, 10, first},
	} {
		t.Run(tc.name, func(t *testing.T) {
			state, _ := Marshal(&Auction{Terms: terms, Deposits: tc.deposits, Status: tc.status})
			tr := transition{height: tc.height, read: func(key []byte) ([]byte, *PluginError) {
				if !bytes.Equal(key, auctionKey(source)) {
					t.Fatal("touched funds before validating auction")
				}
				return state, nil
			}}
			if err := tr.settle(&MessageSettleAuction{Source: source, Winner: tc.winner}); err == nil {
				t.Fatal("accepted invalid settlement")
			}
			if err := tr.join(&MessageJoinAuction{Source: source, Player: first, Stake: 20}); err == nil {
				t.Fatal("accepted duplicate or late deposit")
			}
			if len(tr.write.Sets)+len(tr.write.Deletes) != 0 {
				t.Fatal("staged state changes on failure")
			}
		})
	}
}

func TestEscrowPreservesVesting(t *testing.T) {
	a := &Account{Amount: 120, VestingAmount: 100, VestingStartHeight: 5, VestingCliffHeight: 10, VestingEndHeight: 25, Nonce: 7}
	if err := debit(a, 21, 9); err == nil || a.Amount != 120 {
		t.Fatal("spent locked funds before cliff")
	}
	if err := debit(a, 45, 10); err != nil || a.Amount != 75 || a.Nonce != 7 {
		t.Fatal("incorrect spendable balance at cliff")
	}
	if err := debit(a, 1, 10); err == nil {
		t.Fatal("spent locked funds after cliff")
	}
	if err := debit(a, 75, 25); err != nil || a.Amount != 0 {
		t.Fatal("fully vested funds not spendable")
	}
}
