package contract

import (
	"bytes"
	"encoding/binary"
	"maps"
	"math"
	"math/bits"
	"slices"

	"google.golang.org/protobuf/proto"
)

var auctionPrefix = []byte{100}
var expiryPrefix = []byte{101}

// Outside Canopy's chain, DEX, swap and DAO pool ranges.
const auctionPoolID uint64 = 1 << 32

func auctionKey(source []byte) []byte { return JoinLenPrefix(auctionPrefix, source) }
func expiryKey(height uint64, source []byte) []byte {
	return JoinLenPrefix(expiryPrefix, formatUint64(height), source)
}
func invalid(msg string) *PluginError { return NewError(16, "auction", msg) }
func validAddress(a []byte) bool      { return len(a) == 20 && !bytes.Equal(a, make([]byte, 20)) }
func validSource(s []byte) bool {
	return len(s) == 28 && binary.BigEndian.Uint64(s) > 0 && validAddress(s[8:])
}

// The Canopy FSM verifies the signature against the address returned here.
func (c *Contract) signer(tx *Transaction, msg proto.Message, height uint64) ([]byte, *PluginError) {
	switch m := msg.(type) {
	case *MessageOpenAuction:
		if tx.MessageType != "openAuction" || !validSource(m.Source) || !validAddress(m.First) || !validAddress(m.Second) || bytes.Equal(m.First, m.Second) || m.Stake == 0 || m.Stake > math.MaxUint64/2 || m.Expiry <= height {
			return nil, invalid("invalid auction terms")
		}
		return c.plugin.Settings.relayer, nil
	case *MessageJoinAuction:
		if tx.MessageType != "joinAuction" || !validSource(m.Source) || !validAddress(m.Player) || m.Stake == 0 {
			return nil, invalid("invalid deposit")
		}
		return m.Player, nil
	case *MessageSettleAuction:
		if tx.MessageType != "settleAuction" || !validSource(m.Source) || !validAddress(m.Winner) || len(m.FinalizedBlock) != 32 || bytes.Equal(m.FinalizedBlock, make([]byte, 32)) {
			return nil, invalid("invalid outcome")
		}
		return c.plugin.Settings.relayer, nil
	default:
		return nil, ErrInvalidMessageCast()
	}
}

func (c *Contract) read(key []byte) ([]byte, *PluginError) {
	r, e := c.plugin.StateRead(c, &PluginStateReadRequest{Keys: []*PluginKeyRead{{Key: key}}})
	if e != nil {
		return nil, e
	}
	if r.GetError() != nil {
		return nil, r.Error
	}
	if len(r.GetResults()) != 1 || len(r.Results[0].Entries) != 1 {
		return nil, invalid("incomplete state read")
	}
	return r.Results[0].Entries[0].Value, nil
}

func (c *Contract) CheckTx(r *PluginCheckRequest) *PluginCheckResponse {
	m, e := FromAny(r.Tx.Msg)
	if e != nil {
		return &PluginCheckResponse{Error: e}
	}
	addr, e := c.signer(r.Tx, m, r.Height)
	if e != nil {
		return &PluginCheckResponse{Error: e}
	}
	raw, e := c.read(KeyForFeeParams())
	if e != nil {
		return &PluginCheckResponse{Error: e}
	}
	fees := new(FeeParams)
	if e = Unmarshal(raw, fees); e != nil {
		return &PluginCheckResponse{Error: e}
	}
	if r.Tx.Fee < fees.SendFee {
		return &PluginCheckResponse{Error: ErrTxFeeBelowStateLimit()}
	}
	return &PluginCheckResponse{AuthorizedSigners: [][]byte{addr}}
}

// A transition stages all debits, credits and auction state before one FSM write.
// Cache by key so that a relayer who is also a player can pay fees and receive a payout.
type transition struct {
	read     func([]byte) ([]byte, *PluginError)
	write    PluginStateWriteRequest
	accounts map[string]*Account
	pools    map[uint64]*Pool
	height   uint64
}

func (t *transition) load(key []byte, m proto.Message) *PluginError {
	raw, e := t.read(key)
	if e != nil {
		return e
	}
	return Unmarshal(raw, m)
}

