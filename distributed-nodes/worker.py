"""One independently signed particle, driven by durable IterationStarted logs."""
import argparse
import asyncio
import csv
import json
import os
import random
from pathlib import Path

from aiohttp import ClientConnectionError
from web3 import AsyncHTTPProvider, AsyncWeb3
from web3.exceptions import ContractLogicError, TimeExhausted, Web3RPCError

ROOT = Path(__file__).resolve().parent
ARTIFACTS = ROOT.parent / "blockchain-api" / "artifacts" / "contracts"


def contract(w3, name, address):
    abi = json.loads((ARTIFACTS / f"{name}.sol" / f"{name}.json").read_text())["abi"]
    return w3.eth.contract(address=address, abi=abi)


def particle(profile, position, velocity, best, guide, coefficients, seed):
    # Contract coefficients are scaled by 100. Integer division truncates toward zero.
    def div100(n):
        return (abs(n) // 100) * (-1 if n < 0 else 1)

    rng = random.Random(seed)
    next_position, next_velocity = [], []
    for h, row in enumerate(profile):
        x = position[h]
        w, c1, c2 = coefficients[h]
        v = div100(w * velocity[h] + div100(c1 * rng.randrange(100) * (best[h] - x))
                   + div100(c2 * rng.randrange(100) * (guide[h] - x)) + rng.randint(-50, 50))
        low = row["flexibilityBelow"] - row["initialRenewableGeneration"]
        next_position.append(max(low, min(row["flexibilityAbove"], x + v)))
        next_velocity.append(v)
    return next_position, next_velocity


async def transact(w3, account, fn, chain):
    # A concurrently mined submission can make this transaction pay for both
    # aggregation levels. An estimate against an earlier block can be too small.
    tx = await fn.build_transaction({
        "from": account.address, "chainId": chain, "gas": 15_000_000,
        "nonce": await w3.eth.get_transaction_count(account.address, "pending"),
    })
    tx_hash = await w3.eth.send_raw_transaction(account.sign_transaction(tx).raw_transaction)
    receipt = await w3.eth.wait_for_transaction_receipt(tx_hash)
    return receipt.status == 1


async def run(args):
    manifest = json.loads(args.manifest.read_text())
    w3 = AsyncWeb3(AsyncHTTPProvider(args.rpc))
    try:
        account = w3.eth.account.from_key(os.environ["PSO_PRIVATE_KEY"])
        item = next((n for n in manifest["nodes"] if n["worker"] == account.address), None)
        if item is None:
            raise ValueError("Signer is not registered in this deployment")
        chain = await w3.eth.chain_id
        if chain != manifest["chainId"]:
            raise ValueError("Wrong chain for manifest")
        node = contract(w3, "Node", item["node"])
        if args.forecast_config:
            await publish_forecast(args.forecast_config, w3, account, chain, manifest["global"])
            return
        global_pso = contract(w3, "GlobalContract", manifest["global"])
        cluster = contract(w3, "ClusterContract", item["cluster"])
        clusters = [contract(w3, "ClusterContract", a) for a in manifest["clusters"]]
        with (args.manifest.parent / item["profile"]).open(newline="") as f:
            profile = [{k: int(v) for k, v in row.items()} for row in csv.DictReader(f)]
        if await node.functions.worker().call() != account.address:
            raise ValueError("Node signer mismatch")

        if await node.functions.tdmEnabled().call():
            coefficients = [await asyncio.gather(node.functions.w_tdm(h).call(),
                            node.functions.c1_tdm(h).call(), node.functions.c2_tdm(h).call())
                            for h in range(len(profile))]
        else:
            defaults = await asyncio.gather(node.functions.w().call(),
                                           node.functions.c1().call(), node.functions.c2().call())
            coefficients = [defaults] * len(profile)

        while True:
            try:
                block = await w3.eth.block_number
                async def read(fn):
                    return await fn.call(block_identifier=block)
                if await read(global_pso.functions.finalized()):
                    return
                round_id = await read(global_pso.functions.iteration())
                deadline = await read(global_pso.functions.deadline())
                if block >= deadline:
                    for other in clusters:
                        if (await other.functions.completedRounds().call()) == round_id:
                            await transact(w3, account, other.functions.closeExpired(round_id), chain)
                elif await read(cluster.functions.submissionRound(node.address)) <= round_id:
                    events = await global_pso.events.IterationStarted().get_logs(
                        from_block=manifest["startBlock"], to_block=block,
                        argument_filters={"iteration": round_id})
                    if not events:
                        raise ValueError("Missing iteration event on configured chain")
                    pos, vel, best, guide = await asyncio.gather(
                        read(node.functions.getPosition()), read(node.functions.getVelocity()),
                        read(node.functions.getPersonalBestPosition()), read(cluster.functions.getClusterBestPlan()))
                    if len(pos) != len(profile):
                        raise ValueError("Profile horizon mismatch")
                    guide = guide or (events[-1]["args"]["globalReferenceSchedule"] if round_id else pos)
                    x, v = particle(profile, pos, vel, best, guide, coefficients, f"{node.address}/{round_id}")
                    submitted = await transact(w3, account, node.functions.submitParticle(round_id, x, v), chain)
                    if submitted:
                        print(f"{account.address} submitted round {round_id}", flush=True)
            except (ContractLogicError, Web3RPCError, TimeExhausted, ClientConnectionError, TimeoutError) as err:
                # Re-read mined state after a timeout race, reconnect or uncertain receipt.
                print(f"{account.address} retrying: {err}", flush=True)
            await asyncio.sleep(args.poll)
    finally:
        await w3.provider.disconnect()


async def publish_forecast(config_path, w3, account, chain, grid):
    config = json.loads(config_path.read_text())
    base = config_path.resolve().parent
    output = (base / config["output"]).resolve()
    registry = contract(w3, "ForecastRegistry", config["registry"])
    if await registry.functions.grid().call() != grid:
        raise ValueError("Forecast registry belongs to another grid")
    if not config.get("publish_existing", False):
        process = await asyncio.create_subprocess_exec(
            str((base / config["python"]).resolve()), "-m", "zkml.zk_prover", "prove",
            str((base / config["bundle"]).resolve()), str((base / config["history"]).resolve()), str(output),
            cwd=ROOT.parent, env={k: v for k, v in os.environ.items() if k != "PSO_PRIVATE_KEY"})
        if await process.wait():
            raise RuntimeError("Local forecast generation failed")
    if os.getenv("ZK_MODE", "real") == "fast":
        return
    encoded = bytes.fromhex(json.loads((output / "forecast.json").read_text())["calldata"][2:])
    proof, forecast = w3.codec.decode(["bytes", "uint256[]"], encoded[4:])
    if not await transact(w3, account, registry.functions.publish(proof, forecast), chain):
        raise RuntimeError("Forecast transaction reverted")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, default=ROOT / "deployment/manifest.json")
    parser.add_argument("--rpc", default=os.getenv("RPC_URL", "http://127.0.0.1:8545"))
    parser.add_argument("--poll", type=float, default=0.75)
    parser.add_argument("--forecast-config", type=Path, help="Generate and publish a forecast for this worker")
    asyncio.run(run(parser.parse_args()))
