'use strict'
// ─────────────────────────────────────────────────────────────────
//  constants/game.js  —  SINGLE SOURCE OF TRUTH
//  All game numbers live here. Import everywhere, define nowhere else.
// ─────────────────────────────────────────────────────────────────

// ── ITEMS ────────────────────────────────────────────────────────
const ITEMS = {
  fists:   { id:'fists',   name:'Bare Fists',      price:0,      atk:0,  type:'weapon', rarity:'common'    },
  knife:   { id:'knife',   name:'Combat Knife',    price:300,    atk:8,  type:'weapon', rarity:'common'    },
  bat:     { id:'bat',     name:'Steel Baton',     price:800,    atk:14, type:'weapon', rarity:'common'    },
  pistol:  { id:'pistol',  name:'9mm Pistol',      price:2000,   atk:22, type:'weapon', rarity:'rare'      },
  ak47:    { id:'ak47',    name:'AK-47',           price:5000,   atk:38, type:'weapon', rarity:'epic'      },
  blade:   { id:'blade',   name:'Shadow Blade',    price:15000,  atk:52, type:'weapon', rarity:'legendary' },
  sniper:  { id:'sniper',  name:'Sniper Rifle',    price:25000,  atk:65, type:'weapon', rarity:'legendary' },
  rpg:     { id:'rpg',     name:'RPG Launcher',    price:50000,  atk:85, type:'weapon', rarity:'legendary' },
  leather: { id:'leather', name:'Leather Jacket',  price:500,    def:8,  type:'armor',  rarity:'common'    },
  vest:    { id:'vest',    name:'Kevlar Vest',     price:2500,   def:18, type:'armor',  rarity:'rare'      },
  plate:   { id:'plate',   name:'Body Armor',      price:6000,   def:30, type:'armor',  rarity:'epic'      },
  dragon:  { id:'dragon',  name:'Dragon Armor',    price:18000,  def:48, type:'armor',  rarity:'legendary' },
  medkit:  { id:'medkit',  name:'Medkit',          price:800,    type:'heal',    healAmt:50               },
  stim:    { id:'stim',    name:'Adrenaline Shot', price:900,    type:'boost'                              },
  xanax:   { id:'xanax',  name:'Xanax',           price:500,    type:'hospital'                            },
  energydrink: { id:'energydrink', name:'Energy Drink', price:300, type:'energy', restore:25              },
}

// ── CRIMES ───────────────────────────────────────────────────────
// Server rolls all of these — client sends crimeId only
const CRIMES = {
  pickpocket:  { name:'Pickpocket',   chance:0.85, cashMin:50,    cashMax:300,   xp:50,   heat:2,  jailMins:2,  cdMs:2*60*1000,    nerveReq:2  },
  shoplift:    { name:'Shoplift',     chance:0.75, cashMin:100,   cashMax:500,   xp:80,   heat:4,  jailMins:5,  cdMs:3*60*1000,    nerveReq:4  },
  carjack:     { name:'Carjack',      chance:0.55, cashMin:500,   cashMax:2000,  xp:200,  heat:10, jailMins:15, cdMs:10*60*1000,   nerveReq:8  },
  bankrobbery: { name:'Bank Robbery', chance:0.30, cashMin:3000,  cashMax:10000, xp:600,  heat:25, jailMins:30, cdMs:30*60*1000,   nerveReq:15 },
  heist:       { name:'Grand Heist',  chance:0.18, cashMin:8000,  cashMax:35000, xp:1200, heat:40, jailMins:60, cdMs:60*60*1000,   nerveReq:25 },
}

