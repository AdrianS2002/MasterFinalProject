const { ethers } = require("hardhat");
const { balancedSizes, estimateGas } = require("./clusterSizing");
const { deployTopology } = require("./deployTopology");
const { loadCSVData } = require("./loadCSVData");

async function particle(node, cluster, profile, index, round) {
    const [positions, speeds, best, guide] = await Promise.all([
        node.getPosition(), node.getVelocity(), node.getPersonalBestPosition(), cluster.getClusterBestPlan()
    ]);
    // Reuse the same pseudo-random draws for each worker and round across layouts.
    let seed = (index + 1) * 65537 + round;
    function draw(range) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return BigInt(seed % range);
    }
    const velocity = positions.map((x, h) => {
        const social = guide.length === 0 ? x : guide[h];
        return (50n * speeds[h] + 2n * draw(100) * (best[h] - x)
            + 2n * draw(100) * (social - x) + draw(101) - 50n) / 100n;
    });
    const plan = positions.map((x, h) => {
        const low = BigInt(profile.flexibilityBelow[h] - profile.initialRenewableGeneration[h]);
        const high = BigInt(profile.flexibilityAbove[h]);
        const next = x + velocity[h];
        return next < low ? low : next > high ? high : next;
    });
    return {plan, velocity};
}

async function measure(accounts, workers, sizes, rounds) {
    const {grid, nodes} = await deployTopology(ethers, workers, accounts, sizes);
    await (await grid.configureRounds(rounds, workers.length + 10)).wait();
    await (await grid.startOptimization()).wait();
    let peakClosingGas = 0n;
    let peakRoundGas = 0n;
    const closingNodes = new Set([0]);
    let end = sizes[0];
    for (const size of sizes.slice(1)) {
        end += size;
        closingNodes.add(end - 1);
    }
    const submissionOrder = [...nodes.keys()].slice(1).concat(0);
    for (let round = 0; round < rounds; round++) {
        const plans = await Promise.all(nodes.map(({node, cluster, entry}, i) =>
            particle(node, cluster, entry.profile, i, round)));
        let roundGas = 0n;
        // Node zero is in a largest cluster. Its submission closes both tiers.
        for (const i of submissionOrder) {
            const {plan, velocity} = plans[i];
            const tx = await nodes[i].node.submitParticle(round, plan, velocity, {gasLimit: 15_000_000});
            const {gasUsed} = await tx.wait();
            roundGas += gasUsed;
            if (closingNodes.has(i) && gasUsed > peakClosingGas) peakClosingGas = gasUsed;
        }
        if (roundGas > peakRoundGas) peakRoundGas = roundGas;
    }
    if (!await grid.finalized()) throw Error("Benchmark did not finalize");
    return {
        layout: sizes.join(" + "),
        peakClosingGas: Number(peakClosingGas),
        peakRoundGas: Number(peakRoundGas),
        finalGlobalCost: String(await grid.frozenGlobalCost()),
        ...estimateGas(sizes)
    };
}

async function main() {
    const accounts = await ethers.getSigners();
    const profiles = await loadCSVData();
    const count = Number(process.env.PSO_BENCH_WORKERS ?? 10);
    const rounds = Number(process.env.PSO_BENCH_ROUNDS ?? 3);
    if (!Number.isSafeInteger(count) || count < 1 || count > profiles.length || count >= accounts.length)
        throw Error("PSO_BENCH_WORKERS must fit the available profiles and accounts");
    if (!Number.isSafeInteger(rounds) || rounds < 2) throw Error("PSO_BENCH_ROUNDS must be at least two");
    const workers = profiles.slice(0, count).map((profile, i) => ({profile, accountIndex: i + 1}));
    const counts = process.env.PSO_BENCH_COUNTS
        ? process.env.PSO_BENCH_COUNTS.split(",").map(Number)
        : [...new Set([1, Math.min(2, count), Math.min(3, count), count])];
    const layouts = counts.map(k => balancedSizes(count, k));
    const results = [];
    for (const sizes of layouts) results.push(await measure(accounts, workers, sizes, rounds));
    console.table(results);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
