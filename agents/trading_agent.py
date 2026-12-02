"""One bounded LangGraph decision cycle per prosumer, repeated against live state."""
import argparse
import json
import os
import time
from decimal import Decimal
from pathlib import Path
from typing import Annotated, Literal

from dotenv import load_dotenv
from langchain_core.messages import HumanMessage, SystemMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.graph import END, START, MessagesState, StateGraph
from pydantic import BaseModel, ConfigDict, Field, ValidationError


class NoArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


Amount = Annotated[str, Field(pattern=r"^(0|[1-9][0-9]{0,9})(\.[0-9]{1,2})?$")]


class OrderArgs(NoArgs):
    slot: Annotated[int, Field(ge=0, le=23)]
    side: Literal["bid", "ask"]
    quantity_kwh: Amount = Field(description='Positive kWh decimal string, e.g. "0.01". Stay within max_kwh.')
    price_per_kwh: Amount = Field(description='RON/kWh decimal string with at most two decimal places, e.g. "0.70".')
    is_green: bool
    zk_proof: str = Field(min_length=1, max_length=80, description="Local proof handle returned by the proving tool")


class QuoteArgs(NoArgs):
    choice: str = Field(description="Copy one exact choice identifier from executable_choices.")
    quantity_kwh: Amount = Field(default="0.01", description='Positive kWh, e.g. "0.01", up to the displayed max_kwh.')
    price_per_kwh: Amount = Field(description='Explicit RON/kWh price from the owner instructions or displayed quote, e.g. "0.70".')


def trading_tools(runtime, policy):
    observations = {}

    @tool(args_schema=NoArgs)
    def get_pso_schedule_and_battery_soc() -> dict:
        """Read the finalized hourly node schedule, renewables and battery state of charge."""
        observations["pso"] = runtime.schedule()
        return observations["pso"]

    @tool(args_schema=NoArgs)
    def generate_zk_forecast_and_proof() -> dict:
        """Get the proof handle and eligible hours with exact maximum order quantities."""
        forecast = runtime.forecast()
        observations["forecast"] = forecast
        pso = observations.get("pso") or runtime.schedule()
        eligible = []
        for side in ("bid", "ask"):
            for slot, cap in enumerate(forecast[side + "_centi_kwh"]):
                if not cap or forecast["committed_centi_kwh"][slot]:
                    continue
                if side == "ask" and 100*pso["charge_kwh"][slot] < policy["reservePct"]*pso["capacity_kwh"][slot]:
                    continue
                if side == "bid" and policy["maxBuyBani"] == 0:
                    continue
                eligible.append({"side":side, "slot":slot, "max_centi_kwh":cap, "max_kwh":f"{cap//100}.{cap%100:02d}"})
        return {"forecast_kwh":forecast["forecast_kwh"], "zk_proof":forecast["zk_proof"],
                "block":forecast["block"], "eligible":eligible,
                "minimum_ask_ron":f"{Decimal(policy['minSellBani'])/100:.2f}",
                "maximum_bid_ron":f"{Decimal(policy['maxBuyBani'])/100:.2f}"}

    @tool(args_schema=NoArgs)
    def inspect_markets() -> dict:
        """Read the open hourly P2P orders and day-ahead clearing prices in minor currency units."""
        observations["markets"] = runtime.markets()
        return observations["markets"]

    @tool(args_schema=OrderArgs)
    def place_p2p_order(slot: int, side: str, quantity_kwh: str, price_per_kwh: str,
                        is_green: bool, zk_proof: str) -> dict:
        """Sign one forecast-backed order in kWh and RON/kWh after inspecting all three data sources."""
        if not {"pso", "forecast", "markets"} <= observations.keys():
            raise ValueError("Read the schedule, forecast and markets first")
        if zk_proof != observations["forecast"]["zk_proof"]:
            raise ValueError("Unknown proof handle")
        if runtime.policy() != policy:
            raise ValueError("Owner changed policy; wait for next cycle")
        quantity = int(Decimal(quantity_kwh) * 100)
        price = int(Decimal(price_per_kwh) * 100)
        if not quantity or not price or (policy["greenOnly"] and not is_green):
            raise ValueError("Invalid amount or green restriction")
        if side == "ask":
            charge = observations["pso"]["charge_kwh"][slot]
            capacity = observations["pso"]["capacity_kwh"][slot]
            if price < policy["minSellBani"] or (capacity and 100 * charge < policy["reservePct"] * capacity):
                raise ValueError("Sell price or battery reserve outside owner limits")
        elif price > policy["maxBuyBani"]:
            raise ValueError("Bid exceeds owner price limit")
        return runtime.place(slot, side == "bid", quantity, price, is_green)

    return [get_pso_schedule_and_battery_soc, generate_zk_forecast_and_proof, inspect_markets, place_p2p_order]


