# Running the smart-grid trading simulator

One deployment covers **one 24-hour delivery horizon**. Each assigned consumption point has a database owner, a Phase 1 node contract, a funded worker signer, a local PSO profile and a separate private hourly consumption history. The owner logs into Angular. The agent signs with the worker key recorded in the deployment manifest. A legacy owner's address can differ from its worker address.

| Component | Reads | Writes |
|---|---|---|
| PSO worker | Local profile, iteration events and cluster schedule | Signed particle updates until the grid finalizes |
| Forecast client | Private consumption history and its cluster's model | Public 24-hour forecast and Halo2 proof |
| LangGraph agent | Owner policy, finalized personal-best schedule, simulated battery charge, forecast, day-ahead prices and P2P orders | Signed orders, tool outcomes, decision summaries and transaction receipts |
| P2P contract | Phase 1 worker registration, Phase 2 model assignment, proof instances and hourly energy bounds | Price/time-priority trades and remaining orders |
| Express and Angular | Owner assignments in MySQL, authenticated worker logs, chain trade events | Owner policy text and enforceable signing limits |

## Start the local Windows stack

From the repository root, install the environments and JavaScript dependencies described in section 1. Install the current agent requirements in the agent environment. The Windows supervisor uses pywin32 to coordinate shutdown across terminals. Keep MySQL80 and Ollama running. Install the model once with `ollama pull qwen3.5:4b`. On a fresh checkout, copy `.env.example` to `.env` and keep the latter private. Relative manifest, interpreter, bundle and CSV paths in agent configuration start at the repository root.

```powershell
& .\agents\.venv\Scripts\python.exe -m pip install -r agents/requirements.txt
# Start a fresh chain, deploy the assigned grid, finish PSO, then serve the API and UI
powershell -NoProfile -ExecutionPolicy Bypass -File .\start_all.ps1 -RunPSO
```

Open `http://localhost:4200`. The process-scoped execution policy works on Windows installations that disable local scripts by default. Each startup begins a new local chain and updates the manifest and contract addresses in the configured MySQL database. The default roster comes from assigned consumption points. Keep the launcher terminal open. Ctrl+C or the following command in another terminal ends the owned processes. MySQL and Ollama are managed separately.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\stop_all.ps1
```

With no switches, the grid starts at round 0 and waits for workers. The launcher also deploys the verifiers and P2P market whenever `zkml/work/assignments.json` exists. To use the full trading stack, prepare the assigned models and bundles as described in section 2. Store each selected worker's private hourly consumption CSV at `zkml/work/local/<checksummed-worker-address>.csv`. Set `ZK_ASSIGNMENTS`, `ZK_BUNDLES`, or `ZK_HISTORIES` to use other locations. Then use this command **instead of** the previous startup command:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\start_all.ps1 -RunAgents
```

`-RunAgents` includes PSO finalization and starts two independent Ollama workers. The pair defaults to the first two registered workers in manifest order. The launcher derives and checks each local test signer using its manifest account index and selects its assigned model from the clustering results. Workers hold until their owners save policies. Supply, demand and crossing prices determine whether they trade. Read service output under `agents/work/stack-logs/`.

To start the pair on an **already running** deployment with a finalized grid, market, and API:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\agents\run_live_agents.ps1
```

Use `-Seller` and `-Buyer` with registered addresses to select other participants, `-SellerHistory` and `-BuyerHistory` for explicit per-worker CSV paths, or `-Once` to run a single cycle. Owner policies control each agent's actual side. For one worker, the agent CLI also accepts the root `.env` with a registered local test key or an explicit private `--env` file.

For a reproducible matched trade **without preparing private histories or training a persistent deployment**, run the isolated synthetic test. It exercises local Qwen, real EZKL proving, on-chain verification and the trade API:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\agents\run_local_trade.ps1
```

### Diagnose a trading worker

