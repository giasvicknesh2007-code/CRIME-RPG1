'use strict'
// ─────────────────────────────────────────────────────────────────
//  loops.js  —  Game World Ticks
//  Handles periodic events: income, upkeep, heat decay, market reset.
// ─────────────────────────────────────────────────────────────────
const { ECONOMY, TERRITORY } = require('./constants/game')
const { Player, Gang, Territory, MarketplaceListing, MarketPrice } = require('./database/models')
const { pushCash, broadcastFeed } = require('./socket')

function startEconomyLoops() {
  console.log('[Loops] Economy systems active — income (10m), upkeep (1h), market scarcity (24h)');

  // ── INCOME TICK (10 min) ────────────────────────────────────────
  setInterval(async () => {
    try {
      const territories = await Territory.find({ owner: { $ne: 'NONE' } });
      const gangMap = {}; // name -> total income
      
      territories.forEach(t => {
        gangMap[t.owner] = (gangMap[t.owner] || 0) + (t.income || TERRITORY.baseIncome);
      });

      for (const [gangName, totalIncome] of Object.entries(gangMap)) {
        const gang = await Gang.findOne({ name: gangName });
        if (!gang) continue;

        // Split income among active members
        const members = (gang.members || []).map(m => m.username);
        const split   = Math.floor(totalIncome / Math.max(1, members.length));

        await Player.updateMany(
          { username: { $in: members } },
          { $inc: { cash: split } }
        );

        members.forEach(u => pushCash(u, split, 'territory'));
      }
    } catch (e) { console.error('[IncomeLoop]', e.message); }
  }, TERRITORY.incomeIntervalMs || 600000);

  // ── UPKEEP TICK (1 hour) ────────────────────────────────────────
  // Drains cash based on level and status to control inflation
  setInterval(async () => {
    try {
      const players = await Player.find({ $or: [{ cash: { $gt: 0 } }, { 'bank.savings': { $gt: 0 } }] }).select('username level cash bank');
      for (const p of players) {
        // 1. Hourly Upkeep
        if (p.cash > 0) {
          const upkeep = (ECONOMY.dailyUpkeep || 250) * (p.level || 1) / 24; 
          const final  = Math.min(p.cash, Math.floor(upkeep));
          if (final > 0) {
            await Player.updateOne({ _id: p._id }, { $inc: { cash: -final } });
          }
        }
        
        // 2. Bank Interest
        if (p.bank && p.bank.savings > 0) {
          const bankLvl = p.bank.level || 1;
          const rate    = 0.01 + (bankLvl * 0.01);
          const interest = Math.floor(p.bank.savings * rate);
          if (interest > 0) {
            await Player.updateOne({ _id: p._id }, { $inc: { 'bank.savings': interest } });
          }
        }

        // 3. Estate Passive ROI
        if (p.estate && p.estate.level > 0) {
          const hourlyROI = (p.estate.level || 1) * 12500;
          await Player.updateOne({ _id: p._id }, { $inc: { cash: hourlyROI } });
          // pushCash(p.username, hourlyROI, 'estate'); 
        }
      }
    } catch (e) { console.error('[EconomyTickLoop]', e.message); }
  }, 3600000); // 1 hour

  // ── SCARCITY & CLEANUP (Daily) ──────────────────────────────────
  setInterval(async () => {
    try {
      // 1. Reset Black Market (if global cache lost or needs refresh)
      // Done in systems.js router logic currently, but could be centralized here.
      
      // 2. Clean up old marketplace listings (expired)
      const weekAgo = new Date(Date.now() - 7 * 86400000);
      await MarketplaceListing.deleteMany({ active: false, createdAt: { $lt: weekAgo } });

    } catch (e) { console.error('[CleanupLoop]', e.message); }
  }, 86400000); // 24 hours
}

module.exports = { startEconomyLoops };