func (t *transition) set(key []byte, m proto.Message) *PluginError {
	v, e := Marshal(m)
	if e != nil {
		return e
	}
	t.write.Sets = append(t.write.Sets, &PluginSetOp{Key: key, Value: v})
	return nil
}

func (t *transition) account(addr []byte) (*Account, *PluginError) {
	if a := t.accounts[string(addr)]; a != nil {
		return a, nil
	}
	a := new(Account)
	if e := t.load(KeyForAccount(addr), a); e != nil {
		return nil, e
	}
	a.Address = addr
	t.accounts[string(addr)] = a
	return a, nil
}

func (t *transition) pool(id uint64) (*Pool, *PluginError) {
	if p := t.pools[id]; p != nil {
		return p, nil
	}
	p := new(Pool)
	if e := t.load(KeyForFeePool(id), p); e != nil {
		return nil, e
	}
	p.Id = id
	t.pools[id] = p
	return p, nil
}

func add(balance *uint64, n uint64) *PluginError {
	if n > math.MaxUint64-*balance {
		return ErrInvalidAmount()
	}
	*balance += n
	return nil
}

func debit(a *Account, n, height uint64) *PluginError {
	var locked uint64
	if height < a.VestingEndHeight {
		locked = a.VestingAmount
		if height >= a.VestingStartHeight && height >= a.VestingCliffHeight {
			hi, lo := bits.Mul64(a.VestingAmount, height-a.VestingStartHeight)
			vested, _ := bits.Div64(hi, lo, a.VestingEndHeight-a.VestingStartHeight)
			locked -= vested
		}
	}
	if a.Amount < n || a.Amount-n < locked {
		return ErrInsufficientFunds()
	}
	a.Amount -= n
	return nil
}

func (t *transition) transferToPool(addr []byte, id, n uint64) *PluginError {
	a, e := t.account(addr)
	if e != nil {
		return e
	}
	if e = debit(a, n, t.height); e != nil {
		return e
	}
	p, e := t.pool(id)
	if e != nil {
		return e
	}
	return add(&p.Amount, n)
}

func (t *transition) pay(addr []byte, n uint64) *PluginError {
	p, e := t.pool(auctionPoolID)
	if e != nil {
		return e
	}
	if p.Amount < n {
		return invalid("escrow pool underfunded")
	}
	a, e := t.account(addr)
	if e != nil {
		return e
	}
	p.Amount -= n
	return add(&a.Amount, n)
}

func (t *transition) open(m *MessageOpenAuction) *PluginError {
	old, e := t.read(auctionKey(m.Source))
	if e != nil {
		return e
	}
	if len(old) > 0 {
		return invalid("auction already exists")
	}
	due := expiryKey(m.Expiry, m.Source)
	t.write.Sets = append(t.write.Sets, &PluginSetOp{Key: due, Value: m.Source})
	return t.set(auctionKey(m.Source), &Auction{Terms: m})
}

func (t *transition) active(source []byte) (*Auction, *PluginError) {
	a := new(Auction)
	if e := t.load(auctionKey(source), a); e != nil {
		return nil, e
	}
	if a.Terms == nil || a.Status != Auction_OPEN {
		return nil, invalid("auction is not open")
	}
	return a, nil
}

func (t *transition) join(m *MessageJoinAuction) *PluginError {
	a, e := t.active(m.Source)
	if e != nil {
		return e
	}
	if t.height >= a.Terms.Expiry || m.Stake != a.Terms.Stake {
		return invalid("deposit outside auction terms")
	}
	var bit uint32
	switch {
	case bytes.Equal(m.Player, a.Terms.First):
		bit = 1
	case bytes.Equal(m.Player, a.Terms.Second):
		bit = 2
	default:
		return invalid("unknown player")
	}
	if a.Deposits&bit != 0 {
		return invalid("already joined")
	}
	if e = t.transferToPool(m.Player, auctionPoolID, m.Stake); e != nil {
		return e
	}
	a.Deposits |= bit
	return t.set(auctionKey(m.Source), a)
}

func (t *transition) finish(a *Auction) *PluginError {
	t.write.Deletes = append(t.write.Deletes, &PluginDeleteOp{Key: expiryKey(a.Terms.Expiry, a.Terms.Source)})
	return t.set(auctionKey(a.Terms.Source), a)
}