// ── MISSIONS ─────────────────────────────────────────────────────
const MISSIONS = {
  easy:      { chance:0.85, cash:300,  xp:150,  heat:5,  energyCost:5,  cdMs:5*60*1000 },
  medium:    { chance:0.65, cash:800,  xp:400,  heat:10, energyCost:10, cdMs:5*60*1000 },
  hard:      { chance:0.45, cash:2000, xp:900,  heat:18, energyCost:20, cdMs:5*60*1000 },
  legendary: { chance:0.28, cash:5000, xp:2000, heat:30, energyCost:35, cdMs:5*60*1000 },
  // approach aliases → map to difficulty
  stealth:   { chance:0.75, cash:600,  xp:300,  heat:6,  energyCost:10, cdMs:5*60*1000 },
  assault:   { chance:0.60, cash:1000, xp:500,  heat:15, energyCost:15, cdMs:5*60*1000 },
  social:    { chance:0.80, cash:500,  xp:250,  heat:4,  energyCost:8,  cdMs:5*60*1000 },
}

// ── ADVANCED MISSIONS (UPGRADED LOOP) ─────────────────────────────
const ADV_MISSIONS = {
  heist_central: {
    id: 'heist_central',
    name: 'Central Vault Heist',
    desc: 'High-risk, high-reward vault breach.',
    energy: 40,
    reqs: { intel: 10, parts: 5 },
    prepCost: 15000,
    baseChance: 0.45,
    reward: { cash: [40000, 120000], xp: 3500, gold: 10 },
    branches: {
      silent: { label: 'Stealth Path', chance: +0.20, mult: 0.75, heat: 8 },
      assault: { label: 'Heavy Assault', chance: -0.15, mult: 1.60, heat: 45 }
    }
  },
  smuggle_drugs: {
    id: 'smuggle_drugs',
    name: 'Cartel Smuggling Run',
    desc: 'Move goods across the border. Huge resource gain.',
    energy: 25,
    reqs: { parts: 15 },
    prepCost: 35000,
    baseChance: 0.65,
    reward: { cash: [20000, 40000], xp: 2000, resources: { drugs: 200 } },
    branches: {
      bribe: { label: 'Bribe Customs (-$10k)', cost: 10000, chance: +0.30, heat: 0 },
      run:   { label: 'Run the Blockade',      cost: 0,      chance: +0.05, heat: 25 }
    }
  }
}

// ── RESOURCES / CONSUMABLES (IDENTITY) ───────────────────────────
const CONSUMABLES = {
  stim:   { id: 'stim',   name: 'Adrenaline Shot', stat: 'speed',     mult: 1.5, durM: 10, price: 5000 },
  medkit: { id: 'medkit', name: 'Tactical Medkit', stat: 'health',    val: 100,            price: 2500 },
  xanax:  { id: 'xanax',  name: 'Xanax (Addictive)', stat: 'energy',   val: 60,             price: 1500, addictionChance: 0.1 },
}

// ── HEAT BANDS ────────────────────────────────────────────────────
// heat 0–100, each band applies cumulative penalties
const HEAT_BANDS = {
  LOW:    { min:0,  max:24, winPenalty:0,    incomeMult:1.0, raidChance:0    },
  MEDIUM: { min:25, max:54, winPenalty:0.05, incomeMult:0.9, raidChance:0.05 },
  HIGH:   { min:55, max:79, winPenalty:0.15, incomeMult:0.7, raidChance:0.15 },
  MAXED:  { min:80, max:100,winPenalty:0.35, incomeMult:0.4, raidChance:0.35 },
}
function getHeatBand(heat) {
  if (heat >= 80) return HEAT_BANDS.MAXED
  if (heat >= 55) return HEAT_BANDS.HIGH
  if (heat >= 25) return HEAT_BANDS.MEDIUM
  return HEAT_BANDS.LOW
}

// ── COOLDOWNS ─────────────────────────────────────────────────────
const COOLDOWNS = {
  attack:   5 * 60 * 1000,   // 5 min
  mission:  5 * 60 * 1000,   // 5 min
}

