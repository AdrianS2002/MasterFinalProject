const { JsonRpcProvider } = require("ethers");
module.exports = { provider: new JsonRpcProvider(process.env.RPC_URL || "http://127.0.0.1:8545") };
