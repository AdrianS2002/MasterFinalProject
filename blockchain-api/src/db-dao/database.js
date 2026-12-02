const mysql = require("mysql2");

const db_config = {
    host: process.env.DB_HOST || "localhost",
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD ?? "root",
    database: process.env.DB_NAME || "licenta-dsrl"
};

// Create a connection pool (better for multiple queries)
const db = mysql.createPool(db_config).promise();

module.exports = db;