func (t *transition) settle(m *MessageSettleAuction) *PluginError {
	a, e := t.active(m.Source)
	if e != nil {
		return e
	}
	if t.height >= a.Terms.Expiry || a.Deposits != 3 {
		return invalid("auction expired or deposits missing")
	}
	if !bytes.Equal(m.Winner, a.Terms.First) && !bytes.Equal(m.Winner, a.Terms.Second) {
		return invalid("winner must be a player")
	}
	if e = t.pay(m.Winner, 2*a.Terms.Stake); e != nil {
		return e
	}
	a.Winner = m.Winner
	a.FinalizedBlock = m.FinalizedBlock
	a.Status = Auction_SETTLED
	return t.finish(a)
}

func (t *transition) refund(source []byte) *PluginError {
	a, e := t.active(source)
	if e != nil {
		return e
	}
	if a.Terms.Expiry > t.height {
		return invalid("inconsistent expiry index")
	}
	for i, addr := range [][]byte{a.Terms.First, a.Terms.Second} {
		if a.Deposits&(1<<i) != 0 {
			if e = t.pay(addr, a.Terms.Stake); e != nil {
				return e
			}
		}
	}
	a.Status = Auction_REFUNDED
	return t.finish(a)
}

func (c *Contract) transition(height uint64) *transition {
	return &transition{height: height, read: c.read, accounts: make(map[string]*Account), pools: make(map[uint64]*Pool)}
}

func (c *Contract) commit(t *transition) *PluginError {
	for _, k := range slices.Sorted(maps.Keys(t.accounts)) {
		a := t.accounts[k]
		if e := t.set(KeyForAccount(a.Address), a); e != nil {
			return e
		}
	}
	for _, id := range slices.Sorted(maps.Keys(t.pools)) {
		if e := t.set(KeyForFeePool(id), t.pools[id]); e != nil {
			return e
		}
	}
	r, e := c.plugin.StateWrite(c, &t.write)
	if e != nil {
		return e
	}
	return r.Error
}

func (c *Contract) DeliverTx(r *PluginDeliverRequest) *PluginDeliverResponse {
	msg, e := FromAny(r.Tx.Msg)
	if e != nil {
		return &PluginDeliverResponse{Error: e}
	}
	payer, e := c.signer(r.Tx, msg, r.Height)
	if e != nil {
		return &PluginDeliverResponse{Error: e}
	}
	t := c.transition(r.Height)
	if e = t.transferToPool(payer, r.Tx.ChainId, r.Tx.Fee); e != nil {
		return &PluginDeliverResponse{Error: e}
	}
	switch m := msg.(type) {
	case *MessageOpenAuction:
		e = t.open(m)
	case *MessageJoinAuction:
		e = t.join(m)
	case *MessageSettleAuction:
		e = t.settle(m)
	}
	if e == nil {
		e = c.commit(t)
	}
	return &PluginDeliverResponse{Error: e}
}

func (c *Contract) EndBlock(r *PluginEndRequest) *PluginEndResponse {
	// Earliest deadlines come first (big-endian height). Bound work per block;
	// any backlog remains in the index and is processed in subsequent blocks.
	resp, err := c.plugin.StateRead(c, &PluginStateReadRequest{Ranges: []*PluginRangeRead{{Prefix: JoinLenPrefix(expiryPrefix), Limit: 16}}})
	if err != nil {
		return &PluginEndResponse{Error: err}
	}
	if resp.GetError() != nil {
		return &PluginEndResponse{Error: resp.Error}
	}
	if len(resp.GetResults()) != 1 {
		return &PluginEndResponse{Error: invalid("incomplete expiry scan")}
	}
	t := c.transition(r.Height)
	for _, entry := range resp.Results[0].Entries {
		// 2-byte prefix, length byte, 8-byte height, length byte, 28-byte source.
		if len(entry.Key) != 40 || len(entry.Value) != 28 {
			return &PluginEndResponse{Error: invalid("invalid expiry key")}
		}
		if binary.BigEndian.Uint64(entry.Key[3:11]) > r.Height {
			break
		}
		if err = t.refund(entry.Value); err != nil {
			return &PluginEndResponse{Error: err}
		}
	}
	if len(t.write.Deletes) > 0 {
		err = c.commit(t)
	}
	return &PluginEndResponse{Error: err}
}
