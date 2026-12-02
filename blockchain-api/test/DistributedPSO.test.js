const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { deployTopology } = require("../scripts/deployTopology");

it("produces the same exact global reference for 2 + 1 and 3 workers", async function () {
    const accounts = await ethers.getSigners();
    const plans = [[1, 2, 0], [2, 2, 0], [0, 8, 0]];
    const workers = plans.map((_, i) => ({
        accountIndex: i + 1,
        profile: {
            initialPosition: [10, 10, 0], initialVelocity: [0, 0, 0],
            initialTariff: [10, 10, 10], initialCapacity: [20, 20, 20],
            initialRenewableGeneration: [0, 0, 0], initialBatteryCapacity: [0, 0, 0],
            initialBatteryCharge: [0, 0, 0], initialFlexibleLoad: [0, 0, 0],
            flexibilityAbove: [20, 20, 0], flexibilityBelow: [0, 0, 0]
        }
    }));
    for (const sizes of [[3], [2, 1]]) {
        const {grid, clusters, nodes} = await deployTopology(ethers, workers, accounts, sizes);
        await grid.configureRounds(2, 30);
        await grid.startOptimization();
        for (const [i, {node}] of nodes.slice(0, -1).entries())
            await node.submitParticle(0, plans[i], [0, 0, 0]);
        await expect(nodes[2].node.submitParticle(0, plans[2], [0, 0, 0]))
            .to.emit(grid, "IterationStarted").withArgs(1, [1, 4, 5]);
        expect(await grid.getGlobalOptimalPlanArray()).to.deep.equal([1n, 4n, 5n]);
        expect(await grid.getBestPosition(clusters[0].target)).to.deep.equal(
            sizes.length === 1 ? [1n, 4n, 5n] : [1n, 2n, 5n]);
    }
});

