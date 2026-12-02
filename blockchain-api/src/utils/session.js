const db = require("../db-dao/database");
const fail = (status,message) => Object.assign(new Error(message), {status});
function session(req) {
    const raw = req.signedCookies.tradingSession;
    const data = typeof raw === "string" && JSON.parse(raw);
    if (!data || !Number.isInteger(data.userId) || !(Date.now() < data.expires)) throw fail(401,"Please sign in");
    return data.userId;
}
async function manager(req) {
    const [rows] = await db.execute("SELECT 1 FROM user_role u JOIN roles r ON r.id=u.role WHERE u.user=? AND r.role='MANAGER'",[session(req)]);
    if (!rows.length) throw fail(403,"Manager access required");
}
module.exports = {session, manager};
