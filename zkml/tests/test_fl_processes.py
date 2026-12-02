"""Exercise Flower's gRPC path with a coordinator and two isolated clients."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys

import onnx


def test_separate_flower_clients(tmp_path):
    members = tmp_path / "assignments.json"
    members.write_text(json.dumps({"assignments": {"north": 0, "south": 0}}))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    root = Path(__file__).resolve().parents[2]
    cmd = [sys.executable, "-m", "zkml.fl_training", str(members), "--base-port", str(port)]
    env = {**os.environ, "FLWR_TELEMETRY_ENABLED": "0", "OMP_NUM_THREADS": "1"}
    models = tmp_path / "coordinator"
    processes = []
    with (tmp_path / "training.log").open("w+") as log:
        try:
            for name in ("server", "north", "south"):
                if name == "server":
                    args = ["server", "0", str(models), "--rounds", "1"]
                else:
                    directory = tmp_path / name
                    directory.mkdir()
                    history = directory / "private.csv"
                    history.write_text("consumption\n" + "\n".join(str(1 + i % 24) for i in range(240)))
                    args = ["client", name, str(history)]
                processes.append(subprocess.Popen(cmd + args, cwd=root, env=env, stdout=log, stderr=log))
            for proc in processes:
                if proc.wait(timeout=120) != 0:
                    log.seek(0)
                    raise AssertionError(log.read())
        finally:
            for proc in processes:
                if proc.poll() is None:
                    proc.kill()
                proc.wait()
    assert [p.name for p in models.iterdir()] == ["cluster-0.onnx"]
    onnx.checker.check_model(str(models / "cluster-0.onnx"))
