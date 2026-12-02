const path = require("node:path");
const express = require("express");
const assert = require("node:assert/strict");

// Called only by the isolated integration harness. Both the Angular distribution
// and its real REST endpoints share an ephemeral origin for cookie-based login.
async function checkBrowser(app,url,root) {
    const dist=path.join(root,"licentaFront/dist/licenta-front/browser");
    const modules={auth:"auth-routes",trading:"trading-routes",contracts:"contract-routes",
        users:"user-routes",locations:"location-routes",nodes:"eth-routes/node-routes",
        global:"eth-routes/global-routes",clusters:"eth-routes/cluster-routes",
        dayahead:"eth-routes/dayahead-routes",intraday:"eth-routes/intraday-routes"};
    for(const [name,file] of Object.entries(modules))app.use("/blockchain-api/"+name,require("../src/routes/"+file));
    app.use(express.static(dist));
    app.get(["/login","/home","/optimization","/market","/manage-users"],(_,res)=>res.sendFile(path.join(dist,"index.html")));
    const {chromium}=require(process.env.SMOKE_BROWSER_DRIVER);
    const browser=await chromium.launch({executablePath:process.env.SMOKE_BROWSER_EXE,headless:true});
    try{
        for(const [i,manager] of [true,false].entries()){
            const page=await browser.newPage();
            const failures=[];
            page.on("response",r=>{if(r.url().includes("/blockchain-api/") && r.status()>=400)failures.push([r.status(),r.url()]);});
            page.on("pageerror",e=>failures.push(e.message));
            await page.addInitScript(()=>{
                const open=XMLHttpRequest.prototype.open;
                XMLHttpRequest.prototype.open=function(method,url,...rest){
                    return open.call(this,method,String(url).replace("http://localhost:3000/blockchain-api",location.origin+"/blockchain-api"),...rest);
                };
            });
            await page.goto(url+"/login");
            await page.locator("[name=username]").fill("owner"+i);
            await page.locator("[name=password]").fill("smoke-test");
            await page.locator("button[type=submit]").click();
            await page.waitForURL("**/home");
            await page.goto(url+"/optimization");
            await page.getByText(manager?"Grid optimization":"My schedule and forecast",{exact:true}).waitFor();
            await page.locator("app-dashboard canvas").first().waitFor();
            await page.goto(url+"/market");
            if(!manager){
                await page.getByText("No bid submitted · Awaiting clearing",{exact:true}).waitFor();
                await page.getByRole("button",{name:"Intra-Day (15min)",exact:true}).click();
                await page.getByText("No deviations recorded for this worker.",{exact:true}).waitFor();
            }
            await page.getByRole("button",{name:"Peer-to-peer",exact:true}).click();
            await page.getByText(manager?"Market liquidity":"My P2P orders and fills",{exact:true}).waitFor();
            await page.locator("app-dashboard").getByText("ZK-verified",{exact:true}).first().waitFor();
            if(manager){
                await page.goto(url+"/manage-users");
                await page.getByText("owner1",{exact:true}).waitFor();
            }else{
                await page.getByRole("button",{name:"Save trading policy",exact:true}).click();
                await page.getByText("Trading policy saved.",{exact:true}).waitFor();
                await page.locator("app-dashboard").getByText(/Scripted test|LLM tool calling/).first().waitFor();
                await page.goto(url+"/manage-users");
                await page.waitForURL("**/home");
            }
            assert.deepEqual(failures,[],manager?"Manager browser flow":"Owner browser flow");
            await page.close();
        }
        console.log("Both Angular roles passed login, reload, optimization, P2P and navigation checks.");
    }finally{await browser.close();}
}
module.exports={checkBrowser};
