const express = require('express');
const router = express.Router();
const authService = require('../db-bll/authService');
const db = require('../db-dao/database');
const {session} = require('../utils/session');

router.get('/me', async (req,res)=>{
    try {
        const userId=session(req);
        const [rows]=await db.execute(`SELECT c.username,r.role FROM credentials c LEFT JOIN user_role u
            ON c.user_id=u.user LEFT JOIN roles r ON r.id=u.role WHERE c.user_id=?`,[userId]);
        res.json(rows.length?{id:userId,userId,username:rows[0].username,roles:rows.map(r=>r.role).filter(Boolean)}:null);
    } catch(e) { if(e.status===401)res.json(null); else res.status(503).json({error:"Session lookup unavailable"}); }
});

router.post('/signup', async (req, res) => {
    
    try {
        const { username, password, address, passphrase } = req.body;

        // ✅ Acum address este opțional!
        if (!username || !password || !passphrase) {
            return res.status(400).send({ error: 'Missing required fields' });
        }

        const userId = await authService.registerUser(username, password, address, passphrase);
        res.status(201).send({ message: 'User created', userId });
    } catch (err) {
        console.error('Signup error:', err.message);
        res.status(500).send({ error: err.message });
    }
});

router.post('/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        console.log('Missing username or password');
        return res.status(400).send({ error: "Missing username or password" });
    }
    try {
        const user = await authService.loginUser(username, password);
        res.clearCookie('tradingSession',{path:'/blockchain-api/trading'});
        const expires = Date.now() + 8 * 3600000;
        res.cookie('tradingSession', JSON.stringify({userId: user.userId, expires}), {
            httpOnly: true, signed: true, sameSite: 'strict', path: '/blockchain-api', maxAge: 8 * 3600000
        });
        res.send({ message: 'Login successful', user });
    } catch (err) {
        console.error('Login error:', err.message);
        res.status(401).send({ error: err.message });
    }
});


router.post('/logout', (req, res) => {
    res.clearCookie('tradingSession', {path: '/blockchain-api'});
    res.sendStatus(204);
});
module.exports = router;
