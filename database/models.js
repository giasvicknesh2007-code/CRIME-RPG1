'use strict'
// ─────────────────────────────────────────────────────────────────
//  database/models.js  v5.1
//
//  Fixes vs v5:
//  [A] heat stored as Mixed — backward-compatible with old documents
//      that have heat: 0 (Number). decayHeat() migrates on first call.
//  [B] energy stored as Mixed — backward-compatible with old documents
//      that have energy: 80 (Number). computeEnergy() migrates on first call.
//  [C] Duplicate index warnings fixed:
//      - Removed GangSchema.index({ name: 1 }) — name has unique:true = auto-index
//      - No explicit index call duplicates unique:true fields
//  [D] toPrivateJSON / toPublicJSON / computeEnergy / decayHeat all present
// ─────────────────────────────────────────────────────────────────
const mongoose = require('mongoose')

let ENERGY = { default: 100, regenRate: 1 }
try { ENERGY = require('../constants/game').ENERGY } catch(e) {}

// ── PLAYER ────────────────────────────────────────────────────────
const PlayerSchema = new mongoose.Schema({
  username:     { type: String, required: true, unique: true, uppercase: true },
  passwordHash: { type: String, required: true, select: false },

  cash:         { type: Number, default: 50000, min: 0 },
  xp:           { type: Number, default: 0,     min: 0 },
  level:        { type: Number, default: 1,     min: 1 },
  reputation:   { type: Number, default: 0,     min: 0 },
  gold:         { type: Number, default: 0,     min: 0 },

  // [A] Mixed — handles both old (Number 0) and new ({ value, lastDecayAt }) docs
  heat:   { type: mongoose.Schema.Types.Mixed, default: 0 },

  // [B] Mixed — handles both old (Number 80) and new ({ current, max, ... }) docs
  energy: { type: mongoose.Schema.Types.Mixed, default: ENERGY.default },

  nerve: {
    type: mongoose.Schema.Types.Mixed,
    default: { current: 15, max: 40, lastRegen: Date.now() }
  },

  gang:     { type: String, default: 'NONE' },
  gangId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Gang', default: null },
  gangRole: { type: String, default: 'MEMBER' },
  infamy:   { type: Number, default: 0,     min: 0 },
  rivalries: { type: mongoose.Schema.Types.Mixed, default: [] },
  flags:     { type: mongoose.Schema.Types.Mixed, default: [] },
  hospitalDebt: { type: Number, default: 0 },
  pendingTerritoryIncome: { type: mongoose.Schema.Types.Mixed, default: { amount: 0, accruedSince: Date.now() } },

  stats: {
    strength:    { type: Number, default: 50 },
    defense:     { type: Number, default: 50 },
    speed:       { type: Number, default: 50 },
    dexterity:   { type: Number, default: 50 },
    critChance:  { type: Number, default: 5  },
    dodgeChance: { type: Number, default: 5  },
  },

  // [v6.2] Gym depth: FOCUS & EQUIPMENT
  gymFocus:    { type: String, default: 'BALANCED' },
  gymUpgrades: { type: mongoose.Schema.Types.Mixed, default: { bench:1, block:1, sprint:1, reflex:1 } },

  loadout: {
    primary:   { type: String, default: 'NONE' },
    secondary: { type: String, default: 'NONE' },
    melee:     { type: String, default: 'NONE' },
    armor:     { type: String, default: 'NONE' },
  },

  weapons: [{
    id:  String,
    n:   String, // name
    atk: Number,
    dur: { type: Number, default: 100 }
  }],

  inventory: [{
    itemId:     String,
    qty:        { type: Number, default: 1,   min: 0       },
    durability: { type: Number, default: 100, min: 0, max: 100 },
  }],
  weapons:  [String],
  equipped: {
    weapon: { type: String, default: 'fists' },
    armor:  { type: String, default: 'none'  },
  },
  goldUnlocked: { type: mongoose.Schema.Types.Mixed, default: {} },

  cooldowns: {
    attack:  Date,
    mission: Date,
    crime:   Date,
    rest:    Date,
  },
  contractCooldowns:   { type: mongoose.Schema.Types.Mixed, default: {} },
  warContribCooldowns: { type: mongoose.Schema.Types.Mixed, default: {} },

  // [v6] Illegal goods / resources (tradable)
  resources: { type: mongoose.Schema.Types.Mixed, default: { drugs:0, intel:0, parts:0 } },

  history: {
    totalWins:           { type: Number, default: 0 },
    totalLosses:         { type: Number, default: 0 },
    totalAttacks:        { type: Number, default: 0 },
    totalCashEarned:     { type: Number, default: 0 },
    missionsCompleted:   { type: Number, default: 0 },
    crimesCommitted:     { type: Number, default: 0 },
    gearPurchased:       { type: Number, default: 0 },
    criticalHits:        { type: Number, default: 0 },
    dodgesLanded:        { type: Number, default: 0 },
    territoriesCaptured: { type: Number, default: 0 },
    pvpStreak:           { type: Number, default: 0 },
    pvpBestStreak:       { type: Number, default: 0 },
  },

  season: {
    rep:  { type: Number, default: 0 },
    wins: { type: Number, default: 0 },
  },

  daily: {
    date:         { type: String,  default: '' },
    attacksDone:  { type: Number,  default: 0  },
    missionsDone: { type: Number,  default: 0  },
    cashEarned:   { type: Number,  default: 0  },
    crimesDone:   { type: Number,  default: 0  },
    claimed:      { type: Boolean, default: false },
    streak:       { type: Number,  default: 0  },
  },

  analytics: {
    lastLogin:    { type: Date, default: Date.now },
    lastSync:     { type: Date, default: Date.now },
    sessionCount: { type: Number, default: 0 },
  },

  avatarIcon: { type: String,  default: '👤' },
  online:     { type: Boolean, default: false },
  lastSeen:   Date,
  title:      { type: String,  default: 'Rookie' },

  payments: [{
    paymentId: String, orderId: String, packageId: String,
    gold: Number, paidAt: Date,
  }],

}, { timestamps: true })

