const express = require('express');
const router = express.Router();
const contractService = require('../db-bll/contractService');
const {manager,session} = require('../utils/session');
const db = require('../db-dao/database');
const {isAddress,ZeroAddress} = require('ethers');
router.use(async(req,res,next)=>{
    if(req.method==='GET' || (req.method==='PUT' && /^\/\d+\/owner$/.test(req.path)))return next();
    try {await manager(req);next();}
    catch(e){res.status(e.status || 503).json({error:e.message});}
});

router.get('/', async (req, res) => {
    const contracts = await contractService.getContracts();
    res.send(contracts);
});

router.get('/:id', async (req, res) => {
    const contract = await contractService.getContractById(req.params.id);
    if (!contract) {
        return res.status(404).send({ error: 'Contract not found' });
    }
    res.send(contract);
});

router.post('/', async (req, res) => {
    const contractId = await contractService.addContract(req.body);
    res.status(201).send({ message: 'Contract created', contractId });
});

router.put('/:id', async (req, res) => {
    await contractService.updateContract(req.params.id, req.body);
    res.send({ message: 'Contract updated' });
});

router.delete('/:id', async (req, res) => {
    await contractService.deleteContract(req.params.id);
    res.send({ message: 'Contract deleted' });
});

router.put('/:id/owner', async (req, res) => {
    try {
      const { newOwner } = req.body;
      const userId=session(req);
      if (!isAddress(newOwner)) {
        return res.status(400).json({ error: "Missing new owner address" });
      }
      const [users]=await db.execute("SELECT address FROM users WHERE id=?",[userId]);
      const address=users[0]?.address;
      if(!address)return res.sendStatus(403);
      if(newOwner.toLowerCase()===address.toLowerCase() || newOwner===ZeroAddress){
          const previous=newOwner===ZeroAddress ? address : ZeroAddress;
          const [result]=await db.execute("UPDATE contracts SET owner=? WHERE id=? AND type='Node' AND LOWER(owner)=LOWER(?)",
              [newOwner,req.params.id,previous]);
          if(!result.affectedRows)return res.status(409).json({error:"Consumption point assignment has changed"});
      } else {
          await manager(req);
          await contractService.updateContractOwner(req.params.id,newOwner);
      }
      res.json({ message: "Contract owner updated" });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

module.exports = router;
