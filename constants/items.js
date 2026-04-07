'use strict'
// ─────────────────────────────────────────────────────────────
//  constants/items.js  —  SINGLE SOURCE OF TRUTH
//
//  Import this everywhere. Never define item prices inline.
//  server.js, systems.js, socket.js all import from here.
// ─────────────────────────────────────────────────────────────

const ITEMS = {
  // ── WEAPONS ────────────────────────────────────────────────
  knife:   { id:'knife',   name:'Combat Knife',    price:300,    atk:8,  type:'weapon', rarity:'common'    },
  bat:     { id:'bat',     name:'Steel Baton',     price:800,    atk:14, type:'weapon', rarity:'common'    },
  pistol:  { id:'pistol',  name:'9mm Pistol',      price:2000,   atk:22, type:'weapon', rarity:'rare'      },
  ak47:    { id:'ak47',    name:'AK-47',           price:5000,   atk:38, type:'weapon', rarity:'epic'      },
  blade:   { id:'blade',   name:'Shadow Blade',    price:15000,  atk:52, type:'weapon', rarity:'legendary' },
  sniper:  { id:'sniper',  name:'Sniper Rifle',    price:25000,  atk:65, type:'weapon', rarity:'legendary' },
  rpg:     { id:'rpg',     name:'RPG Launcher',    price:50000,  atk:85, type:'weapon', rarity:'legendary' },

  // ── ARMOR ──────────────────────────────────────────────────
  leather: { id:'leather', name:'Leather Jacket',  price:500,    def:8,  type:'armor',  rarity:'common'    },
  vest:    { id:'vest',    name:'Kevlar Vest',      price:2500,   def:18, type:'armor',  rarity:'rare'      },
  plate:   { id:'plate',   name:'Body Armor',       price:6000,   def:30, type:'armor',  rarity:'epic'      },
  dragon:  { id:'dragon',  name:'Dragon Armor',     price:18000,  def:48, type:'armor',  rarity:'legendary' },

  // ── CONSUMABLES ────────────────────────────────────────────
  medkit:      { id:'medkit',      name:'Medkit',          price:800,  type:'heal',     healAmt:50         },
  energydrink: { id:'energydrink', name:'Energy Drink',    price:300,  type:'energy',   restore:25         },
  stim:        { id:'stim',        name:'Adrenaline Shot', price:900,  type:'boost'                        },
  morphine:    { id:'morphine',    name:'Morphine',        price:700,  type:'boost'                        },
  xanax:       { id:'xanax',       name:'Xanax',           price:500,  type:'hospital'                     },
  cannabis:    { id:'cannabis',    name:'Cannabis',        price:400,  type:'heat'                         },
}

// Max crime cash per sync — server validates against this
const MAX_CRIME_CASH = 35000
const MAX_CRIME_XP   = 5000

// Mission reward tables — server-authoritative
const MISSION_REWARDS = {
  easy:       { chance:0.85, cash:300,  xp:150,  repMult:0.15 },
  medium:     { chance:0.65, cash:800,  xp:400,  repMult:0.15 },
  hard:       { chance:0.45, cash:2000, xp:900,  repMult:0.15 },
  legendary:  { chance:0.28, cash:5000, xp:2000, repMult:0.15 },
  stealth:    { chance:0.75, cash:600,  xp:300,  repMult:0.15 },
  assault:    { chance:0.60, cash:1000, xp:500,  repMult:0.15 },
  social:     { chance:0.80, cash:500,  xp:250,  repMult:0.15 },
}

const MISSION_COOLDOWN_MS  = 5  * 60 * 1000   // 5 min
const ATTACK_COOLDOWN_MS   = 5  * 60 * 1000   // 5 min
const CAPTURE_COOLDOWN_MS  = 30 * 60 * 1000   // 30 min
const WAR_CONTRIBUTION_COOLDOWN_MS = 60 * 1000 // 1 min per player per war
const TERRITORY_INCOME_INTERVAL_MS = 10 * 60 * 1000 // 10 min server tick

const GANG_CREATE_COST = 5000
const GANG_MAX_MEMBERS = 50
const BOUNTY_MIN_AMOUNT = 1000

module.exports = {
  ITEMS,
  MISSION_REWARDS,
  MAX_CRIME_CASH,
  MAX_CRIME_XP,
  MISSION_COOLDOWN_MS,
  ATTACK_COOLDOWN_MS,
  CAPTURE_COOLDOWN_MS,
  WAR_CONTRIBUTION_COOLDOWN_MS,
  TERRITORY_INCOME_INTERVAL_MS,
  GANG_CREATE_COST,
  GANG_MAX_MEMBERS,
  BOUNTY_MIN_AMOUNT,
}