class State(MessagesState):
    steps: int


def run_cycle(runtime, model):
    policy = runtime.policy()
    if not policy:
        runtime.log(event="hold", summary="Waiting for an owner policy")
        return
    tools = trading_tools(runtime, policy)
    by_name = {t.name: t for t in tools}
    llm = model.bind_tools(tools[:3])
    readings = {}
    choices = {}
    signed = False

    @tool("place_p2p_order", args_schema=QuoteArgs)
    def sign_choice(choice: str, price_per_kwh: str, quantity_kwh: str="0.01") -> dict:
        """Sign a listed forecast-backed choice under its displayed terms or explicit owner-compatible amount and price."""
        if choice not in choices:
            raise ValueError("Select an exact identifier from executable_choices")
        quote = choices[choice]
        if Decimal(quantity_kwh) > Decimal(quote["max_kwh"]):
            raise ValueError(f"{choice} allows up to {quote['max_kwh']} kWh")
        return tools[3].invoke(dict(slot=quote["slot"], side=quote["side"], quantity_kwh=quantity_kwh,
                                    price_per_kwh=price_per_kwh, is_green=quote["green"],
                                    zk_proof=readings["generate_zk_forecast_and_proof"]["zk_proof"]))

    def prepare_choices():
        forecast = readings["generate_zk_forecast_and_proof"]
        orders = readings["inspect_markets"]["open_orders"]
        for row in forecast["eligible"]:
            bid = row["side"] == "bid"
            # Green bids require labelled supply. A sell choice can offer the simulated renewable surplus.
            green = bool(policy["greenOnly"] or not bid)
            prices = [o["price_bani"] for o in orders if not o["mine"] and o["slot"] == row["slot"]
                      and o["bid"] != bid and (not bid or not green or o["green"])]
            suggested = min([policy["maxBuyBani"], *prices]) if bid else max([max(1, policy["minSellBani"]), *prices])
            key = f"{row['side']}-{row['slot']}"
            choices[key] = {**row, "choice":key, "green":green, "price_ron":f"{Decimal(suggested)/100:.2f}"}

    def decide(state):
        response = (model.bind_tools([sign_choice]) if choices else llm).invoke(state["messages"])
        if not response.tool_calls:
            summary = response.content if isinstance(response.content, str) else "Cycle complete"
            runtime.log(event="decision", summary=summary[:500])
        return {"messages": [response], "steps": state["steps"] + 1}

    def execute(state):
        nonlocal signed
        messages = []
        for call in state["messages"][-1].tool_calls:
            name = call["name"]
            try:
                if name not in by_name:
                    raise ValueError("Unknown tool")
                if name == "place_p2p_order":
                    if signed:
                        raise ValueError("An order already succeeded in this cycle")
                    result = sign_choice.invoke(call["args"])
                    signed = True
                    runtime.log(event="tool", tool=name, outcome="ok", transaction=result["transaction"])
                else:
                    result = by_name[name].invoke(call["args"])
                    readings[name] = result
                    if len(readings) == 3:
                        choices.clear()
                        prepare_choices()
                        result = {**result, "executable_choices":list(choices.values())}
                    runtime.log(event="tool", tool=name, outcome="ok")
            except (ValueError, ValidationError) as exc:
                result = {"rejected": str(exc)[:280]}
                runtime.log(event="tool", tool=name, outcome="rejected", summary=result["rejected"])
            messages.append(ToolMessage(content=json.dumps(result), tool_call_id=call["id"]))
        return {"messages": messages}

    def next_step(state):
        if not state["messages"][-1].tool_calls:
            return END
        if state["steps"] >= 8:
            runtime.log(event="hold", summary="Decision cycle reached its tool-call limit")
            return END
        return "tools"

    graph = StateGraph(State)
    graph.add_node("decide", decide)
    graph.add_node("tools", execute)
    graph.add_edge(START, "decide")
    graph.add_conditional_edges("decide", next_step)
    def after_tools(state):
        if signed:
            runtime.log(event="decision", summary="Confirmed one forecast-backed order; cycle complete")
            return END
        if len(readings) == 3 and not choices:
            runtime.log(event="hold", summary="No eligible hour and side under the forecast, commitments and owner limits")
            return END
        return "decide"
    graph.add_conditional_edges("tools", after_tools)
    prompt = ("Trade for this simulated consumption point under its owner's policy. Inspect schedule, forecast "
              "and book first. The EZKL forecast predicts consumption. Read renewable generation from generation_kwh "
              "in the PSO schedule. Use the returned proof handle. Favor crossing compatible resting prices "
              "within the policy. Bid only for deficit and ask only for renewable surplus. Prices for orders "
              "are RON per kWh, P2P book prices are bani/kWh (100 bani = 1 RON). Day-ahead prices are euro cents/kWh "
              "and may only be used as a relative signal across hours. "
              "After all three reads, select an identifier from executable_choices. A choice binds its slot, side, "
              "green flag and proof. Its default quantity is 0.01 kWh. Always explicitly specify price_per_kwh. "
              "An owner-requested price takes precedence over the suggested price_ron within the signing limits. "
              "Use quantity_kwh as a decimal string between 0.01 and that row's max_kwh. "
              "Use a RON price string with at most two decimals, respecting minimum_ask_ron or maximum_bid_ron. "
              "For a small trial order use 0.01 kWh when the owner permits it. "
              "One commitment per hour per agent. Hold if uncertain or the policy disallows trading. "
              "Summarize in one sentence using the order price in its original units. A successful placement "
              "receipt establishes submission; report a matched trade only if trade data confirms a fill. "
              "Owner policy and enforceable limits: " + json.dumps(policy))
    graph.compile().invoke({"messages": [SystemMessage(content=prompt),
                             HumanMessage(content="Evaluate this delivery horizon and trade if eligible.")], "steps": 0})