// [C] username uniqueness is already indexed via unique:true above
// Only index fields not covered by unique:true
PlayerSchema.index({ reputation: -1 })
PlayerSchema.index({ cash: -1 })
PlayerSchema.index({ 'history.totalWins': -1 })
PlayerSchema.index({ online: 1 })
PlayerSchema.index({ level: -1 })

// ── MIGRATION HELPERS ─────────────────────────────────────────────

// [A] Migrate old heat Number → object, return object
function _normaliseHeat(doc) {
  if (typeof doc.heat === 'number' || doc.heat == null) {
    const val = typeof doc.heat === 'number' ? doc.heat : 0
    doc.heat = { value: val, lastDecayAt: new Date() }
    doc.markModified('heat')
  }
  return doc.heat
}

// [B] Migrate old energy Number → object, return object
function _normaliseEnergy(doc) {
  if (typeof doc.energy === 'number' || doc.energy == null) {
    const cur = typeof doc.energy === 'number' ? doc.energy : ENERGY.default
    doc.energy = { current: cur, max: ENERGY.default, regenRate: ENERGY.regenRate, lastRegen: new Date() }
    doc.markModified('energy')
  }
  return doc.energy
}

// [N] Migrate old nerve Number → object, return object
function _normaliseNerve(doc) {
  if (typeof doc.nerve === 'number' || doc.nerve == null) {
    const cur = typeof doc.nerve === 'number' ? doc.nerve : 15
    doc.nerve = { current: cur, max: 40, lastRegen: new Date() }
    doc.markModified('nerve')
  }
  return doc.nerve
}

// [B] Compute real energy from elapsed time
PlayerSchema.methods.computeEnergy = function () {
  const e   = _normaliseEnergy(this)
  const now = Date.now()
  const last = e.lastRegen ? new Date(e.lastRegen).getTime() : now
  const regen = Math.floor(Math.max(0, (now - last) / 60000) * (e.regenRate || ENERGY.regenRate))
  e.current   = Math.min(e.max || ENERGY.default, (e.current || 0) + regen)
  e.lastRegen = new Date(now)
  this.markModified('energy')
  return e.current
}

