'use strict'
// ─────────────────────────────────────────────────────────────────
//  constants/content.js  (server)
//
//  CONTENT VOLUME EXPANSION:
//  [CV-1] 32 crimes across 4 tiers (was 8)
//  [CV-2] 12 missions across 3 difficulty bands (was 6)
//  [CV-3] 8 territory zones (was 5)
//  [CV-4] 4 ghost tier-3 crimes (path-exclusive)
//  [CV-5] Items catalogue expansion (referenced by ITEMS in game.js)
//
//  Design rules for content:
//  - Every crime must have a distinct risk/reward profile
//  - Tiers gate on nerve cost, not arbitrary unlock level
//  - Missions gate on bond affordability + energy (natural pacing)
//  - Zones unlock progressively on wins (already working)
// ─────────────────────────────────────────────────────────────────

// ── CRIME TIERS ───────────────────────────────────────────────────
// Tier 1: Low risk, low nerve, fast cooldown — intro loop
// Tier 2: Medium risk, more nerve — mid game
// Tier 3: High risk, high nerve, long cooldown — late game
// Tier 4: Ghost-path exclusive (defined separately in systems.js)
const CRIMES = {

  // ── TIER 1: Street Level ───────────────────────────────────────
  pickpocket: {
    id:'pickpocket', tier:1, ico:'👜', name:'Pickpocket',
    desc:'Grab a wallet in the crowd',
    nerveReq:3, energyCost:1, cdSecs:60,
    baseReward:[800,1500], jailChance:0.05, jailMins:2,
    heatGain:3, xpBase:12,
  },
  shoplift: {
    id:'shoplift', tier:1, ico:'🛍', name:'Shoplift',
    desc:'Five-finger discount',
    nerveReq:4, energyCost:2, cdSecs:120,
    baseReward:[1500,3000], jailChance:0.08, jailMins:3,
    heatGain:4, xpBase:18,
  },
  vandalism: {
    id:'vandalism', tier:1, ico:'🎨', name:'Vandalism',
    desc:'Tag walls, steal spray paint money',
    nerveReq:2, energyCost:1, cdSecs:90,
    baseReward:[500,1200], jailChance:0.04, jailMins:1,
    heatGain:2, xpBase:8,
  },
  con_artist: {
    id:'con_artist', tier:1, ico:'🎭', name:'Con Artist',
    desc:'Run a short con on a tourist',
    nerveReq:3, energyCost:1, cdSecs:150,
    baseReward:[1200,2800], jailChance:0.06, jailMins:2,
    heatGain:3, xpBase:15,
  },
  dine_dash: {
    id:'dine_dash', tier:1, ico:'🍽', name:'Dine and Dash',
    desc:'Eat well, run faster',
    nerveReq:2, energyCost:1, cdSecs:120,
    baseReward:[200,600], jailChance:0.03, jailMins:1,
    heatGain:1, xpBase:6,
  },
  fare_dodge: {
    id:'fare_dodge', tier:1, ico:'🚇', name:'Fare Dodging',
    desc:'Skip the turnstile — petty but quick',
    nerveReq:1, energyCost:1, cdSecs:45,
    baseReward:[100,300], jailChance:0.02, jailMins:1,
    heatGain:1, xpBase:4,
  },

  // ── TIER 2: Midlevel ──────────────────────────────────────────
  mugging: {
    id:'mugging', tier:2, ico:'🔪', name:'Mugging',
    desc:'Roll someone in a dark alley',
    nerveReq:4, energyCost:2, cdSecs:180,
    baseReward:[2500,5000], jailChance:0.12, jailMins:5,
    heatGain:6, xpBase:28,
  },
  carjack: {
    id:'carjack', tier:2, ico:'🚗', name:'Carjack',
    desc:'Take a car from the street',
    nerveReq:5, energyCost:3, cdSecs:300,
    baseReward:[4000,8000], jailChance:0.15, jailMins:8,
    heatGain:7, xpBase:35,
  },
  atm_skim: {
    id:'atm_skim', tier:2, ico:'🏧', name:'ATM Skimming',
    desc:'Clone cards at a dodgy ATM',
    nerveReq:5, energyCost:4, cdSecs:600,
    baseReward:[6000,12000], jailChance:0.10, jailMins:15,
    heatGain:6, xpBase:42,
  },
  burglary: {
    id:'burglary', tier:2, ico:'🏠', name:'House Burglary',
    desc:'Break in while the family is out',
    nerveReq:6, energyCost:6, cdSecs:900,
    baseReward:[8000,18000], jailChance:0.18, jailMins:23,
    heatGain:9, xpBase:55,
  },
  drug_deal: {
    id:'drug_deal', tier:2, ico:'💊', name:'Drug Deal',
    desc:'Move product on the corner',
    nerveReq:7, energyCost:6, cdSecs:1200,
    baseReward:[12000,25000], jailChance:0.22, jailMins:30,
    heatGain:10, xpBase:65,
  },
  identity_theft: {
    id:'identity_theft', tier:2, ico:'💳', name:'Identity Theft',
    desc:'Clone a credit profile and drain it',
    nerveReq:6, energyCost:5, cdSecs:800,
    baseReward:[9000,20000], jailChance:0.14, jailMins:20,
    heatGain:7, xpBase:50,
  },
  protection_racket: {
    id:'protection_racket', tier:2, ico:'🤜', name:'Protection Racket',
    desc:'Collect from the shop owners',
    nerveReq:8, energyCost:4, cdSecs:1800,
    baseReward:[15000,28000], jailChance:0.16, jailMins:25,
    heatGain:8, xpBase:60,
  },
  street_racing: {
    id:'street_racing', tier:2, ico:'🏎', name:'Street Racing',
    desc:'Win the pink slip, take their ride',
    nerveReq:5, energyCost:5, cdSecs:600,
    baseReward:[8000,22000], jailChance:0.12, jailMins:12,
    heatGain:8, xpBase:48,
  },
  counterfeiting: {
    id:'counterfeiting', tier:2, ico:'💵', name:'Counterfeiting',
    desc:'Pass fake bills at the mall',
    nerveReq:5, energyCost:3, cdSecs:1000,
    baseReward:[7000,16000], jailChance:0.13, jailMins:18,
    heatGain:6, xpBase:44,
  },
  bank_fraud: {
    id:'bank_fraud', tier:2, ico:'🏦', name:'Bank Fraud',
    desc:'Open accounts under fake names',
    nerveReq:7, energyCost:4, cdSecs:1400,
    baseReward:[11000,24000], jailChance:0.17, jailMins:28,
    heatGain:8, xpBase:58,
  },

  // ── TIER 3: High Stakes ───────────────────────────────────────
  cargo_hijack: {
    id:'cargo_hijack', tier:3, ico:'🚚', name:'Cargo Hijack',
    desc:'Stop a truck on the highway',
    nerveReq:8, energyCost:8, cdSecs:1800,
    baseReward:[18000,40000], jailChance:0.20, jailMins:45,
    heatGain:12, xpBase:80,
  },
  armed_robbery: {
    id:'armed_robbery', tier:3, ico:'🔫', name:'Armed Robbery',
    desc:'Walk in, walk out richer',
    nerveReq:10, energyCost:8, cdSecs:2400,
    baseReward:[25000,55000], jailChance:0.25, jailMins:60,
    heatGain:15, xpBase:95,
  },
  casino_cheat: {
    id:'casino_cheat', tier:3, ico:'🎲', name:'Casino Cheating',
    desc:'Card counting, marked decks, inside man',
    nerveReq:9, energyCost:6, cdSecs:2100,
    baseReward:[20000,48000], jailChance:0.22, jailMins:50,
    heatGain:13, xpBase:88,
  },
  warehouse_heist: {
    id:'warehouse_heist', tier:3, ico:'🏭', name:'Warehouse Heist',
    desc:'Clear out a storage facility',
    nerveReq:10, energyCost:10, cdSecs:3000,
    baseReward:[30000,70000], jailChance:0.24, jailMins:65,
    heatGain:14, xpBase:100,
  },
  yacht_robbery: {
    id:'yacht_robbery', tier:3, ico:'🛥', name:'Yacht Robbery',
    desc:'Board a docked yacht at night',
    nerveReq:11, energyCost:9, cdSecs:3600,
    baseReward:[35000,80000], jailChance:0.26, jailMins:72,
    heatGain:16, xpBase:110,
  },
  stock_manipulation: {
    id:'stock_manipulation', tier:3, ico:'📈', name:'Stock Manipulation',
    desc:'Pump and dump with insider help',
    nerveReq:9, energyCost:6, cdSecs:2800,
    baseReward:[28000,65000], jailChance:0.20, jailMins:55,
    heatGain:12, xpBase:92,
  },
  human_trafficking: {
    id:'organ_smuggling', tier:3, ico:'🏥', name:'Black Market Medicine',
    desc:'Move restricted pharmaceuticals',
    nerveReq:12, energyCost:8, cdSecs:3200,
    baseReward:[32000,75000], jailChance:0.28, jailMins:80,
    heatGain:18, xpBase:115,
  },
  jewelry_heist: {
    id:'jewelry_heist', tier:3, ico:'💎', name:'Jewelry Store Heist',
    desc:'Smash and grab on a high-end jeweler',
    nerveReq:11, energyCost:10, cdSecs:4200,
    baseReward:[40000,90000], jailChance:0.28, jailMins:90,
    heatGain:18, xpBase:120,
  },
  political_corruption: {
    id:'political_corruption', tier:3, ico:'🏛', name:'Political Corruption',
    desc:'Bribe a local official for a contract',
    nerveReq:10, energyCost:5, cdSecs:5400,
    baseReward:[45000,100000], jailChance:0.22, jailMins:120,
    heatGain:15, xpBase:130,
  },
  port_smuggling: {
    id:'port_smuggling', tier:3, ico:'⚓', name:'Port Smuggling',
    desc:'Move contraband through the harbor',
    nerveReq:12, energyCost:12, cdSecs:4800,
    baseReward:[50000,110000], jailChance:0.30, jailMins:100,
    heatGain:20, xpBase:140,
  },
}

