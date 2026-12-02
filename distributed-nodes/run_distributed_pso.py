"""Launch independent local Hardhat workers. Each child receives a single key."""
import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

from eth_account import Account

ROOT = Path(__file__).resolve().parent


async def launch(args):
    nodes = json.loads(args.manifest.read_text())["nodes"]
    count = len(nodes) if args.nodes is None else args.nodes
    if not 1 <= count <= len(nodes):
        raise ValueError("Requested worker count outside the deployment")
    if args.keys:
        keys = json.loads(args.keys.read_text())
    else:
        Account.enable_unaudited_hdwallet_features()
        mnemonic = "test test test test test test test test test test test junk"
        keys = [Account.from_mnemonic(
            mnemonic, account_path=f"m/44'/60'/0'/0/{node.get('accountIndex', i + 1)}"
        ).key.hex() for i, node in enumerate(nodes[:count])]
    processes = []
    try:
        for i, node in enumerate(nodes[:count]):
            if Account.from_key(keys[i]).address != node["worker"]:
                raise ValueError(f"Key does not match registered worker {i+1}")
            process = await asyncio.create_subprocess_exec(
                sys.executable, str(ROOT / "worker.py"), "--manifest", str(args.manifest),
                "--rpc", args.rpc, env={**os.environ, "PSO_PRIVATE_KEY": keys[i]})
            processes.append(process)
        for done in asyncio.as_completed([p.wait() for p in processes]):
            if await done:
                raise RuntimeError("Worker exited with an error")
    finally:
        for process in processes:
            if process.returncode is None:
                process.terminate()
        await asyncio.gather(*(p.wait() for p in processes))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, default=ROOT / "deployment/manifest.json")
    parser.add_argument("--rpc", default=os.getenv("RPC_URL", "http://127.0.0.1:8545"))
    parser.add_argument("--keys", type=Path, help="Private JSON array in registration order")
    parser.add_argument("--nodes", type=int)
    asyncio.run(launch(parser.parse_args()))
