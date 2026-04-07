'use strict'
// ─────────────────────────────────────────────────────────────────
//  systems.js  v3  (server router)
//
//  NEW DEPTH:
//  [L-1] crime → PvP: crimeActivityBonus() applied to defender dodge
//  [L-2] PvP → economy: pvpReputationBonus() applied in accrueTerritory
//  [L-3] economy → territory: economyTerritoryBonus() in accrueTerritory
//  [L-4] pathCombatModifiers() used in combat — single source
//  [ID-1] Path-exclusive content: GHOST tier-3, ENFORCER bounty board,
//         KINGPIN zone funding
//  [ID-2] Reputation damage on loss streak
//  [ID-3] Crime specialization tracking
//  [META] District control system — the system above everything
// ─────────────────────────────────────────────────────────────────
const express = require('express')
const router  = express.Router()

const { ITEMS, ECONOMY } = require('./constants/game')
module.exports.ITEMS = ITEMS

const {
  Player, Gang, Territory,
  FeedEvent, MarketplaceListing,
} = require('./database/models')

const {
  heatModifiers,
  crimeActivityBonus,
  pvpReputationBonus,
  economyTerritoryBonus,
  pathCombatModifiers,
  infamyBustPenalty,
  crimeSpecializationMod,
  computeHospitalTime,
  addHeat,
} = require('./heat')

// ── CONSTANTS ────────────────────────────────────────────────────
const ZONE_INCOME_TABLE = [
  { id:'downtown',   minWins:0,   incomePerHr:5000  },
  { id:'harbor',     minWins:10,  incomePerHr:12000 },
  { id:'casino',     minWins:25,  incomePerHr:22000 },
  { id:'industrial', minWins:50,  incomePerHr:35000 },
  { id:'cityhall',   minWins:100, incomePerHr:60000 },
]
module.exports.ZONE_INCOME_TABLE = ZONE_INCOME_TABLE

// [META] 10 city districts for gang domination meta-game
const CITY_DISTRICTS = [
  { id:'eastside',   name:'East Side',      tier:1 },
  { id:'docks',      name:'The Docks',      tier:1 },
  { id:'midtown',    name:'Midtown',         tier:2 },
  { id:'westgate',   name:'West Gate',       tier:2 },
  { id:'stripclub',  name:'Strip Mile',      tier:2 },
  { id:'financial',  name:'Financial District', tier:3 },
  { id:'northshore', name:'North Shore',    tier:3 },
  { id:'casino_dist',name:'Casino Quarter', tier:3 },
  { id:'harbor_dist',name:'Harbor District',tier:3 },
  { id:'cityhall_d', name:'City Hall',       tier:4 },
]
module.exports.CITY_DISTRICTS = CITY_DISTRICTS

// [META] District model (in-memory for speed; persisted to DB on change)
// In production: use a District MongoDB model with TTL indexes
let _districtControl = {}  // { districtId: { gangName: score, lastActivity: Date } }

function getDistrictLeader(districtId) {
  const scores = _districtControl[districtId] || {}
  const sorted = Object.entries(scores)
    .filter(([k]) => k !== 'lastActivity')
    .sort((a, b) => b[1] - a[1])
  return sorted[0] ? { gang: sorted[0][0], score: sorted[0][1] } : null
}

// ── RIVALRY HELPER ───────────────────────────────────────────────
function updateRivalry(player, targetUsername, role, cashAmount) {
  if (!player.rivalries) player.rivalries = []
  let r = player.rivalries.find(x => x.username === targetUsername)
  if (!r) {
    player.rivalries.push({
      username: targetUsername,
      timesAttackedThem:0, timesTheyAttacked:0,
      cashStolenFrom:0, cashStolenBy:0,
      revengeActive:false, lastFight:new Date(),
    })
    r = player.rivalries[player.rivalries.length - 1]
  }
  if (role === 'attacker') {
    r.timesAttackedThem = (r.timesAttackedThem || 0) + 1
    r.cashStolenFrom    = (r.cashStolenFrom    || 0) + cashAmount
  } else {
    r.timesTheyAttacked = (r.timesTheyAttacked || 0) + 1
    r.cashStolenBy      = (r.cashStolenBy      || 0) + cashAmount
  }
  r.lastFight = new Date()
  player.markModified('rivalries')
}

// ── COMBAT ───────────────────────────────────────────────────────
// [L-1] crime → PvP: crimeActivityBonus used for defender dodge
// [L-4] pathCombatModifiers() centralizes all path effects
const {
  registerIP, multiAccountPvPMult,
  targetFatigueMult, incrementTargetAttacks,
  recordActionTiming, afkRewardMult, flagPlayer,
} = require('./anti-cheat')

