const express = require("express");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Contract, ZeroHash, verifyMessage } = require("ethers");
const db = require("../db-dao/database");
const rpc = require("../utils/rpc");
const {session,manager} = require("../utils/session");
const dashboard = require("../eth-business/grid-dashboard");
const {isAddress} = require("ethers");
const router = express.Router();
const defaultManifest = path.resolve(__dirname, "../../../distributed-nodes/deployment/manifest.json");
const fail = (status, message) => Object.assign(new Error(message), {status});
const route = fn => (req, res) => fn(req, res).catch(e =>
    res.status(e.status || 503).json({error: e.status ? e.message : "Trading service unavailable"}));

async function deployment(requireMarket=true) {
    const manifest = JSON.parse(await fs.readFile(process.env.PSO_MANIFEST || defaultManifest));
    if (requireMarket && !manifest.trading) throw fail(503, "Deploy the forecast verifiers and P2P market first");
    return manifest;
}


async function owned(manifest, userId) {
    const [rows] = await db.execute(`SELECT c.id, c.name, c.address, u.id AS userId, c.owner
        FROM contracts c JOIN users u ON LOWER(c.owner) = LOWER(u.address)
        WHERE c.type = 'Node' AND u.id = ? ORDER BY c.id`, [userId]);
    return rows.filter(r => manifest.nodes.some(n => n.node.toLowerCase() === r.address.toLowerCase()
        && n.owner.toLowerCase() === r.owner.toLowerCase()));
}

async function point(req,requireMarket=true) {
    const manifest = await deployment(requireMarket);
    const row = (await owned(manifest, session(req))).find(r => String(r.id) === req.params.id);
    if (!row) throw fail(404, "Assigned consumption point not found");
    return {row, manifest};
}

const policyColumns = "policy_text AS text, reserve_pct AS reservePct, min_sell_bani AS minSellBani, max_buy_bani AS maxBuyBani, green_only AS greenOnly";
// Only the isolated, successful synthetic Qwen test exports this public report.
router.get("/demo", route(async (_req,res)=>{
    const report=path.resolve(__dirname,"../../../licentaFront/public/local-demo-trade.json");
    res.set("Cache-Control","no-store");
    try { res.json(JSON.parse(await fs.readFile(report,"utf8"))); }
    catch(error) { if(error.code==="ENOENT") res.json(null); else throw error; }
}));
async function readPolicy(row) {
    const [rows] = await db.execute(`SELECT ${policyColumns} FROM trading_policies WHERE contract_id=? AND user_id=?`, [row.id,row.userId]);
    return rows.length ? {...rows[0], greenOnly: Boolean(rows[0].greenOnly)} : null;
}

router.get("/nodes",route(async(req,res)=>{
    const manifest=await deployment(false);
    const rows=await owned(manifest,session(req));
    res.json(rows.map(row=>({...row,worker:manifest.nodes.find(n=>n.node.toLowerCase()===row.address.toLowerCase()).worker,
        marketDeployed:Boolean(manifest.trading)})));
}));
router.get("/manager/grid",route(async(req,res)=>{
    await manager(req);
    res.json(await dashboard.gridView(await deployment(false)));
}));
router.get("/manager/book",route(async(req,res)=>{
    await manager(req);
    res.json(await dashboard.auctionView(await deployment(false)));
}));
router.get("/nodes/:id/schedule",route(async(req,res)=>{
    const {manifest,row}=await point(req,false);
    res.json(await dashboard.ownerView(manifest,manifest.nodes.find(n=>n.node.toLowerCase()===row.address.toLowerCase())));
}));
router.get("/nodes/:id/orders",route(async(req,res)=>{
    const {manifest,row}=await point(req,false);
    const item=manifest.nodes.find(n=>n.node.toLowerCase()===row.address.toLowerCase());
    res.json(await dashboard.auctionView(manifest,item.worker));
}));
router.get("/nodes/:id/balancing",route(async(req,res)=>{
    const {manifest,row}=await point(req,false);
    const item=manifest.nodes.find(n=>n.node.toLowerCase()===row.address.toLowerCase());
    const {blockTag}=await dashboard.snapshot(manifest);
    const at={blockTag},da=dashboard.contract("DayAheadMarket",manifest.dayAhead);
    const cleared=await da.marketCleared(at);
    const submitted=await da.bids(item.worker,at);
    const accepted=cleared && submitted?(await da.getNodeSchedule(item.worker,at)).map(n=>Number(n)/100):null;
    const [rows]=await db.execute("SELECT c.address FROM contracts c JOIN credentials u ON c.owner=u.username WHERE u.user_id=? AND c.type='IntradayMarket'",[row.userId]);
    const address=manifest.intraday || rows[0]?.address;
    const payload={accepted,cleared,submitted:Boolean(submitted),deviations:null,imbalanceCost:null};
    if(address){
        const market=dashboard.contract("IntradayMarket",address);
        if(await market.dayAheadMarketAddress(at)!==da.target)throw fail(409,"Intraday market belongs to another deployment");
        const logs=await dashboard.events(market,market.filters.DeviationRecorded(item.worker),manifest.startBlock ?? 0,blockTag);
        if(logs.length){
            payload.deviations=Array(96).fill(null);
            for(const e of logs)payload.deviations[Number(e.args.interval)]=Number(e.args.dev)/100;
            payload.imbalanceCost=Number(await market.computeImbalanceCost(item.worker,0,95,at))/10000;
        }
    }
    res.json(payload);
}));
router.get("/nodes/:id/runtime",route(async(req,res)=>{
    const {manifest,row}=await point(req);
    const [rows]=await db.execute("SELECT created_at,detail FROM trading_logs WHERE market=? AND contract_id=? AND user_id=? AND JSON_UNQUOTE(JSON_EXTRACT(detail,'$.event'))='runtime' ORDER BY id DESC LIMIT 1",[manifest.trading.market,row.id,row.userId]);
    res.json({...rows[0],catalog:await localModels()});
}));

