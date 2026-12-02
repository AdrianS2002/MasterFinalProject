"""Windows supervisor for a local Hardhat delivery horizon."""
import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time

import requests
import win32api
import win32con
import win32event
import winerror
import pywintypes
from dotenv import dotenv_values

from .run_live_agents import check_ollama
from .trading_runtime import ROOT, root_path
from .process_tree import stop_tree

API = ROOT / "blockchain-api"
UI = ROOT / "licentaFront"
STOP_NAME = "Local\\SmartGridStop-" + hashlib.sha256(os.path.normcase(str(ROOT)).encode()).hexdigest()[:20]


class StopRequested(Exception):
    pass


class Stack:
    def __init__(self, stop, env, cleanup):
        self.stop = stop
        self.env = env
        self.cleanup = cleanup
        self.services = []
        self.logs = ROOT / "agents/work/stack-logs"
        self.logs.mkdir(parents=True, exist_ok=True)

    def check(self):
        if win32event.WaitForSingleObject(self.stop, 250) == win32event.WAIT_OBJECT_0:
            raise StopRequested
        for label, process in self.services:
            if process.poll() is not None:
                raise RuntimeError(f"{label} exited with {process.returncode}; see {self.logs / (label + '.log')}")

    def spawn(self, label, command, cwd, service=False):
        logfile = self.logs / (label + ".log")
        print(f"Starting {label} (log: {logfile})", flush=True)
        with logfile.open("w", encoding="utf-8") as log:
            process = subprocess.Popen(command, cwd=cwd, env=self.env, stdout=log, stderr=subprocess.STDOUT,
                                       creationflags=subprocess.CREATE_NO_WINDOW)
            self.cleanup.callback(stop_tree, process)
        if service:
            self.services.append((label, process))
        else:
            while process.poll() is None:
                self.check()
            if process.returncode:
                raise RuntimeError(f"{label} failed; see {logfile}")

    def wait_ready(self, name, probe, timeout):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.check()
            try:
                if probe():
                    return
            except (requests.RequestException, ValueError):
                pass
        raise TimeoutError(f"{name} did not become ready; see {self.logs}")


