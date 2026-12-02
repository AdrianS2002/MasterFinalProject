async function deployTopology(ethers, workers, accounts, sizes) {
    const grid = await ethers.deployContract("GlobalContract");
    const clusters = [];
    const nodes = [];
    let offset = 0;
    for (const size of sizes) {
        const cluster = await ethers.deployContract("ClusterContract", [grid.target]);
        await (await grid.registerCluster(cluster.target)).wait();
        clusters.push(cluster);
        for (const entry of workers.slice(offset, offset + size)) {
            const signer = accounts[entry.accountIndex];
            const node = await ethers.deployContract("Node", [grid.target, ...Object.values(entry.profile)]);
            await (await node.configureWorker(signer.address, cluster.target)).wait();
            await (await cluster.registerNode(node.target)).wait();
            nodes.push({entry, node: node.connect(signer), cluster, signer});
        }
        offset += size;
    }
    return {grid, clusters, nodes};
}

module.exports = {deployTopology};