describe("Distributed hierarchical PSO", function () {
    let grid, clusters, nodes, workers, outsider;
    beforeEach(async function () {
        const [, a, b, c, other] = await ethers.getSigners();
        workers = [a, b, c];
        outsider = other;
        grid = await ethers.deployContract("GlobalContract");
        clusters = [];
        nodes = [];
        for (let i = 0; i < 2; i++) {
            const cluster = await ethers.deployContract("ClusterContract", [grid.target]);
            await grid.registerCluster(cluster.target);
            clusters.push(cluster);
        }
        for (let i = 0; i < workers.length; i++) {
            const cluster = clusters[i === 2 ? 1 : 0];
            const node = await ethers.deployContract("Node", [
                grid.target, [10], [0], [10], [20], [0], [0], [0], [0], [20], [0]
            ]);
            await node.configureWorker(workers[i].address, cluster.target);
            await cluster.registerNode(node.target);
            nodes.push(node.connect(workers[i]));
        }
        await grid.configureRounds(2, 30);
    });

    it("aggregates each complete round once, improves cost and finalizes the last round", async function () {
        await expect(grid.startOptimization()).to.emit(grid, "IterationStarted").withArgs(0, [0]);
        await expect(nodes[0].submitParticle(0, [8], [-2])).to.emit(clusters[0], "NodeSubmitted")
            .withArgs(0, workers[0].address, 1);
        expect(await clusters[0].completedRounds()).to.equal(0);
        await expect(nodes[1].submitParticle(0, [8], [-2])).to.emit(clusters[0], "ClusterAggregated").withArgs(0, 1);
        expect(await grid.iteration()).to.equal(0);
        await expect(nodes[2].submitParticle(0, [8], [-2])).to.emit(grid, "IterationStarted").withArgs(1, [8]);
        expect(await grid.bestGlobalCost()).to.equal(240);
        for (const node of nodes.slice(0, 2)) await node.submitParticle(1, [6], [-2]);
        // Each node pays 60 minus the below-reference adjustment of 4.
        await expect(nodes[2].submitParticle(1, [6], [-2])).to.emit(grid, "GlobalPlanUpdated").withArgs(1, 168);
        expect(await grid.finalized()).to.equal(true);
        expect(await grid.frozenGlobalCost()).to.equal(168);
        expect(await grid.getBestGlobalPlan()).to.deep.equal([6n]);
        expect(await grid.queryFilter(grid.filters.IterationStarted())).to.have.length(2);
        await expect(nodes[0].submitParticle(2, [6], [0])).to.be.reverted;
    });

    it("rejects impersonation, duplicate, stale and premature submissions and manual overrides", async function () {
        await expect(grid.connect(outsider).startOptimization()).to.be.reverted;
        await expect(nodes[0].submitParticle(0, [8], [0])).to.be.reverted;
        await grid.startOptimization();
        await expect(nodes[0].connect(workers[1]).submitParticle(0, [8], [0])).to.be.reverted;
        await expect(clusters[0].connect(outsider).submit(0, [8], 0)).to.be.reverted;
        await expect(grid.connect(outsider).reportCluster(0, [8], 0, [1])).to.be.reverted;
        await expect(grid.finalizePlan()).to.be.reverted;
        await expect(grid.computeGlobalOptimalPlan()).to.be.reverted;
        await expect(nodes[0].updateVelocityAndPosition()).to.be.reverted;
        await expect(nodes[0].submitParticle(1, [8], [0])).to.be.reverted;
        await nodes[0].submitParticle(0, [8], [0]);
        await expect(nodes[0].submitParticle(0, [9], [0])).to.be.reverted;
        expect(await nodes[0].getPosition()).to.deep.equal([8n]);
        await nodes[1].submitParticle(0, [8], [0]);
        await nodes[2].submitParticle(0, [8], [0]);
        await expect(nodes[0].submitParticle(0, [8], [0])).to.be.reverted;
    });

    it("enforces unique worker registration and preserves a signed export credit", async function () {
        const exporting = await ethers.deployContract("Node", [
            grid.target, [10], [0], [1000], [20], [20], [0], [0], [0], [20], [0]
        ]);
        await exporting.configureWorker(outsider.address, clusters[1].target);
        await clusters[1].registerNode(exporting.target);
        const duplicate = await ethers.deployContract("Node", [
            grid.target, [10], [0], [10], [20], [0], [0], [0], [0], [20], [0]
        ]);
        await duplicate.configureWorker(outsider.address, clusters[0].target);
        await expect(clusters[0].registerNode(duplicate.target)).to.be.reverted;
        await grid.startOptimization();
        await exporting.connect(outsider).submitParticle(0, [-2], [-12]);
        for (const node of nodes) await node.submitParticle(0, [8], [-2]);
        const signedCost = await grid.bestGlobalCost();
        expect(signedCost).to.equal(-1364);
        const [update] = await grid.queryFilter(grid.filters.GlobalPlanUpdated());
        expect(BigInt.asIntN(256, update.args.bestGlobalCost)).to.equal(signedCost);
    });

    it("carries missing nodes forward and advances even with a silent cluster", async function () {
        await grid.startOptimization();
        await nodes[0].submitParticle(0, [7], [-3]);
        await expect(clusters[0].closeExpired(0)).to.be.reverted;
        await network.provider.send("hardhat_mine", ["0x20"]);
        await expect(nodes[1].submitParticle(0, [7], [0])).to.be.reverted;
        await clusters[0].connect(outsider).closeExpired(0);
        await expect(clusters[0].closeExpired(0)).to.be.reverted;
        await clusters[1].connect(outsider).closeExpired(0);
        expect(await grid.iteration()).to.equal(1);
        expect(await grid.bestGlobalCost()).to.equal(270);
        await network.provider.send("hardhat_mine", ["0x20"]);
        for (const cluster of clusters) await cluster.closeExpired(1);
        expect(await grid.frozenGlobalCost()).to.equal(270);
    });
});