// ── MISSIONS ─────────────────────────────────────────────────────
// 12 missions across 3 bands: intro (1-3), mid (4-8), endgame (9-12)
// Bond = 10-20% of baseReward. Energy gates pacing. Diff gates win chance.
const MISSIONS = {

  // ── INTRO BAND: Low stakes, learn the system ──────────────────
  airport: {
    id:'airport', ico:'✈', name:'Airport Cargo Heist',
    zone:'Airport', diff:'easy', band:1,
    cash:22000, xp:110, energy:8, bond:2000,
    phases:['Scope','Intercept','Move'],
    locked:false,
    desc:'Steal a cargo shipment from the loading bay',
  },
  harbor: {
    id:'harbor', ico:'🚢', name:'Harbor Smuggling Run',
    zone:'Harbor', diff:'medium', band:1,
    cash:32000, xp:180, energy:12, bond:5000,
    phases:['Setup','Transfer','Clear'],
    locked:false,
    desc:'Move illegal goods through the port',
  },
  train_robbery: {
    id:'train_robbery', ico:'🚂', name:'Train Robbery',
    zone:'Industrial', diff:'easy', band:1,
    cash:28000, xp:145, energy:10, bond:3000,
    phases:['Board','Override','Extract'],
    locked:false,
    desc:'Hit the freight express between stations',
  },

  // ── MID BAND: Serious money, real risk ────────────────────────
  casino: {
    id:'casino', ico:'🎰', name:'Casino Skim Op',
    zone:'Casino', diff:'medium', band:2,
    cash:55000, xp:240, energy:15, bond:8000,
    phases:['Bribe','Skim','Launder'],
    locked:false,
    desc:'Tap the counting room with an inside man',
  },
  bank: {
    id:'bank', ico:'🏦', name:'Bank Heist',
    zone:'Downtown', diff:'hard', band:2,
    cash:85000, xp:320, energy:20, bond:15000,
    phases:['Recon','Breach','Loot','Escape'],
    locked:false,
    desc:'Crack the vault during business hours',
  },
  political_hit: {
    id:'political_hit', ico:'🗳', name:'Political Frame-Up',
    zone:'City Hall', diff:'medium', band:2,
    cash:70000, xp:280, energy:16, bond:12000,
    phases:['Research','Plant Evidence','Leak'],
    locked:false,
    desc:'Destroy a politician with planted evidence',
  },
  drug_lab: {
    id:'drug_lab', ico:'🧪', name:'Drug Lab Takeover',
    zone:'Industrial', diff:'hard', band:2,
    cash:90000, xp:350, energy:18, bond:18000,
    phases:['Scout','Breach','Secure','Extract'],
    locked:false,
    desc:'Take over a rival\'s production facility',
  },
  art_museum: {
    id:'art_museum', ico:'🖼', name:'Museum Art Theft',
    zone:'Downtown', diff:'medium', band:2,
    cash:65000, xp:260, energy:14, bond:11000,
    phases:['Case the Place','Disable Security','Extract'],
    locked:false,
    desc:'Lift a priceless piece from the city museum',
  },

  // ── ENDGAME BAND: Big money, high risk, requires perks ────────
  cityhall: {
    id:'cityhall', ico:'🏢', name:'City Hall Evidence Wipe',
    zone:'City Hall', diff:'hard', band:3,
    cash:120000, xp:480, energy:25, bond:25000,
    phases:['Bribe Gate','Plant Virus','Wipe','Exfil'],
    locked:false,
    desc:'Erase case files from the DA\'s servers',
  },
  federal_reserve: {
    id:'federal_reserve', ico:'💰', name:'Federal Reserve Tap',
    zone:'Financial', diff:'hard', band:3,
    cash:200000, xp:700, energy:30, bond:40000,
    phases:['Infiltrate Network','Plant Backdoor','Drain','Cover Tracks'],
    locked:false,
    desc:'Siphon funds via a compromised wire terminal',
  },
  cartel: {
    id:'cartel', ico:'💀', name:'Cartel Boss Takedown',
    zone:'Industrial', diff:'boss', band:3,
    cash:280000, xp:1200, energy:40, bond:60000,
    phases:['Intel','Infiltrate','Confront','Escape'],
    locked:true,
    desc:'Take down the city\'s top cartel operation',
  },
  port_heist: {
    id:'port_heist', ico:'⚓', name:'Container Port Heist',
    zone:'Harbor', diff:'boss', band:3,
    cash:250000, xp:1000, energy:35, bond:50000,
    phases:['Bribe Harbormaster','Secure Containers','Load','Sail'],
    locked:false,
    desc:'Strip an entire port shipment before it clears customs',
  },
}

