"""Model double used by the opt-in cross-process integration smoke test."""
import os
from langchain_core.messages import AIMessage
from agents.trading_agent import run_cycle
from agents.trading_runtime import TradingRuntime


class Model:
    def bind_tools(self, tools):
        return self

    def invoke(self, messages):
        step = sum(isinstance(m, AIMessage) for m in messages)
        if step == 0:
            names = ["get_pso_schedule_and_battery_soc", "generate_zk_forecast_and_proof", "inspect_markets"]
            return AIMessage(content="", tool_calls=[dict(name=n,id=n,args={}) for n in names])
        if step == 1:
            slot = int(os.environ.get("SMOKE_SLOT", 0))
            args = dict(choice=f"{os.environ['SMOKE_SIDE']}-{slot}",quantity_kwh="0.01",price_per_kwh="0.70")
            return AIMessage(content="", tool_calls=[dict(name="place_p2p_order",id="order",args=args)])
        return AIMessage(content="Test quote at 70 bani within owner limits.")


if __name__ == "__main__":
    runtime = TradingRuntime()
    runtime.log(event="runtime",mode="scripted",model="Scripted test model",provider="Integration test",zkMode="real",once=True)
    run_cycle(runtime, Model())
