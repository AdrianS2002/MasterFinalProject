"""Launch one independent real-proof trading process per selected local worker."""
import argparse
from contextlib import ExitStack
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlparse

import requests
from dotenv import load_dotenv
from eth_account import Account

from .trading_runtime import ROOT, root_path
from .process_tree import stop_tree


def check_ollama():
    endpoint = os.environ.get("LLM_BASE_URL", "http://localhost:11434/v1").rstrip("/")
    if endpoint not in {"http://localhost:11434/v1", "http://127.0.0.1:11434/v1"}:
        raise ValueError("This launcher requires local Ollama on port 11434")
    response = requests.get(endpoint + "/models", timeout=5)
    response.raise_for_status()
    if os.getenv("LLM_MODEL", "qwen3.5:4b") != "qwen3.5:4b" or "qwen3.5:4b" not in {
        model["id"] for model in response.json()["data"]
    }:
        raise ValueError("Set LLM_MODEL=qwen3.5:4b and run ollama pull qwen3.5:4b")
    if os.getenv("ZK_MODE", "real") != "real":
        raise ValueError("Live trading requires ZK_MODE=real")


def worker_configs(args):
    manifest_path = root_path(os.getenv("PSO_MANIFEST", "distributed-nodes/deployment/manifest.json"))
    manifest = json.loads(manifest_path.read_text())
    nodes = manifest["nodes"]
    if len(nodes) < 2 or not manifest.get("trading", {}).get("market"):
        raise ValueError("Deploy a grid with two assigned workers and run deployForecasts.js first")
    assignments = json.loads(root_path(os.getenv("ZK_ASSIGNMENTS", "zkml/work/assignments.json")).read_text())["assignments"]
    bundles = root_path(os.getenv("ZK_BUNDLES", "zkml/work/bundles"))
    if not root_path(os.environ["ZK_PYTHON"]).is_file():
        raise ValueError("ZK_PYTHON must point to the Phase 2 Python interpreter")
    Account.enable_unaudited_hdwallet_features()
    configs = []
    for role, address, default_index, history in (
        ("seller", args.seller, 0, args.seller_history), ("buyer", args.buyer, 1, args.buyer_history)
    ):
        node = next((n for n in nodes if n["worker"].lower() == address.lower()), None) if address else nodes[default_index]
        if not node:
            raise ValueError(f"{role}: worker address missing from deployment")
        worker = node["worker"]
        index = node["accountIndex"]
        signer = Account.from_mnemonic("test test test test test test test test test test test junk",
                                       account_path=f"m/44'/60'/0'/0/{index}")
        if index < 1 or worker.lower() != signer.address.lower():
            raise ValueError(f"{role}: Hardhat signer does not match registered worker {worker}")
        group = assignments.get(worker)
        if type(group) is not int or group < 0:
            raise ValueError(f"No forecast group assigned to {worker}")
        bundle = bundles / f"cluster-{group}"
        for name in ("model.compiled", "settings.json", "pk.key", "vk.key", "kzg.srs"):
            if not (bundle / name).is_file():
                raise ValueError(f"Missing proving artifact: {bundle / name}")
        histories = root_path(os.getenv("ZK_HISTORIES", "zkml/work/local"))
        history = root_path(history) if history else histories / f"{worker}.csv"
        if not history.is_file():
            raise ValueError(f"Missing {role} consumption history: {history}")
        configs.append((worker, {"PSO_PRIVATE_KEY": signer.key.hex(), "ZK_HISTORY": str(history),
                                 "PSO_MANIFEST": str(manifest_path), "ZK_BUNDLE": str(bundle)}))
    if configs[0][0] == configs[1][0] or Path(configs[0][1]["ZK_HISTORY"]).samefile(configs[1][1]["ZK_HISTORY"]):
        raise ValueError("Use two distinct registered workers with their own history files")
    return configs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for role in ("seller", "buyer"):
        parser.add_argument("--" + role, help=f"Registered {role} worker address")
        parser.add_argument("--" + role + "-history", help="Private consumption CSV, relative to repository root")
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--show-availability", action="store_true")
    args = parser.parse_args()
    load_dotenv(ROOT / ".env")
    if not args.show_availability:
        check_ollama()
    for name in ("RPC_URL", "TRADING_API"):
        if urlparse(os.environ[name]).hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise ValueError(f"{name} must be local for the Hardhat test-key launcher")
    configs = worker_configs(args)
    processes = []
    with ExitStack() as cleanup:
        for worker, overrides in configs:
            print(f"Starting Qwen trading agent for {worker}", flush=True)
            command = [sys.executable, "-m", "agents.trading_agent"]
            if args.once:
                command.append("--once")
            if args.show_availability:
                command.append("--show-availability")
            child = subprocess.Popen(command, cwd=ROOT, env={**os.environ, **overrides})
            cleanup.callback(stop_tree, child)
            processes.append(child)
        while processes:
            for child in processes.copy():
                code = child.poll()
                if code is not None:
                    if code or not (args.once or args.show_availability):
                        raise RuntimeError(f"Agent {child.pid} exited with code {code}")
                    processes.remove(child)
            time.sleep(0.3)


if __name__ == "__main__":
    main()