On a running Phase 3 stack, print each worker's exact on-chain bid and ask limits. This command proves the local forecast and reads the market at the reported block. It exits without submitting orders.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\agents\run_live_agents.ps1 -ShowAvailability
```

Array index 0 is midnight. A limit of 4 means 0.04 kWh. The agent further excludes previously committed hours and asks below the owner's battery reserve. The model selects an eligible side and hour, supplies a price in RON/kWh and can specify a smaller quantity. The signing tool checks the policy and contract again before broadcasting. An all-zero forecast-backed envelope leads to a hold.

The Owner market lists the signed-in user's consumption points and their registered signers. A legacy owner's wallet can differ from the worker signer. Separate browser profiles allow simultaneous sessions for different owners. Changing accounts in a shared browser profile refreshes its other tabs.

After a successful live `agents/run_local_trade.ps1` run, open `http://localhost:4200/trade-demo` with the Angular development server running. This separate dashboard reads the last verified synthetic fill and both signed receipts. Your deployment's **Market → Peer-to-peer** tab continues to show its own order book.

Use `powershell -NoProfile -ExecutionPolicy Bypass -File .\agents\run_local_trade.ps1 -Dashboard` to run a fresh demo and serve its report at `http://localhost:4300/trade-demo` in the same terminal.

## 1. Start the grid

The PowerShell examples start at the repository root unless a block begins with `Set-Location`. Use Python 3.11, the project's installed Node dependencies, and a local MySQL database initialized from `blockchain-api/resources/dsrl-licenta-dsrl.sql` with consumption points assigned to users. Use a copy of the database for experiments. Install missing JavaScript dependencies with `npm ci` in each of `blockchain-api` and `licentaFront`. For a new Python installation, create the three environments once.

```powershell
python -m venv distributed-nodes/.venv
python -m venv zkml/.venv
python -m venv agents/.venv
& .\distributed-nodes\.venv\Scripts\python.exe -m pip install -r distributed-nodes/requirements.txt
& .\zkml\.venv\Scripts\python.exe -m pip install -r zkml/requirements.txt
& .\agents\.venv\Scripts\python.exe -m pip install -r agents/requirements.txt
```

In one terminal start a chain and leave it running.

```powershell
Set-Location blockchain-api
npx hardhat node
```

In a second terminal initialize the trading tables and deploy the grid. The automatic roster preserves assigned point IDs. The manifest contains the day-ahead market address required by Phase 3. If an earlier deployment lacks `dayAhead`, deploy with this version before proceeding.

```powershell
Set-Location blockchain-api
Remove-Item Env:PSO_SKIP_DB, Env:PSO_NODES -ErrorAction SilentlyContinue
$env:PSO_ROUNDS = '3'
node scripts/initTrading.js
npx hardhat run scripts/deploy.js --network localhost
Set-Location ..
& .\distributed-nodes\.venv\Scripts\python.exe distributed-nodes/run_distributed_pso.py
$manifest = Get-Content distributed-nodes/deployment/manifest.json -Raw | ConvertFrom-Json
$manifest.nodes | Format-Table worker, owner, node
```

The registry, policy API and agents all use this roster. Set `DB_HOST`, `DB_USER`, `DB_PASSWORD` and `DB_NAME` consistently for a non-default database. The Phase 1 guide covers cluster sizing, profiles and missing-worker timeouts. [Phase 1 guide](distributed-nodes/README.md)

## 2. Train and deploy the forecast models

Use hourly local CSV files with a `consumption` column in **kWh**, oldest reading first, aligned across workers. Allow at least 695 hours per worker for the standard clustering window. Supply each worker's own file path and exact checksummed manifest address. The short CSV exported by the PSO deployment contains a different dataset.

```powershell
$zk = (Resolve-Path .\zkml\.venv\Scripts\python.exe).Path
$env:Path = (Resolve-Path .\zkml\.venv\Scripts).Path + ';' + $env:Path
$env:ZK_MODE = 'real'
New-Item -ItemType Directory -Force zkml/work/summaries, zkml/work/models | Out-Null
# Repeat on each client, then collect only the summaries in the coordinator directory.
& $zk -m zkml.clustering summarize $history "zkml/work/summaries/$worker.json"
# Run once after collecting all worker summaries.
& $zk -m zkml.clustering cluster zkml/work/summaries zkml/work/assignments.json
```