// [N] Compute real nerve from elapsed time
PlayerSchema.methods.computeNerve = function () {
  const n   = _normaliseNerve(this)
  const now = Date.now()
  const last = n.lastRegen ? new Date(n.lastRegen).getTime() : now
  const elapsedMin = Math.max(0, Math.floor((now - last) / 60000))
  
  // 1 per min base + perks/path
  var regenRate = 1
  if ((this.perks || []).includes('nerve_regen')) regenRate = 2
  if (this.specializationPath === 'GHOST')        regenRate += 1
  if (this.specializationPath === 'ENFORCER')     regenRate += 0.5

  var regen = Math.floor(elapsedMin * regenRate)
  if (regen > 0) {
    n.current   = Math.min(n.max || 40, (n.current || 0) + regen)
    n.lastRegen = new Date(now)
    this.markModified('nerve')
  }
  return n.current
}

// [A] Natural heat decay: -1 per 15s elapsed
PlayerSchema.methods.decayHeat = function () {
  const h    = _normaliseHeat(this)
  const now  = Date.now()
  const last = h.lastDecayAt ? new Date(h.lastDecayAt).getTime() : now
  const ticks = Math.floor(Math.max(0, (now - last) / 15000))
  if (ticks > 0) {
    h.value       = Math.max(0, (h.value || 0) - ticks)
    h.lastDecayAt = new Date(now)
    this.markModified('heat')
  }
  return h.value || 0
}

// [D] Public — safe for any viewer
PlayerSchema.methods.toPublicJSON = function () {
  return {
    id:         this._id,
    username:   this.username,
    level:      this.level,
    reputation: this.reputation,
    gang:       this.gang,
    gangId:     this.gangId,
    gangRole:   this.gangRole,
    stats:      this.stats,
    equipped:   this.equipped,
    avatarIcon: this.avatarIcon,
    online:     this.online,
    title:      this.title,
    history: {
      totalWins:    (this.history && this.history.totalWins)    || 0,
      totalLosses:  (this.history && this.history.totalLosses)  || 0,
      totalAttacks: (this.history && this.history.totalAttacks) || 0,
    },
    _ts: Date.now(),
  }
}

// [D] Private — owner only, safe regardless of migration state
PlayerSchema.methods.toPrivateJSON = function () {
  const heatVal = typeof this.heat === 'number'
    ? this.heat
    : (this.heat && this.heat.value != null ? this.heat.value : 0)

  const energyObj = (typeof this.energy === 'number' || this.energy == null)
    ? { current: this.energy || ENERGY.default, max: ENERGY.default, regenRate: ENERGY.regenRate }
    : this.energy

  return {
    id:           this._id,
    username:     this.username,
    cash:         this.cash,
    xp:           this.xp,
    level:        this.level,
    reputation:   this.reputation,
    gold:         this.gold,
    heat:         heatVal,
    gang:         this.gang,
    gangId:       this.gangId,
    gangRole:     this.gangRole,
    resources:    {
      drugs: (this.resources && this.resources.drugs) || 0,
      intel: (this.resources && this.resources.intel) || 0,
      parts: (this.resources && this.resources.parts) || 0
    },
    stats:        this.stats,
    inventory:    this.inventory,
    weapons:      this.weapons,
    equipped:     this.equipped,
    goldUnlocked: this.goldUnlocked,
    history: {
      totalWins:           (this.history && this.history.totalWins)           || 0,
      totalLosses:         (this.history && this.history.totalLosses)         || 0,
      totalAttacks:        (this.history && this.history.totalAttacks)        || 0,
      totalCashEarned:     (this.history && this.history.totalCashEarned)     || 0,
      missionsCompleted:   (this.history && this.history.missionsCompleted)   || 0,
      crimesCommitted:     (this.history && this.history.crimesCommitted)     || 0,
      gearPurchased:       (this.history && this.history.gearPurchased)       || 0,
      criticalHits:        (this.history && this.history.criticalHits)        || 0,
      dodgesLanded:        (this.history && this.history.dodgesLanded)        || 0,
      territoriesCaptured: (this.history && this.history.territoriesCaptured) || 0,
      pvpStreak:           (this.history && this.history.pvpStreak)           || 0,
      pvpBestStreak:       (this.history && this.history.pvpBestStreak)       || 0,
    },
    season: {
      rep:  (this.season && this.season.rep)  || 0,
      wins: (this.season && this.season.wins) || 0,
    },
    daily: {
      date:         (this.daily && this.daily.date)         || '',
      attacksDone:  (this.daily && this.daily.attacksDone)  || 0,
      missionsDone: (this.daily && this.daily.missionsDone) || 0,
      cashEarned:   (this.daily && this.daily.cashEarned)   || 0,
      crimesDone:   (this.daily && this.daily.crimesDone)   || 0,
      claimed:      (this.daily && this.daily.claimed)      || false,
      streak:       (this.daily && this.daily.streak)       || 0,
    },
    analytics: {
      lastLogin:    this.analytics && this.analytics.lastLogin,
      sessionCount: (this.analytics && this.analytics.sessionCount) || 0,
    },
    avatarIcon:   this.avatarIcon,
    online:       this.online,
    title:        this.title,
    infamy:       this.infamy || 0,
    rivalries:    this.rivalries || [],
    flags:        this.flags     || [],
    hospitalDebt: this.hospitalDebt || 0,
    pendingTerritoryIncome: this.pendingTerritoryIncome || { amount:0 },
    loadout:      this.loadout || { primary:'NONE', secondary:'NONE', melee:'NONE', armor:'NONE' },
    weapons:      this.weapons || [],
    cooldowns:    this.cooldowns,
    nerve: {
      current: this.nerve?.current != null ? this.nerve.current : 15,
      max:     this.nerve?.max     != null ? this.nerve.max     : 40,
    },
    energy: {
      current:   energyObj.current   != null ? energyObj.current   : ENERGY.default,
      max:       energyObj.max        != null ? energyObj.max        : ENERGY.default,
      regenRate: energyObj.regenRate  != null ? energyObj.regenRate  : ENERGY.regenRate,
    },
    _ts:          Date.now(),
  }
}

