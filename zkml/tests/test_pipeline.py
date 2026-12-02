import asyncio
import json
import os

import flwr as fl
import ezkl
import numpy as np
import onnx
import onnxruntime as ort
import pytest
import torch

from zkml.clustering import cluster, summarize
from zkml.fl_training import ClusterFedAvg, EnergyClient, LTSFLinear, weights
from zkml.zk_prover import prove, setup, verify


def history(offset=0):
    hours = np.arange(24 * 42)
    return offset + 2 + np.sin(hours * 2 * np.pi / 24) + 0.3 * np.cos(hours * 2 * np.pi / 168)


def train_fixture(path):
    # Synthetic clients are instantiated separately. The strategy sees only FitRes.
    strategy = ClusterFedAvg(2, path)
    initial = fl.common.parameters_to_ndarrays(strategy.initial_parameters)
    updates, results = [], []
    for offset in (0, 1):
        params, count, metrics = EnergyClient(history(offset)).fit(initial, {})
        updates.append(params)
        results.append((None, fl.common.FitRes(fl.common.Status(fl.common.Code.OK, ""),
                        fl.common.ndarrays_to_parameters(params), count, metrics)))
    aggregate, _ = strategy.aggregate_fit(1, results, [])
    arrays = fl.common.parameters_to_ndarrays(aggregate)
    for a, left, right in zip(arrays, *updates):
        np.testing.assert_allclose(a, (left + right) / 2, rtol=1e-5, atol=1e-7)
    return arrays


def test_clustering():
    summaries = {str(i): summarize(history(x)) for i, x in enumerate([0, .01, 10, 10.01])}
    assert len(summaries["0"]["trend"]) == 28
    result = cluster(summaries)
    a, b, c, d = result["assignments"].values()
    assert a == b and c == d and a != c
    assert len(set(cluster({"a": summaries["0"], "b": summaries["0"]})["assignments"].values())) == 1
    with pytest.raises(ValueError):
        summarize(history()[:192])


def test_cluster_training_and_onnx(tmp_path):
    model = tmp_path / "cluster-0.onnx"
    w, b = train_fixture(model)
    onnx.checker.check_model(onnx.load(model))
    x = history()[-192:].astype(np.float32)[None, :]
    y = ort.InferenceSession(str(model)).run(None, {"history": x})[0]
    np.testing.assert_allclose(y, x @ w.T + b, atol=1e-5)
    assert y.shape == (1, 24)


def test_fast_mode(tmp_path, monkeypatch):
    monkeypatch.setenv("ZK_MODE", "fast")
    model, bundle, public = (tmp_path / n for n in ("model.onnx", "bundle", "public"))
    train_fixture(model)
    asyncio.run(setup(model, bundle))
    asyncio.run(prove(bundle, history(), public))
    assert [p.name for p in public.iterdir()] == ["fast-forecast.json"]
    assert len(json.loads((public / "fast-forecast.json").read_text())) == 24


@pytest.mark.skipif(os.getenv("ZK_MODE", "real") == "fast", reason="real proving is opt-in for fast CI")
def test_real_proof(tmp_path):
    model, bundle, public = (tmp_path / n for n in ("model.onnx", "bundle", "public"))
    train_fixture(model)
    srs = os.getenv("EZKL_SRS")
    if not srs:
        srs = str(tmp_path / "test-only.srs")
        ezkl.gen_srs(srs, 13)
    asyncio.run(setup(model, bundle, srs))
    settings = json.loads((bundle / "settings.json").read_text())
    args = settings["run_args"]
    assert [args[k].lower() for k in ("input_visibility", "param_visibility", "output_visibility")] == [
        "private", "fixed", "public"]
    assert settings["model_instance_shapes"] == [[1, 24]]
    asyncio.run(prove(bundle, history(), public))
    assert asyncio.run(verify(bundle, public / "proof.json"))
    forecast = json.loads((public / "forecast.json").read_text())
    expected = ort.InferenceSession(str(model)).run(None, {"history": history()[-192:].astype(np.float32)[None, :]})[0]
    np.testing.assert_allclose(forecast["forecast"], expected[0], atol=.25)
    assert sorted(p.name for p in public.iterdir()) == ["forecast.json", "proof.json"]
