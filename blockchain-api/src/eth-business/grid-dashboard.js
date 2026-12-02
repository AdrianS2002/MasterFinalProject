const {Contract, ZeroAddress, ZeroHash, keccak256, AbiCoder} = require("ethers");
const rpc = require("../utils/rpc");
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
function contract(name,address) {
    return new Contract(address, require("../../artifacts/contracts/"+name+".sol/"+name+".json").abi,rpc.provider);
}
async function events(c,filter,start,end) {
    const rows = [];
    for (let b=start;b<=end;b+=2000) rows.push(...await c.queryFilter(filter,b,Math.min(end,b+1999)));
    return rows;
}
async function snapshot(m) {
    const grid = contract("GlobalContract",m.global);
    const blockTag = await rpc.provider.getBlockNumber();
    if (Number((await rpc.provider.getNetwork()).chainId)!==m.chainId ||
        await grid.nodeForWorker(m.nodes[0].worker,{blockTag})!==m.nodes[0].node) throw Error("Deployment mismatch");
    const market = m.trading && contract("P2PEnergyMarket",m.trading.market);
    const registry = m.trading && contract("ForecastRegistry",m.trading.registry || await market.registry({blockTag}));
    if (market && (await market.grid({blockTag})!==m.global || await market.registry({blockTag})!==registry.target))
        throw Error("Market mismatch");
    return {grid,market,registry,blockTag};
}
async function profile(item,at) {
    const node=contract("Node",item.node);
    const [plan,weight]=await Promise.all([node.getPersonalBestPosition(at),node.calculateFlexibilityWeight(at)]);
    const baseline=await Promise.all(plan.map((_,h)=>node.baselinePosition(h,at)));
    return {plan,weight,baseline};
}
async function gridView(m) {
    const {grid,registry,market,blockTag}=await snapshot(m);
    const at={blockTag};
    const [iteration,max,finalized,plan,updates,profiles]=await Promise.all([
        grid.iteration(at),grid.maxIterations(at),grid.finalized(at),grid.getBestGlobalPlan(at),
        events(grid,grid.filters.GlobalPlanUpdated(),m.startBlock ?? 0,blockTag),
        Promise.all(m.nodes.map(n=>profile(n,at)))]);
    const txs=new Map();
    const clusterAddresses=m.clusters || [...new Set(m.nodes.map(n=>n.cluster).filter(Boolean))];
    for (const address of clusterAddresses) {
        const c=contract("ClusterContract",address);
        const logs=await Promise.all([c.filters.NodeSubmitted(),c.filters.ClusterAggregated()].map(filter=>
            events(c,filter,m.startBlock ?? 0,blockTag)));
        for(const e of logs.flat()) txs.set(e.transactionHash,Number(e.args.iteration));
    }
    const receipts=new Map(await Promise.all([...txs.keys()].map(async hash=>
        [hash,Number((await rpc.provider.getTransactionReceipt(hash)).gasUsed)])));
    const totals=new Map();
    for(const [hash,round] of txs) totals.set(round,(totals.get(round)||0)+receipts.get(hash));
    const rounds=await Promise.all(updates.map(async e=>({round:Number(e.args.iteration),
        cost:String(BigInt.asIntN(256,e.args.bestGlobalCost)),gas:receipts.get(e.transactionHash) ?? Number((await e.getTransactionReceipt()).gasUsed),
        totalGas:totals.get(Number(e.args.iteration)) ?? null})));
    const baseline=profiles[0].baseline.map((_,h)=>{
        const weight=profiles.reduce((sum,p)=>sum+p.weight[h],0n);
        return Number(weight ? profiles.reduce((sum,p)=>sum+p.baseline[h]*p.weight[h],0n)/weight : 5n);
    });
    const clusters=await Promise.all(clusterAddresses.map(async address=>{
        const c=contract("ClusterContract",address);
        const members=await Promise.all(m.nodes.filter(n=>n.cluster===address).map(async n=>{
            const verifier=registry ? await registry.verifierFor(n.node,at) : ZeroAddress;
            const verified=!!registry && (await registry.latestForecastHash(n.node,at)!==ZeroHash || await market.forecastHash(n.worker,at)!==ZeroHash);
            const group=Object.entries(m.trading?.verifiers || {}).find(([,v])=>v===verifier)?.[0];
            return {node:n.node,worker:n.worker,modelGroup:group ?? null,verifier:verifier===ZeroAddress ? null : verifier,verified};
        }));
        return {address,members,completed:Number(await c.completedRounds(at)),submitted:Number(await c.submitted(at))};
    }));
    const scores=m.startBlock ? await Promise.all(m.nodes.map(n=>contract("Node",n.node).personalBestScore({blockTag:m.startBlock}))) : [];
    return {blockTag,iteration:Number(iteration),max:Number(max),finalized,plan:plan.map(Number),baseline,rounds,clusters,
        initialCost:scores.length?String(scores.reduce((sum,n)=>sum+n,0n)):null,layout:m.layout};
}
async function auctionView(m,worker) {
    const {market,blockTag}=await snapshot(m);
    if (!market) return {deployed:false,orders:[],fills:[]};
    const start=m.trading.startBlock, at={blockTag};
    const [placed,trades]=await Promise.all([events(market,market.filters.OrderPlaced(null,worker || null),start,blockTag),
        events(market,market.filters.TradeExecuted(),start,blockTag)]);
    const cancelled=worker ? new Set((await events(market,market.filters.OrderCancelled(),start,blockTag)).map(e=>String(e.args.orderId))) : new Set();
    const orders=await Promise.all(placed.map(async e=>{
        const a=e.args, order=await market.orders(a.orderId,at);
        return {id:String(a.orderId),slot:Number(a.slot),side:a.bid?'Bid':'Ask',green:a.isGreenEnergy,
            quantity:Number(a.quantityKwh)/100,remaining:Number(order.remaining)/100,price:Number(a.pricePerKwh)/100,
            status:cancelled.has(String(a.orderId))?'Cancelled':order.remaining===0n?'Filled':order.remaining<a.quantityKwh?'Partial':'Open'};
    }));
    const fills=trades.filter(e=>!worker || [e.args.buyer,e.args.seller].includes(worker)).map(e=>({
        slot:Number(e.args.slot),quantity:Number(e.args.quantityKwh)/100,price:Number(e.args.pricePerKwh)/100,
        transaction:e.transactionHash,side:worker===e.args.buyer?'Bought':'Sold',green:e.args.isGreenEnergy}));
    return {deployed:true,orders:(worker?orders:orders.filter(o=>o.remaining>0)).reverse(),fills:fills.reverse()};
}
async function ownerView(m,item) {
    const {registry,market,blockTag}=await snapshot(m), at={blockTag};
    const p=await profile(item,at);
    const result={worker:item.worker,plan:p.plan.map(Number),baseline:p.baseline.map(Number),weights:p.weight.map(Number),verifier:null,evidence:null};
    if (!registry) return result;
    const verifier=await registry.verifierFor(item.node,at);
    result.verifier=verifier===ZeroAddress?null:verifier;
    const [pub,orders]=await Promise.all([events(registry,registry.filters.ForecastVerified(item.node),m.startBlock ?? 0,blockTag),
        events(market,market.filters.ProofVerified(null,item.worker),m.trading.startBlock,blockTag)]);
    const last=[...pub,...orders].sort((a,b)=>a.blockNumber-b.blockNumber || a.index-b.index).pop();
    if (!last) return result;
    const tx=await last.getTransaction(), isOrder=last.address===market.target;
    const decoded=(isOrder?market:registry).interface.parseTransaction(tx);
    if (!decoded || !['publish','placeOrder'].includes(decoded.name)) return result;
    const instances=decoded.args[isOrder?'instances':'forecast'];
    const divisor=await market.forecastDivisor(last.args.verifier,at);
    result.evidence={transaction:tx.hash,proofHash:keccak256(decoded.args.proof),verifier:last.args.verifier,
        forecastHash:keccak256(AbiCoder.defaultAbiCoder().encode(['address','uint256[]'],[last.args.verifier,instances])),
        forecast:divisor?instances.map(v=>Number(v>FIELD/2n?v-FIELD:v)/Number(divisor)):null};
    return result;
}
module.exports={gridView,auctionView,ownerView,contract,snapshot,events};