// ── ECONOMY ───────────────────────────────────────────────────────
const ECONOMY = {
  gangCreateCost:  5000,
  gangMaxMembers:  50,
  bountyMin:       1000,
  marketMinPrice:  100,
  pvpCashStealPct: 0.10,    // 10% of defender cash
  pvpMaxSteal:     2000,    // absolute cap
  marketFee:       0.05,    // 5% marketplace fee

  // [v6] Passive drains (per level)
  dailyUpkeep:     250,     // base upkeep cost
  gangUpkeep:      1000,    // flat gang maintenance

  // [v6] Scarcity limits
  blackMarketStock: {
    ak47:   50,
    blade:  5,
    dragon: 10,
    rpg:    2
  }
}

// ── ENERGY ────────────────────────────────────────────────────────
const ENERGY = {
  default:   100,
  regenRate: 1,    // per minute
}

// ── NERVE ─────────────────────────────────────────────────────────
const NERVE = {
  default:   40,
  restGain:  5,
  restCD:    15 * 1000, // 15 seconds
}

// ── TERRITORY ─────────────────────────────────────────────────────
const TERRITORY = {
  incomeIntervalMs: 20 * 60 * 1000,  // tick every 20 min (MMO style)
  warDurationMs:    24 * 60 * 60 * 1000, // 24 hours
  warDeclareCost:   { intel: 100 },
  warDefendCost:    { parts: 50 },
  zones: {
    central_bank:   { id:'central_bank',   name:'Central Bank',   type:'CASH',  val:15000, ico:'🏦' },
    harbor_docks:   { id:'harbor_docks',   name:'Harbor Docks',   type:'PARTS', val:50,    ico:'⚓' },
    industrial_lab: { id:'industrial_lab', name:'Industrial Lab', type:'DRUGS', val:100,   ico:'🧪' },
    intel_hub:      { id:'intel_hub',      name:'Signal Tower',   type:'INTEL', val:30,    ico:'📡' },
    casino_strip:   { id:'casino_strip',   name:'Casino Strip',   type:'CASH',  val:25000, ico:'🎰' },
    slums_market:   { id:'slums_market',   name:'Black Market',   type:'CASH',  val:8000,  ico:'🏚' }
  }
}

// ── GYM ───────────────────────────────────────────────────────────
const GYM = {
  energyCost: 5,
  baseGain:   0.8,
  variance:   0.4,
  xpGain:     50,
  exercises: {
    bench:  { stat: 'strength',  lbl: 'Bench Press',  icon: '💪' },
    block:  { stat: 'defense',   lbl: 'Block Drill',  icon: '🛡' },
    sprint: { stat: 'speed',     lbl: 'Sprint',       icon: '⚡' },
    reflex: { stat: 'dexterity', lbl: 'Reflex Drill', icon: '🎯' },
  }
}

// ── XP TABLE (cumulative XP to reach each level) ─────────────────
const XP_TABLE = [
  0,100,250,480,800,1200,1700,2400,3200,4200,5400,6800,8500,10500,13000,
  16000,19500,23500,28000,33000,39000,46000,54000,63000,73000,84500,97000,
  111000,126500,143500,162000,182500,205000,230000,257500,287500,320000,
  355000,393000,434000,478000,525000,575000,628000,684000,743000,805000,
  870000,938000,1010000,
]
function xpForLevel(lv) { return XP_TABLE[Math.min(lv, XP_TABLE.length - 1)] || lv * 15000 }
function xpToNext(lv)   { return xpForLevel(lv + 1) - xpForLevel(lv) }

// ── GOLD PACKAGES ─────────────────────────────────────────────────
const GOLD_PACKAGES = {
  starter: { gold:100,  price:4900,  label:'100 Gold Starter'  },
  popular: { gold:300,  price:12900, label:'300 Gold Popular'  },
  premium: { gold:700,  price:24900, label:'700 Gold Premium'  },
  whale:   { gold:2000, price:59900, label:'2000 Gold Whale'   },
}

module.exports = {
  ITEMS, CRIMES, MISSIONS, ADV_MISSIONS, CONSUMABLES, HEAT_BANDS, COOLDOWNS, ECONOMY,
  ENERGY, NERVE, TERRITORY, GYM, XP_TABLE, GOLD_PACKAGES,
  xpForLevel, xpToNext, getHeatBand,
}
