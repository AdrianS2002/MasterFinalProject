const fs = require("node:fs");
const path = require("node:path");
const { ethers } = require("hardhat");
const solc = require("solc");

function verifierFactory(bundle, signer) {
    const source = fs.readFileSync(path.join(bundle, "Halo2Verifier.sol"), "utf8");
    const input = {
        language: "Solidity", sources: { "Halo2Verifier.sol": { content: source } },
        settings: { viaIR: false, evmVersion: "paris", optimizer: { enabled: true, runs: 200 },
            outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } }
    };
    const output = JSON.parse(solc.compile(JSON.stringify(input)));
    const errors = (output.errors || []).filter(e => e.severity === "error");
    if (errors.length) throw Error(errors.map(e => e.formattedMessage).join("\n"));
    const artifact = output.contracts["Halo2Verifier.sol"].Halo2Verifier;
    return new ethers.ContractFactory(artifact.abi, artifact.evm.bytecode.object, signer);
}

async function main() {
    const manifestPath = process.env.PSO_MANIFEST || "../distributed-nodes/deployment/manifest.json";
    const manifest = JSON.parse(fs.readFileSync(manifestPath));
    const assignments = JSON.parse(fs.readFileSync(process.env.ZK_ASSIGNMENTS)).assignments;
    const [admin] = await ethers.getSigners();
    const grid = await ethers.getContractAt("GlobalContract", manifest.global);
    if (Number((await ethers.provider.getNetwork()).chainId) !== manifest.chainId ||
        await grid.administrator() !== admin.address) throw Error("Wrong grid or administrator");
    const workers = manifest.nodes.map(({worker, node}) => ({worker, node, group: assignments[worker]}));
    const factories = new Map();
    for (const {worker, node, group} of workers) {
        if (!Number.isInteger(group) || group < 0 || await grid.nodeForWorker(worker) !== node)
            throw Error("Missing assignment or registration for " + worker);
        if (!factories.has(group)) factories.set(group, verifierFactory(
            path.join(process.env.ZK_BUNDLES, "cluster-" + group), admin));
    }
    const registry = await ethers.deployContract("ForecastRegistry", [grid.target]);
    await registry.waitForDeployment();
    const addresses = new Map();
    for (const [group, factory] of factories) {
        const verifier = await factory.deploy();
        await verifier.waitForDeployment();
        addresses.set(group, verifier.target);
    }
    for (const {worker, group} of workers)
        await (await registry.assignModel(worker, addresses.get(group))).wait();
    const scales = Array.from(addresses.keys(), group => {
        const settings = JSON.parse(fs.readFileSync(path.join(process.env.ZK_BUNDLES, "cluster-" + group, "settings.json")));
        const [scale] = settings.model_output_scales;
        if (settings.model_output_scales.length !== 1 || !Number.isInteger(scale) || scale < 0 || scale > 64)
            throw Error("Unsupported forecast scale for cluster " + group);
        return scale;
    });
    const market = await ethers.deployContract("P2PEnergyMarket", [registry.target, [...addresses.values()], scales]);
    const receipt = await market.deploymentTransaction().wait();
    const trading = {registry: registry.target, market: market.target, startBlock: receipt.blockNumber,
        verifiers: Object.fromEntries(addresses)};
    fs.writeFileSync(manifestPath + ".tmp", JSON.stringify({...manifest, trading}, null, 2));
    fs.renameSync(manifestPath + ".tmp", manifestPath);
    console.log(JSON.stringify(trading, null, 2));
}

module.exports = {verifierFactory};
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