// ── TERRITORY ZONES ───────────────────────────────────────────────
// 8 zones (was 5). Staggered unlock gives content to level 0-200 wins.
const ZONES = [
  { id:'downtown',   name:'Downtown',        minWins:0,   incomePerHr:5000,  icon:'🏙', desc:'Heart of the city. Everyone starts here.' },
  { id:'eastside',   name:'East Side',       minWins:5,   incomePerHr:8000,  icon:'🏚', desc:'Rough neighbourhood, loyal crews.' },
  { id:'harbor',     name:'Harbor',          minWins:10,  incomePerHr:12000, icon:'🚢', desc:'Smuggling hub. Volume equals profit.' },
  { id:'casino',     name:'Casino Quarter',  minWins:20,  incomePerHr:18000, icon:'🎰', desc:'Money laundering capital of the city.' },
  { id:'market',     name:'Black Market',    minWins:30,  incomePerHr:22000, icon:'🛒', desc:'Where stolen goods become clean cash.' },
  { id:'industrial', name:'Industrial Zone', minWins:50,  incomePerHr:35000, icon:'🏭', desc:'Drug labs, warehouses, weapons storage.' },
  { id:'financial',  name:'Financial District', minWins:75, incomePerHr:50000, icon:'💹', desc:'Control money here, control the city.' },
  { id:'cityhall',   name:'City Hall',       minWins:100, incomePerHr:60000, icon:'🏛', desc:'Ultimate territory. Whoever runs this runs the city.' },
]

