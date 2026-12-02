# Federated forecast experiments

Run the Python commands from the repository root with Python 3.11. Install `zkml/requirements.txt` in a dedicated environment. Real setup also uses a native `solc` executable on PATH (tested with 0.8.26). The existing distributed-worker environment signs Ethereum transactions.

## Local histories and clustered training

Each consumption point keeps a CSV with a numeric `consumption` column, one row per consecutive hour, oldest first. Use the same units and end-hour alignment across clients. The default clustering window requires 695 readings, training requires 216, and inference uses the last 192. The Phase 1 deployment CSV describes one day's PSO parameters and serves a different purpose.

1. On each client, run `python -m zkml.clustering summarize private.csv summaries/WORKER.json` with an existing output directory. Use the checksummed worker address from the deployment manifest in place of `WORKER`. Send only this summary file to the clustering coordinator.
2. At the coordinator, run `python -m zkml.clustering cluster summaries assignments.json`. This computes DTW on the downsampled weighted trend and phase-aligned daily and weekly averages. The output includes the medoid assignments, silhouette and inertia curve metrics.
3. Start one Flower server per selected cluster. For cluster zero run `python -m zkml.fl_training assignments.json server 0 models --rounds 3`. On each simulated client run `python -m zkml.fl_training assignments.json client WORKER private.csv`. The simulation uses loopback gRPC and a separate port per cluster. The coordinator receives the model parameters and training-window count used for FedAvg. A completed round exports `models/cluster-0.onnx`.

The clustering summaries and learned weights disclose aggregate information. The implementation provides local data handling and zero-knowledge inference; it makes no differential-privacy or secure-aggregation claim.

## Setup and proving

Use a fresh destination directory for each cluster setup and forecast. Models with different weights require different verifiers.

```powershell
$env:ZK_MODE = 'real'
python -m zkml.zk_prover setup models/cluster-0.onnx bundles/cluster-0 --srs PATH_TO_CEREMONY_SRS
python -m zkml.zk_prover prove bundles/cluster-0 private.csv local-public-output
python -m zkml.zk_prover verify bundles/cluster-0 local-public-output/proof.json
```

Supply an authenticated BN254 KZG SRS compatible with EZKL and logrows 13. Omitting `--srs` uses EZKL's public download. Setup emits the model-specific Solidity source and ABI alongside the circuit and keys. The optional `--solidity PATH` copies that generated verifier to the requested path. Keep the input and temporary witness on the consumption point. Only the proof and public forecast need to leave it.

The circuit exposes 24 fixed-point field elements. `forecast.json` includes their decimal integer representations, decoded consumption estimates, and verifier calldata. The proof establishes correct quantized inference under the registered model. Authenticating meter readings, their owner, and the forecast date would require additional circuit inputs or attestations.

`ZK_MODE=fast` uses ONNX Runtime and writes only `fast-forecast.json`. It supports numerical and training CI without producing a publishable proof.

## Grid integration

Deploy the Phase 1 grid first. From `blockchain-api`, set `PSO_MANIFEST`, `ZK_ASSIGNMENTS`, and `ZK_BUNDLES` to the manifest, assignments file, and parent of the cluster bundle directories. Run `npx hardhat run scripts/deployForecasts.js --network localhost` as the grid administrator. It deploys each generated verifier and assigns the corresponding model to every registered worker in a new `ForecastRegistry`.

Pass `--forecast-config path/to/forecast-config.json` to the existing `distributed-nodes/worker.py` entry point. Supply its usual manifest, RPC and signer. This invocation runs the prover locally and publishes one forecast. Paths in the following config are relative to the config file.

```json
{
  "registry": "DEPLOYED_REGISTRY_ADDRESS",
  "python": "../.venv/Scripts/python.exe",
  "bundle": "bundles/cluster-0",
  "history": "private.csv",
  "output": "forecast-001"
}
```

If publication fails after proving, set `"publish_existing": true` to retry the same public output. The registry verifies the proof against the sender's assigned model, stores a digest, and emits the verified field elements. The PSO round loop runs independently.

## Verification and fixture provenance

Run `python -m pytest -q zkml/tests` in real mode. The suite includes two independent Flower client processes, ONNX numerical parity, a fresh proof and local verification. For offline tests it generates a test-only SRS. Set `EZKL_SRS` to use a supplied ceremony SRS in the test. From `blockchain-api`, run `npx hardhat test test/ForecastProof.test.js` for the EVM checks or `npx hardhat test` for the complete suite.

The checked-in `contracts/Halo2Verifier.sol` and `test/fixtures/forecast.json` under `blockchain-api` were generated together from two synthetic clients and the bundled `zkml/fixtures/cluster-0.onnx`. That model's SHA-256 is `569dae7c41a037943dcc1ae3c0df107b6bd7dbed7d954701705f2d75f2acc30a`. The fixture uses EZKL 23.0.5 and a locally generated **test-only SRS**. For experiments with independent verification, deploy the verifier generated from your own trained cluster model and authenticated ceremony SRS.
