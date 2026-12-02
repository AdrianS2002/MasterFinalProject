const { expect } = require("chai");
const { ethers } = require("hardhat");
const fixture = require("./fixtures/forecast.json");

describe("EZKL forecast verification", function () {
    let verifier, proof, forecast;
    beforeEach(async function () {
        verifier = await ethers.deployContract("Halo2Verifier");
        const decoded = verifier.interface.decodeFunctionData("verifyProof", fixture.calldata);
        proof = decoded[0];
        forecast = Array.from(decoded[1]);
    });

    it("accepts the real proof for its 24 public forecast values", async function () {
        expect(forecast.map(String)).to.deep.equal(fixture.instances);
        expect(forecast).to.have.length(24);
        expect(await verifier.verifyProof.staticCall(proof, forecast)).to.equal(true);
    });

    it("rejects a modified proof and a modified forecast", async function () {
        const corrupted = ethers.getBytes(proof);
        corrupted[Math.floor(corrupted.length / 2)] ^= 1;
        const changed = [...forecast];
        changed[0] += 1n;
        for (const [bytes, instances] of [[corrupted, forecast], [proof, changed]]) {
            try {
                expect(await verifier.verifyProof.staticCall(bytes, instances)).to.equal(false);
            } catch (error) {
                if (!ethers.isCallException(error) && !/revert/i.test(error.message)) throw error;
            }
        }
    });

    it("records the verified forecast under the assigned Phase 1 worker", async function () {
        const [, signer, other] = await ethers.getSigners();
        const grid = await ethers.deployContract("GlobalContract");
        const cluster = await ethers.deployContract("ClusterContract", [grid.target]);
        await grid.registerCluster(cluster.target);
        const node = await ethers.deployContract("Node", [
            grid.target, [1], [0], [1], [2], [0], [0], [0], [0], [2], [0]
        ]);
        await node.configureWorker(signer.address, cluster.target);
        await cluster.registerNode(node.target);
        const registry = await ethers.deployContract("ForecastRegistry", [grid.target]);
        await expect(registry.connect(other).assignModel(signer.address, verifier.target)).to.be.reverted;
        await registry.assignModel(signer.address, verifier.target);
        await expect(registry.connect(other).publish(proof, forecast)).to.be.reverted;
        await expect(registry.connect(signer).publish(proof, forecast))
            .to.emit(registry, "ForecastVerified").withArgs(node.target, verifier.target, forecast);
        const recorded = await registry.latestForecastHash(node.target);
        const changed = [...forecast];
        changed[0] += 1n;
        await expect(registry.connect(signer).publish(proof, changed)).to.be.reverted;
        expect(await registry.latestForecastHash(node.target)).to.equal(recorded);
    });
});
