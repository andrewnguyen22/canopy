package contract

import (
	"encoding/hex"
	"google.golang.org/protobuf/encoding/protojson"
	"log"
	"net/http"
)

// The response is committed state. Protobuf JSON encodes bytes as base64 and uint64s as strings.
func (p *Plugin) StartRPCServer() {
	if p.config.RPCAddress == "" {
		return
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /auction/{source}", func(w http.ResponseWriter, r *http.Request) {
		source, err := hex.DecodeString(r.PathValue("source"))
		if err != nil || !validSource(source) {
			http.Error(w, "invalid source", 400)
			return
		}
		res, e := p.QueryState(0, &PluginStateReadRequest{Keys: []*PluginKeyRead{{Key: auctionKey(source)}}})
		if e != nil || res.GetError() != nil || len(res.GetResults()) != 1 || len(res.Results[0].Entries) != 1 {
			http.Error(w, "state read failed", 503)
			return
		}
		raw := res.Results[0].Entries[0].Value
		if len(raw) == 0 {
			http.NotFound(w, r)
			return
		}
		a := new(Auction)
		if Unmarshal(raw, a) != nil {
			http.Error(w, "invalid stored auction", 500)
			return
		}
		data, err := (protojson.MarshalOptions{EmitDefaultValues: true}).Marshal(a)
		if err != nil {
			http.Error(w, "encoding failed", 500)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(data)
	})
	log.Printf("Auction RPC listening on %s", p.config.RPCAddress)
	if err := http.ListenAndServe(p.config.RPCAddress, mux); err != nil {
		log.Print(err)
	}
}
