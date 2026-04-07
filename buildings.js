'use strict'
const express = require('express')
const router  = express.Router()
const { Player, Gang, FeedEvent, Bounty } = require('./database/models')
const C = require('./constants/game')

// ── BANK ─────────────────────────────────────────────────────────

router.post('/bank/deposit', async (req, res) => {
  try {
    const { amount } = req.body
    if (!amount || amount < 100) return res.status(400).json({ error: 'Minimum deposit $100' })
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Player not found' })
    if (player.cash < amount) return res.status(400).json({ error: 'Not enough cash' })
    player.cash -= amount
    player.bank = player.bank || { savings: 0, loan: 0 }
    player.bank.savings = (player.bank.savings || 0) + amount
    player.markModified('bank')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

router.post('/bank/withdraw', async (req, res) => {
  try {
    const { amount } = req.body
    if (!amount || amount < 100) return res.status(400).json({ error: 'Minimum $100' })
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Player not found' })
    if (!player.bank || player.bank.savings < amount) return res.status(400).json({ error: 'Not enough savings' })
    player.bank.savings -= amount
    player.cash += amount
    player.markModified('bank')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

router.post('/bank/loan', async (req, res) => {
  try {
    const { amount } = req.body
    const allowed = [10000, 25000, 50000]
    if (!allowed.includes(amount)) return res.status(400).json({ error: 'Invalid loan amount' })
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    if (player.bank && player.bank.loan > 0) return res.status(400).json({ error: 'Active loan exists' })
    player.bank = player.bank || { savings: 0, loan: 0 }
    player.bank.loan = Math.round(amount * 1.1)
    player.bank.loanDue = new Date(Date.now() + 24 * 60 * 60 * 1000)
    player.cash += amount
    player.markModified('bank')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

router.post('/bank/repay', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    if (!player.bank || player.bank.loan <= 0) return res.status(400).json({ error: 'No loan' })
    const cost = player.bank.loan
    if (player.cash < cost) return res.status(400).json({ error: 'Insufficient funds' })
    player.cash -= cost
    player.bank.loan = 0
    player.markModified('bank')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

router.post('/bank/launder', async (req, res) => {
  try {
    const { amount } = req.body
    if (!amount || amount < 1000) return res.status(400).json({ error: 'Minimum $1000' })
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    const fee = Math.floor(amount * 0.05)
    if (player.cash < amount) return res.status(400).json({ error: 'Insufficient cash' })
    player.cash -= fee
    player.heat = Math.max(0, (player.heat || 0) - 20)
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

router.post('/bank/upgrade', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    
    player.bank = player.bank || { savings: 0, loan: 0, level: 1 }
    const currentLvl = player.bank.level || 1
    if (currentLvl >= 5) return res.status(400).json({ error: 'Max bank level reached' })
    
    const cost = currentLvl * 100000
    if (player.cash < cost) return res.status(400).json({ error: 'Need $' + cost.toLocaleString() })
    
    player.cash -= cost
    player.bank.level = currentLvl + 1
    player.markModified('bank')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Bank upgrade error' }) }
})

// ── CASINO ───────────────────────────────────────────────────────

router.post('/casino/play', async (req, res) => {
  try {
    const { game, bet, choice } = req.body
    const player = await Player.findById(req.playerId)
    if (!player || player.cash < bet) return res.status(400).json({ error: 'Insufficient funds' })
    let won = false, payout = 0, resultData = {}
    if (game === 'slots') {
      const SYMBOLS = ['🎰','💎','⭐','🍒','🔔','🍋']
      const s = [SYMBOLS[Math.floor(Math.random()*6)], SYMBOLS[Math.floor(Math.random()*6)], SYMBOLS[Math.floor(Math.random()*6)]]
      if (s[0]===s[1] && s[1]===s[2]) { won=true; payout=bet*10; resultData={matchType:'JACKPOT'} }
      else if (s[0]===s[1] || s[1]===s[2] || s[0]===s[2]) { won=true; payout=Math.floor(bet*1.5); resultData={matchType:'PAIR'} }
      resultData.symbols = s
    } else if (game === 'coinflip') {
      const res = Math.random() > 0.5 ? 'HEADS' : 'TAILS'
      won = res === choice; payout = won ? bet*2 : 0; resultData = { result: res }
    } else if (game === 'dice') {
      const roll = Math.floor(Math.random()*6)+1
      won = roll == choice; payout = won ? bet*5 : 0; resultData = { roll }
    }
    player.cash -= bet
    if (won) player.cash += payout
    await player.save()
    res.json({ won, payout, ...resultData, player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Casino fault' }) }
})

// ── JAIL ─────────────────────────────────────────────────────────

router.post('/jail/bail', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player || !player.jailUntil || new Date(player.jailUntil) < new Date()) return res.status(400).json({ error: 'Not in jail' })
    const mins = Math.ceil((new Date(player.jailUntil) - new Date()) / 60000)
    const cost = mins * 1000
    if (player.cash < cost) return res.status(400).json({ error: 'Insufficient funds' })
    player.cash -= cost
    player.jailUntil = null
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ── GYM ──────────────────────────────────────────────────────────

const GYM_FOCUS = {
  BALANCED: { str:1.05, def:1.05, spd:1.05, dex:1.05 },
  POWERLIFTER: { str:1.30, def:1.00, spd:0.90, dex:1.00 },
  TANK: { str:1.00, def:1.30, spd:1.00, dex:0.90 },
  SPRINTER: { str:0.90, def:1.00, spd:1.30, dex:1.00 },
  GHOST: { str:1.00, def:0.90, spd:1.00, dex:1.30 }
}

router.post('/gym/focus', async (req, res) => {
  try {
    const { focus } = req.body
    if (!GYM_FOCUS[focus]) return res.status(400).json({ error: 'Invalid focus' })
    const player = await Player.findById(req.playerId)
    if (player.cash < 50000) return res.status(400).json({ error: 'Need $50,000 to change focus' })
    player.cash -= 50000
    player.gymFocus = focus
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

router.post('/gym/train', async (req, res) => {
  try {
    const { stat, mult } = req.body // mult is 1x, 2x, 3x from client
    const player = await Player.findById(req.playerId)
    const energyCost = 5 * mult
    if (player.energy.current < energyCost) return res.status(400).json({ error: 'Out of energy' })
    
    player.energy.current -= energyCost
    player.stats = player.stats || { strength:50, defense:50, speed:50, dexterity:50 }
    player.gymUpgrades = player.gymUpgrades || { bench:1, block:1, sprint:1, reflex:1 }
    
    // 1. Base gain
    let gain = (0.5 + Math.random() * 0.5) * mult
    
    // 2. Equipment bonus (10% per level)
    const equipMap = { str:'bench', def:'block', spd:'sprint', dex:'reflex' }
    const equipLvl = player.gymUpgrades[equipMap[stat]] || 1
    gain *= (1 + (equipLvl * 0.1))

    // 3. Focus bonus
    const focus = player.gymFocus || 'BALANCED'
    const focusData = GYM_FOCUS[focus] || GYM_FOCUS.BALANCED
    gain *= (focusData[stat] || 1.0)

    const map = { str:'strength', def:'defense', spd:'speed', dex:'dexterity' }
    player.stats[map[stat]] += gain
    player.xp += (10 * mult)
    player.markModified('stats')
    await player.save()
    res.json({ player: player.toPrivateJSON(), gain: { n: gain.toFixed(2), label: stat.toUpperCase(), xp: 10 * mult } })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

router.post('/gym/upgrade', async (req, res) => {
  try {
    const { equip } = req.body // 'bench', 'block', etc
    const player = await Player.findById(req.playerId)
    player.gymUpgrades = player.gymUpgrades || { bench:1, block:1, sprint:1, reflex:1 }
    const lvl = player.gymUpgrades[equip] || 1
    const cost = lvl * 25000
    if (player.cash < cost) return res.status(400).json({ error: 'Need $' + cost.toLocaleString() })
    player.cash -= cost
    player.gymUpgrades[equip]++
    player.markModified('gymUpgrades')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ── ESTATE ────────────────────────────────────────────────────────

router.post('/estate/deposit', async (req, res) => {
  try {
    const { amount } = req.body
    const player = await Player.findById(req.playerId)
    if (player.cash < amount) return res.status(400).json({ error: 'Insufficient cash' })
    player.estate = player.estate || { level:1, stash:0 }
    const cap = player.estate.level * 100000
    if (player.estate.stash + amount > cap) return res.status(400).json({ error: 'Stash full' })
    player.cash -= amount
    player.estate.stash += amount
    player.markModified('estate')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

router.post('/estate/withdraw', async (req, res) => {
  try {
    const { amount } = req.body
    const player = await Player.findById(req.playerId)
    if (!player.estate || player.estate.stash < amount) return res.status(400).json({ error: 'Insufficient stash' })
    player.estate.stash -= amount
    player.cash += amount
    player.markModified('estate')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

router.post('/estate/upgrade', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    player.estate = player.estate || { level:1, stash:0 }
    const cost = player.estate.level * 50000
    if (player.cash < cost) return res.status(400).json({ error: 'Insufficient cash' })
    player.cash -= cost
    player.estate.level++
    player.markModified('estate')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ── EDUCATION ───────────────────────────────────────────────────

router.post('/education/enroll', async (req, res) => {
  try {
    const { courseId } = req.body
    const player = await Player.findById(req.playerId)
    const cost = { c1:50000, c2:150000, c3:350000 }[courseId]
    if (player.cash < cost) return res.status(400).json({ error: 'Insufficient cash' })
    player.cash -= cost
    player.coursesFinished = player.coursesFinished || []
    player.coursesFinished.push(courseId)
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ── AIRPORT ─────────────────────────────────────────────────────

router.post('/airport/buy', async (req, res) => {
  try {
    const { itemId, cost } = req.body
    const player = await Player.findById(req.playerId)
    if (player.cash < cost) return res.status(400).json({ error: 'Insufficient cash' })
    player.cash -= cost
    player.inventory = player.inventory || []
    player.inventory.push({ id: itemId.toLowerCase().replace(' ', '_'), name: itemId, qty: 1 })
    player.markModified('inventory')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ── CRAFT LAB ───────────────────────────────────────────────────

router.post('/crafting/make', async (req, res) => {
  try {
    const { recipeId } = req.body
    const recipe = C.CRAFTING_RECIPES[recipeId]
    const player = await Player.findById(req.playerId)
    if (player.cash < recipe.cash) return res.status(400).json({ error: 'Insufficient cash' })
    player.cash -= recipe.cash
    player.inventory = player.inventory || []
    player.inventory.push({ id: recipe.yield, name: recipe.name, qty: 1 })
    player.markModified('inventory')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ── ARMORY ──────────────────────────────────────────────────────
const WEAPONS = {
  pistol: { n:'9mm Pistol',  p:2500,  atk:12, slot:'secondary' },
  ak47:   { n:'AK-47',       p:8500,  atk:28, slot:'primary'   },
  shotty: { n:'Shotgun',     p:5000,  atk:22, slot:'primary'   },
  blade:  { n:'Shadow Blade',p:12000, atk:45, slot:'melee'     },
  armor:  { n:'Kevlar Vest', p:4500,  def:15, slot:'armor'     }
}

router.post('/armory/buy', async (req, res) => {
  try {
    const { id } = req.body
    const item = WEAPONS[id]
    if (!item) return res.status(400).json({ error: 'Invalid weapon' })
    const player = await Player.findById(req.playerId)
    if (player.cash < item.p) return res.status(400).json({ error: 'Insufficient cash' })
    
    player.cash -= item.p
    player.weapons = player.weapons || []
    player.weapons.push({ id, n: item.n, atk: item.atk || 0, dur: 100 })
    player.markModified('weapons')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Armory error' }) }
})

router.post('/armory/equip', async (req, res) => {
  try {
    const { weaponId, slot } = req.body // weaponId is the OBJECT ID of the weapon in player.weapons
    const player = await Player.findById(req.playerId)
    const w = (player.weapons || []).id(weaponId)
    if (!w) return res.status(400).json({ error: 'Weapon not owned' })
    
    player.loadout = player.loadout || { primary:'NONE', secondary:'NONE', melee:'NONE', armor:'NONE' }
    player.loadout[slot] = w.id // Store the item key (e.g., 'ak47')
    player.markModified('loadout')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Equip error' }) }
})

router.post('/armory/repair', async (req, res) => {
  try {
    const { weaponId } = req.body
    const player = await Player.findById(req.playerId)
    const w = (player.weapons || []).id(weaponId)
    if (!w) return res.status(400).json({ error: 'Weapon not found' })
    const cost = Math.floor((100 - w.dur) * 50)
    if (player.cash < cost) return res.status(400).json({ error: 'Insufficient cash' })
    player.cash -= cost
    w.dur = 100
    player.markModified('weapons')
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Repair error' }) }
})

// ── AIRPORT ───────────────────────────────────────────────────────
var _airport_global_risk = 15; // Baseline global customs scrutiny
setInterval(() => {
  _airport_global_risk = Math.max(5, Math.min(85, _airport_global_risk + (Math.random() > 0.6 ? 2 : -1)));
}, 600000); // Customs shift every 10 mins

router.get('/airport/status', async (req, res) => {
  res.json({ globalRisk: _airport_global_risk });
});

router.post('/airport/launch', async (req, res) => {
  try {
    const { routeId } = req.body;
    const player = await Player.findById(req.playerId);
    
    // Route Config
    const ROUTES = {
      'hk': { p: 120000, risk: 15, intel: 50,  cd: 8,  name: 'Hong Kong' },
      'mx': { p: 250000, risk: 45, intel: 120, cd: 12, name: 'Mexico' },
      'tk': { p: 180000, risk: 25, intel: 80,  cd: 10, name: 'Tokyo' }
    };
    const r = ROUTES[routeId];
    if (!r) return res.status(400).json({ error: 'Invalid route' });

    // Check Cooldown
    if (player.cooldowns.airport && new Date(player.cooldowns.airport) > new Date()) {
      return res.status(400).json({ error: 'Fleet is currently refueling/re-routing.' });
    }

    // Check Funds/Intel
    if (player.cash < r.p) return res.status(400).json({ error: 'Insufficient flight funds.' });
    const intel = (player.resources && player.resources.intel) || 0;
    if (intel < r.intel) return res.status(400).json({ error: 'Insufficient Intel for route encryption.' });

    // Deduct
    player.cash -= r.p;
    player.resources.intel -= r.intel;
    
    // Fleet Modifier
    let cdHours = r.cd;
    if (player.flags.includes('fleet_jet')) cdHours *= 0.6;
    else if (player.flags.includes('fleet_shuttle')) cdHours *= 0.85;

    player.cooldowns.airport = new Date(Date.now() + cdHours * 3600000);
    
    // RNG: Interception Check
    const totalRisk = r.risk + _airport_global_risk;
    const caught = Math.random() * 100 < totalRisk;

    if (caught) {
      player.heat = Math.min(100, (player.heat || 0) + 30);
      player.reputation = Math.max(0, player.reputation - 50);
      player.markModified('flags');
      await player.save();
      return res.json({ caught: true, player: player.toPrivateJSON(), msg: 'INTERCEPTED! Federal agents seized the cargo in ' + r.name + '.' });
    }

    // Success Reward
    const profit = Math.floor(r.p * (1.6 + Math.random()));
    player.cash += profit;
    player.xp += 1200;
    
    player.markModified('resources');
    player.markModified('cooldowns');
    await player.save();
    
    res.json({ success: true, profit, player: player.toPrivateJSON(), msg: 'SUCCESS! Shipment landed in ' + r.name + '. Profit: $' + profit.toLocaleString() });
  } catch (err) { res.status(500).json({ error: 'Airport launch error' }); }
});

router.post('/airport/buy-fleet', async (req, res) => {
  try {
    const { id } = req.body;
    const player = await Player.findById(req.playerId);
    
    const COSTS = { 'shuttle': 250000, 'jet': 1500000 };
    const p = COSTS[id];
    if (!p) return res.status(400).json({ error: 'Invalid aircraft' });
    if (player.cash < p) return res.status(400).json({ error: 'Insufficient funds for aircraft.' });

    player.cash -= p;
    player.flags = player.flags || [];
    player.flags.push('fleet_' + id);
    player.markModified('flags');
    await player.save();
    
    res.json({ player: player.toPrivateJSON() });
  } catch (err) { res.status(500).json({ error: 'Fleet purchase error' }); }
});

// ── BLACK MARKET ──────────────────────────────────────────────────
var _market_prices = {
  intel: { p: 8500, dir: 'up' },
  parts: { p: 15200, dir: 'down' },
  drugs: { p: 4100, dir: 'up' }
};

setInterval(() => {
  ['intel', 'parts', 'drugs'].forEach(id => {
    const p = _market_prices[id].p;
    const delta = Math.floor(p * (Math.random() * 0.08));
    const up = Math.random() > 0.5;
    _market_prices[id].p = Math.max(500, up ? p + delta : p - delta);
    _market_prices[id].dir = up ? 'up' : 'down';
  });
}, 300000); // Prices shift every 5 mins

router.get('/market/status', async (req, res) => {
  res.json({ prices: _market_prices, nextTick: 300000 - (Date.now() % 300000) });
});

router.post('/market/trade', async (req, res) => {
  try {
    const { itemId, action, amount } = req.body;
    const player = await Player.findById(req.playerId);
    
    const p = _market_prices[itemId];
    if (!p) return res.status(400).json({ error: 'Invalid resource' });

    if (action === 'buy') {
       const cost = p.p * amount;
       if (player.cash < cost) return res.status(400).json({ error: 'Insufficient cash' });
       player.cash -= cost;
       player.resources = player.resources || { drugs:0, intel:0, parts:0 };
       player.resources[itemId] += amount;
    } else {
       if (!player.resources || (player.resources[itemId] || 0) < amount) {
         return res.status(400).json({ error: 'Insufficient inventory' });
       }
       player.resources[itemId] -= amount;
       player.cash += p.p * amount;
    }

    player.markModified('resources');
    await player.save();
    res.json({ player: player.toPrivateJSON(), msg: 'Trade successful.' });
  } catch (err) { res.status(500).json({ error: 'Market trade error' }); }
});

router.post('/market/launder', async (req, res) => {
  try {
    const { amount } = req.body;
    const player = await Player.findById(req.playerId);
    if (player.cash < amount) return res.status(400).json({ error: 'Insufficient dirty cash' });

    const fee = Math.floor(amount * 0.05);
    const clean = amount - fee;

    player.cash -= fee; // Fee deducted immediately
    player.heat = Math.max(0, (player.heat || 0) - (amount / 10000)); // Laundering reduces heat
    
    player.markModified('flags');
    await player.save();
    res.json({ player: player.toPrivateJSON(), clean, msg: 'Assets cleaned. Heat reduced by ' + (amount / 10000).toFixed(1) + '%' });
  } catch (err) { res.status(500).json({ error: 'Launder error' }); }
});

// ── CITY HALL ────────────────────────────────────────────────────
var _districts_state = [
  { id: 'east',    n: 'East Side',  owner: 'Serpent Gang', score: 88, color: '#e05555' },
  { id: 'docks',   n: 'The Docks',  owner: 'Harbor Rats',  score: 42, color: '#5588e0' },
  { id: 'midtown', n: 'Midtown',    owner: 'Diamond Dogs', score: 12, color: '#d4b840' },
  { id: 'strip',   n: 'Strip Mile', owner: 'Order of Chaos', score: 65, color: '#a855f7' }
];

router.get('/cityhall/districts', async (req, res) => {
  res.json({ districts: _districts_state });
});

router.post('/cityhall/pardon', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId);
    const cost = 75000;
    if (player.cash < cost) return res.status(400).json({ error: 'Insufficient funds for pardon' });

    player.cash -= cost;
    player.heat = 0;
    player.markModified('flags');
    await player.save();
    res.json({ player: player.toPrivateJSON(), msg: 'PARDON GRANTED! Heat and bounty reduced to zero.' });
  } catch (err) { res.status(500).json({ error: 'Pardon error' }); }
});

router.post('/cityhall/bounty', async (req, res) => {
  try {
    const { targetUsername, amount } = req.body;
    const player = await Player.findById(req.playerId);
    
    const min = 100000;
    const fee = amount * 0.1;
    const total = amount + fee;

    if (amount < min) return res.status(400).json({ error: 'Min bounty is $100,000' });
    if (player.cash < total) return res.status(400).json({ error: 'Insufficient funds for bounty + 10% fee' });

    player.cash -= total;
    // In a real app, this would add a row to a 'Bounties' collection.
    // For now we just deduct cash and simulate the post.
    await player.save();
    
    res.json({ player: player.toPrivateJSON(), msg: 'Bounty posted successfully on ' + targetUsername });
  } catch (err) { res.status(500).json({ error: 'Bounty error' }); }
});

// ── CRAFT LAB ─────────────────────────────────────────────────────
router.get('/crafting/status', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId);
    const flags = player.flags || [];
    
    // Find active jobs: craft_job_{slot}_{itemId}_{endTime}
    const jobs = [];
    flags.forEach(f => {
      if (f.startsWith('craft_job_')) {
        const parts = f.split('_');
        jobs.push({ slot: parseInt(parts[2]), itemId: parts[3], end: parseInt(parts[4]) });
      }
    });

    res.json({ jobs });
  } catch (err) { res.status(500).json({ error: 'Crafting status error' }); }
});

router.post('/crafting/start', async (req, res) => {
  try {
    const { itemId, slot } = req.body;
    const player = await Player.findById(req.playerId);
    player.flags = player.flags || [];
    
    // Check if slot busy
    if (player.flags.some(f => f.startsWith('craft_job_' + slot))) {
      return res.status(400).json({ error: 'Production slot ' + slot + ' is busy.' });
    }

    // Blueprint Config
    const BLUE = {
      'spy': { parts: 20, intel: 15, time: 240, n: 'Spy Drone Mk.I' },
      'med': { drugs: 15, intel: 5,  time: 120, n: 'Xanax Refinement' },
      'enc': { parts: 30, intel: 30, time: 480, n: 'Hardware Encryptor' }
    };
    const b = BLUE[itemId];
    if (!b) return res.status(400).json({ error: 'Invalid blueprint' });

    // Check Resources
    const p = (player.resources && player.resources.parts) || 0;
    const i = (player.resources && player.resources.intel) || 0;
    const d = (player.resources && player.resources.drugs) || 0;

    if (b.parts && p < b.parts) return res.status(400).json({ error: 'Need ' + b.parts + ' Parts' });
    if (b.intel && i < b.intel) return res.status(400).json({ error: 'Need ' + b.intel + ' Intel' });
    if (b.drugs && d < b.drugs) return res.status(400).json({ error: 'Need ' + b.drugs + ' Drugs' });

    // Deduct
    if (b.parts) player.resources.parts -= b.parts;
    if (b.intel) player.resources.intel -= b.intel;
    if (b.drugs) player.resources.drugs -= b.drugs;

    // Calc Time (Lab efficiency modifier)
    let lvl = 0;
    player.flags.forEach(f => { if(f.startsWith('lab_lvl')) lvl = parseInt(f.split('_').pop()); });
    const durationMs = (b.time * 60000) * (1 - (lvl * 0.05));
    const endTime = Date.now() + durationMs;

    player.flags.push(`craft_job_${slot}_${itemId}_${endTime}`);
    player.markModified('resources');
    player.markModified('flags');
    await player.save();

    res.json({ player: player.toPrivateJSON(), msg: 'Production started: ' + b.n });
  } catch (err) { res.status(500).json({ error: 'Crafting start error' }); }
});

router.post('/crafting/collect', async (req, res) => {
  try {
    const { slot } = req.body;
    const player = await Player.findById(req.playerId);
    
    const jobFlag = (player.flags || []).find(f => f.startsWith('craft_job_' + slot));
    if (!jobFlag) return res.status(400).json({ error: 'No job in slot ' + slot });

    const parts = jobFlag.split('_');
    const itemId = parts[3];
    const endTime = parseInt(parts[4]);

    if (Date.now() < endTime) return res.status(400).json({ error: 'Production still in progress.' });

    // Remove Job
    player.flags = player.flags.filter(f => f !== jobFlag);
    
    // Reward (In a real app, add to inventory. For now, simulate cash/XP value)
    player.cash += 50000;
    player.xp += 800;

    player.markModified('flags');
    await player.save();
    
    res.json({ player: player.toPrivateJSON(), msg: 'Production complete! Collected Item: ' + itemId });
  } catch (err) { res.status(500).json({ error: 'Crafting collect error' }); }
});

// ── SOCIAL CLUB ───────────────────────────────────────────────────
var _intel_events = [
  { t: 'WAR DECLARED', n: 'Serpent Syndicate vs Diamond Dogs', sub: 'Conflict over The Harbor', cd: '04:12:00', ico: '⚔️' },
  { t: 'ALLIANCE', n: 'Ghost Syndicate & Shadow Run', sub: 'Territory Pact Signed', cd: 'Permanent', ico: '🤝' },
  { t: 'HACK SUCCESS', n: 'Unknown Syndicate', sub: 'City Central Black-out', cd: 'Expires in 10m', ico: '🔌' }
];

router.get('/social/rankings', async (req, res) => {
  try {
    // In a real app, this would aggregate player/gang reputation from the DB.
    const TOP_GANGS = [
      { n: 'Serpent Syndicate', rep: 12500000, mem: 88, rank: 1, ico: '🐍' },
      { n: 'Diamond Dogs', rep: 9800000, mem: 45, rank: 2, ico: '💎' },
      { n: 'Ghost Syndicate', rep: 8200000, mem: 12, rank: 3, ico: '👻' }
    ];
    res.json({ gangs: TOP_GANGS });
  } catch (err) { res.status(500).json({ error: 'Rankings error' }); }
});

router.get('/social/intel', async (req, res) => {
  res.json({ events: _intel_events });
});

router.post('/social/vip', async (req, res) => {
  try {
    const { serviceId } = req.body;
    const player = await Player.findById(req.playerId);
    
    const SERVICES = {
      'mercs': { p: 1200000, n: 'Shadow Mercenaries' },
      'broadcast': { p: 50000, n: 'Global Broadcast' }
    };
    const s = SERVICES[serviceId];
    if (!s) return res.status(400).json({ error: 'Invalid VIP service' });

    if (player.cash < s.p) return res.status(400).json({ error: 'Insufficient funds for ' + s.n });

    player.cash -= s.p;
    player.markModified('flags');
    await player.save();

    res.json({ player: player.toPrivateJSON(), msg: 'VIP SERVICE ACTIVATED: ' + s.n });
  } catch (err) { res.status(500).json({ error: 'VIP error' }); }
});

// ── HARBOR ───────────────────────────────────────────────────────

// In a real app, this would be in the DB.
// For now we persist it in a local object that persists between requests as long as server is up.
// A real DB-backed version would use the Territory model with id:'harbor'.
var _harbor_state = {
  ruler: 'PORT AUTHORITY',
  color: '#666',
  dominance: 100, // 100% NPC to start
  taxRate: 1.5,
  lastRaidAt: 0
};

router.get('/harbor/status', async (req, res) => {
  res.json(_harbor_state);
});

router.post('/harbor/raid', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId);
    if (!player) return res.status(404).json({ error: 'Player not found' });
    
    // Check Energy
    const e = player.computeEnergy();
    if (e < 100) return res.status(400).json({ error: 'Need 100 Energy (full bar) to organize a port raid.' });

    // Check Gang
    if (player.gang === 'NONE') return res.status(400).json({ error: 'You must be in a Gang to seize the harbor.' });

    // Check Intel
    const intel = (player.resources && player.resources.intel) || 0;
    if (intel < 250) return res.status(400).json({ error: 'Need 250 Intel to identify port weaknesses.' });

    // Deduct
    player.energy.current = 0;
    player.resources.intel -= 250;
    player.markModified('energy');
    player.markModified('resources');

    // RNG: Success chance based on stats
    const power = (player.stats.strength + player.stats.defense + player.stats.speed + player.stats.dexterity) / 4;
    const success = Math.random() > (0.3 - (power / 5000)); // ~70%+ chance normally

    if (success) {
      _harbor_state.ruler = player.gang;
      _harbor_state.color = '#ffd700'; // Or fetch gang.color from DB
      _harbor_state.dominance = Math.floor(Math.random() * 20) + 80;
      _harbor_state.lastRaidAt = Date.now();
      
      // Reward
      player.xp += 1500;
      player.reputation += 250;
      await player.save();
      
      res.json({ success: true, ruler: _harbor_state.ruler, player: player.toPrivateJSON(), msg: 'VICTORY! Your gang now controls the Harbor.' });
    } else {
      player.xp += 300;
      await player.save();
      res.json({ success: false, player: player.toPrivateJSON(), msg: 'DEFEAT! The Port Authority repelled your raid.' });
    }
  } catch (err) { res.status(500).json({ error: 'Harbor Raid Error' }); }
});

router.post('/harbor/smuggle', async (req, res) => {
  try {
    const { cargoId } = req.body;
    const player = await Player.findById(req.playerId);
    
    // Check if already smuggling
    if (player.flags && player.flags.includes('smuggling_active')) {
       // Check if finished
       const finished = player.cooldowns.harbor && new Date(player.cooldowns.harbor) < new Date();
       if (!finished) return res.status(400).json({ error: 'Cargo currently in transit.' });
       
       // Settle
       player.flags = player.flags.filter(f => f !== 'smuggling_active');
       const reward = player.pendingTerritoryIncome || { amount: 50000 };
       player.cash += reward.amount;
       player.resources.drugs += 100;
       player.markModified('resources');
       player.markModified('flags');
       await player.save();
       return res.json({ complete: true, amount: reward.amount, player: player.toPrivateJSON() });
    }

    // Start New
    const costs = { 'narc': 250000, 'auto': 50000, 'arms': 150000 };
    const p = costs[cargoId] || 100000;
    if (player.cash < p) return res.status(400).json({ error: 'Insufficient investment cash.' });

    player.cash -= p;
    player.flags = player.flags || [];
    player.flags.push('smuggling_active');
    
    // Set 5 min timer for testing, or longer. Let's do 10 mins.
    player.cooldowns.harbor = new Date(Date.now() + 10 * 60 * 1000);
    player.pendingTerritoryIncome = { amount: p * (1.5 + Math.random()) };
    
    player.markModified('flags');
    player.markModified('cooldowns');
    player.markModified('pendingTerritoryIncome');
    await player.save();
    
    res.json({ started: true, player: player.toPrivateJSON() });
  } catch (err) { res.status(500).json({ error: 'Smuggling error' }); }
});

router.post('/harbor/upgrade', async (req, res) => {
  try {
    const { upgradeId } = req.body;
    const player = await Player.findById(req.playerId);
    player.flags = player.flags || [];
    const lvlKey = 'harbor_lvl_' + upgradeId;
    let lvl = 0;
    player.flags.forEach(f => { if(f.startsWith(lvlKey)) lvl = parseInt(f.split('_').pop()); });
    
    const cost = (lvl + 1) * 250000;
    if (player.cash < cost) return res.status(400).json({ error: 'Need $' + cost.toLocaleString() });
    
    player.cash -= cost;
    player.flags = player.flags.filter(f => !f.startsWith(lvlKey));
    player.flags.push(lvlKey + '_' + (lvl + 1));
    
    player.markModified('flags');
    await player.save();
    res.json({ player: player.toPrivateJSON() });
  } catch (err) { res.status(500).json({ error: 'Upgrade error' }); }
});

module.exports = router
