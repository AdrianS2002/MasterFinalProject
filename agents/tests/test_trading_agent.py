import pytest
from langchain_core.messages import AIMessage, ToolMessage

from agents.trading_agent import run_cycle, trading_tools
from agents.trading_runtime import TradingRuntime


class Runtime:
    def __init__(self):
        self.saved = {"text": "Only green. Sell surplus above 0.65 RON/kWh.",
                      "greenOnly": True, "reservePct": 20, "minSellBani": 66, "maxBuyBani": 85}
        self.charge = 20
        self.placed = []
        self.events = []

    def policy(self):
        return self.saved

    def schedule(self):
        return {"charge_kwh": [self.charge]*24, "capacity_kwh": [100]*24}

    def markets(self):
        return {"open_orders": [], "day_ahead_cleared": False}

    def forecast(self):
        return {"forecast_kwh": [2]*24, "zk_proof": "local-proof", "block": 12,
                "bid_centi_kwh": [0]*24, "ask_centi_kwh": [125]*24, "committed_centi_kwh": [0]*24}

    def place(self, *args):
        self.placed.append(args)
        return {"transaction": "0x1234"}

    def log(self, **detail):
        self.events.append(detail)


class ScriptedLLM:
    def __init__(self, batches):
        self.batches = iter(batches)
        self.results = []

    def bind_tools(self, tools):
        assert len(tools) in (1, 3)
        return self

    def invoke(self, messages):
        self.results = [m.content for m in messages if isinstance(m, ToolMessage)]
        calls = next(self.batches, [])
        return AIMessage(content="" if calls else "Finished reviewing the owner's limits.",
                         tool_calls=[dict(name=name, args=args, id=f"call-{len(messages)}-{i}")
                                     for i,(name,args) in enumerate(calls)])


reads = [(name,{}) for name in ("get_pso_schedule_and_battery_soc","generate_zk_forecast_and_proof","inspect_markets")]
order = dict(slot=2,side="ask",quantity_kwh="1.25",price_per_kwh="0.66",is_green=True,zk_proof="local-proof")


def test_tool_workflow_places_one_order_and_records_decision():
    runtime = Runtime()
    llm = ScriptedLLM([reads, [("place_p2p_order", {"choice":"ask-2","quantity_kwh":"1.25","price_per_kwh":"0.66"})]])
    run_cycle(runtime, llm)
    assert runtime.placed == [(2, False, 125, 66, True)]
    assert runtime.events[-2]["transaction"] == "0x1234"
    assert [entry["event"] for entry in runtime.events] == ["tool"]*4 + ["decision"]


@pytest.mark.parametrize("patch, charge, prepare", [
    ({"slot":"2"},20,True), ({"price_per_kwh":"0.65"},20,True), ({"quantity_kwh":"-1"},20,True),
    ({"is_green":False},20,True), ({"side":"bid","price_per_kwh":"0.86"},20,True),
    ({"zk_proof":"another-node"},20,True), ({},19,True), ({},20,False),
])
def test_model_cannot_bypass_signing_limits(patch, charge, prepare):
    runtime = Runtime()
    runtime.charge = charge
    tools = trading_tools(runtime, runtime.policy())
    if prepare:
        for read in tools[:3]:
            read.invoke({})
    with pytest.raises(ValueError):
        tools[3].invoke(order | patch)
    assert not runtime.placed


def test_missing_policy_holds_without_contacting_model():
    runtime = Runtime()
    runtime.saved = None
    run_cycle(runtime, None)
    assert runtime.events[0]["event"] == "hold"


@pytest.mark.parametrize("args", [
    {"choice":"bid-2","price_per_kwh":"0.70"},
    {"choice":"ask-2","price_per_kwh":"0.867"},
    {"choice":"ask-2","price_per_kwh":"0.70","quantity_kwh":"1.26"},
])
def test_model_cannot_sign_unlisted_or_out_of_range_choice(args):
    runtime = Runtime()
    run_cycle(runtime, ScriptedLLM([reads, [("place_p2p_order", args)]]))
    assert runtime.placed == []
    assert any(event.get("outcome") == "rejected" for event in runtime.events)


def test_empty_envelope_ends_cycle_before_signing():
    runtime = Runtime()
    runtime.charge = 19
    run_cycle(runtime, ScriptedLLM([reads]))
    assert runtime.events[-1]["event"] == "hold"
    assert runtime.placed == []


def test_eligible_quantities_are_in_contract_units_and_skip_reserve_and_commitments():
    runtime = Runtime()
    runtime.charge = 19
    snapshot = runtime.forecast()
    snapshot["bid_centi_kwh"][:2] = [1, 200]
    snapshot["committed_centi_kwh"][1] = 1
    runtime.forecast = lambda: snapshot
    result = trading_tools(runtime, runtime.policy())[1].invoke({})
    assert result["eligible"] == [{"side":"bid", "slot":0, "max_centi_kwh":1, "max_kwh":"0.01"}]
    assert (result["minimum_ask_ron"], result["maximum_bid_ron"]) == ("0.66", "0.85")


def test_fast_mode_cannot_supply_a_trade_proof(monkeypatch):
    monkeypatch.setenv("ZK_MODE", "fast")
    runtime = TradingRuntime.__new__(TradingRuntime)
    runtime.public = None
    with pytest.raises(ValueError, match="real"):
        runtime.forecast()