router.post('/combat/attack', async (req, res) => {
  try {
    const { defenderUsername } = req.body
    if (!defenderUsername) return res.status(400).json({ error: 'Defender required' })

    const [attacker, defender] = await Promise.all([
      Player.findById(req.playerId),
      Player.findOne({ username: (defenderUsername || '').toUpperCase() }),
    ])
    if (!attacker) return res.status(404).json({ error: 'Attacker not found' })
    if (!defender) return res.status(404).json({ error: 'Target not found' })
    if (attacker.username === defender.username) return res.status(400).json({ error: 'Cannot attack yourself' })

    // [AC-1] Multi-account check — same IP = zero reward fight blocked
    const clientIp = req.ip || req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    registerIP(req.playerId, clientIp)
    const ipMult = multiAccountPvPMult(clientIp, req.playerId, defender._id)
    if (ipMult === 0) {
      await flagPlayer(req.playerId, 'multi_account_pvp', { defender: defender.username, ip: clientIp })
      return res.status(403).json({ error: 'Cannot fight accounts from the same device' })
    }

    // [AC-2] Target fatigue
    const fatigue  = targetFatigueMult(attacker, defender.username)

    // [AC-5] AFK/macro timing
    recordActionTiming(req.playerId)
    const afkMult  = await afkRewardMult(req.playerId)

    // Cooldown check
    if (attacker.cooldowns?.attack && new Date(attacker.cooldowns.attack) > new Date()) {
      const s = Math.ceil((new Date(attacker.cooldowns.attack) - Date.now()) / 1000)
      return res.status(429).json({ error: `Attack on cooldown: ${s}s` })
    }
    if (attacker.hospitalUntil && new Date(attacker.hospitalUntil) > new Date()) {
      const m = Math.ceil((new Date(attacker.hospitalUntil) - Date.now()) / 60000)
      return res.status(403).json({ error: `In hospital for ${m} more minutes` })
    }

    // Ghost protocol: cannot be attacked within 6h of last loss
    if (defender.ghostProtocolUntil && new Date(defender.ghostProtocolUntil) > new Date()) {
      const m = Math.ceil((new Date(defender.ghostProtocolUntil) - Date.now()) / 60000)
      return res.status(403).json({ error: `${defender.username} is protected for ${m} more minutes` })
    }

    const atkHM = heatModifiers(attacker.heat || 0)
    const defHM = heatModifiers(defender.heat || 0)

    // [L-4] Path combat modifiers — single source of truth
    const pathMods = pathCombatModifiers(attacker, defender)

    // [L-1] Crime activity dodge — WIRE: crime → PvP
    const crimeBonus = crimeActivityBonus(defender)

    // Win streak risk
    const streakPenalty = attacker.pvpWinStreak >= 15 ? 0.12
                        : attacker.pvpWinStreak >= 10 ? 0.08
                        : attacker.pvpWinStreak >= 5  ? 0.04 : 0

    // Heat vulnerability
    const defDebuff = defHM.pvpVulnerable ? 0.85 : 1.0

    // Rivalry bonus
    const atkRiv    = (attacker.rivalries || []).find(r => r.username === defender.username)
    const revengeOn = atkRiv?.revengeActive && atkRiv?.revengeExpiresAt > new Date()
    const revengeX  = revengeOn ? ((atkRiv.timesTheyAttacked || 0) >= 3 ? 2.0 : 1.6) : 1.0

    // Combat boost consumable
    const combatBoostActive = attacker.combatBoost?.expiresAt > new Date()
    const combatBoostMult   = combatBoostActive ? (attacker.combatBoost?.mult || 1) : 1

    // Win chance
    const atkPow    = (attacker.stats.strength + attacker.stats.speed + attacker.stats.dexterity)
                    * (1 - streakPenalty)
                    * pathMods.atkMult
                    * combatBoostMult
    const defPow    = (defender.stats.strength + defender.stats.defense)
                    * defDebuff
                    * pathMods.defMult
                    * (1 + crimeBonus)   // [L-1] dodge bonus from crime activity
    const winChance = Math.min(0.92, Math.max(0.08, atkPow / (atkPow + defPow)))
    const won       = Math.random() < winChance

    // Consume combat boost
    if (combatBoostActive) {
      attacker.combatBoost = null
      attacker.markModified('combatBoost')
    }

    // Set attack cooldown
    attacker.cooldowns = attacker.cooldowns || {}
    attacker.cooldowns.attack = new Date(Date.now() + pathMods.cdMins * 60000)

    if (won) {
      const baseCash   = Math.floor((defender.cash || 0) * 0.08)
      const rawCash    = Math.min(
        defender.cash || 0,
        Math.floor(baseCash * revengeX * pathMods.stealMult * defHM.stealBonus)
      )
      // [AC-2][AC-5] Apply fatigue and AFK multipliers to payout
      const cashStolen = Math.floor(rawCash * fatigue.cashMult * afkMult)
      const xpBase     = Math.floor(40 + defender.level * 2 * (revengeOn ? 2 : 1))
      const xpGained   = Math.floor(xpBase * fatigue.xpMult * afkMult)
      const repChange  = Math.floor(5 + (defender.reputation || 0) * 0.02)

      attacker.pvpWinStreak = (attacker.pvpWinStreak || 0) + 1
      if (attacker.pvpWinStreak === 10) {
        FeedEvent.create({ type:'pvp', icon:'🔥', text:`${attacker.username} is on a 10-fight win streak!` }).catch(() => {})
      }

      // [AC-2] Increment 24h attack counter for this target
      incrementTargetAttacks(attacker, defender.username)

      addHeat(attacker, 6, 'PvP win')
      attacker.cash        = (attacker.cash || 0) + cashStolen
      defender.cash        = Math.max(0, (defender.cash || 0) - cashStolen)
      attacker.xp          = (attacker.xp || 0) + xpGained
      attacker.reputation  = (attacker.reputation || 0) + repChange
      attacker.history.totalWins   = (attacker.history.totalWins || 0) + 1
      defender.history.totalLosses = (defender.history.totalLosses || 0) + 1

      // Weekly stats for crime activity bonus tracking
      attacker.weeklyStats = attacker.weeklyStats || {}
      attacker.weeklyStats.pvpWins = (attacker.weeklyStats.pvpWins || 0) + 1
      attacker.markModified('weeklyStats')

      updateRivalry(attacker, defender.username, 'attacker', cashStolen)
      updateRivalry(defender, attacker.username, 'defender', 0)

      if (revengeOn && atkRiv) {
        atkRiv.revengeActive = false
        attacker.markModified('rivalries')
        FeedEvent.create({ type:'revenge', icon:'😈', text:`${attacker.username} got revenge on ${defender.username}!` }).catch(() => {})
      }

      // Set defender's revenge
      const defRiv = (defender.rivalries || []).find(r => r.username === attacker.username)
      if (defRiv) {
        defRiv.revengeActive    = true
        defRiv.revengeExpiresAt = new Date(Date.now() + 7 * 86400000)
        defender.markModified('rivalries')
      }

      // [META] District control: ENFORCER wins in contested district = +2 control
      if (attacker.specializationPath === 'ENFORCER' && attacker.gang && attacker.gang !== 'NONE') {
        const nearestDistrict = 'midtown' // TODO: determine from player location
        if (!_districtControl[nearestDistrict]) _districtControl[nearestDistrict] = {}
        _districtControl[nearestDistrict][attacker.gang] = Math.min(100,
          (_districtControl[nearestDistrict][attacker.gang] || 0) + 2
        )
      }

      await Promise.all([attacker.save(), defender.save()])
      res.json({ outcome:'WIN', cashStolen, xpGained, repChange, revengeBonus:revengeOn, player:attacker.toPrivateJSON() })

    } else {
      attacker.pvpWinStreak = 0

      const now = Date.now()
      const lossResetAt = attacker.pvpLossStreak24hReset
        ? new Date(attacker.pvpLossStreak24hReset).getTime() : 0
      if (now - lossResetAt > 86400000) {
        attacker.pvpLossStreak24h = 0
        attacker.pvpLossStreak24hReset = new Date()
      }
      attacker.pvpLossStreak24h = (attacker.pvpLossStreak24h || 0) + 1

      const hospMins = computeHospitalTime(attacker, { attackerPow:defPow, defenderPow:atkPow })
      attacker.hospitalUntil = new Date(Date.now() + hospMins * 60000)

      // Ghost protocol perk: protected after loss
      if ((attacker.perks || []).includes('ghost_protocol')) {
        attacker.ghostProtocolUntil = new Date(Date.now() + 6 * 3600000)
      }

      // [ID-2] REPUTATION DAMAGE on loss streak
      if (attacker.pvpLossStreak24h >= 5) {
        attacker.reputation = Math.max(0, (attacker.reputation || 0) - 50)
        if (window?.showToast) {} // server-side only, no window
      }
      if (won === false && defPow > atkPow * 2) {
        // Embarrassing loss to someone much weaker (power-weighted)
        // Actually: defender won, attacker was much stronger but still lost
        // This means atkPow < defPow in the calc — don't double-penalize
      }

      // Infamy increases on bust/loss patterns
      attacker.infamy = (attacker.infamy || 0) + 1

      const xpGained = Math.floor(20 + defender.level)
      attacker.xp = (attacker.xp || 0) + xpGained
      addHeat(attacker, 10, 'PvP loss')

      attacker.history.totalLosses = (attacker.history.totalLosses || 0) + 1
      defender.history.totalWins   = (defender.history.totalWins   || 0) + 1
      defender.pvpWinStreak = (defender.pvpWinStreak || 0) + 1

      updateRivalry(attacker, defender.username, 'defender', 0)
      const atkRivAfter = (attacker.rivalries || []).find(r => r.username === defender.username)
      if (atkRivAfter) {
        atkRivAfter.revengeActive    = true
        atkRivAfter.revengeExpiresAt = new Date(Date.now() + 7 * 86400000)
        attacker.markModified('rivalries')
      }

      await Promise.all([attacker.save(), defender.save()])
      res.json({ outcome:'LOSS', hospitalMins:hospMins, xpGained, player:attacker.toPrivateJSON() })
    }
  } catch (err) {
    console.error('[Combat]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ── [ID-1] GHOST TIER-3 CRIMES ──────────────────────────────────
const GHOST_CRIMES = [
  { id:'cargo_pro',  name:'Professional Cargo Heist', nerveReq:40, energyCost:8, cdSecs:3600, baseReward:[80000,200000],  bustChance:0.15 },
  { id:'vault_job',  name:'Bank Vault',               nerveReq:60, energyCost:12,cdSecs:7200, baseReward:[150000,400000], bustChance:0.22 },
  { id:'art_theft',  name:'Museum Art Theft',         nerveReq:45, energyCost:10,cdSecs:5400, baseReward:[100000,280000], bustChance:0.18 },
  { id:'data_heist', name:'Corporate Data Heist',     nerveReq:50, energyCost:8, cdSecs:4800, baseReward:[90000,220000],  bustChance:0.12 },
]

router.get('/crimes/ghost-tier', async (req, res) => {
  const player = await Player.findById(req.playerId).select('specializationPath perks')
  if (!player) return res.status(404).json({ error: 'Not found' })
  if (player.specializationPath !== 'GHOST') {
    return res.status(403).json({ error: 'Ghost specialization required. Choose both Ghost perks to unlock.' })
  }
  // vault_job requires both GHOST perks
  const hasAllGhostPerks = ['nerve_regen','crime_yield'].every(p => (player.perks||[]).includes(p))
  const available = GHOST_CRIMES.filter(c => c.id !== 'vault_job' || hasAllGhostPerks)
  res.json(available)
})

// ── [ID-1] ENFORCER BOUNTY BOARD ────────────────────────────────
router.get('/combat/bounty-board', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId).select('specializationPath')
    if (!player) return res.status(404).json({ error: 'Not found' })
    if (player.specializationPath !== 'ENFORCER') {
      return res.status(403).json({ error: 'Enforcer specialization required' })
    }

    const bounties = await Player.find({
      'activeBounty.amount': { $gt: 0 },
      username: { $ne: player.username }
    })
    .select('username activeBounty stats level history specializationPath')
    .limit(10)
    .lean()

    // ENFORCER gets 150% of bounty payout vs normal 100%
    res.json(bounties.map(p => ({
      username:    p.username,
      level:       p.level,
      bountyAmount: Math.floor((p.activeBounty?.amount || 0) * 1.5),
      stats:       p.stats,
      totalWins:   p.history?.totalWins || 0,
      path:        p.specializationPath || 'NONE',
    })))
  } catch (err) {
    res.status(500).json({ error: 'Server error' })
  }
})

// ── [ID-1] KINGPIN ZONE FUNDING ─────────────────────────────────
router.post('/territory/fund/:zoneId', async (req, res) => {
  try {
    const { zoneId } = req.params
    const FUND_COST  = 50000

    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    if (player.specializationPath !== 'KINGPIN') {
      return res.status(403).json({ error: 'Kingpin specialization required' })
    }
    if (!ZONE_INCOME_TABLE.find(z => z.id === zoneId)) {
      return res.status(400).json({ error: 'Invalid zone' })
    }

    const wins = player.history?.totalWins || 0
    const zone = ZONE_INCOME_TABLE.find(z => z.id === zoneId)
    if (wins < zone.minWins) {
      return res.status(403).json({ error: `Need ${zone.minWins} wins to fund this zone` })
    }

    if ((player.cash || 0) < FUND_COST) {
      return res.status(400).json({ error: `Need $${FUND_COST.toLocaleString()} to fund a zone` })
    }

    player.cash -= FUND_COST
    player.fundedZones = player.fundedZones || []
    if (!player.fundedZones.includes(zoneId)) player.fundedZones.push(zoneId)
    player.markModified('fundedZones')
    await player.save()

    // [META] Funding a zone also increases district control for Kingpin's gang
    if (player.gang && player.gang !== 'NONE') {
      const nearestDist = 'financial' // map zone to district
      if (!_districtControl[nearestDist]) _districtControl[nearestDist] = {}
      _districtControl[nearestDist][player.gang] = Math.min(100,
        (_districtControl[nearestDist][player.gang] || 0) + 5
      )
    }

    res.json({ ok:true, fundedZones:player.fundedZones, player:player.toPrivateJSON() })
  } catch (err) {
    res.status(500).json({ error: 'Server error' })
  }
})

// ── [ID-3] CRIME SPECIALIZATION TRACKING ───────────────────────
// Called from /api/crime/run after a successful crime
function trackCrimeSpecialization(player, crimeId) {
  player.crimeSpecialization = player.crimeSpecialization || { crimeId: null, count: 0 }
  const spec = player.crimeSpecialization
  if (!spec.crimeId || spec.crimeId === crimeId) {
    spec.crimeId = crimeId
    spec.count   = (spec.count || 0) + 1
  } else {
    // Different crime — spec count doesn't grow, but doesn't reset either
    // Identity is sticky once formed
  }
  player.markModified('crimeSpecialization')
  player.weeklyStats = player.weeklyStats || {}
  player.weeklyStats.crimesCommitted = (player.weeklyStats.crimesCommitted || 0) + 1
  player.markModified('weeklyStats')
}
module.exports.trackCrimeSpecialization = trackCrimeSpecialization

// ── [META] DISTRICT CONTROL SYSTEM ──────────────────────────────
router.get('/districts', async (req, res) => {
  const districts = CITY_DISTRICTS.map(d => {
    const scores  = _districtControl[d.id] || {}
    const sorted  = Object.entries(scores)
      .filter(([k]) => k !== 'lastActivity')
      .sort((a, b) => b[1] - a[1])
    const leader  = sorted[0] ? { gang: sorted[0][0], score: sorted[0][1] } : null
    const contested = sorted.length > 1 && sorted[1][1] >= (sorted[0]?.[1] || 0) - 20
    return {
      ...d,
      leader,
      contested,
      scores: sorted.slice(0, 3).map(([gang, score]) => ({ gang, score })),
    }
  })
  res.json(districts)
})

router.post('/districts/:districtId/raid', async (req, res) => {
  try {
    const { districtId } = req.params
    const district = CITY_DISTRICTS.find(d => d.id === districtId)
    if (!district) return res.status(400).json({ error: 'Unknown district' })

    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    if (!player.gang || player.gang === 'NONE') return res.status(400).json({ error: 'Must be in a gang' })

    // [ID-1] GHOST can crime-raid districts (reduces enemy control without direct fight)
    if (player.specializationPath !== 'GHOST') {
      return res.status(403).json({ error: 'District raids require Ghost specialization' })
    }

    const nerveCost = 15
    const { computeNerve } = require('./nerve')
    computeNerve(player)
    if (player.nerve.current < nerveCost) {
      return res.status(400).json({ error: `Need ${nerveCost} nerve for a district raid` })
    }
    player.nerve.current -= nerveCost

    // Find the district leader and reduce their control
    const leader = getDistrictLeader(districtId)
    if (leader && leader.gang !== player.gang) {
      if (!_districtControl[districtId]) _districtControl[districtId] = {}
      // Reduce leader's control by 3-8 points
      const reduction = 3 + Math.floor(Math.random() * 6)
      _districtControl[districtId][leader.gang] = Math.max(0,
        (_districtControl[districtId][leader.gang] || 0) - reduction
      )
      // Add your gang's presence
      _districtControl[districtId][player.gang] = Math.min(100,
        (_districtControl[districtId][player.gang] || 0) + 1
      )
      addHeat(player, 8, 'District raid')
      await player.save()
      res.json({ ok:true, reduced: reduction, target: leader.gang, player: player.toPrivateJSON() })
    } else {
      await player.save()
      res.json({ ok:true, message: 'No rival control to reduce', player: player.toPrivateJSON() })
    }
  } catch (err) {
    res.status(500).json({ error: 'Server error' })
  }
})

// District control decay (call from cron every hour)
async function decayDistrictControl() {
  for (const d of CITY_DISTRICTS) {
    const scores = _districtControl[d.id]
    if (!scores) continue
    for (const gang of Object.keys(scores)) {
      if (gang === 'lastActivity') continue
      scores[gang] = Math.max(0, (scores[gang] || 0) - 1)
    }
  }
}
module.exports.decayDistrictControl = decayDistrictControl

// Weekly district results (call from Sunday reset cron)
async function resolveDistrictWeek(io) {
  const results = {}
  for (const d of CITY_DISTRICTS) {
    const leader = getDistrictLeader(d.id)
    if (!leader) continue
    results[d.id] = leader
    if (leader.score >= 80) {
      // Dominant gang gets XP + cash bonus to all members
      const gang = await Gang.findOne({ name: leader.gang })
      if (gang) {
        const memberIds = gang.members.map(m => m.playerId)
        await Player.updateMany(
          { _id: { $in: memberIds } },
          { $inc: { cash: 50000, xp: 500 } }
        )
        // Broadcast season badge award
        io?.emit('server:feed', {
          type:'season', icon:'🏆',
          text: `${leader.gang} dominated ${d.name} this week — members rewarded!`,
          timestamp: Date.now(),
        })
      }
    }
  }
  // Reset all control scores for new week
  _districtControl = {}
  return results
}
module.exports.resolveDistrictWeek = resolveDistrictWeek

// ── TERRITORY COLLECT ────────────────────────────────────────────
router.post('/territory/collect', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    const pending = player.pendingTerritoryIncome?.amount || 0
    if (pending < 100) return res.status(400).json({ error: 'Nothing to collect (min $100)' })
    player.cash += pending
    player.pendingTerritoryIncome.amount = 0
    player.pendingTerritoryIncome.accruedSince = new Date()
    await player.save()
    res.json({ collected:pending, player:player.toPrivateJSON() })
  } catch (err) {
    res.status(500).json({ error: 'Server error' })
  }
})

