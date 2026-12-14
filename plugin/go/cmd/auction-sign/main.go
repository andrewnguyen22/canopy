// auction-sign signs an auction transaction locally and emits the Canopy RPC wire envelope.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/canopy-network/go-plugin/contract"
	"github.com/canopy-network/go-plugin/crypto"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run() error {
	raw, e := os.ReadFile(os.Getenv("CANOPY_KEY_FILE"))
	if e != nil {
		return fmt.Errorf("read CANOPY_KEY_FILE: %w", e)
	}
	key, e := crypto.StringToBLS12381PrivateKey(strings.TrimSpace(string(raw)))
	if e != nil {
		return fmt.Errorf("invalid Canopy BLS key")
	}
	pub := key.PublicKey().Bytes()
	addr := sha256.Sum256(pub)
	if len(os.Args) == 2 && os.Args[1] == "address" {
		fmt.Printf("0x%x\n", addr[:20])
		return nil
	}
	var r struct {
		Type                        string
		Msg                         json.RawMessage
		Height, Fee, Network, Chain uint64 `json:",string"`
	}
	if e = json.NewDecoder(io.LimitReader(os.Stdin, 16384)).Decode(&r); e != nil {
		return e
	}
	var msg proto.Message
	switch r.Type {
	case "openAuction":
		msg = new(contract.MessageOpenAuction)
	case "joinAuction":
		msg = new(contract.MessageJoinAuction)
	case "settleAuction":
		msg = new(contract.MessageSettleAuction)
	default:
		return fmt.Errorf("unknown auction transaction")
	}
	if e = protojson.Unmarshal(r.Msg, msg); e != nil {
		return e
	}
	a, e := anypb.New(msg)
	if e != nil {
		return e
	}
	now := uint64(time.Now().UnixMicro())
	signBytes, e := crypto.GetSignBytes(r.Type, a, now, r.Height, r.Fee, "", r.Network, r.Chain)
	if e != nil {
		return e
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]any{
		"type": r.Type, "msgTypeUrl": a.TypeUrl, "msgBytes": hex.EncodeToString(a.Value),
		"time": now, "createdHeight": r.Height, "fee": r.Fee, "networkID": r.Network, "chainID": r.Chain,
		"signature": map[string]string{"publicKey": hex.EncodeToString(pub), "signature": hex.EncodeToString(key.Sign(signBytes))},
	})
}