Set `$worker` to a manifest worker address and `$history` to its CSV path before the summarize or client command. In fresh terminals define `$zk` as above. Start one server per group in the assignments file, then start one client per worker in separate terminals. The following server command is for group 0.

```powershell
& $zk -m zkml.fl_training zkml/work/assignments.json server 0 zkml/work/models --rounds 3
# In each client terminal
& $zk -m zkml.fl_training zkml/work/assignments.json client $worker $history
```

After training, repeat setup per group with its own ONNX file and a fresh destination. Install native `solc` 0.8.26 on PATH for EZKL and set `$srs` to an authenticated BN254 ceremony SRS for logrows 13. Omitting `--srs $srs` uses the Phase 2 downloader.

```powershell
& $zk -m zkml.zk_prover setup zkml/work/models/cluster-0.onnx zkml/work/bundles/cluster-0 --srs $srs
Set-Location blockchain-api
$env:ZK_ASSIGNMENTS = (Resolve-Path ../zkml/work/assignments.json).Path
$env:ZK_BUNDLES = (Resolve-Path ../zkml/work/bundles).Path
npx hardhat run scripts/deployForecasts.js --network localhost
```

This deploys the model-specific verifiers, configures the registry, deploys the P2P market with the output scale read from each bundle, and adds `trading` to the same manifest. A new market starts with an empty book. The agent invokes the real prover on demand, so a separate forecast-publication transaction is optional. [Phase 2 guide and fixture provenance](zkml/README.md)

## 3. Set policies and start agents

Start `npm start` in `blockchain-api` and `npx ng serve` in `licentaFront` in separate terminals. Open Angular at `http://localhost:4200`, sign in as the point's owner and open **Market → Peer-to-peer energy market**. Use the same hostname for the UI and API. The API issues an eight-hour signed HTTP-only cookie at login. Set `UI_ORIGIN` for another UI origin and `TRADING_SESSION_SECRET` for sessions that survive API restarts.

Save a policy for each participating owner. For “buy green only, keep SoC at least 20%, sell strictly above 0.65 RON/kWh,” check **Green energy only**, set the reserve to **20**, and the minimum ask to **66 bani**. Also set the maximum bid. Free text guides model decisions. The signing tool checks the separate numeric and green limits immediately before submission. A missing policy causes the agent to hold. A zero-capacity battery has no reserve requirement.

Create one private configuration per worker under the ignored `agents/work` directory.

```powershell
New-Item -ItemType Directory -Force agents/work | Out-Null
Copy-Item agents/.env.example agents/work/node-1.env
# Edit this file locally, then run one cycle or leave the service polling.
& .\agents\.venv\Scripts\python.exe -m agents.trading_agent --env agents/work/node-1.env --once
& .\agents\.venv\Scripts\python.exe -m agents.trading_agent --env agents/work/node-1.env --interval 60
```

Use one process per worker. For each configuration set `PSO_PRIVATE_KEY` to that worker's local signer, `ZK_BUNDLE` to its assigned group, and `ZK_HISTORY` to its own CSV. Set `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` to a chat-completions endpoint with tool calling. Ollama and vLLM can expose this locally. Hosted GPT, Claude or Gemini models require an endpoint or gateway exposing a compatible API and the provider's actual model ID. Only the local process handles the signer, historical CSV and witness. The model receives the public forecast, schedule, market observations and owner policy.

### Reading a trade

The contract verifies both orders under their assigned models. A green-only bid skips unlabelled supply. A flexible bid can match either label. The best crossing price wins, equal prices use the oldest order ID, and execution uses the resting order's price. Remainders rest in the book. Each hour supports up to 32 resting orders per side. The maker can call `cancel(id)` to release its unfilled quantity. Editing a policy affects future agent submissions; existing orders retain their terms.

