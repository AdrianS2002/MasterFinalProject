require("@nomicfoundation/hardhat-ignition-ethers");

require("@nomicfoundation/hardhat-chai-matchers");
const { subtask, task } = require("hardhat/config");
const { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, TASK_TEST } = require("hardhat/builtin-tasks/task-names");

subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD).setAction(async ({solcVersion}, hre, runSuper) => {
    if (solcVersion !== "0.8.26") return runSuper();
    return { compilerPath: require.resolve("solc/soljson.js"), isSolcJs: true,
        version: solcVersion, longVersion: require("solc").version() };
});

task(TASK_TEST).setAction(async (args, hre, runSuper) => {
    // DAOs must share the network selected by the test runner.
    require("./src/utils/rpc").provider = hre.ethers.provider;
    return runSuper(args);
});

module.exports = {
    solidity: {
        compilers: [{
            version: "0.8.26",
            settings: {
                evmVersion: "paris",
                optimizer: { enabled: true, runs: 200 },
                viaIR: true
            }
        }],
        overrides: {
            "contracts/Halo2Verifier.sol": {
                version: "0.8.26",
                settings: { evmVersion: "paris", optimizer: { enabled: true, runs: 200 }, viaIR: false }
            }
        }
    },
    networks: {
        localhost: { url: process.env.RPC_URL || "http://127.0.0.1:8545", timeout: 120000 },
        hardhat: {
            chainId: 1337,
            mining: { auto: true, interval: Number(process.env.PSO_BLOCK_INTERVAL_MS || 0) },
            allowUnlimitedContractSize: true,
            allowUnlimitedTransactionSize: true,
            accounts: {
                count: 40
            }
        }
    },
    paths: {
        sources: "./contracts",
        tests: "./test",
        cache: "./cache",
        artifacts: "./artifacts"
    },
    mocha: {
        timeout: 40000
    }
}
