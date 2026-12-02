function positive(name, value) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 1) throw Error(`Invalid ${name}`);
    return number;
}

function balancedSizes(workers, count) {
    if (!Number.isSafeInteger(workers) || !Number.isSafeInteger(count) || count < 1 || count > workers)
        throw Error("Cluster count must be between one and the worker count");
    const base = Math.floor(workers / count);
    return Array.from({length: count}, (_, i) => base + Number(i < workers % count));
}

// Empirical model for the 24-hour CSV workload. Peak includes a safety margin
// over measured receipts when the largest cluster closes the network round.
// Round totals include a per-worker term and a per-cluster reporting term.
function estimateGas(sizes) {
    const workers = sizes.reduce((sum, size) => sum + size, 0);
    const count = sizes.length;
    return {
        estimatedClosingGas: 5_450_000 + 155_000 * Math.max(...sizes) + 145_000 * count,
        estimatedTotalRoundGas: 1_500_000 * workers + 2_500_000 * count + 1_200_000,
    };
}

function selectLayout(workers, env = process.env) {
    const gasCeiling = positive("PSO_MAX_CLOSING_GAS", env.PSO_MAX_CLOSING_GAS ?? 8_000_000);
    const manualCount = env.PSO_CLUSTER_COUNT;
    const manualSize = env.PSO_CLUSTER_SIZE;
    if (manualCount !== undefined && manualSize !== undefined)
        throw Error("Set only one of PSO_CLUSTER_COUNT and PSO_CLUSTER_SIZE");

    function layout(clusterCount, mode) {
        const sizes = balancedSizes(workers, clusterCount);
        const estimate = estimateGas(sizes);
        return {mode, clusterCount, sizes, gasCeiling, ...estimate,
            withinGasBudget: estimate.estimatedClosingGas <= gasCeiling};
    }

    if (manualCount !== undefined) return layout(positive("PSO_CLUSTER_COUNT", manualCount), "count");
    if (manualSize !== undefined)
        return layout(Math.ceil(workers / positive("PSO_CLUSTER_SIZE", manualSize)), "size");

    const minimum = env.PSO_MULTI_CLUSTER === "1" && workers >= 3 ? 2 : 1;
    let best;
    for (let count = minimum; count <= workers; count++) {
        const candidate = layout(count, "automatic");
        if (candidate.withinGasBudget &&
            (!best || candidate.estimatedTotalRoundGas < best.estimatedTotalRoundGas)) best = candidate;
    }
    if (!best) throw Error(`No balanced layout for ${workers} workers fits PSO_MAX_CLOSING_GAS=${gasCeiling}`);
    return best;
}

module.exports = {balancedSizes, estimateGas, selectLayout};