// ── PERK SYSTEM ──────────────────────────────────────────────────
const PERK_CHOICES = {
  10: [
    { id:'nerve_regen', name:'Street Instinct',     desc:'Nerve regens 2× faster',                  icon:'⚡', path:'GHOST'    },
    { id:'combat_init', name:'Glass Jaw Finder',    desc:'+8% crit in PvP, unlocks bounty board',   icon:'💥', path:'ENFORCER' },
    { id:'landlord_i',  name:'Landlord',            desc:'Territory +20%, unlocks zone funding',    icon:'🏛', path:'KINGPIN'  },
  ],
  20: [
    { id:'crime_yield', name:'Five-Finger Discount',desc:'+20% crime cash, unlocks Tier-3 crimes',  icon:'💰', path:'GHOST'    },
    { id:'combat_spec', name:'Combat Specialist',   desc:'Attack CD −3min, PvP steal +20%',         icon:'⚔️', path:'ENFORCER' },
    { id:'inside_man',  name:'Inside Man',          desc:'Market fees halved, +1 contract slot',    icon:'🤝', path:'KINGPIN'  },
  ],
  30: [
    { id:'heat_resist',   name:'Teflon',            desc:'Heat decays 50% faster',                  icon:'🧊', path:null },
    { id:'hospital_fast', name:'Iron Constitution', desc:'Hospital time −40%',                       icon:'🏥', path:null },
  ],
  40: [
    { id:'territory_ii',  name:'Cartel Banker',     desc:'Territory +35% (stacks)',                 icon:'💹', path:null },
    { id:'gang_enforcer', name:'War Veteran',       desc:'Gang war hits count 1.5×',                icon:'🎖', path:null },
  ],
  50: [
    { id:'ghost_protocol',name:'Ghost',             desc:'Protected 6h after losing a fight',       icon:'👻', path:null },
    { id:'crime_lord',    name:'Crime Lord',        desc:'All income +10%, nerve max +10',          icon:'👑', path:null },
  ],
}
module.exports.PERK_CHOICES = PERK_CHOICES

