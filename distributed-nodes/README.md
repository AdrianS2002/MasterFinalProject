# Running the distributed PSO locally

From `blockchain-api`, start a dedicated Hardhat development node. The optional mining interval lets block deadlines advance even when workers stop submitting transactions.

```powershell
$env:PSO_BLOCK_INTERVAL_MS = '2000'
npx hardhat node
```

In a second terminal in `blockchain-api`, deploy the simulation. These settings give four CSV consumption points two clusters and three iterations.

```powershell
$env:PSO_NODES = '4'
$env:PSO_CLUSTER_SIZE = '2'
$env:PSO_ROUNDS = '3'
$env:PSO_TIMEOUT_BLOCKS = '100'
$env:PSO_SKIP_DB = '1'
npx hardhat run scripts/deploy.js --network localhost
```

For automatic worker selection, clear both `PSO_SKIP_DB` and `PSO_NODES` with `Remove-Item Env:PSO_SKIP_DB, Env:PSO_NODES -ErrorAction SilentlyContinue` before deploying. MySQL must already contain assigned consumption points. Each assigned `Node N` uses CSV profile row N and its owner's funded Hardhat account. Deployment updates those node addresses in place, preserving assignments and locations. An explicit `PSO_NODES` with MySQL enabled retains the existing seeding behavior that replaces node records. With MySQL skipped, the default is one worker per CSV profile. Deployment writes the manifest and profiles to `distributed-nodes/deployment`. Set `PSO_OUTPUT` to keep multiple deployments.

From the repository root, run the workers with Python 3.11 or later.

```powershell
python -m venv distributed-nodes/.venv
distributed-nodes/.venv/Scripts/python -m pip install -r distributed-nodes/requirements.txt
distributed-nodes/.venv/Scripts/python distributed-nodes/run_distributed_pso.py
```

The launcher derives the standard public Hardhat development accounts by default. Use `--keys PATH` to supply a private JSON array of keys in registration order. Each child gets its own key. The launcher only starts and waits for processes. To run a consumption point separately, supply its key through `PSO_PRIVATE_KEY` and run `worker.py --manifest PATH --rpc URL` with the same interpreter. The worker reads its own CSV relative to the manifest. The ABI files come from the sibling `blockchain-api/artifacts` directory.

## Round and timeout semantics

With no override, deployment compares balanced cluster counts and picks the layout with the lowest estimated total round gas under the closing-transaction budget. The default ceiling is 8,000,000 gas. Set `PSO_MAX_CLOSING_GAS` to change it, or `PSO_MULTI_CLUSTER=1` to require at least two clusters when three or more workers are registered. Set either `PSO_CLUSTER_COUNT` for an exact count or `PSO_CLUSTER_SIZE` for a maximum number of workers per cluster. A manual override emits a warning when its estimate exceeds the budget. Ten workers and three clusters produce sizes 4, 3, and 3. The manifest records the layout, estimates, and ceiling.

The empirical estimates cover the 24-hour CSV profiles and the path where the largest cluster reports last. Benchmark again when changing the contracts, schedule horizon, or chain configuration. To measure actual gas with the same deterministic PSO draws across layouts, run this from `blockchain-api` on Hardhat's in-memory network.

```powershell
$env:PSO_BENCH_WORKERS = '10'
$env:PSO_BENCH_COUNTS = '1,2,3,5,10'
$env:PSO_BENCH_ROUNDS = '3'
npx hardhat run scripts/benchmark_clusters.js
```

The table reports peak closing-transaction gas, maximum total gas across the measured rounds, and frozen final cost. Round totals cover submission transactions. Each cluster calculates its local social guide and sends raw per-hour weighted sums and weight totals to the grid. The global contract divides after summing both arrays across clusters. A slot with zero total weight uses the fallback of 5.

Rounds are numbered zero through `maxIterations - 1`. Round zero signals initialization with a zero reference vector. Each worker starts from its deployed profile. Subsequent rounds use the completed cluster's best plan as the PSO social term and the global best plan in the Solidity objective. Workers compute velocity and position off-chain. The node contract checks the signer and flexibility bounds, scores the candidate and forwards its personal best to the cluster.

Each accepted submission is recorded once per round. The last submission aggregates the cluster, and the last cluster report aggregates the grid and either starts another round or freezes the final cost. The signed objective can give a credit. The requested unsigned `GlobalPlanUpdated` event carries the signed cost's 256-bit representation. Use `BigInt.asIntN(256, value)` or read the signed `bestGlobalCost()` getter to interpret a credit. Signed export values in the unsigned reference vector use the same encoding.

On restart, a worker reads the current round's event from chain logs and checks the recorded submission before signing. After the block deadline, any account can call `closeExpired(round)`. Each live worker checks all clusters so a whole cluster may go offline. Missing participants contribute their previous personal best, including their initial profile in round zero. Timeout progress requires mined blocks and at least one sender. A completely idle automining-only Hardhat chain needs interval mining or externally mined blocks.

## Tests

Run `npx hardhat test` inside `blockchain-api` for an isolated in-memory chain. For HTTP verification, start a separate local Hardhat node and run `npx hardhat test --network localhost`. Set `RPC_URL` if that node uses a different port. The timeout test mines blocks, so use a dedicated test chain.