// ── GANG ─────────────────────────────────────────────────────────
const GangSchema = new mongoose.Schema({
  name:       { type: String, required: true, unique: true, uppercase: true },
  tag:        { type: String, default: '??', maxlength: 5 },
  color:      { type: String, default: '#ffd700' },
  reputation: { type: Number, default: 0 },
  
  // V6 Shared Vault
  vault: {
    cash:  { type: Number, default: 0 },
    drugs: { type: Number, default: 0 },
    intel: { type: Number, default: 0 },
    parts: { type: Number, default: 0 }
  },

  members: [{
    playerId: { type: mongoose.Schema.Types.ObjectId, required: true },
    username: { type: String, required: true },
    role:     { type: String, enum: ['BOSS', 'UNDERBOSS', 'ENFORCER', 'TREASURER', 'SOLDIER'], default: 'SOLDIER' },
    joinedAt: { type: Date, default: Date.now },
  }],

  applicants: [{
    playerId: { type: mongoose.Schema.Types.ObjectId, required: true },
    username: { type: String, required: true },
    ts:       { type: Date, default: Date.now }
  }],

  territories: [String], // Territory IDs

  war: {
    active:     { type: Boolean, default: false },
    enemyId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Gang' },
    targetId:   String, // Territory ID
    startedAt:  Date,
    endsAt:     Date,
  },

  history: [{
    action: String, // 'DEPOSIT', 'WITHDRAW', 'WAR_START', etc.
    user:   String,
    val:    Number,
    res:    String, // 'CASH', 'DRUGS', etc.
    ts:     { type: Date, default: Date.now }
  }]
}, { timestamps: true })

// [C] name is already indexed via unique:true — removed duplicate GangSchema.index({ name:1 })
GangSchema.index({ reputation: -1 })

// ── TERRITORY ────────────────────────────────────────────────────
const TerritorySchema = new mongoose.Schema({
  id:            { type: String, required: true, unique: true },
  name:          { type: String, required: true, unique: true, uppercase: true },
  ownerId:       { type: mongoose.Schema.Types.ObjectId, ref: 'Gang', default: null },
  
  incomeType:    { type: String, default: 'CASH' }, // CASH, DRUGS, PARTS, INTEL
  incomeVal:     { type: Number, default: 500 },
  bonus:         { type: String, default: null },

  underAttack:   { type: Boolean, default: false },
  attackerId:    { type: mongoose.Schema.Types.ObjectId, ref: 'Gang', default: null },
  warEndsAt:     Date,
  warScores:     { type: Map, of: Number }, // gangId -> score (contribution)
  
  lastTick:      { type: Date, default: Date.now },
}, { timestamps: true })