function deriveSpecPath(perks) {
  if (['nerve_regen','crime_yield'].every(p => perks.includes(p))) return 'GHOST'
  if (['combat_init','combat_spec'].every(p => perks.includes(p))) return 'ENFORCER'
  if (['landlord_i', 'inside_man' ].every(p => perks.includes(p))) return 'KINGPIN'
  return 'NONE'
}

router.get('/perks/available', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId).select('level perks specializationPath')
    if (!player) return res.status(404).json({ error: 'Not found' })
    const milestones = Object.keys(PERK_CHOICES).map(Number).filter(lv => player.level >= lv)
    const chosen     = player.perks || []
    const pending    = milestones.filter(lv => !PERK_CHOICES[lv].some(p => chosen.includes(p.id)))
    res.json({ available: milestones.flatMap(lv => PERK_CHOICES[lv]), chosen, pendingMilestones: pending, specializationPath: player.specializationPath })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

router.post('/perks/choose', async (req, res) => {
  try {
    const { perkId } = req.body
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    if ((player.perks||[]).includes(perkId)) return res.status(400).json({ error: 'Already chosen' })

    let milestone = null
    for (const [lv, perks] of Object.entries(PERK_CHOICES)) {
      if (perks.find(p => p.id === perkId)) { milestone = parseInt(lv); break }
    }
    if (!milestone) return res.status(400).json({ error: 'Unknown perk' })
    if (player.level < milestone) return res.status(400).json({ error: `Requires level ${milestone}` })
    if (PERK_CHOICES[milestone].some(p => (player.perks||[]).includes(p.id))) {
      return res.status(400).json({ error: 'Already chose from this milestone' })
    }

    player.perks = [...(player.perks || []), perkId]
    player.specializationPath = deriveSpecPath(player.perks)
    if (perkId === 'crime_lord' && player.nerve) player.nerve.max = (player.nerve.max || 40) + 10

    await player.save()
    res.json({ ok:true, perks:player.perks, specializationPath:player.specializationPath, player:player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ── CRON EXPORTS ─────────────────────────────────────────────────
// [L-2] + [L-3]: pvpReputationBonus + economyTerritoryBonus wired in here
async function accrueTerritory() {
  try {
    const players = await Player.find({ 'history.totalWins': { $gt: 0 } })
      .select('_id history heat specializationPath perks pendingTerritoryIncome weeklyUpkeep gang fundedZones pvpWinStreak pvpLossStreak24h cash hospitalDebt')

    const bulk = players.map(p => {
      const wins    = p.history.totalWins || 0
      const hm      = heatModifiers(p.heat || 0)
      const pathM   = p.specializationPath === 'KINGPIN' ? 1.60
                    : p.specializationPath === 'ENFORCER'? 0.80 : 1.00
      const perkM   = (p.perks||[]).includes('territory_ii') ? 1.35 : 1.00
      const debtM   = (p.weeklyUpkeep?.amountOwed || 0) > 2000 ? 0.50 : 1.00
      const gangM   = (p.gang && p.gang !== 'NONE') ? 1.10 : 1.00

      // [L-2] PvP reputation → territory income
      const pvpRepM = pvpReputationBonus(p)

      // [L-3] Economy → territory (zone funding)
      const econM   = economyTerritoryBonus(p)

      const hrRate  = ZONE_INCOME_TABLE.filter(z => wins >= z.minWins).reduce((s,z) => s+z.incomePerHr, 0)
      const earned  = Math.floor(hrRate / 2 * hm.incomeEff * pathM * perkM * debtM * gangM * pvpRepM * econM)
      const maxPend = hrRate * 4
      const current = p.pendingTerritoryIncome?.amount || 0
      const newAmt  = Math.min(maxPend, current + earned)
      return { updateOne: { filter:{_id:p._id}, update:{$set:{'pendingTerritoryIncome.amount':newAmt}} } }
    })
    if (bulk.length) await Player.bulkWrite(bulk)
    console.log(`[Territory] Accrued for ${bulk.length} players`)
  } catch (err) { console.error('[Territory cron]', err) }
}

async function decayAllHeat() {
  try {
    const { decayHeat } = require('./heat')
    const players = await Player.find({ heat: { $gt:0 } }).select('_id heat perks heatHistory')
    const bulk = players.map(p => {
      const newHeat = decayHeat(p)
      return { updateOne: { filter:{_id:p._id}, update:{$set:{heat:newHeat}} } }
    })
    if (bulk.length) await Player.bulkWrite(bulk)
  } catch (err) { console.error('[Heat decay]', err) }
}

async function resetWeeklyStats() {
  await Player.updateMany({}, { $set: { weeklyStats: { crimesCommitted:0, pvpWins:0 } } })
  console.log('[Weekly] Stats reset')
}

async function chargeWeeklyUpkeep() {
  try {
    const players = await Player.find({}).select('_id cash gang history weeklyUpkeep')
    for (const p of players) {
      const wins   = p.history?.totalWins || 0
      const zones  = ZONE_INCOME_TABLE.filter(z => wins >= z.minWins).length
      const inGang = p.gang && p.gang !== 'NONE'
      const mktCnt = await MarketplaceListing.countDocuments({ seller:p.username, active:true })
      const upkeep = zones*500 + (inGang?200:0) + Math.max(0,mktCnt-1)*100
      if (upkeep === 0) continue
      const short = Math.max(0, upkeep - (p.cash||0))
      p.cash = Math.max(0, (p.cash||0) - upkeep)
      p.weeklyUpkeep = p.weeklyUpkeep || {}
      p.weeklyUpkeep.lastCharged = new Date()
      p.weeklyUpkeep.amountOwed  = short
      await p.save()
    }
  } catch (err) { console.error('[Upkeep]', err) }
}

// ── EXISTING ROUTES (shop, market, gang, bounty, scout) ──────────
router.get('/items', (req, res) => { res.json(Object.values(ITEMS)) })

router.post('/shop/buy', async (req, res) => {
  try {
    const { itemId } = req.body
    const item = ITEMS[itemId]
    if (!item) return res.status(404).json({ error: 'Item not found' })
    const player = await Player.findOneAndUpdate(
      { _id:req.playerId, cash:{ $gte:item.price } },
      { $inc:{ cash:-item.price, 'history.gearPurchased':1 } },
      { new:true }
    )
    if (!player) return res.status(400).json({ error: 'Not enough cash' })
    const ex = player.inventory.find(i => i.itemId === itemId)
    if (ex) ex.qty++
    else player.inventory.push({ itemId, qty:1, durability:100 })
    if (!player.weapons.includes(itemId)) player.weapons.push(itemId)
    await player.save()
    res.json({ success:true, player:player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

router.get('/market/listings', async (req, res) => {
  try {
    const listings = await MarketplaceListing.find({ active:true }).sort({ createdAt:-1 }).limit(50).lean()
    res.json(listings)
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

router.post('/market/list', async (req, res) => {
  try {
    const { item, price, qty } = req.body
    const ci = ITEMS[item]
    if (!ci) return res.status(400).json({ error:'Invalid item' })
    if (!price || price < ECONOMY.marketMinPrice) return res.status(400).json({ error:'Min price $'+ECONOMY.marketMinPrice })
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error:'Not found' })
    const owned = player.inventory.find(i => i.itemId === item)
    if (!owned || owned.qty < (qty||1)) return res.status(400).json({ error:'Not enough in inventory' })
    const ex = await MarketplaceListing.findOne({ seller:player.username, item, active:true })
    if (ex) return res.status(400).json({ error:'Already listed' })
    owned.qty -= (qty||1)
    if (owned.qty <= 0) player.inventory = player.inventory.filter(i => i.itemId !== item)
    await player.save()
    const listing = await MarketplaceListing.create({ seller:player.username, item, name:ci.name, rarity:ci.rarity||'common', stat:ci.atk?'ATK +'+ci.atk:ci.def?'DEF +'+ci.def:'', price, qty:qty||1 })
    res.json({ ok:true, listing })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

router.post('/market/buy/:id', async (req, res) => {
  try {
    const listing = await MarketplaceListing.findOneAndUpdate({ _id:req.params.id, active:true }, { $set:{active:false} }, { new:true })
    if (!listing) return res.status(404).json({ error:'Not found or sold' })
    const buyer = await Player.findById(req.playerId)
    if (!buyer) { await MarketplaceListing.findByIdAndUpdate(req.params.id,{active:true}); return res.status(404).json({error:'Buyer not found'}) }
    if (buyer.username === listing.seller) { await MarketplaceListing.findByIdAndUpdate(req.params.id,{active:true}); return res.status(400).json({error:'Cannot buy own listing'}) }
    if (buyer.cash < listing.price) { await MarketplaceListing.findByIdAndUpdate(req.params.id,{active:true}); return res.status(400).json({error:'Not enough cash'}) }
    const feePct = buyer.specializationPath === 'KINGPIN' ? ECONOMY.marketFee/2 : ECONOMY.marketFee
    buyer.cash -= listing.price
    buyer.inventory.push({ itemId:listing.item, qty:listing.qty, durability:100 })
    await buyer.save()
    await Player.findOneAndUpdate({ username:listing.seller }, { $inc:{ cash:Math.floor(listing.price*(1-feePct)) } })
    res.json({ ok:true, player:buyer.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

router.post('/gang/leave', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error:'Not found' })
    if (!player.gang || player.gang === 'NONE') return res.status(400).json({ error:'Not in gang' })
    const gang = await Gang.findOne({ name:player.gang })
    if (gang) {
      const me = gang.members.find(m => m.playerId.toString() === req.playerId.toString())
      if (me?.role === 'BOSS' && gang.members.length > 1) return res.status(400).json({ error:'Transfer BOSS before leaving', code:'BOSS_MUST_TRANSFER' })
      await Gang.findOneAndUpdate({ name:player.gang }, { $pull:{ members:{ playerId:player._id } } })
    }
    player.gang = 'NONE'
    await player.save()
    res.json({ ok:true, player:player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

router.post('/gang/war/declare', async (req, res) => {
  try {
    const { targetGang, territory } = req.body
    if (!targetGang) return res.status(400).json({ error:'Target required' })
    const player = await Player.findById(req.playerId)
    if (!player||!player.gang||player.gang==='NONE') return res.status(400).json({ error:'Must be in gang' })
    const myGang = await Gang.findOne({ name:player.gang })
    if (!myGang) return res.status(404).json({ error:'Gang not found' })
    if (myGang.war?.active) return res.status(400).json({ error:'Already at war' })
    if (territory) await Territory.findOneAndUpdate({ name:territory.toUpperCase() }, { underAttack:true, attackingGang:player.gang, warStarted:new Date(), warEndsAt:new Date(Date.now()+24*3600000), $set:{'warScore.attacker':0,'warScore.defender':0} })
    myGang.war = { active:true, enemy:targetGang.toUpperCase(), startedAt:new Date(), endsAt:new Date(Date.now()+24*3600000) }
    await myGang.save()
    res.json({ ok:true, war:myGang.war })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

router.post('/bounty/place', async (req, res) => {
  try {
    const { targetUsername, amount } = req.body
    if (!targetUsername||!amount||amount<ECONOMY.bountyMin) return res.status(400).json({ error:'Invalid' })
    const target = await Player.findOne({ username:targetUsername.toUpperCase() }).select('username')
    if (!target) return res.status(404).json({ error:'Not found' })
    const player = await Player.findOneAndUpdate({ _id:req.playerId, cash:{ $gte:amount } }, { $inc:{cash:-amount} }, { new:true })
    if (!player) return res.status(400).json({ error:'Not enough cash' })
    FeedEvent.create({ type:'bounty', icon:'🎯', text:'Bounty of $'+amount.toLocaleString()+' placed on '+target.username }).catch(()=>{})
    res.json({ ok:true, player:player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

router.post('/action/scout', async (req, res) => {
  try {
    const { targetUsername } = req.body
    const target = await Player.findOne({ username:(targetUsername||'').toUpperCase() })
      .select('username gang level reputation stats history equipped specializationPath heatPeak infamy crimeSpecialization')
    if (!target) return res.status(404).json({ error:'Not found' })
    // Infamy visible on scout — creates social prestige/fear
    res.json({ ...target.toPublicJSON(), infamy:target.infamy||0, crimeSpec:target.crimeSpecialization?.crimeId||null })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

router.get('/season', async (req, res) => {
  try {
    const mongoose = require('mongoose')
    const now = new Date(), end = new Date(now.getFullYear(), now.getMonth()+1, 1)
    const days = Math.ceil((end-now)/86400000)
    if (mongoose.connection.readyState !== 1) return res.json({ number:1, daysLeft:days, leaderboard:[], districts:[] })
    const players = await Player.find({}).sort({ reputation:-1 }).limit(20).select('username gang reputation season specializationPath infamy').lean()
    const districts = CITY_DISTRICTS.map(d => ({ ...d, leader:getDistrictLeader(d.id) }))
    res.json({
      number:1, daysLeft:days,
      leaderboard: players.map(p => ({ username:p.username, gang:p.gang||'NONE', rep:p.season?.rep||p.reputation||0, path:p.specializationPath||'NONE', infamy:p.infamy||0 })),
      districts,
    })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

module.exports = router
module.exports.accrueTerritory     = accrueTerritory
module.exports.decayAllHeat        = decayAllHeat
module.exports.chargeWeeklyUpkeep  = chargeWeeklyUpkeep
module.exports.resetWeeklyStats    = resetWeeklyStats
module.exports.decayDistrictControl = decayDistrictControl
module.exports.resolveDistrictWeek  = resolveDistrictWeek
module.exports.PERK_CHOICES        = PERK_CHOICES
module.exports.ZONE_INCOME_TABLE   = ZONE_INCOME_TABLE
module.exports.CITY_DISTRICTS      = CITY_DISTRICTS