For bids, the cap is the positive part of the smaller of planned consumption and forecast demand, minus renewable generation. For asks, the cap is renewable generation above the larger demand estimate. A negative PSO position further caps sales at the planned export magnitude. Negative forecast demand is clamped to zero. The contract locks the first verified forecast per worker and counts filled and resting quantities against the same hourly budget. The agent allows one active or filled commitment per hour. Energy is in hundredths of a kWh and P2P prices are bani/kWh. Day-ahead prices retain the existing euro-cent convention and are exposed separately; an uncleared market returns no price series.

The panel polls every five seconds. **ZK-verified forecasts** means both orders passed their assigned Halo2 verifier. Phase 2's public instances attest inference, while meter identity, date and renewable origin remain simulator assumptions. Trades are delivery commitments in the simulator. Cash settlement and physical metering are outside this phase. A valid run can yield zero trades when no eligible surplus meets a compatible bid.

### API

Paths are relative to `/blockchain-api/trading`.

| Method and path | Result |
|---|---|
| `GET /nodes` | Signed-in owner's currently deployed points |
| `GET` or `PUT /nodes/:id/policy` | Owner policy with `text`, `reservePct`, `greenOnly`, `minSellBani` and `maxBuyBani` |
| `GET /nodes/:id/logs` | Latest 50 worker activity records for this owner, point and market |
| `GET /trades` | Recent on-chain fills and forecast verification status; pass the returned `before` block cursor for older pages |
| `POST /agent` | Worker-signed policy read or idempotent audit append bound to the chain and market |

## Verification

### Run the live Ollama trade

With the three project environments installed, MySQL running, and Ollama listening on port 11434, run these commands from the repository root. Start `ollama serve` in another terminal if the desktop service is stopped.

```powershell
ollama pull qwen3.5:4b
& .\agents\.venv\Scripts\python.exe -m pip install -r agents/requirements.txt
.\agents\run_local_trade.ps1
```

The script creates a fresh synthetic test bundle, starts an isolated chain, finalizes a two-worker grid and runs two genuine LangGraph decisions with local Qwen and real EZKL proofs. The test owners request a green ask and bid for **0.01 kWh at 0.70 RON/kWh in hour 0**. Success requires confirmed orders, a matched fill and verified on-chain forecast evidence. For an existing compatible test bundle, use `.\agents\run_local_trade.ps1 -Bundle path/to/bundle`. The console prints transaction hashes. This demonstration uses temporary MySQL tables and ends its chain on exit.

To exercise the Angular screens against the same trade, build the frontend and enable the optional headless browser check before launching the demo. This Windows example uses an existing Edge installation.

```powershell
Push-Location licentaFront
npx ng build --configuration production
Pop-Location
npm install --prefix agents/work/browser-check --no-save playwright-core
$env:SMOKE_BROWSER_DRIVER = (Resolve-Path agents/work/browser-check/node_modules/playwright-core).Path
$env:SMOKE_BROWSER_EXE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
.\agents\run_local_trade.ps1
```

The browser signs in as each test owner, reloads guarded routes, opens Optimization and the P2P tab, saves the Owner policy, checks administration access and verifies that the personal day-ahead and intraday tabs open successfully. The browser check routes API requests to the isolated test server.

### View a persistent deployment in Angular

Follow sections 1 and 2 above to deploy the grid, run the PSO workers, train models and assign the verifiers. Leave the Hardhat node running. From the repository root in separate PowerShell terminals:

```powershell
# Terminal 1
Set-Location blockchain-api
node scripts/initTrading.js
npm start
```

```powershell
# Terminal 2
Set-Location licentaFront
npx ng serve
```

```powershell
# Terminal 3, with the first registered worker's configuration
& .\agents\.venv\Scripts\python.exe -m agents.trading_agent --env agents/work/node-1.env --interval 60
# Terminal 4, with the second worker's own key, bundle and history
& .\agents\.venv\Scripts\python.exe -m agents.trading_agent --env agents/work/node-2.env --interval 60
```