def start(stop, args, cleanup):
    # Keep agent credentials out of the web server and Angular build environment.
    env = os.environ.copy()
    for key in ("PSO_PRIVATE_KEY", "LLM_API_KEY", "OPENAI_API_KEY"):
        env.pop(key, None)
    settings = dotenv_values(ROOT / ".env")
    for key in ("RPC_URL", "PSO_MANIFEST", "ZK_BUNDLES", "ZK_ASSIGNMENTS",
                "LLM_MODEL", "LLM_BASE_URL", "ZK_MODE", "DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD"):
        if settings.get(key):
            env.setdefault(key, settings[key])
    for key in ("LLM_MODEL", "LLM_BASE_URL", "ZK_MODE"):
        if key in env:
            os.environ.setdefault(key, env[key])
    check_ollama()
    env.setdefault("RPC_URL", "http://127.0.0.1:8545")
    if env["RPC_URL"] not in {"http://127.0.0.1:8545", "http://localhost:8545"}:
        raise ValueError("start_all requires RPC_URL on localhost:8545")
    env["PORT"] = "3000"
    env["PSO_MANIFEST"] = str(root_path(env.get("PSO_MANIFEST", "distributed-nodes/deployment/manifest.json")))
    manifest = Path(env["PSO_MANIFEST"])
    if manifest.name != "manifest.json":
        raise ValueError("deploy.js writes manifest.json; use that filename in PSO_MANIFEST")
    env["PSO_OUTPUT"] = str(manifest.parent)
    env["ZK_ASSIGNMENTS"] = str(root_path(env.get("ZK_ASSIGNMENTS", "zkml/work/assignments.json")))
    env["ZK_BUNDLES"] = str(root_path(env.get("ZK_BUNDLES", "zkml/work/bundles")))
    forecasts = Path(env["ZK_ASSIGNMENTS"]).is_file()
    if args.agents and not forecasts:
        raise ValueError(f"Prepare Phase 2 assignments and trained bundles first: {env['ZK_ASSIGNMENTS']}")
    if forecasts:
        groups = json.loads(Path(env["ZK_ASSIGNMENTS"]).read_text())["assignments"].values()
        for group in set(groups):
            for name in ("Halo2Verifier.sol", "settings.json"):
                artifact = Path(env["ZK_BUNDLES"]) / f"cluster-{group}" / name
                if not artifact.is_file():
                    raise FileNotFoundError(artifact)
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Install Node.js and add node to PATH")
    hardhat = [node, str(API / "node_modules/hardhat/internal/cli/cli.js")]
    ng = UI / "node_modules/@angular/cli/bin/ng.js"
    pso = ROOT / "distributed-nodes/.venv/Scripts/python.exe"
    for required in [Path(hardhat[1]), ng] + ([pso] if args.pso or args.agents else []):
        if not required.is_file():
            raise FileNotFoundError(required)
    for port in (8545, 3000, 4200):
        try:
            with socket.create_connection(("localhost", port), timeout=0.5):
                raise ValueError(f"Port {port} is already in use; stop its service before starting a fresh horizon")
        except OSError:
            pass

    stack = Stack(stop, env, cleanup)
    stack.spawn("hardhat", hardhat + ["node", "--hostname", "127.0.0.1", "--port", "8545"], API, True)
    def chain_ready():
        response = requests.post(env["RPC_URL"], timeout=2, json={
            "jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []})
        return int(response.json()["result"], 16) == 1337
    stack.wait_ready("Hardhat RPC", chain_ready, 60)
    stack.spawn("trading-tables", [node, "scripts/initTrading.js"], API)
    stack.spawn("deploy-grid", hardhat + ["run", "scripts/deploy.js", "--network", "localhost"], API)
    if args.pso or args.agents:
        stack.spawn("pso", [str(pso), "distributed-nodes/run_distributed_pso.py", "--manifest", str(manifest)], ROOT)
    if forecasts:
        stack.spawn("deploy-market", hardhat + ["run", "scripts/deployForecasts.js", "--network", "localhost"], API)
    else:
        print("Phase 2 assignments are absent. Starting the grid UI without a P2P market.", flush=True)
    stack.spawn("api", [node, "bin/www"], API, True)
    stack.wait_ready("Express", lambda: requests.get("http://localhost:3000/blockchain-api/", timeout=3).ok, 60)
    stack.spawn("angular", [node, str(ng), "serve", "--port", "4200"], UI, True)
    stack.wait_ready("Angular", lambda: requests.get("http://localhost:4200", timeout=3).ok, 180)
    if args.agents:
        stack.spawn("agents", [sys.executable, "-u", "-m", "agents.run_live_agents"], ROOT, True)
    print("Stack ready at http://localhost:4200 . Press Ctrl+C or run stop_all.ps1.", flush=True)
    while True:
        stack.check()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stop", action="store_true")
    parser.add_argument("--pso", action="store_true")
    parser.add_argument("--agents", action="store_true")
    args = parser.parse_args()
    if args.stop:
        try:
            event = win32event.OpenEvent(win32event.EVENT_MODIFY_STATE, False, STOP_NAME)
        except pywintypes.error as exc:
            if exc.winerror != winerror.ERROR_FILE_NOT_FOUND:
                raise
            print("No stack launcher is running for this checkout.")
            return
        finished = win32event.OpenEvent(win32con.SYNCHRONIZE, False, STOP_NAME + "-finished")
        win32event.SetEvent(event)
        if win32event.WaitForSingleObject(finished, 60000) != win32event.WAIT_OBJECT_0:
            raise TimeoutError("Timed out waiting for stack shutdown")
        print("Stack stopped.")
        return
    event = win32event.CreateEvent(None, True, False, STOP_NAME)
    if win32api.GetLastError() == winerror.ERROR_ALREADY_EXISTS:
        raise RuntimeError("This checkout already has a running launcher")
    finished = win32event.CreateEvent(None, True, False, STOP_NAME + "-finished")
    try:
        with ExitStack() as cleanup:
            start(event, args, cleanup)
    except (StopRequested, KeyboardInterrupt):
        print("Stack processes stopped.", flush=True)
    finally:
        win32event.SetEvent(finished)


if __name__ == "__main__":
    main()
