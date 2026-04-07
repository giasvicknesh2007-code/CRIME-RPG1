'use strict'
// ─────────────────────────────────────────────────────────────────
//  database/models.js  v5
//
//  Key changes from v4:
//  [1] heat stored as { value, lastDecayAt } — enables server-side
//      natural decay without a separate cron job
//  [2] energy stored as { current, max, regenRate, lastRegen } —
//      server computes real value on every API call via computeEnergy()
//  [3] toPublicJSON()  = safe for any viewer (no cash, no cooldowns)
//      toPrivateJSON() = owner only (full state including cash + cooldowns)
//  [4] Added DB indexes on hot query fields
//  [5] atWarWith + warScore on Gang schema for war resolution
//  [6] TerritoryIncomeLog model for audit trail
// ─────────────────────────────────────────────────────────────────
const mongoose = require('mongoose')
const { ENERGY } = require('./constants/game')

// ── PLAYER ────────────────────────────────────────────────────────
const PlayerSchema = new mongoose.Schema({
  username:     { type: String, required: true, unique: true, uppercase: true },
  passwordHash: { type: String, required: true, select: false },

  // Economy — server-owned, never client-written
  cash:         { type: Number, default: 50000, min: 0 },
  xp:           { type: Number, default: 0,     min: 0 },
  level:        { type: Number, default: 1,     min: 1 },
  reputation:   { type: Number, default: 0,     min: 0 },
  gold:         { type: Number, default: 0,     min: 0 },

  // [1] Heat — { value, lastDecayAt }
  // Natural decay computed in decayHeat() method
  heat: {
    value:       { type: Number, default: 0, min: 0, max: 100 },
    lastDecayAt: { type: Date,   default: Date.now },
  },

  // [2] Energy — server-computed via computeEnergy()
  energy: {
    current:   { type: Number, default: ENERGY.default },
    max:       { type: Number, default: ENERGY.default },
    regenRate: { type: Number, default: ENERGY.regenRate }, // per minute
    lastRegen: { type: Date,   default: Date.now },
  },

  gang: { type: String, default: 'NONE' },

  stats: {
    strength:    { type: Number, default: 50 },
    defense:     { type: Number, default: 50 },
    speed:       { type: Number, default: 50 },
    dexterity:   { type: Number, default: 50 },
    critChance:  { type: Number, default: 5  },
    dodgeChance: { type: Number, default: 5  },
  },

  inventory: [{
    itemId:     String,
    qty:        { type: Number, default: 1,   min: 0   },
    durability: { type: Number, default: 100, min: 0, max: 100 },
  }],
  weapons:  [String],
  equipped: {
    weapon: { type: String, default: 'fists' },
    armor:  { type: String, default: 'none'  },
  },
  goldUnlocked: { type: mongoose.Schema.Types.Mixed, default: {} },

  // All server-set — never client-set
  cooldowns: {
    attack:  Date,
    mission: Date,
    crime:   Date,
  },
  contractCooldowns:   { type: mongoose.Schema.Types.Mixed, default: {} },
  warContribCooldowns: { type: mongoose.Schema.Types.Mixed, default: {} },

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

  dailyObjectives: {
    date:     { type: String, default: '' },
    list:     { type: mongoose.Schema.Types.Mixed, default: [] },
    progress: { type: mongoose.Schema.Types.Mixed, default: {} },
    claimed:  { type: mongoose.Schema.Types.Mixed, default: {} },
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

  _v: { type: Number, default: 0 },

}, { timestamps: true })

// [4] Indexes
PlayerSchema.index({ reputation: -1 })
PlayerSchema.index({ cash: -1 })
PlayerSchema.index({ 'history.totalWins': -1 })
PlayerSchema.index({ gang: 1 })
PlayerSchema.index({ online: 1 })
PlayerSchema.index({ level: -1 })

// [2] Compute real energy from elapsed time
PlayerSchema.methods.computeEnergy = function () {
  const now      = Date.now()
  const lastRegen = this.energy.lastRegen ? new Date(this.energy.lastRegen).getTime() : now
  const elapsedMin = Math.max(0, (now - lastRegen) / 60000)
  const regen    = Math.floor(elapsedMin * (this.energy.regenRate || ENERGY.regenRate))
  this.energy.current   = Math.min(this.energy.max, (this.energy.current || 0) + regen)
  this.energy.lastRegen = new Date(now)
  return this.energy.current
}

// [V-1] Auto-increment version on every save
PlayerSchema.pre('save', function (next) {
  this._v = (this._v || 0) + 1
  next()
})

// [1] Natural heat decay: -1 per 15s elapsed = -4/min
PlayerSchema.methods.decayHeat = function () {
  const now  = Date.now()
  const last = this.heat.lastDecayAt ? new Date(this.heat.lastDecayAt).getTime() : now
  const ticks = Math.floor(Math.max(0, (now - last) / 15000))
  if (ticks > 0) {
    this.heat.value      = Math.max(0, (this.heat.value || 0) - ticks)
    this.heat.lastDecayAt = new Date(now)
  }
  return this.heat.value
}

// [3] Public — safe for any viewer
PlayerSchema.methods.toPublicJSON = function () {
  return {
    id:         this._id,
    username:   this.username,
    level:      this.level,
    reputation: this.reputation,
    gang:       this.gang,
    stats:      this.stats,
    equipped:   this.equipped,
    avatarIcon: this.avatarIcon,
    online:     this.online,
    title:      this.title,
    history: {
      totalWins:    this.history.totalWins,
      totalLosses:  this.history.totalLosses,
      totalAttacks: this.history.totalAttacks,
    },
  }
}

// [3] Private — owner only
PlayerSchema.methods.toPrivateJSON = function () {
  return {
    id:           this._id,
    username:     this.username,
    cash:         this.cash,
    xp:           this.xp,
    level:        this.level,
    reputation:   this.reputation,
    gold:         this.gold,
    heat:         this.heat.value,
    gang:         this.gang,
    stats:        this.stats,
    inventory:    this.inventory,
    weapons:      this.weapons,
    equipped:     this.equipped,
    goldUnlocked: this.goldUnlocked,
    history:      this.history,
    season:       this.season,
    daily:        this.daily,
    dailyObjectives: this.dailyObjectives,
    analytics:    { lastLogin: this.analytics.lastLogin, sessionCount: this.analytics.sessionCount },
    avatarIcon:   this.avatarIcon,
    online:       this.online,
    title:        this.title,
    cooldowns:    this.cooldowns,
    _v:           this._v || 0,
    energy: {
      current:   this.energy.current,
      max:       this.energy.max,
      regenRate: this.energy.regenRate,
    },
  }
}

// Increment version manually before save
PlayerSchema.methods.incV = function () {
  this._v = (this._v || 0) + 1
  return this._v
}

// ── GANG ─────────────────────────────────────────────────────────
const GangSchema = new mongoose.Schema({
  name:       { type: String, required: true, unique: true, uppercase: true },
  tag:        { type: String, default: '??', maxlength: 5 },
  color:      { type: String, default: '#ffd700' },
  reputation: { type: Number, default: 0 },
  vault:      { type: Number, default: 0 },

  members: [{
    playerId: { type: mongoose.Schema.Types.ObjectId, required: true },
    username: { type: String, required: true },
    role:     { type: String, enum: ['BOSS','CAPTAIN','RECRUIT'], default: 'RECRUIT' },
    joinedAt: { type: Date, default: Date.now },
  }],

  territories: [String],
  // [5] atWarWith for multi-gang war tracking
  atWarWith: [String],

  hq: {
    level:    { type: Number, default: 1 },
    upgrades: { type: mongoose.Schema.Types.Mixed, default: {} },
  },

  war: {
    active:    { type: Boolean, default: false },
    enemy:     String,
    startedAt: Date,
    endsAt:    Date,
  },
}, { timestamps: true })

GangSchema.index({ reputation: -1 })
GangSchema.index({ name: 1 })

// ── TERRITORY ────────────────────────────────────────────────────
const TerritorySchema = new mongoose.Schema({
  name:          { type: String, required: true, unique: true, uppercase: true },
  owner:         { type: String, default: 'NONE' },
  income:        { type: Number, default: 500 },
  control:       { type: Number, default: 0, min: 0, max: 100 },
  location:      { x: Number, y: Number },
  underAttack:   { type: Boolean, default: false },
  attackingGang: { type: String,  default: '' },
  warStarted:    Date,
  warEndsAt:     Date,
  // [5] War scores for resolution
  warScore: {
    attacker: { type: Number, default: 0 },
    defender: { type: Number, default: 0 },
  },
  lastContested: Date,
}, { timestamps: true })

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
CombatLogSchema.index({ timestamp: 1 }, { expireAfterSeconds: 2592000 }) // 30 day TTL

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
  seller:   { type: String, index: true },
  item:     String,
  name:     String,
  rarity:   String,
  stat:     String,
  price:    { type: Number, min: 100 },
  qty:      { type: Number, default: 1, min: 1 },
  active:   { type: Boolean, default: true, index: true },
  createdAt:{ type: Date, default: Date.now, expires: 604800 },
})

// [6] Territory income audit log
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
  TerritoryIncomeLog: mongoose.model('TerritoryIncomeLog', TerritoryIncomeLogSchema),
}
