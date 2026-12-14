"""Run a persistent local Canopy node with funded demo participants."""
import json
import os
from pathlib import Path
import subprocess
import sys
from urllib.parse import urlsplit

APP = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP))
from demo import ROOT, canopy_binary, check_plugin_socket, prepare_canopy

if __name__ == "__main__":
    binary = canopy_binary()
    check_plugin_socket()
    os.umask(0o077)
    directory = Path(os.environ.get("CANOPY_DEMO_DIR", APP / ".cache/web-canopy")).resolve()
    directory.mkdir(parents=True, exist_ok=True)
    config_file = directory / "network.json"
    if not config_file.exists():
        if any(directory.iterdir()):
            sys.exit("Choose a fresh directory or resume with an existing network.json.")
        _, env, rpc = prepare_canopy(binary, directory)
        players = {}
        for role, variable in [("relay", "RELAYER_KEY"), ("Alice", "FIRST_KEY"), ("Bob", "SECOND_KEY")]:
            key = directory / (role + ".key")
            Path(env[variable]).rename(key)
            players[role] = subprocess.check_output(
                [str(APP / "auction-sign"), "address"], text=True,
                env={**os.environ, "CANOPY_KEY_FILE": str(key)}).strip()
        config = dict(canopyRpc=rpc, pluginRpc=env["PLUGIN_RPC"], players=players,
                      canopyNetwork=1, canopyChain=1, fee="10000")
        config_file.write_text(json.dumps(config, indent=2))
    config = json.loads(config_file.read_text())
    os.chdir(ROOT)
    os.environ["AUCTION_RPC_ADDRESS"] = urlsplit(config["pluginRpc"]).netloc
    os.execl(binary, binary, "--data-dir", str(directory / "node"), "start")
