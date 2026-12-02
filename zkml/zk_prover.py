"""Compile a public cluster model once and prove individual forecasts locally."""
import argparse
import asyncio
import inspect
import json
import os
from pathlib import Path
import shutil
import tempfile

# The native Windows wheel otherwise unwraps the Unix HOME variable at setup.
os.environ.setdefault("EZKL_REPO_PATH", str(Path.home() / ".ezkl"))
import ezkl
import numpy as np
import onnxruntime as ort

from .clustering import read_history


async def invoke(fn, *args, **kwargs):
    result = fn(*args, **kwargs)
    if inspect.isawaitable(result):
        result = await result
    if result is False:
        raise RuntimeError(f"EZKL {fn.__name__} failed")
    return result


def mode():
    value = os.getenv("ZK_MODE", "real")
    if value not in {"real", "fast"}:
        raise ValueError("ZK_MODE must be real or fast")
    return value


def stage(target):
    target = Path(target).resolve()
    if target.exists():
        raise FileExistsError(f"Use a fresh output directory: {target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    return tempfile.TemporaryDirectory(dir=target.parent)


async def setup(model, target, srs=None, solidity=None):
    target = Path(target)
    with stage(target) as temp:
        bundle = Path(temp) / "bundle"
        bundle.mkdir()
        shutil.copyfile(model, bundle / "model.onnx")
        path = lambda name: str(bundle / name)
        if mode() == "real":
            args = ezkl.PyRunArgs()
            args.input_visibility = "private"
            args.param_visibility = "fixed"
            args.output_visibility = "public"
            args.input_scale = args.param_scale = 10
            args.logrows = 13
            await invoke(ezkl.gen_settings, path("model.onnx"), path("settings.json"), args)
            await invoke(ezkl.compile_circuit, path("model.onnx"), path("model.compiled"), path("settings.json"))
            if srs:
                shutil.copyfile(srs, path("kzg.srs"))
            else:
                await invoke(ezkl.get_srs, settings_path=path("settings.json"), srs_path=path("kzg.srs"))
            await invoke(ezkl.setup, path("model.compiled"), path("vk.key"), path("pk.key"), path("kzg.srs"))
            await invoke(ezkl.create_evm_verifier, vk_path=path("vk.key"), settings_path=path("settings.json"),
                         sol_code_path=path("Halo2Verifier.sol"), abi_path=path("abi.json"),
                         srs_path=path("kzg.srs"), reusable=False)
        elif solidity:
            raise ValueError("Solidity export requires real mode")
        bundle.rename(target)
    if solidity:
        shutil.copyfile(target / "Halo2Verifier.sol", solidity)


async def prove(bundle, readings, output):
    bundle, output = Path(bundle), Path(output)
    history = np.asarray(readings, dtype=np.float32)[-192:]
    if history.shape != (192,) or not np.isfinite(history).all():
        raise ValueError("Expected at least 192 finite hourly readings")
    with stage(output) as temp:
        public = Path(temp) / "public"
        public.mkdir()
        if mode() == "fast":
            runtime = ort.InferenceSession(str(bundle / "model.onnx"), providers=["CPUExecutionProvider"])
            forecast = runtime.run(None, {runtime.get_inputs()[0].name: history[None, :]})[0]
            if forecast.shape != (1, 24):
                raise ValueError("Unexpected model output shape")
            (public / "fast-forecast.json").write_text(json.dumps(forecast[0].tolist()))
        else:
            # Inputs and witnesses live only in the worker's local temporary directory.
            with tempfile.TemporaryDirectory() as private:
                source, witness = (str(Path(private) / name) for name in ("input.json", "witness.json"))
                Path(source).write_text(json.dumps({"input_data": [history.tolist()]}))
                await invoke(ezkl.gen_witness, source, str(bundle / "model.compiled"), witness)
                proof = str(public / "proof.json")
                await invoke(ezkl.prove, witness, str(bundle / "model.compiled"), str(bundle / "pk.key"),
                             proof, str(bundle / "kzg.srs"))
                await verify(bundle, proof)
            instances = json.loads(Path(proof).read_text())["instances"]
            if len(instances) != 1 or len(instances[0]) != 24:
                raise ValueError("Expected exactly 24 public forecast values")
            settings = json.loads((bundle / "settings.json").read_text())
            scale, = settings["model_output_scales"]
            forecasts = [ezkl.felt_to_float(felt, scale) for felt in instances[0]]
            calldata = await invoke(ezkl.encode_evm_calldata, proof, str(Path(temp) / "calldata.bin"))
            (public / "forecast.json").write_text(json.dumps({"forecast": forecasts,
                "instances": [str(int(ezkl.felt_to_big_endian(x), 16)) for x in instances[0]],
                "calldata": "0x" + bytes(calldata).hex()}))
        public.rename(output)


async def verify(bundle, proof):
    bundle = Path(bundle)
    return await invoke(ezkl.verify, str(proof), str(bundle / "settings.json"),
                        str(bundle / "vk.key"), str(bundle / "kzg.srs"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="cmd", required=True)
    prepare = commands.add_parser("setup")
    prepare.add_argument("model", type=Path)
    prepare.add_argument("bundle", type=Path)
    prepare.add_argument("--srs", type=Path)
    prepare.add_argument("--solidity", type=Path)
    worker = commands.add_parser("prove")
    worker.add_argument("bundle", type=Path)
    worker.add_argument("history", type=Path)
    worker.add_argument("output", type=Path)
    check = commands.add_parser("verify")
    check.add_argument("bundle", type=Path)
    check.add_argument("proof", type=Path)
    args = parser.parse_args()
    if args.cmd == "setup":
        asyncio.run(setup(args.model, args.bundle, args.srs, args.solidity))
    elif args.cmd == "prove":
        asyncio.run(prove(args.bundle, read_history(args.history), args.output))
    else:
        asyncio.run(verify(args.bundle, args.proof))