// [C] name already indexed via unique:true — no duplicate added
TerritorySchema.index({ owner: 1 })
TerritorySchema.index({ underAttack: 1, warEndsAt: 1 })

// ── COMBAT LOG ────────────────────────────────────────────────────
const CombatLogSchema = new mongoose.Schema({
  attacker:      { type: String, index: true },
  defender:      { type: String, index: true },
  attackerGang:  String,
  defenderGang:  String,
  outcome:       { type: String, enum: ['WIN','LOSS'] },
  repChange:     Number,
  cashChange:    Number,
  xpGained:      Number,
  heatGained:    Number,
  damage:        Number,
  isCrit:        Boolean,
  isDodged:      Boolean,
  successChance: Number,
  weaponUsed:    String,
  timestamp:     { type: Date, default: Date.now },
})
CombatLogSchema.index({ timestamp: 1 }, { expireAfterSeconds: 2592000 })

// ── FEED EVENT ────────────────────────────────────────────────────
const FeedEventSchema = new mongoose.Schema({
  type:      { type: String, default: 'general' },
  icon:      String,
  text:      String,
  username:  String,
  gang:      String,
  timestamp: { type: Date, default: Date.now, expires: 86400 },
})

// ── CHAT MESSAGE ─────────────────────────────────────────────────
const ChatMessageSchema = new mongoose.Schema({
  channel:  { type: String, enum: ['global','gang'], default: 'global' },
  gangName: String,
  from:     String,
  text:     String,
  timestamp:{ type: Date, default: Date.now, expires: 604800 },
})
ChatMessageSchema.index({ channel: 1, timestamp: -1 })

// ── NOTIFICATION ─────────────────────────────────────────────────
const NotificationSchema = new mongoose.Schema({
  username:  { type: String, index: true },
  type:      String,
  title:     String,
  body:      String,
  read:      { type: Boolean, default: false },
  timestamp: { type: Date, default: Date.now, expires: 604800 },
})

// ── MARKETPLACE LISTING ──────────────────────────────────────────
const MarketplaceListingSchema = new mongoose.Schema({
  seller:    { type: String, index: true },
  item:      String,
  name:      String,
  rarity:    String,
  stat:      String,
  price:     { type: Number, min: 100 },
  qty:       { type: Number, default: 1, min: 1 },
  active:    { type: Boolean, default: true, index: true },
  createdAt: { type: Date, default: Date.now, expires: 604800 },
})

// ── MARKET PRICES (TRACKING FLUCTUATIONS) ───────────────
const MarketPriceSchema = new mongoose.Schema({
  item:      { type: String, unique: true },
  lastPrice: { type: Number, default: 0 },
  avgPrice:  { type: Number, default: 0 },
  volume:    { type: Number, default: 0 },
})

// ── TERRITORY INCOME LOG ─────────────────────────────────────────
const TerritoryIncomeLogSchema = new mongoose.Schema({
  gangName:    { type: String, index: true },
  income:      Number,
  territories: Number,
  paidAt:      { type: Date, default: Date.now, expires: 86400 },
})

module.exports = {
  Player:             mongoose.model('Player',             PlayerSchema),
  Gang:               mongoose.model('Gang',               GangSchema),
  Territory:          mongoose.model('Territory',          TerritorySchema),
  CombatLog:          mongoose.model('CombatLog',          CombatLogSchema),
  FeedEvent:          mongoose.model('FeedEvent',          FeedEventSchema),
  ChatMessage:        mongoose.model('ChatMessage',        ChatMessageSchema),
  Notification:       mongoose.model('Notification',       NotificationSchema),
  MarketplaceListing: mongoose.model('MarketplaceListing', MarketplaceListingSchema),
  MarketPrice:        mongoose.model('MarketPrice',        MarketPriceSchema),
  TerritoryIncomeLog: mongoose.model('TerritoryIncomeLog', TerritoryIncomeLogSchema),
}