let catalogRequest, catalogExpiry=0;
function localModels() {
    if(Date.now()>=catalogExpiry){
        catalogExpiry=Date.now()+30000;
        catalogRequest=fetch("http://127.0.0.1:11434/api/tags",{signal:AbortSignal.timeout(2000)})
            .then(async r=>r.ok?(await r.json()).models.map(m=>m.name):null)
            .catch(()=>null);
    }
    return catalogRequest;
}

// Return unsigned calldata. The browser wallet signs with the contract's operator
// or the selected consumption point's worker and displays the transaction first.
router.post("/prepare",route(async(req,res)=>{
    const userId=session(req);
    const {action,args}=req.body;
    const da=["openBidding","clearMarket","submitBid"].includes(action);
    const intraday=["updateInterval","updateRenewableForecast","setPenalties"].includes(action);
    if ((!da && !intraday && action!=="cancel") || !Array.isArray(args)) throw fail(400,"Unknown market operation");
    const owner=action==="cancel" || action==="submitBid";
    if (!owner) await manager(req);
    const manifest=await deployment(action==="cancel");
    await dashboard.snapshot(manifest);
    let address=da?manifest.dayAhead:intraday?manifest.intraday:manifest.trading.market;
    if (!address && intraday) {
        const [rows]=await db.execute("SELECT DISTINCT c.address FROM contracts c JOIN credentials u ON c.owner=u.username WHERE u.user_id=? AND c.type='IntradayMarket'",[userId]);
        address=rows[0]?.address;
    }
    if (!isAddress(address)) throw fail(409,"Market address missing from deployment");
    const c=dashboard.contract(da?"DayAheadMarket":intraday?"IntradayMarket":"P2PEnergyMarket",address);
    if (intraday && await c.dayAheadMarketAddress()!==manifest.dayAhead) throw fail(409,"Intraday market belongs to another deployment");
    let from;
    if (owner) {
        const row=(await owned(manifest,userId)).find(r=>r.id===req.body.pointId);
        if (!row) throw fail(403,"Select an assigned consumption point");
        from=manifest.nodes.find(n=>n.node.toLowerCase()===row.address.toLowerCase()).worker;
    } else from=await c.operator();
    let data;
    try { data=c.interface.encodeFunctionData(action,args); }
    catch { throw fail(400,"Invalid market values or array lengths"); }
    try { await rpc.provider.call({from,to:address,data}); }
    catch { throw fail(409,"Contract rejected these values for the current market state"); }
    res.json({chainId:manifest.chainId,from,to:address,data});
}));
router.get("/nodes/:id/policy", route(async (req,res) => res.json(await readPolicy((await point(req)).row))));
router.put("/nodes/:id/policy", route(async (req,res) => {
    const {row} = await point(req);
    const {text, reservePct, minSellBani, maxBuyBani, greenOnly} = req.body;
    const inRange = (x, max) => Number.isInteger(x) && x >= 0 && x <= max;
    if (typeof text !== "string" || !text.trim() || text.length > 2000 || !inRange(reservePct,100) ||
        !inRange(minSellBani,1000000) || !inRange(maxBuyBani,1000000) || typeof greenOnly !== "boolean")
        throw fail(400, "Invalid trading policy or limits");
    await db.execute(`INSERT INTO trading_policies VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE
        policy_text=VALUES(policy_text),reserve_pct=VALUES(reserve_pct),min_sell_bani=VALUES(min_sell_bani),
        max_buy_bani=VALUES(max_buy_bani),green_only=VALUES(green_only)`,
        [row.id,row.userId,text.trim(),reservePct,minSellBani,maxBuyBani,greenOnly]);
    res.json(await readPolicy(row));
}));
router.get("/nodes/:id/logs", route(async (req,res) => {
    const {row,manifest} = await point(req);
    const [logs] = await db.execute("SELECT id, created_at, detail FROM trading_logs WHERE market=? AND contract_id=? AND user_id=? ORDER BY id DESC LIMIT 50",
        [manifest.trading.market,row.id,row.userId]);
    res.json(logs);
}));

