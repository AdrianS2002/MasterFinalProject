const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const fixture = require("./fixtures/forecast.json");

describe("P2P energy auction", function () {
    async function setup() {
        const [admin, buyer, seller, other] = await ethers.getSigners();
        const grid = await ethers.deployContract("GlobalContract");
        const cluster = await ethers.deployContract("ClusterContract", [grid.target]);
        await grid.registerCluster(cluster.target);
        const verifier = await ethers.deployContract("Halo2Verifier");
        const registry = await ethers.deployContract("ForecastRegistry", [grid.target]);
        const nodes = [];
        for (const worker of [buyer, seller]) {
            const profile = [3,0,1,10,worker === buyer ? 0 : 10,10,5,0,10,0]
                .map(value => Array(24).fill(value));
            const node = await ethers.deployContract("Node", [grid.target, ...profile]);
            await node.configureWorker(worker.address, cluster.target);
            await cluster.registerNode(node.target);
            await registry.assignModel(worker.address, verifier.target);
            nodes.push(node.connect(worker));
        }
        await grid.configureRounds(1, 50);
        await grid.startOptimization();
        for (const node of nodes) await node.submitParticle(0, Array(24).fill(3), Array(24).fill(0));
        const market = await ethers.deployContract("P2PEnergyMarket", [registry.target, [verifier.target], [10]]);
        const [proof, values] = verifier.interface.decodeFunctionData("verifyProof", fixture.calldata);
        const instances = [...values];
        const place = (who, bid, qty, price, green, slot = 0) =>
            market.connect(who).placeOrder(slot, bid, qty, price, green, proof, instances);
        return {buyer, seller, other, market, place, proof, instances};
    }

    it("verifies each order and fills eligible asks by price, then arrival, at maker prices", async () => {
        const {place, market, seller, buyer} = await loadFixture(setup);
        await expect(place(seller, false, 50, 40, false)).to.emit(market, "ProofVerified");
        await expect(place(seller, false, 60, 75, true)).to.emit(market, "OrderPlaced");
        await place(seller, false, 35, 70, true);
        await place(seller, false, 30, 70, true);
        const tx = await place(buyer, true, 80, 80, true);
        for (const [ask, qty, price] of [[3,35,70], [4,30,70], [2,15,75]])
            await expect(tx).to.emit(market, "TradeExecuted").withArgs(5, ask, 0, buyer.address, seller.address, qty, price, true);
        expect((await market.orders(2)).remaining).to.equal(45);
        expect((await market.orders(1)).remaining).to.equal(50);
        expect(await market.openOrders(0, true)).to.deep.equal([]);
    });

    it("matches an arriving ask against a resting bid and isolates hours, price limits and green preferences", async () => {
        const {place, market, seller, buyer} = await loadFixture(setup);
        await place(buyer, true, 80, 90, true);
        await place(seller, false, 10, 70, true, 1);
        await place(seller, false, 10, 91, true);
        await place(seller, false, 10, 70, false);
        await expect(place(seller, false, 20, 70, true)).to.emit(market, "TradeExecuted")
            .withArgs(1,5,0,buyer.address,seller.address,20,90,true);
        expect((await market.orders(1)).remaining).to.equal(60);
        await expect(market.connect(seller).cancel(1)).to.be.reverted;
        await market.connect(buyer).cancel(1);
        expect(await market.committed(buyer.address, 0)).to.equal(20);
        await expect(place(buyer, true, 200, 80, false)).to.emit(market, "TradeExecuted")
            .withArgs(6,4,0,buyer.address,seller.address,10,70,false);
    });

    it("rejects altered proofs or outputs, unregistered workers and repeated overcommitment", async () => {
        const {place, market, seller, buyer, other, instances, proof} = await loadFixture(setup);
        const bad = ethers.getBytes(proof);
        bad[40] ^= 1;
        for (const [p, xs] of [[bad, instances], [proof, [instances[0]+1n, ...instances.slice(1)]]])
            await expect(market.connect(buyer).placeOrder(0,true,1,50,true,p,xs)).to.be.reverted;
        await expect(place(other,true,1,50,true)).to.be.revertedWith("unassigned model");
        await expect(place(buyer,true,1,50,true,24)).to.be.revertedWith("invalid order");
        await expect(place(seller,true,1,50,true)).to.be.revertedWith("insufficient energy");
        await place(buyer,true,221,50,true);
        await expect(place(buyer,true,1,50,true)).to.be.revertedWith("insufficient energy");
        expect(await market.nextId()).to.equal(2);
    });
});
