"""Run the bridge integration tests on a disposable single-validator Canopy chain."""
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

APP = Path(__file__).resolve().parent
ROOT = APP.parent


def local_ports(count):
    sockets = []
    try:
        for _ in range(count):
            listener = socket.socket()
            listener.bind(("127.0.0.1", 0))
            sockets.append(listener)
        return [str(s.getsockname()[1]) for s in sockets]
    finally:
        for listener in sockets:
            listener.close()


def canopy_binary():
    binary = shutil.which(os.environ.get("CANOPY_BIN", "canopy"))
    if not binary:
        raise SystemExit("Set CANOPY_BIN to the canopy binary built from this fork.")
    return binary


def check_plugin_socket():
    # Canopy's upstream plugin launcher uses one host-wide socket and pidfile.
    pidfile = Path("/tmp/plugin/go-plugin.pid")
    if pidfile.exists():
        try:
            os.kill(int(pidfile.read_text().strip()), 0)
        except ProcessLookupError:
            pass
        else:
            raise SystemExit("A Go plugin is running. Run the demo on a separate host or in a container.")
    if Path("/tmp/plugin/plugin.sock").exists():
        raise SystemExit("The Canopy plugin socket is already in use.")


def prepare_canopy(binary, directory):
    node_dir = directory / "node"
    subprocess.run([binary, "--data-dir", str(node_dir), "--nickname", "demo",
                    "--password", secrets.token_hex(16), "auto-complete", "generate"],
                   cwd=ROOT, stdout=subprocess.DEVNULL, check=True)
    cfgfile = node_dir / "config.json"
    genesisfile = node_dir / "genesis.json"
    cfg = json.loads(cfgfile.read_text())
    genesis = json.loads(genesisfile.read_text())
    env = os.environ.copy()
    for role in ["RELAYER_KEY", "FIRST_KEY", "SECOND_KEY"]:
        key = directory / role
        key.write_text((secrets.randbelow(2**251) + 1).to_bytes(32, "big").hex())
        key.chmod(0o600)
        addr = subprocess.check_output([str(APP / "auction-sign"), "address"],
                                       env={**env, "CANOPY_KEY_FILE": str(key)}, text=True).strip()
        genesis["accounts"].append({"address": addr[2:], "amount": 100_000_000})
        env[role] = str(key)
        if role == "RELAYER_KEY":
            cfg["pluginConfig"] = {"auctionRelayer": addr}

    rpc, admin, p2p, plugin, profile = local_ports(5)
    url = "http://127.0.0.1:" + rpc
    cfg.update(plugin="go", headless=True, autoUpdate=False, metricsEnabled=False,
               runVDF=False, networkID=1, chainId=1, dialPeers=[], rpcPort=rpc, adminPort=admin,
               profilingPort=profile, rpcURL=url, adminRPCUrl="http://127.0.0.1:" + admin,
               listenAddress="127.0.0.1:" + p2p, externalAddress="tcp://127.0.0.1:" + p2p,
               rootChain=[{"chainId": 1, "url": url}], newHeightTimeoutMS=250, commitTimeoutMS=200)
    for stage in ["election", "electionVote", "propose", "proposeVote", "precommit", "precommitVote"]:
        cfg[stage + "TimeoutMS"] = 200
    cfgfile.write_text(json.dumps(cfg))
    genesisfile.write_text(json.dumps(genesis))
    env.update(CANOPY_E2E="1", CANOPY_RPC=url, PLUGIN_RPC="http://127.0.0.1:" + plugin,
               AUCTION_RPC_ADDRESS="127.0.0.1:" + plugin)
    return node_dir, env, url


def run(directory):
    binary = canopy_binary()
    check_plugin_socket()
    node_dir, env, url = prepare_canopy(binary, directory)
    log_path = directory / "canopy.log"
    with log_path.open("w") as log:
        node = subprocess.Popen([binary, "--data-dir", str(node_dir), "start"], cwd=ROOT,
                                env=env, stdout=log, stderr=subprocess.STDOUT)
        try:
            for _ in range(120):
                if node.poll() is not None:
                    raise RuntimeError("Canopy exited during startup")
                try:
                    with urllib.request.urlopen(url + "/v1/query/height", data=b"{}", timeout=1) as result:
                        if json.load(result)["height"] >= 2:
                            break
                except OSError:
                    pass
                time.sleep(0.5)
            else:
                raise RuntimeError("Canopy failed to reach height 2")
            subprocess.run(["npm", "test"], cwd=APP, env=env, check=True)
        except Exception:
            print(log_path.read_text()[-2500:], file=sys.stderr)
            raise
        finally:
            if node.poll() is None:
                node.terminate()
                try:
                    node.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    node.kill()
                    node.wait()


if __name__ == "__main__":
    subprocess.run(["go", "build", "-o", "go-plugin", "."], cwd=ROOT / "plugin/go", check=True)
    subprocess.run(["go", "build", "-o", str(APP / "auction-sign"), "./cmd/auction-sign"],
                   cwd=ROOT / "plugin/go", check=True)
    with tempfile.TemporaryDirectory(prefix="canopy-auction-") as temp:
        run(Path(temp))