For these local workers use `LLM_BASE_URL=http://localhost:11434/v1`, `LLM_API_KEY=ollama`, `LLM_MODEL=qwen3.5:4b` and `ZK_MODE=real`. At `http://localhost:4200`, save each owner's natural-language policy and signing limits. Executions depend on the actual profiles, eligibility, price overlap and decisions.

| Page | Manager | Owner |
|---|---|---|
| Home | User administration | Consumption-point assignment and hourly breakdown |
| Optimization | Balanced topology, worker/model assignments, weighted baseline and global best plan, signed objective-cost convergence, transaction receipt gas | On-chain baseline, personal-best schedule, verified forecast, proof digest, commitment, verifier and transaction |
| Market → Peer-to-peer | Hourly book depth, price levels, trading volume, executed prices and fills | Personal orders and fills, policy and limits, cancellation, signed decisions and recent runtime reports |
| Day-ahead / Intraday | Operator actions prepared for wallet review | Day-ahead bid prepared for the assigned signer |

Installed models come from the API host's local Ollama catalog. Worker configuration and last-cycle time come from signed reports. A single-cycle run can finish immediately after reporting. The contract receipt and trade quantity/price are authoritative if the model's narrative contains a calculation error. Fresh forecasts and schedules are simulator estimates; the baseline is the node's original schedule and there is no authenticated physical meter series in these charts.

Dashboard endpoints under `/blockchain-api/trading` are `GET /manager/grid`, `GET /manager/book`, and `GET /nodes/:id/{schedule,orders,runtime,balancing}`. The balancing view shows the worker's accepted day-ahead allocation, recorded intraday deviations and imbalance charge in EUR. `POST /prepare` checks the caller and simulates a supported wallet action before returning unsigned calldata. Managers use the operator wallet and owners use their assigned worker wallet. Phase 1 remains inspectable before the market is deployed.

### Regression commands

```powershell
Set-Location blockchain-api
npx hardhat test
Set-Location ..
& .\agents\.venv\Scripts\python.exe -m pytest -q agents/tests
$env:Path = (Resolve-Path .\zkml\.venv\Scripts).Path + ';' + $env:Path
$env:ZK_MODE = 'real'
& .\zkml\.venv\Scripts\python.exe -m pytest -q zkml/tests
Set-Location licentaFront
npx ng build --configuration development
```

For the deterministic trading demonstration alone, run `npx hardhat test test/P2PEnergyMarket.test.js` in `blockchain-api`. It finalizes a grid, registers a seller and buyer, submits real fixture proofs and checks the matched quantity and price as well as rejection cases. The Python agent tests use a scripted model and require no provider account. Fast Phase 2 numerical forecasts cannot authorize a P2P order.

### Watch two real agent processes trade locally

This cross-process check uses a synthetic history, a fresh test-only KZG setup, a scripted model, a temporary chain and session-local MySQL tables. Start MySQL and use a database account with permission to create temporary tables. Run from the repository root.

```powershell
$env:Path = (Resolve-Path .\zkml\.venv\Scripts).Path + ';' + $env:Path
$env:ZK_MODE = 'real'
$testRun = Join-Path (Resolve-Path zkml) ("work/smoke-" + [guid]::NewGuid())
& .\zkml\.venv\Scripts\python.exe -m pytest -q zkml/tests/test_pipeline.py::test_real_proof --basetemp $testRun
$env:ZK_BUNDLE = (Resolve-Path (Join-Path $testRun 'test_real_proof0/bundle')).Path
Set-Location blockchain-api
npx hardhat run integration/trading_smoke.js
```

Look for two successful receipts and `Matched two real-proof agent orders`. The test also reads the fill and both forecast hashes over HTTP, and checks that one owner cannot read the other's trading policy. It leaves the running application's deployment and tables intact.