// Workers authenticate with the signer already assigned to their consumption point.
router.post("/agent", route(async (req,res) => {
    const manifest = await deployment();
    const {message, signature} = req.body;
    let data, worker;
    try {
        data = JSON.parse(message);
        worker = verifyMessage(message, signature);
    } catch { throw fail(401,"Invalid worker signature"); }
    if (data.domain !== "grid-p2p-v1" || data.market !== manifest.trading.market || data.chain !== manifest.chainId ||
        !Number.isSafeInteger(data.time) || Math.abs(Date.now()-data.time) > 60000 ||
        !/^[a-f0-9-]{36}$/.test(data.id)) throw fail(401,"Invalid worker request");
    const item = manifest.nodes.find(n => n.worker.toLowerCase() === worker.toLowerCase());
    if (!item) throw fail(403,"Unregistered worker");
    const [rows] = await db.execute(`SELECT c.id, u.id AS userId FROM contracts c
        JOIN users u ON LOWER(c.owner)=LOWER(u.address) WHERE c.type='Node'
        AND LOWER(c.address)=LOWER(?) AND LOWER(u.address)=LOWER(?)`, [item.node,item.owner]);
    if (rows.length !== 1) throw fail(404,"Worker has no assigned database point");
    if (data.action === "policy") return res.json(await readPolicy(rows[0]));
    if (data.action !== "log" || !data.detail || typeof data.detail.event !== "string" ||
        JSON.stringify(data.detail).length > 4096) throw fail(400,"Invalid agent log");
    await db.execute(`INSERT INTO trading_logs (market,contract_id,user_id,request_id,detail)
        VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE request_id=VALUES(request_id)`,
        [data.market,rows[0].id,rows[0].userId,data.id,JSON.stringify(data.detail)]);
    res.json({recorded:true});
}));

router.get("/trades", route(async (req,res) => {
    const {chainId, global, trading} = await deployment();
    const abi = require("../../artifacts/contracts/P2PEnergyMarket.sol/P2PEnergyMarket.json").abi;
    const market = new Contract(trading.market, abi, rpc.provider);
    if (Number((await rpc.provider.getNetwork()).chainId) !== chainId || await market.grid() !== global)
        throw fail(503,"Wrong chain or market deployment");
    let end = await rpc.provider.getBlockNumber();
    if (req.query.before !== undefined) {
        const before = Number(req.query.before);
        if (!Number.isSafeInteger(before) || before < 0) throw fail(400,"Invalid block cursor");
        end = Math.min(end,before-1);
    }
    const start = Math.max(trading.startBlock,end-1999);
    const logs = end >= start ? await market.queryFilter(market.filters.TradeExecuted(),start,end) : [];
    // Each worker is bound to one immutable verified forecast for this delivery horizon.
    const workers = [...new Set(logs.flatMap(log => [log.args.buyer,log.args.seller]))];
    const hashes = new Map(await Promise.all(workers.map(async worker =>
        [worker,await market.forecastHash(worker,{blockTag:end})])));
    res.json({before: start > trading.startBlock ? start : null, trades: logs.reverse().map(log => {
        const a = log.args;
        return {transaction:log.transactionHash, index:log.index, block:log.blockNumber, slot:Number(a.slot),
            buyer:a.buyer,seller:a.seller,quantityCentiKwh:String(a.quantityKwh),priceBani:String(a.pricePerKwh),
            isGreen:a.isGreenEnergy, bidId:String(a.bidId), askId:String(a.askId),
            buyerForecastHash:hashes.get(a.buyer),sellerForecastHash:hashes.get(a.seller),
            forecastVerified:hashes.get(a.buyer) !== ZeroHash && hashes.get(a.seller) !== ZeroHash};
    })});
}));
module.exports = router;