// ── ITEMS CATALOGUE ADDITIONS ────────────────────────────────────
// These extend (not replace) the ITEMS from constants/game.js
// Add to your ITEMS object in constants/game.js
const ITEMS_EXPANSION = {

  // ── WEAPONS (tier 1-4) ────────────────────────────────────────
  brass_knuckles:  { id:'brass_knuckles',  name:'Brass Knuckles',    cat:'weapon', atk:8,  def:0,  price:1200,   rarity:'common',    desc:'Old reliable.' },
  switchblade:     { id:'switchblade',     name:'Switchblade',       cat:'weapon', atk:14, def:0,  price:3500,   rarity:'common',    desc:'Fast and quiet.' },
  baton:           { id:'baton',           name:'Police Baton',      cat:'weapon', atk:18, def:2,  price:6000,   rarity:'uncommon',  desc:'Borrowed from the law.' },
  machete:         { id:'machete',         name:'Machete',           cat:'weapon', atk:22, def:0,  price:9000,   rarity:'uncommon',  desc:'Intimidating.' },
  revolver:        { id:'revolver',        name:'.38 Revolver',      cat:'weapon', atk:28, def:0,  price:14000,  rarity:'rare',      desc:'Six shots, choose wisely.' },
  shotgun:         { id:'shotgun',         name:'Sawn-Off Shotgun',  cat:'weapon', atk:35, def:0,  price:22000,  rarity:'rare',      desc:'Close range dominance.' },
  smg:             { id:'smg',             name:'Submachine Gun',    cat:'weapon', atk:42, def:0,  price:38000,  rarity:'epic',      desc:'Spray and pray.' },
  assault_rifle:   { id:'assault_rifle',   name:'Assault Rifle',     cat:'weapon', atk:55, def:0,  price:65000,  rarity:'epic',      desc:'Military grade.' },
  sniper:          { id:'sniper',          name:'Sniper Rifle',      cat:'weapon', atk:70, def:0,  price:100000, rarity:'legendary', desc:'One shot, one kill.' },

  // ── ARMOR (tier 1-4) ─────────────────────────────────────────
  leather_jacket:  { id:'leather_jacket',  name:'Leather Jacket',    cat:'armor',  atk:0, def:6,  price:2000,   rarity:'common',    desc:'Style and mild protection.' },
  stab_vest:       { id:'stab_vest',       name:'Stab Vest',         cat:'armor',  atk:0, def:12, price:5000,   rarity:'common',    desc:'Stops blades.' },
  flak_jacket:     { id:'flak_jacket',     name:'Flak Jacket',       cat:'armor',  atk:0, def:18, price:10000,  rarity:'uncommon',  desc:'Military surplus.' },
  riot_armor:      { id:'riot_armor',      name:'Riot Armor',        cat:'armor',  atk:0, def:25, price:18000,  rarity:'rare',      desc:'Full body protection.' },
  ceramic_plates:  { id:'ceramic_plates',  name:'Ceramic Plate Vest',cat:'armor',  atk:0, def:35, price:32000,  rarity:'epic',      desc:'Stops rifle rounds.' },
  exo_vest:        { id:'exo_vest',        name:'Exoskeleton Vest',  cat:'armor',  atk:0, def:50, price:80000,  rarity:'legendary', desc:'Military prototype.' },

  // ── UTILITY ITEMS ─────────────────────────────────────────────
  lockpick_set:    { id:'lockpick_set',    name:'Lockpick Set',      cat:'utility', bonus:'crime_speed', value:0.15, price:8000,  rarity:'uncommon', desc:'+15% chance on burglary crimes.' },
  police_scanner:  { id:'police_scanner',  name:'Police Scanner',    cat:'utility', bonus:'heat_warning',value:1,    price:12000, rarity:'rare',     desc:'Warns before bust. Reduces bust +5%.' },
  getaway_car:     { id:'getaway_car',     name:'Getaway Car',       cat:'utility', bonus:'jail_escape', value:0.20, price:35000, rarity:'epic',     desc:'20% chance to escape bust.' },
  hacker_kit:      { id:'hacker_kit',      name:'Hacker Kit',        cat:'utility', bonus:'mission_tech', value:0.12, price:45000, rarity:'epic',    desc:'+12% win on tech-approach missions.' },
  silencer:        { id:'silencer',        name:'Weapon Silencer',   cat:'utility', bonus:'heat_reduce',  value:3,    price:20000, rarity:'rare',    desc:'Crimes add 3 less heat.' },
  medkit:          { id:'medkit',          name:'Field Medkit',      cat:'utility', bonus:'hospital_cut', value:0.30, price:25000, rarity:'rare',    desc:'Use in hospital to cut time by 30%.' },

  // ── GANG ITEMS (require gang membership) ──────────────────────
  gang_colors:     { id:'gang_colors',     name:'Gang Colors',       cat:'gang',   bonus:'gang_income',  value:0.05, price:5000,  rarity:'uncommon', desc:'+5% all income while in gang.' },
  war_banner:      { id:'war_banner',      name:'War Banner',        cat:'gang',   bonus:'war_score',    value:0.20, price:40000, rarity:'epic',     desc:'+20% war score per fight in gang war.' },
  gang_charter:    { id:'gang_charter',    name:'Gang Charter',      cat:'gang',   bonus:'gang_slots',   value:5,    price:100000,rarity:'legendary',desc:'Expands gang to +5 members.' },
}

// ── CRIME TIER UNLOCK GUIDE ───────────────────────────────────────
// Client uses this to gate the UI; server uses nerveReq as the real gate.
const CRIME_TIER_UNLOCKS = {
  1: { label:'Street Level',  minLevel:1,   desc:'Basic crimes. Learn the system.' },
  2: { label:'Midlevel',      minLevel:10,  desc:'Real money. Real risk.' },
  3: { label:'High Stakes',   minLevel:25,  desc:'Big rewards. Don\'t get caught.' },
  4: { label:'Ghost Ops',     minLevel:20,  desc:'Ghost path exclusive. Extreme risk, extreme reward.', pathRequired:'GHOST' },
}

module.exports = { CRIMES, MISSIONS, ZONES, ITEMS_EXPANSION, CRIME_TIER_UNLOCKS }
