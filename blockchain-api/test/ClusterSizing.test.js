const { expect } = require("chai");
const { ethers } = require("hardhat");
const { balancedSizes, estimateGas, selectLayout } = require("../scripts/clusterSizing");
const { deployTopology } = require("../scripts/deployTopology");
const { loadCSVData } = require("../scripts/loadCSVData");

describe("Gas-budgeted cluster deployment", function () {
    it("splits workers evenly and honours explicit count and size", function () {
        expect(balancedSizes(10, 3)).to.deep.equal([4, 3, 3]);
        expect(balancedSizes(3, 2)).to.deep.equal([2, 1]);
        expect(selectLayout(10, {PSO_CLUSTER_COUNT: "3"}).sizes).to.deep.equal([4, 3, 3]);
        expect(selectLayout(10, {PSO_CLUSTER_SIZE: "4"}).sizes).to.deep.equal([4, 3, 3]);
        expect(() => selectLayout(3, {PSO_CLUSTER_COUNT: "4"})).to.throw("Cluster count");
        expect(() => selectLayout(3, {PSO_CLUSTER_COUNT: "2", PSO_CLUSTER_SIZE: "2"})).to.throw("Set only one");
    });

    it("selects the cheapest feasible layout and supports multi-cluster demonstrations", function () {
        const budget = estimateGas([5, 5]).estimatedClosingGas;
        expect(selectLayout(10, {PSO_MAX_CLOSING_GAS: String(budget)}).sizes).to.deep.equal([5, 5]);
        expect(selectLayout(3, {}).sizes).to.deep.equal([3]);
        expect(selectLayout(28, {}).sizes).to.deep.equal([14, 14]);
        expect(selectLayout(3, {PSO_MULTI_CLUSTER: "1"}).sizes).to.deep.equal([2, 1]);
        expect(() => selectLayout(10, {PSO_MAX_CLOSING_GAS: "100"})).to.throw("No balanced layout");
        expect(selectLayout(3, {PSO_CLUSTER_COUNT: "2", PSO_MAX_CLOSING_GAS: "100"}).withinGasBudget).to.equal(false);
    });

    for (const [name, env] of [
        ["explicit cluster count", {PSO_CLUSTER_COUNT: "2"}],
        ["explicit maximum cluster size", {PSO_CLUSTER_SIZE: "2"}],
        ["automatic sizing", {PSO_MAX_CLOSING_GAS: String(estimateGas([2, 1]).estimatedClosingGas)}]
    ]) {
        it(`deploys with ${name} and advances over multiple rounds`, async function () {
            const profiles = (await loadCSVData()).slice(0, 3);
            const workers = profiles.map((profile, i) => ({profile, accountIndex: i + 1}));
            const layout = selectLayout(workers.length, env);
            expect(layout.sizes).to.deep.equal([2, 1]);
            const accounts = await ethers.getSigners();
            const {grid, clusters, nodes} = await deployTopology(ethers, workers, accounts, layout.sizes);
            for (const [i, cluster] of clusters.entries())
                expect(await cluster.getNodeAddresses()).to.have.length(layout.sizes[i]);
            await grid.configureRounds(3, 30);
            await grid.startOptimization();
            for (let round = 0; round < 3; round++) {
                // Close the largest cluster last to include both tiers in one receipt.
                for (const i of [2, 1, 0]) {
                    const profile = profiles[i];
                    const position = profile.flexibilityBelow.map((min, h) => min - profile.initialRenewableGeneration[h]);
                    const tx = await nodes[i].node.submitParticle(round, position, Array(24).fill(0));
                    const receipt = await tx.wait();
                    if (i === 0) expect(receipt.gasUsed).to.be.lte(layout.gasCeiling);
                }
            }
            expect(await grid.finalized()).to.equal(true);
            const updates = await grid.queryFilter(grid.filters.GlobalPlanUpdated());
            expect(updates).to.have.length(3);
            const costs = updates.map(log => BigInt.asIntN(256, log.args.bestGlobalCost));
            expect(costs[2]).to.be.lte(costs[0]);
            expect(await grid.frozenGlobalCost()).to.equal(costs[2]);
        });
    }
});
