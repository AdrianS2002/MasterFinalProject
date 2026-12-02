import argparse
import json

import pytest

from agents.run_live_agents import worker_configs
from agents.trading_runtime import ROOT, root_path


def test_agent_paths_resolve_from_subdirectory(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    for relative in ("distributed-nodes/deployment/manifest.json", "zkml/.venv/Scripts/python.exe",
                     "zkml/work/bundles/cluster-0", "zkml/work/local/consumption.csv"):
        assert root_path(relative) == ROOT / relative
    assert root_path(tmp_path) == tmp_path


def test_pair_uses_registered_signers_assigned_models_and_distinct_histories(tmp_path, monkeypatch):
    from eth_account import Account

    workers = ["0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"]
    manifest = {"trading": {"market": "test"}, "nodes": [
        {"worker": worker, "accountIndex": index} for worker, index in zip(workers, (2, 1))]}
    for name, value in (("manifest", manifest), ("assignments", {"assignments": dict(zip(workers, [1, 0]))})):
        (tmp_path / name).write_text(json.dumps(value))
    for group, worker in enumerate(workers):
        (tmp_path / f"{worker}.csv").touch()
        bundle = tmp_path / f"cluster-{group}"
        bundle.mkdir()
        for name in ("model.compiled", "settings.json", "vk.key", "pk.key", "kzg.srs"):
            (bundle / name).touch()
    for key, path in {"PSO_MANIFEST": tmp_path / "manifest", "ZK_ASSIGNMENTS": tmp_path / "assignments",
                      "ZK_BUNDLES": tmp_path, "ZK_HISTORIES": tmp_path, "ZK_PYTHON": __file__}.items():
        monkeypatch.setenv(key, str(path))
    options = argparse.Namespace(seller=workers[1], buyer=workers[0], seller_history=None, buyer_history=None)
    configs = worker_configs(options)
    for group, (worker, config) in enumerate(configs):
        assert Account.from_key(config["PSO_PRIVATE_KEY"]).address == worker == workers[1 - group]
        assert config["ZK_BUNDLE"] == str(tmp_path / f"cluster-{group}")
        assert config["ZK_HISTORY"] == str(tmp_path / f"{worker}.csv")
    options.buyer = options.seller
    with pytest.raises(ValueError, match="distinct"):
        worker_configs(options)
