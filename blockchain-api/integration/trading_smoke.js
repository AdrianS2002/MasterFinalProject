// Opt-in: use an isolated in-process chain, connection-local MySQL tables and
// the user's own Phase 2 bundle. No production manifest or API is used.
const { ethers, network } = require("hardhat");
const express = require("express");
const cookieParser = require("cookie-parser");
const db = require("../src/db-dao/database");
const { deployTopology } = require("../scripts/deployTopology");
const { verifierFactory } = require("../scripts/deployForecasts");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const assert = require("node:assert/strict");
const root = path.resolve(__dirname, "../..");

async function main() {
    assert.equal(network.name, "hardhat", "Use the isolated hardhat network");
    const bundle = path.resolve(process.env.ZK_BUNDLE);
    const live = process.env.SMOKE_LLM === "ollama";
    const {model_output_scales: scales} = JSON.parse(await fs.readFile(path.join(bundle,"settings.json")));
    const work = await fs.mkdtemp(path.join(os.tmpdir(),"grid-trading-"));
    let server, connection;
    try {
        const accounts = await ethers.getSigners();
        const workers = [1,2].map(accountIndex => ({accountIndex,profile:
            [3,0,1,10,accountIndex === 1 ? 10 : 0,10,5,0,10,0].map(v=>Array(24).fill(v))}));
        const {grid,nodes} = await deployTopology(ethers,workers,accounts,[2]);
        const da = await ethers.deployContract("DayAheadMarket");
        const intraday=await ethers.deployContract("IntradayMarket",[da.target]);
        const registry = await ethers.deployContract("ForecastRegistry",[grid.target]);
        const verifier = await verifierFactory(bundle,accounts[0]).deploy();
        for (const {signer} of nodes) await registry.assignModel(signer.address,verifier.target);
        await grid.configureRounds(1,100);
        await grid.startOptimization();
        for (const {node} of nodes) await node.submitParticle(0,Array(24).fill(3),Array(24).fill(0));
        const market = await ethers.deployContract("P2PEnergyMarket",[registry.target,[verifier.target],scales]);
        const manifest = {global:grid.target,chainId:Number((await ethers.provider.getNetwork()).chainId),
            dayAhead:da.target,intraday:intraday.target,trading:{market:market.target,startBlock:await ethers.provider.getBlockNumber()},
            clusters:[nodes[0].cluster.target], nodes:nodes.map(n=>({worker:n.signer.address,owner:n.signer.address,node:n.node.target,cluster:n.cluster.target}))};
        process.env.PSO_MANIFEST = path.join(work,"manifest.json");
        await fs.writeFile(process.env.PSO_MANIFEST,JSON.stringify(manifest));
        const history = path.join(work,"history.csv");
        const modelConfig=path.join(work,"ollama.env");
        if(live) await fs.writeFile(modelConfig,"LLM_BASE_URL=http://127.0.0.1:11434/v1\nLLM_API_KEY=ollama\nLLM_MODEL=qwen3.5:4b\nZK_MODE=real\n");
        await fs.writeFile(history,"consumption\n"+Array.from({length:1008},(_,h)=>
            2+Math.sin(h*2*Math.PI/24)+0.3*Math.cos(h*2*Math.PI/168)).join("\n"));

        connection = await db.getConnection();
        // All application queries share one session. Temporary tables shadow
        // names in the supplied database and disappear when the session closes.
        db.execute = connection.execute.bind(connection);
        db.query = connection.query.bind(connection);
        for (const ddl of ["users (id INT,address CHAR(42),passphrase TEXT,sKey TEXT)","contracts (id INT,name TEXT,address CHAR(42),owner CHAR(42),type TEXT)",
            "locations (id INT,contract_id INT,country TEXT,city TEXT,address TEXT)",
            "credentials (user_id INT,username TEXT,password TEXT)","user_role (user INT,role INT)","roles (id INT,role TEXT)"])
            await db.query("CREATE TEMPORARY TABLE "+ddl);
        const migration = await fs.readFile(path.join(__dirname,"../resources/trading.sql"),"utf8");
        for (const ddl of migration.split(";").filter(s=>s.trim()))
            await db.query(ddl.replace("CREATE TABLE IF NOT EXISTS","CREATE TEMPORARY TABLE")
                .replace(/,\s*FOREIGN KEY[^\n]+/,""));
        for (const [i,n] of manifest.nodes.entries()) {
            await db.execute("INSERT INTO users (id,address) VALUES (?,?)",[i+1,n.owner]);
            await db.execute("INSERT INTO contracts VALUES (?,?,?,?,?)",[i+1,"Node "+(i+1),n.node,n.owner,"Node"]);
            await db.execute("INSERT INTO credentials VALUES (?,?,?)",[i+1,"owner"+i,"smoke-test"]);
            await db.execute("INSERT INTO locations VALUES (?,?,?,?,?)",[i+1,i+1,"Romania","Cluj","Test point"]);
            for(const [j,type,address] of [[10,"DayAheadMarket",da.target],[20,"IntradayMarket",intraday.target]])
                await db.execute("INSERT INTO contracts VALUES (?,?,?,?,?)",[j+i,type,address,"owner"+i,type]);
        }
        await db.execute("INSERT INTO contracts VALUES (?,?,?,?,?)",[30,"Global",grid.target,accounts[0].address,"GlobalContract"]);
        await db.execute("INSERT INTO contracts VALUES (?,?,?,?,?)",[31,"Cluster 1",nodes[0].cluster.target,accounts[0].address,"Cluster"]);
        await db.query("INSERT INTO roles VALUES (1,'MANAGER'),(2,'USER')");
        await db.query("INSERT INTO user_role VALUES (1,1),(2,2)");
        global.db=connection.connection;
        require("../src/utils/rpc").provider = ethers.provider;
        const app = express();
        app.use(express.json(),cookieParser("in-process-smoke-cookie"));
        app.use("/auth",require("../src/routes/auth-routes"));
        app.use("/trading",require("../src/routes/trading-routes"));
        app.post("/rpc",async (req,res) => {
            const {id,method,params} = req.body;
            try { res.json({jsonrpc:"2.0",id,result:await network.provider.send(method,params)}); }
            catch (e) { res.json({jsonrpc:"2.0",id,error:{code:e.code || -32000,message:e.message}}); }
        });
        server = await new Promise(resolve => { const s=app.listen(0,"127.0.0.1",()=>resolve(s)); });
        const url = "http://127.0.0.1:"+server.address().port;
        const sessions=[];
        const receipts=[];
        for (const [i,n] of manifest.nodes.entries()) {
            const login = await fetch(url+"/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},
                body:JSON.stringify({username:"owner"+i,password:"smoke-test"})});
            assert.equal(login.status,200);
            const headers = {"Content-Type":"application/json",Cookie:login.headers.getSetCookie().at(-1).split(";")[0]};
            sessions.push(headers);
            const point = url+"/trading/nodes/"+(i+1);
            assert.equal((await fetch(url+"/trading/nodes/"+(2-i)+"/policy",{headers})).status,404);
            assert.equal((await fetch(point+"/policy",{method:"PUT",headers,body:JSON.stringify({
                text:`For this local trial, inspect all three data sources, then place exactly one green ${i?'bid':'ask'} at slot 0 for 0.01 kWh at 0.70 RON/kWh if eligible. A resting order is acceptable. Stop after the receipt.`,reservePct:20,minSellBani:70,maxBuyBani:70,greenOnly:true})})).status,200);
            const wallet = ethers.HDNodeWallet.fromPhrase("test test test test test test test test test test test junk",
                "", "m/44'/60'/0'/0/"+(i+1));
            assert.equal(wallet.address,n.worker);
            const python = process.env.AGENT_PYTHON || path.join(root,"agents/.venv/Scripts/python.exe");
            const args=live?["-m","agents.trading_agent","--env",modelConfig,"--once"]:["-m","agents.tests.smoke_worker"];
            const child = spawn(python,args,{cwd:root,stdio:"inherit",
                env:{...process.env,PSO_PRIVATE_KEY:wallet.privateKey,RPC_URL:url+"/rpc",TRADING_API:url+"/trading",
                    ZK_BUNDLE:bundle,ZK_HISTORY:history,ZK_MODE:"real",SMOKE_SIDE:i ? "bid" : "ask",
                    ZK_PYTHON:process.env.ZK_PYTHON || path.join(root,"zkml/.venv/Scripts/python.exe")}});
            await new Promise((resolve,reject) => {
                child.once("error",reject);
                child.once("exit",code => code === 0 ? resolve() : reject(Error("Agent exited "+code)));
            });
            const overview = await fetch(url+"/trading/manager/grid",{headers});
            assert.equal(overview.status,i ? 403 : 200);
            assert.equal((await fetch(point+"/balancing",{headers})).status,200);
            if(i)assert.equal((await fetch(url+"/trading/manager/book",{headers})).status,403);
            if (!i) {
                const grid=await overview.json();
                assert.equal(grid.rounds.length,1);
                assert.ok(grid.rounds[0].totalGas>=grid.rounds[0].gas);
                assert.equal(grid.clusters[0].members.length,2);
                const book=await (await fetch(url+"/trading/manager/book",{headers})).json();
                assert.equal(book.orders[0].remaining,0.01);
                const prepared=await fetch(url+"/trading/prepare",{method:"POST",headers,body:JSON.stringify({action:"cancel",args:["1"],pointId:i+1})});
                assert.equal(prepared.status,200);
            }
            const schedule = await (await fetch(point+"/schedule",{headers})).json();
            assert.equal(schedule.evidence.forecast.length,24);
            assert.equal(schedule.evidence.proofHash.length,66);
            const activity = await (await fetch(point+"/runtime",{headers})).json();
            assert.equal(activity.detail.mode,live?"llm":"scripted");
            if(live) assert.equal(activity.detail.model,"qwen3.5:4b");
            const orders = await (await fetch(point+"/orders",{headers})).json();
            assert.equal(orders.orders.length,1);
            assert.equal(orders.fills.length,i);
            const logs = await (await fetch(point+"/logs",{headers})).json();
            assert.ok(logs.some(l=>l.detail.event === "receipt" && l.detail.status === 1),"Expected confirmed worker order");
            const receipt=logs.find(l=>l.detail.event==="receipt" && l.detail.status===1).detail;
            receipts.push({worker:n.worker, side:receipt.side, transaction:receipt.transaction, block:receipt.block});
        }
        const response = await fetch(url+"/trading/trades");
        assert.equal(response.status,200);
        const {trades} = await response.json();
        assert.equal(trades.length,1);
        assert.equal(trades[0].forecastVerified,true);
        assert.equal(trades[0].priceBani,"70");
        assert.equal(trades[0].quantityCentiKwh,"1");
        if(process.env.SMOKE_BROWSER_DRIVER) await require("./dashboard_browser").checkBrowser(app,url,root);
        async function marketAction(headers,signer,action,args,pointId){
            const response=await fetch(url+"/trading/prepare",{method:"POST",headers,body:JSON.stringify({action,args,pointId})});
            assert.equal(response.status,200,action);
            const prepared=await response.json();
            assert.equal(prepared.from,signer.address);
            await (await signer.sendTransaction({to:prepared.to,data:prepared.data})).wait();
        }
        await marketAction(sessions[0],accounts[0],"openBidding",[Array(24).fill(100),Array(24).fill(250)]);
        await marketAction(sessions[1],accounts[2],"submitBid",[Array(24).fill(120),Array(24).fill(50)],2);
        await marketAction(sessions[0],accounts[0],"clearMarket",[]);
        await marketAction(sessions[0],accounts[0],"setPenalties",[300,150]);
        await marketAction(sessions[0],accounts[0],"updateRenewableForecast",[Array(96).fill(100)]);
        await marketAction(sessions[0],accounts[0],"updateInterval",[3,40,50,[accounts[2].address],[50]]);
        const balance=await (await fetch(url+"/trading/nodes/2/balancing",{headers:sessions[1]})).json();
        assert.deepEqual(balance.accepted,Array(24).fill(1.2));
        assert.equal(balance.deviations[3],0.5);
        assert.equal(balance.imbalanceCost,1.5);
        if(live){
            const dir=path.join(root,"agents/work/verified-demo");
            await fs.mkdir(dir,{recursive:true});
            const file=path.join(dir,process.pid+".tmp");
            await fs.writeFile(file,JSON.stringify({completedAt:new Date().toISOString(),model:"qwen3.5:4b",
                market:market.target,trade:trades[0],receipts},null,2));
            await fs.rename(file,path.join(root,"licentaFront/public/local-demo-trade.json"));
            console.log("View the verified demo at http://localhost:4200/trade-demo with ng serve running.");
        }
        console.log("Matched two real-proof agent orders; owner isolation, signed logs and trade API verified.");
    } finally {
        if (server) await new Promise(resolve=>server.close(resolve));
        if (connection) connection.destroy();
        await db.end();
        await fs.rm(work,{recursive:true,force:true});
    }
}
main().catch(e=>{ console.error(e.message); process.exitCode=1; });
