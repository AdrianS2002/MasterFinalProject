const fs = require("node:fs");
const path = require("node:path");
const db = require("../src/db-dao/database");

async function main() {
    const sql = fs.readFileSync(path.join(__dirname, "../resources/trading.sql"), "utf8");
    for (const statement of sql.split(";").filter(s => s.trim())) await db.query(statement);
    console.log("Trading tables ready");
}
main().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => db.end());