def main():
    from langchain_openai import ChatOpenAI
    from openai import APIConnectionError, RateLimitError
    from requests.exceptions import ConnectionError, Timeout
    from web3.exceptions import TimeExhausted
    if __package__:
        from .trading_runtime import TradingRuntime, root_path
    else:
        from trading_runtime import TradingRuntime, root_path

    parser = argparse.ArgumentParser()
    parser.add_argument("--env", type=Path, help="Worker configuration, relative to the repository root")
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--show-availability", action="store_true", help="Print forecast-backed contract limits and exit")
    parser.add_argument("--interval", type=int, default=60)
    args = parser.parse_args()
    if args.interval < 1:
        parser.error("interval must be positive")
    if args.env and not root_path(args.env).is_file():
        parser.error("Worker configuration file does not exist")
    if args.env:
        load_dotenv(root_path(args.env), override=True)
    else:
        load_dotenv(root_path(".env"), override=False)
    from urllib.parse import urlparse
    endpoint = urlparse(os.getenv("LLM_BASE_URL",""))
    local = endpoint.hostname in {"localhost","127.0.0.1","::1"}
    runtime = TradingRuntime()
    if args.show_availability:
        forecast = runtime.forecast()
        print(json.dumps({"worker":runtime.worker, **{k:forecast[k] for k in (
            "block","bid_centi_kwh","ask_centi_kwh","committed_centi_kwh")}}), flush=True)
        return
    model = ChatOpenAI(model=os.environ["LLM_MODEL"], base_url=os.getenv("LLM_BASE_URL"),
                       api_key=os.environ["LLM_API_KEY"], timeout=300, max_retries=3)
    while True:
        try:
            runtime.confirm_pending()
            runtime.log(event="runtime", mode="llm", model=os.environ["LLM_MODEL"],
                        provider="Ollama-compatible local endpoint" if local and endpoint.port==11434 else
                        "Local compatible endpoint" if local else "Hosted compatible endpoint",
                        zkMode=os.getenv("ZK_MODE","real"), interval=args.interval, once=args.once)
            run_cycle(runtime, model)
        except (ConnectionError, Timeout, APIConnectionError, RateLimitError, TimeExhausted) as exc:
            if args.once:
                raise
            print(json.dumps({"worker": runtime.worker, "event": "retry", "reason": type(exc).__name__}), flush=True)
        if args.once:
            break
        time.sleep(args.interval)


if __name__ == "__main__":
    main()
