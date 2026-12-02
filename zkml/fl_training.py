"""One Flower FedAvg federation and one fixed-shape ONNX model per cluster."""
import argparse
import json
import os
from pathlib import Path

os.environ.setdefault("FLWR_TELEMETRY_ENABLED", "0")
import flwr as fl
import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper
import torch
from torch import nn

from .clustering import read_history

LOOKBACK, HORIZON = 192, 24


class LTSFLinear(nn.Module):
    def __init__(self):
        super().__init__()
        self.linear = nn.Linear(LOOKBACK, HORIZON)

    def forward(self, history):
        return self.linear(history)


def weights(model):
    return [p.detach().cpu().numpy().copy() for p in model.parameters()]


def load_weights(model, arrays):
    with torch.no_grad():
        for p, a in zip(model.parameters(), arrays, strict=True):
            if tuple(a.shape) != tuple(p.shape) or not np.isfinite(a).all():
                raise ValueError("Invalid cluster model update")
            p.copy_(torch.from_numpy(a))


class EnergyClient(fl.client.NumPyClient):
    def __init__(self, series):
        data = torch.tensor(series, dtype=torch.float32)
        if len(data) < LOOKBACK + HORIZON or not torch.isfinite(data).all():
            raise ValueError("Expected at least 216 finite hourly readings")
        self.windows = data.unfold(0, LOOKBACK + HORIZON, 1)
        self.model = LTSFLinear()

    def get_parameters(self, config):
        return weights(self.model)

    def fit(self, parameters, config):
        load_weights(self.model, parameters)
        optimizer = torch.optim.Adam(self.model.parameters(), lr=0.001)
        for batch in self.windows.split(64):
            optimizer.zero_grad()
            loss = nn.functional.mse_loss(self.model(batch[:, :LOOKBACK]), batch[:, LOOKBACK:])
            loss.backward()
            optimizer.step()
        return weights(self.model), len(self.windows), {}


def export(arrays, path):
    model = LTSFLinear().eval()
    load_weights(model, arrays)
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp.onnx")
    # LTSF-Linear is exactly Y = X W^T + b. Preserve the opset consumed by EZKL.
    weight, bias = weights(model)
    graph = helper.make_graph(
        [helper.make_node("Gemm", ["history", "weight", "bias"], ["forecast"], transB=1)],
        "LTSFLinear",
        [helper.make_tensor_value_info("history", TensorProto.FLOAT, [1, LOOKBACK])],
        [helper.make_tensor_value_info("forecast", TensorProto.FLOAT, [1, HORIZON])],
        [numpy_helper.from_array(weight, "weight"), numpy_helper.from_array(bias, "bias")])
    exported = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)], ir_version=7)
    onnx.checker.check_model(exported)
    onnx.save(exported, tmp)
    tmp.replace(path)


class ClusterFedAvg(fl.server.strategy.FedAvg):
    def __init__(self, members, output, seed=0):
        torch.manual_seed(seed)
        super().__init__(fraction_fit=1., fraction_evaluate=0., min_fit_clients=members,
                         min_available_clients=members, min_evaluate_clients=0, accept_failures=False,
                         initial_parameters=fl.common.ndarrays_to_parameters(weights(LTSFLinear())))
        self.members = members
        self.output = output

    def aggregate_fit(self, server_round, results, failures):
        if failures or len(results) != self.members:
            raise RuntimeError("Incomplete cluster training round")
        params, metrics = super().aggregate_fit(server_round, results, failures)
        if params is None:
            raise RuntimeError("Missing aggregate")
        export(fl.common.parameters_to_ndarrays(params), self.output)
        return params, metrics


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("assignments", type=Path)
    parser.add_argument("--base-port", type=int, default=8080)
    commands = parser.add_subparsers(dest="cmd", required=True)
    server = commands.add_parser("server")
    server.add_argument("cluster", type=int)
    server.add_argument("models", type=Path)
    server.add_argument("--rounds", type=int, default=3)
    client = commands.add_parser("client")
    client.add_argument("node")
    client.add_argument("history", type=Path)
    args = parser.parse_args()
    members = json.loads(args.assignments.read_text())["assignments"]
    group = args.cluster if args.cmd == "server" else members[args.node]
    address = f"127.0.0.1:{args.base_port + group}"
    if args.cmd == "server":
        size = list(members.values()).count(group)
        if not size or args.rounds < 1:
            parser.error("Expected a nonempty cluster and positive rounds")
        fl.server.start_server(server_address=address, config=fl.server.ServerConfig(num_rounds=args.rounds),
                               strategy=ClusterFedAvg(size, args.models / f"cluster-{group}.onnx"))
    else:
        fl.client.start_client(server_address=address,
                               client=EnergyClient(read_history(args.history)).to_client(), insecure=True)
