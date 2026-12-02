const { ethers } = require("hardhat");
const fs = require("node:fs/promises");
const path = require("node:path");
const { loadCSVData } = require("./loadCSVData");
const { selectLayout } = require("./clusterSizing");
const { deployTopology } = require("./deployTopology");

async function deploy(name, ...args) {
    const factory = await ethers.getContractFactory(name);
    const contract = await factory.deploy(...args);
    return contract.waitForDeployment();
}

function connectDatabase() {
    return require("mysql2/promise").createConnection({
        host: process.env.DB_HOST || "localhost", user: process.env.DB_USER || "root",
        password: process.env.DB_PASSWORD ?? "root", database: process.env.DB_NAME || "licenta-dsrl"
    });
}

async function assignedWorkers(accounts, profiles) {
    const db = await connectDatabase();
    try {
        const [rows] = await db.query(`
            SELECT c.id, c.name, u.address AS owner
            FROM contracts c JOIN users u ON LOWER(u.address) = LOWER(c.owner)
            WHERE c.type = 'Node' AND u.address <> ?
            ORDER BY c.id`, [ethers.ZeroAddress]);
        if (!rows.length) throw Error("No assigned consumption points. Seed with PSO_NODES, assign points in the app, then clear PSO_NODES.");
        if (rows.length >= accounts.length) throw Error("Need one Hardhat worker account per assigned consumption point, plus the deployer");
        const seen = new Set();
        const reserved = new Set([0]);
        const workers = rows.map(({id, name, owner}) => {
            const ownerKey = owner.toLowerCase();
            const accountIndex = accounts.findIndex(account => account.address.toLowerCase() === ownerKey);
            const profileIndex = Number(/^Node ([1-9]\d*)$/.exec(name)?.[1]) - 1;
            if (!profiles[profileIndex]) throw Error(`${name}: expected a Node N name matching a row in nodes.csv`);
            if (seen.has(ownerKey)) throw Error(`Multiple consumption points assigned to ${owner}`);
            seen.add(ownerKey);
            if (accountIndex > 0) reserved.add(accountIndex);
            return {id, name, owner, accountIndex, profile: profiles[profileIndex]};
        });
        for (const worker of workers) {
            if (worker.accountIndex > 0) continue;
            worker.accountIndex = accounts.findIndex((_, index) => !reserved.has(index));
            reserved.add(worker.accountIndex);
        }
        return workers;
    } finally {
        await db.end();
    }
}

async function registerDatabase(entries, markets, assigned) {
    const db = await connectDatabase();
    try {
        await db.beginTransaction();
        const [users] = await db.query("SELECT username FROM credentials");
        const types = ['Cluster', 'GlobalContract', 'DayAheadMarket', 'IntradayMarket'];
        if (!assigned.length) types.push('Node');
        await db.query("DELETE FROM contracts WHERE type IN (?)", [types]);
        for (const {id, owner, address} of assigned) {
            const [result] = await db.execute(
                "UPDATE contracts SET address = ? WHERE id = ? AND type = 'Node' AND LOWER(owner) = LOWER(?)",
                [address, id, owner]);
            if (result.affectedRows !== 1) throw Error(`Consumption point ${id} changed during deployment`);
        }
        for (const {username} of users) {
            for (const [type, address] of Object.entries(markets))
                entries.push([type + " - " + username, address, username, type]);
        }
        for (const entry of entries) {
            const [row] = await db.execute("INSERT INTO contracts (name,address,owner,type) VALUES (?,?,?,?)", entry);
            if (entry[3] === "Node")
                await db.execute("INSERT INTO locations (contract_id,country,city,address) VALUES (?,?,?,?)",
                    [row.insertId, "Romania", "Cluj-Napoca", "Nicolae Titulescu Nr. " + entry[0].split(" ")[1]]);
        }
        await db.commit();
    } catch (error) {
        await db.rollback();
        throw error;
    } finally {
        await db.end();
    }
}

function positive(name, fallback) {
    const n = Number(process.env[name] ?? fallback);
    if (!Number.isSafeInteger(n) || n < 1) throw Error("Invalid " + name);
    return n;
}

async function main() {
    const accounts = await ethers.getSigners();
    const profiles = await loadCSVData();
    const useDatabase = process.env.PSO_SKIP_DB !== "1";
    const automatic = useDatabase && process.env.PSO_NODES === undefined;
    const count = automatic ? undefined : positive("PSO_NODES", profiles.length);
    const rounds = positive("PSO_ROUNDS", 20);
    const timeout = positive("PSO_TIMEOUT_BLOCKS", 100);
    if (!automatic && (count > profiles.length || count >= accounts.length))
        throw Error("Need a CSV row and funded signer per worker");
    const workers = automatic ? await assignedWorkers(accounts, profiles)
        : profiles.slice(0, count).map((profile, i) => ({profile, accountIndex: i + 1, name: `Node ${i + 1}`}));
    const layout = selectLayout(workers.length);
    console.log(`Deploying ${workers.length} workers${automatic ? " from assigned consumption points" : ""} across ${layout.clusterCount} clusters [${layout.sizes.join(", ")}]. Estimated closing gas ${layout.estimatedClosingGas}.`);
    if (!layout.withinGasBudget) console.warn(`Manual layout exceeds the estimated gas budget of ${layout.gasCeiling}`);
    const {grid: global, clusters, nodes} = await deployTopology(ethers, workers, accounts, layout.sizes);
    const da = await deploy("DayAheadMarket");
    const id = await deploy("IntradayMarket", da.target);
    const entries = [["GlobalContract", global.target, accounts[0].address, "GlobalContract"]];
    for (const [i, cluster] of clusters.entries())
        entries.push([`Cluster ${i + 1}`, cluster.target, "dsrl", "Cluster"]);
    const manifest = {
        chainId: Number((await ethers.provider.getNetwork()).chainId), global: global.target,
        layout, dayAhead: da.target, intraday: id.target, clusters: clusters.map(cluster => cluster.target), nodes: []
    };
    const dir = path.resolve(process.env.PSO_OUTPUT || "../distributed-nodes/deployment");
    await fs.mkdir(dir, {recursive: true});
    for (const [i, {entry, node, cluster, signer}] of nodes.entries()) {
        const {profile, accountIndex, name} = entry;
        const worker = signer.address;
        if (automatic) entry.address = node.target;
        else entries.push([name, node.target, worker, "Node"]);
        const file = "node-" + (i + 1) + ".csv";
        const rows = profile.initialPosition.map((_, hour) => Object.values(profile).map(col => col[hour]).join(","));
        await fs.writeFile(path.join(dir, file), [Object.keys(profile).join(","), ...rows].join("\n"));
        manifest.nodes.push({node: node.target, worker, accountIndex, owner: entry.owner ?? worker,
            cluster: cluster.target, profile: file});
    }
    if (useDatabase)
        await registerDatabase(entries, {DayAheadMarket: da.target, IntradayMarket: id.target}, automatic ? workers : []);
    await (await global.configureRounds(rounds, timeout)).wait();
    const receipt = await (await global.startOptimization()).wait();
    manifest.startBlock = receipt.blockNumber;
    await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
    console.log("Started round 0. Worker manifest:", path.join(dir, "manifest.json"));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
