"""Adapters for the local prover, signed agent API and the deployed market."""
import hashlib
import json
import os
import subprocess
import tempfile
import time
import uuid
from pathlib import Path

import requests
from eth_account.messages import encode_defunct
from web3 import Web3
from web3.exceptions import ContractLogicError

ROOT = Path(__file__).resolve().parents[1]


def root_path(value):
    return (ROOT / Path(value).expanduser()).resolve()


class TradingRuntime:
    def __init__(self):
        self.manifest = json.loads(root_path(os.getenv("PSO_MANIFEST", "distributed-nodes/deployment/manifest.json")).read_text())
        self.web3 = Web3(Web3.HTTPProvider(os.getenv("RPC_URL", "http://127.0.0.1:8545")))
        self.chain = self.web3.eth.chain_id
        self.account = self.web3.eth.account.from_key(os.environ["PSO_PRIVATE_KEY"])
        self.worker = self.account.address
        self.api = os.getenv("TRADING_API", "http://localhost:3000/blockchain-api/trading")
        self.market = self.contract("P2PEnergyMarket", self.manifest["trading"]["market"])
        self.grid = self.contract("GlobalContract", self.manifest["global"])
        self.da = self.contract("DayAheadMarket", self.manifest["dayAhead"])
        item = next(n for n in self.manifest["nodes"] if n["worker"] == self.worker)
        self.node = self.contract("Node", item["node"])
        if (self.chain != self.manifest["chainId"] or self.market.functions.grid().call() != self.grid.address
                or self.grid.functions.nodeForWorker(self.worker).call() != self.node.address):
            raise ValueError("Manifest, chain and worker registration must agree")
        self.public = None
        self.pending = None

    def contract(self, name, address):
        path = ROOT / "blockchain-api/artifacts/contracts" / f"{name}.sol" / f"{name}.json"
        return self.web3.eth.contract(address=address, abi=json.loads(path.read_text())["abi"])

    def request(self, action, detail=None):
        message = json.dumps(dict(domain="grid-p2p-v1", chain=self.chain, market=self.market.address,
                                  time=time.time_ns() // 1_000_000, id=str(uuid.uuid4()), action=action, detail=detail))
        signed = self.account.sign_message(encode_defunct(text=message))
        response = requests.post(self.api + "/agent", json={"message": message,
                                 "signature": Web3.to_hex(signed.signature)}, timeout=15)
        response.raise_for_status()
        return response.json()

    def policy(self):
        return self.request("policy")

    def log(self, **detail):
        print(json.dumps({"worker": self.worker, **detail}), flush=True)
        self.request("log", detail)

    def schedule(self):
        block = self.web3.eth.block_number
        if not self.grid.functions.finalized().call(block_identifier=block):
            raise ValueError("Wait for PSO finalization")
        fn = self.node.functions
        def read(call):
            return call.call(block_identifier=block)
        charge, capacity = read(fn.getBatteryCharge()), read(fn.getBatteryCapacity())
        schedule = read(fn.getPersonalBestPosition())
        if len(schedule) != 24:
            raise ValueError("Trading requires 24 PSO hours")
        return {"schedule_kwh": schedule, "generation_kwh": [read(fn.frozenRenewableGeneration(h)) for h in range(24)],
                "charge_kwh": charge, "capacity_kwh": capacity,
                "soc_pct": [round(100*c/k, 2) if k else None for c,k in zip(charge,capacity)]}

    def forecast(self):
        if self.public is None:
            if os.getenv("ZK_MODE", "real") != "real":
                raise ValueError("Trading requires ZK_MODE=real")
            with tempfile.TemporaryDirectory() as work:
                output = Path(work) / "forecast"
                env = {k:v for k,v in os.environ.items() if k not in {"PSO_PRIVATE_KEY","LLM_API_KEY","OPENAI_API_KEY","DB_PASSWORD"}}
                subprocess.run([str(root_path(os.environ["ZK_PYTHON"])), "-m", "zkml.zk_prover", "prove",
                                str(root_path(os.environ["ZK_BUNDLE"])), str(root_path(os.environ["ZK_HISTORY"])),
                                str(output)], cwd=ROOT, env=env, check=True)
                result = json.loads((output / "forecast.json").read_text())
            calldata = bytes.fromhex(result["calldata"][2:])
            self.proof, self.instances = self.web3.codec.decode(["bytes","uint256[]"], calldata[4:])
            self.public = {"forecast_kwh": result["forecast"], "zk_proof": hashlib.sha256(calldata).hexdigest()}
        # Proofs are reusable for this horizon. Available quantities change with each order.
        block = self.web3.eth.block_number
        market = self.market.functions
        def limits(bid):
            return [market.available(self.worker, h, bid, value).call(block_identifier=block)
                    for h, value in enumerate(self.instances)]
        return {**self.public, "block": block, "bid_centi_kwh": limits(True), "ask_centi_kwh": limits(False),
                "committed_centi_kwh": [market.committed(self.worker, h).call(block_identifier=block)
                                        for h in range(24)]}

    def markets(self):
        block = self.web3.eth.block_number
        orders = []
        for slot in range(24):
            for bid in (False, True):
                ids = self.market.functions.openOrders(slot, bid).call(block_identifier=block)
                for order_id in ids:
                    worker, qty, price, _, _, green = self.market.functions.orders(order_id).call(block_identifier=block)
                    orders.append(dict(slot=slot, bid=bid, mine=worker==self.worker, quantity_centi_kwh=qty,
                                       price_bani=price, green=green))
        cleared = self.da.functions.marketCleared().call(block_identifier=block)
        prices = self.da.functions.getDayAheadMCP().call(block_identifier=block) if cleared else None
        committed = [self.market.functions.committed(self.worker, h).call(block_identifier=block) for h in range(24)]
        return {"block": block, "day_ahead_cleared": cleared, "day_ahead_euro_cents_per_kwh": prices,
                "own_committed_centi_kwh": committed, "open_orders": orders}

    def place(self, slot, bid, quantity, price, green):
        self.confirm_pending()
        nonce = self.web3.eth.get_transaction_count(self.worker,"pending")
        if nonce != self.web3.eth.get_transaction_count(self.worker):
            raise ValueError("Worker has a pending transaction")
        market = self.market.functions
        if market.committed(self.worker,slot).call():
            raise ValueError("Already committed in this delivery hour")
        limit = market.available(self.worker,slot,bid,self.instances[slot]).call()
        if quantity > limit:
            raise ValueError(f"Hour {slot} {'bid' if bid else 'ask'} allows {limit} centi-kWh; refresh the forecast bounds")
        fn = market.placeOrder(slot,bid,quantity,price,green,self.proof,self.instances)
        try:
            tx = fn.build_transaction({"from": self.worker, "chainId": self.chain,
                                       "nonce": nonce})
        except ContractLogicError as exc:
            raise ValueError("Order rejected by the current market state") from exc
        signed = self.account.sign_transaction(tx)
        tx_hash = self.web3.eth.send_raw_transaction(signed.raw_transaction)
        tx_id = Web3.to_hex(tx_hash)
        detail = dict(transaction=tx_id, slot=slot, side="bid" if bid else "ask",
                      quantityCentiKwh=quantity, priceBani=price, green=green)
        self.pending = detail
        self.log(event="broadcast", **detail)
        return self.confirm_pending()

    def confirm_pending(self):
        if self.pending is None:
            return
        detail = self.pending
        receipt = self.web3.eth.wait_for_transaction_receipt(detail["transaction"])
        self.log(event="receipt", block=receipt.blockNumber, status=receipt.status, **detail)
        self.pending = None
        if not receipt.status:
            raise ValueError("Order transaction reverted")
        return {"transaction": detail["transaction"], "block": receipt.blockNumber}
