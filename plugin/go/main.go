package main

import (
	"context"
	"github.com/canopy-network/go-plugin/contract"
	"os"
	"os/signal"
	"syscall"
)

func main() {
	// start the plugin and capture the running instance
	config := contract.DefaultConfig()
	if addr, ok := os.LookupEnv("AUCTION_RPC_ADDRESS"); ok {
		config.RPCAddress = addr
	}
	plugin := contract.StartPlugin(config)
	// start the plugin's own HTTP server exposing custom, chain-specific RPC endpoints
	go plugin.StartRPCServer()
	// create a cancellable context that listens for kill signals
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()
}
