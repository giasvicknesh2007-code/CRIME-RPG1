'use strict'
// ─────────────────────────────────────────────────────────────────
//  routes/long-term.js  v2
//
//  INTENSITY UPGRADE — everything hits harder now.
//
//  CHANGED VALUES:
//  [I-1] Rep decay: 2%/day → 5%/day base, 15%/day max with streak
//  [I-2] Withdrawal: -5% → -12% combat, -3 → -6 nerve, 2h → 3h,
//        scales with usage frequency (addiction depth)
//  [I-3] Territory decay: 5%/day → 15%/day after 48h, 30%/day after 72h
//
//  NEW SYSTEMS:
//  [I-4] Investment raids — ENFORCER players can attack active investments
//        "Raid" intercepts another player's investment: steals 20-40% of
//        their locked capital. Target loses it from their investment;
//        attacker gains cash immediately.
//  [I-5] Investment spy — see who has large active investments (public
//        info for top-10 amounts). Creates target painting.
//  [I-6] Visible pain events — server emits pain signals to socket room
//        when rep decays, investment is raided, confiscation happens.
//        Client shows red flash + specific message, not just a diff.
//  [I-7] Item confiscation at INFERNO heat — server-side cron checks
//        players at INFERNO and confiscates one random non-equipped item.
//  [I-8] Police wipe event — rare chaos event: ALL players above heat 70
//        lose a random inventory item to "police seizure".
// ─────────────────────────────────────────────────────────────────
const express = require('express')
const router  = express.Router()
const { Player, Gang, FeedEvent } = require('./database/models')

// ═══════════════════════════════════════════════════════════════
//  [I-1] REPUTATION DECAY — harder values
// ═══════════════════════════════════════════════════════════════

const REP_DECAY_CONFIG = {
  gracePeriodDays: 2,    // grace reduced: 2 days, not 3
  dailyDecayPct:   0.05, // base: 5%/day idle (was 2%)
  streakDecayPct:  0.06, // +6%/day on loss streak (was 3%)
  maxDecayPct:     0.15, // cap: 15%/day (was 8%)
  minRep:          0,
}

// Rep decay thresholds — used for pain signal labeling
const REP_DECAY_LABELS = [
  { threshold: 0.12, label:'REP COLLAPSE', color:'#ff0000' },
  { threshold: 0.08, label:'rep crumbling', color:'#f87171' },
  { threshold: 0.05, label:'rep decaying',  color:'#ff8c00' },
]

function decayPlayerReputation(player) {
  const lastAct  = player.lastActivity ? new Date(player.lastActivity) : new Date(0)
  const idleDays = (Date.now() - lastAct.getTime()) / 86400000
  if (idleDays <= REP_DECAY_CONFIG.gracePeriodDays) return 0
  if (!player.reputation || player.reputation <= 0) return 0

  let decayRate = REP_DECAY_CONFIG.dailyDecayPct
  if ((player.pvpLossStreak24h || 0) >= 3) decayRate += REP_DECAY_CONFIG.streakDecayPct
  if (idleDays > 7) decayRate = REP_DECAY_CONFIG.maxDecayPct  // >1 week: max decay

  decayRate = Math.min(REP_DECAY_CONFIG.maxDecayPct, decayRate)

  const repLost = Math.max(1, Math.floor(player.reputation * decayRate))
  player.reputation = Math.max(REP_DECAY_CONFIG.minRep, player.reputation - repLost)
  return repLost
}

function refreshActivity(player) {
  player.lastActivity = new Date()
  player.repDecayImmunityUntil = new Date(Date.now() + REP_DECAY_CONFIG.gracePeriodDays * 86400000)
  player.markModified('repDecayImmunityUntil')
  player.markModified('lastActivity')
}
module.exports.refreshActivity = refreshActivity

async function applyBetrayalTrustPenalty(gangName, severityPoints) {
  const gang = await Gang.findOne({ name: gangName })
  if (!gang) return
  gang.trustPenalty = Math.min(50, (gang.trustPenalty || 0) + severityPoints)
  gang.markModified('trustPenalty')
  await gang.save()
}
module.exports.applyBetrayalTrustPenalty = applyBetrayalTrustPenalty

// Daily rep decay cron — also emits pain signal to affected players
async function runRepDecay(io) {
  const players = await Player.find({ reputation: { $gt: 0 } })
    .select('_id reputation pvpLossStreak24h lastActivity repDecayImmunityUntil _socketId username')
  const bulk = []
  for (const p of players) {
    const lost = decayPlayerReputation(p)
    if (lost <= 0) continue
    bulk.push({ updateOne: { filter:{ _id:p._id }, update:{ $set:{ reputation:p.reputation } } } })

    // [I-6] Emit pain signal to player's socket
    const rate  = lost / (p.reputation + lost)
    const label = REP_DECAY_LABELS.find(l => rate >= l.threshold) || REP_DECAY_LABELS[2]
    if (io && p._socketId) {
      io.to(p._socketId).emit('player:pain', {
        type:    'rep_decay',
        icon:    '📉',
        title:   label.label,
        body:    `−${lost} reputation (${Math.round(rate*100)}%) — log in to stop the bleeding`,
        color:   label.color,
        delta:   { field:'reputation', lost },
      })
    }
  }
  if (bulk.length) await Player.bulkWrite(bulk)
  console.log(`[RepDecay] v2 — processed ${bulk.length} decaying players`)
}
module.exports.runRepDecay = runRepDecay

// ═══════════════════════════════════════════════════════════════
//  [I-2] WITHDRAWAL — harder, scales with usage frequency
// ═══════════════════════════════════════════════════════════════

// Usage frequency tracked on player model:
//   boostUsageCount: Number  — lifetime boost uses (never resets)
//   boostUsageWeek:  Number  — uses this week (resets Sunday)
//
// Withdrawal severity scales with weekly usage:
//   uses 1-2/week:  -10% combat, -4 nerve, 3h
//   uses 3-5/week:  -12% combat, -6 nerve, 4h
//   uses 6+/week:   -15% combat, -8 nerve, 6h  ← "hooked"

function _withdrawalSeverity(weeklyUses) {
  if (weeklyUses >= 6) return { combatMult:0.85, nerveMax:-8, durationH:6,  label:'severe' }
  if (weeklyUses >= 3) return { combatMult:0.88, nerveMax:-6, durationH:4,  label:'moderate' }
  return                      { combatMult:0.90, nerveMax:-4, durationH:3,  label:'mild' }
}

async function applyWithdrawal(playerId, boostType, io) {
  const player = await Player.findById(playerId)
    .select('withdrawalUntil withdrawalType combatBoost boostUsageWeek _socketId username')
  if (!player) return
  if (player.combatBoost?.expiresAt > new Date()) return  // re-boosted, skip

  const weeklyUses = player.boostUsageWeek || 1
  const sev        = _withdrawalSeverity(weeklyUses)

  player.withdrawalUntil = new Date(Date.now() + sev.durationH * 3600000)
  player.withdrawalType  = boostType
  player.markModified('withdrawalUntil')
  player.markModified('withdrawalType')
  await player.save()

  // [I-6] Pain signal
  if (io && player._socketId) {
    io.to(player._socketId).emit('player:pain', {
      type:  'withdrawal',
      icon:  '💊',
      title: 'Withdrawal — ' + sev.label,
      body:  `Combat −${Math.round((1-sev.combatMult)*100)}% · Nerve max −${Math.abs(sev.nerveMax)} for ${sev.durationH}h`,
      color: '#f87171',
    })
  }
}
module.exports.applyWithdrawal = applyWithdrawal

function withdrawalModifiers(player) {
  if (!player.withdrawalUntil || new Date(player.withdrawalUntil) < new Date()) {
    return { combatMult:1.0, nerveMax:0, active:false }
  }
  // Compute severity from weekly usage at time of withdrawal
  const sev = _withdrawalSeverity(player.boostUsageWeek || 1)
  return {
    combatMult: sev.combatMult,
    nerveMax:   sev.nerveMax,
    active:     true,
    expiresAt:  player.withdrawalUntil,
    type:       player.withdrawalType,
    label:      sev.label,
  }
}
module.exports.withdrawalModifiers = withdrawalModifiers

router.post('/consumable/use-extended', async (req, res) => {
  try {
    const { consumableId } = req.body
    const BOOST_TYPES = ['war_drum', 'adrenaline', 'energy_bar']
    if (!BOOST_TYPES.includes(consumableId)) {
      return res.status(400).json({ error: 'Not a dependency-creating consumable' })
    }
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    if (!(player.consumables?.get?.(consumableId) > 0)) {
      return res.status(400).json({ error: 'None in inventory' })
    }

    // Track usage frequency
    player.boostUsageCount = (player.boostUsageCount || 0) + 1
    player.boostUsageWeek  = (player.boostUsageWeek  || 0) + 1
    player.markModified('boostUsageWeek')

    const sev = _withdrawalSeverity(player.boostUsageWeek)
    await player.save()

    // Schedule withdrawal after boost duration (war_drum = 1h, others instant)
    const boostDurationMs = consumableId === 'war_drum' ? 3600000 : 0
    const withdrawDelay   = boostDurationMs + 4 * 3600000  // 4h after boost ends
    setTimeout(() => {
      applyWithdrawal(req.playerId, consumableId, req.app?.get?.('io'))
    }, withdrawDelay)

    res.json({
      ok: true,
      withdrawalIn: Math.round(withdrawDelay / 3600000) + 'h',
      withdrawalSeverity: sev.label,
      note: sev.label === 'severe' ? 'Warning: heavy use. Withdrawal will be severe.' : undefined,
    })
  } catch(err) {
    res.status(500).json({ error: 'Server error' })
  }
})

// ═══════════════════════════════════════════════════════════════
//  [I-3] INVESTMENT TIERS — slightly riskier
// ═══════════════════════════════════════════════════════════════

const INVESTMENT_TIERS = {
  safe: {
    id:'safe', label:'Low-Risk Lend', icon:'🏦',
    desc:'Lend to local businesses.',
    minAmount:5000, maxAmount:100000, lockHours:24,
    returnRate:0.08,
    lossChance:0.08,    // up from 5%
    lossAmt:0.25,       // lose 25% (up from 20%)
    partialChance:0.12,
    raidable: false,    // can't be raided at low tier
  },
  medium: {
    id:'medium', label:'Black Market Bond', icon:'📦',
    desc:'Finance a shipment. High reward, real risk.',
    minAmount:10000, maxAmount:500000, lockHours:48,
    returnRate:0.20,    // up from 18%
    lossChance:0.20,    // up from 15%
    lossAmt:0.50,       // lose 50% (up from 40%)
    partialChance:0.20,
    raidable: true,     // ENFORCER can raid this tier
  },
  risky: {
    id:'risky', label:'Cartel Stake', icon:'💀',
    desc:'Back a cartel operation. Could double. Could vanish.',
    minAmount:25000, maxAmount:1000000, lockHours:72,
    returnRate:0.50,    // up from 45%
    lossChance:0.35,    // up from 30%
    lossAmt:1.00,
    partialChance:0.20,
    raidable: true,     // ENFORCER can raid this tier
  },
}
module.exports.INVESTMENT_TIERS = INVESTMENT_TIERS

router.get('/investments/tiers', (req, res) => {
  res.json(Object.values(INVESTMENT_TIERS).map(t => ({
    id:t.id, label:t.label, icon:t.icon, desc:t.desc,
    minAmount:t.minAmount, maxAmount:t.maxAmount,
    lockHours:t.lockHours, returnRate:t.returnRate,
    raidable:t.raidable,
    // Probabilities hidden from client
  })))
})

router.post('/investments/place', async (req, res) => {
  try {
    const { tierId, amount } = req.body
    const tier = INVESTMENT_TIERS[tierId]
    if (!tier) return res.status(400).json({ error: 'Invalid tier' })
    if (!amount || amount < tier.minAmount) return res.status(400).json({ error:`Min: $${tier.minAmount.toLocaleString()}` })
    if (amount > tier.maxAmount) return res.status(400).json({ error:`Max: $${tier.maxAmount.toLocaleString()}` })

    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    if (player.activeInvestment?.matureAt && new Date(player.activeInvestment.matureAt) > new Date()) {
      return res.status(400).json({ error:'Already invested', matureAt:player.activeInvestment.matureAt })
    }
    if ((player.cash || 0) < amount) return res.status(400).json({ error:'Not enough cash' })

    player.cash -= amount
    const matureAt       = new Date(Date.now() + tier.lockHours * 3600000)
    const expectedReturn = Math.floor(amount * (1 + tier.returnRate))

    player.activeInvestment = { tierId, amount, matureAt, expectedReturn, resolvedAt:null, outcome:null }
    player.markModified('activeInvestment')
    refreshActivity(player)
    await player.save()

    res.json({ ok:true, locked:amount, matureAt, expectedReturn, lockHours:tier.lockHours, player:player.toPrivateJSON() })
  } catch(err) {
    console.error('[Investment Place]', err)
    res.status(500).json({ error:'Server error' })
  }
})

router.post('/investments/collect', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error:'Not found' })
    const inv = player.activeInvestment
    if (!inv?.matureAt) return res.status(400).json({ error:'No active investment' })
    if (new Date(inv.matureAt) > new Date()) {
      return res.status(400).json({ error:`Matures in ${Math.ceil((new Date(inv.matureAt)-Date.now())/3600000)}h` })
    }
    if (inv.resolvedAt) return res.status(400).json({ error:'Already collected' })

    const tier = INVESTMENT_TIERS[inv.tierId]
    if (!tier) return res.status(400).json({ error:'Unknown tier' })

    const roll = Math.random()
    let outcome, payout, message

    if (roll < tier.lossChance) {
      outcome = 'loss'
      payout  = Math.floor(inv.amount * (1 - tier.lossAmt))
      message = tier.lossAmt === 1.0
        ? '💀 Operation busted. Everything seized.'
        : `🚨 Police seized ${Math.round(tier.lossAmt*100)}% of the shipment.`
    } else if (roll < tier.lossChance + tier.partialChance) {
      outcome = 'partial'
      payout  = Math.floor(inv.amount * 0.75)  // 75% back (was 80%)
      message = '⚠️ Complications. Recovered 75% of principal.'
    } else {
      outcome = 'success'
      payout  = inv.expectedReturn
      message = `✅ Investment paid off. +$${(payout-inv.amount).toLocaleString()} profit.`
    }

    player.cash += payout
    player.activeInvestment.resolvedAt = new Date()
    player.activeInvestment.outcome    = outcome
    player.markModified('activeInvestment')
    refreshActivity(player)
    await player.save()

    res.json({ ok:true, outcome, payout, profit:payout-inv.amount, message, player:player.toPrivateJSON() })
  } catch(err) {
    console.error('[Investment Collect]', err)
    res.status(500).json({ error:'Server error' })
  }
})

// ─────────────────────────────────────────────────────────────────
//  [I-4] INVESTMENT RAIDS — ENFORCER path exclusive
//  Attack another player's active investment.
//  Steal 20-40% of their locked capital. They lose it.
//  High risk: if attack fails, attacker loses $5K as a "tip-off fee".
// ─────────────────────────────────────────────────────────────────
router.get('/investments/visible', async (req, res) => {
  // [I-5] Show top-10 active investments — target painting
  try {
    const targets = await Player.find({
      'activeInvestment.matureAt': { $gt: new Date() },
      'activeInvestment.resolvedAt': null,
    })
    .select('username activeInvestment.tierId activeInvestment.amount activeInvestment.matureAt specializationPath')
    .sort({ 'activeInvestment.amount': -1 })
    .limit(10)
    .lean()

    res.json(targets.map(t => ({
      username: t.username,
      tierId:   t.activeInvestment.tierId,
      amount:   t.activeInvestment.amount,        // exact amount visible
      matureAt: t.activeInvestment.matureAt,
      raidable: INVESTMENT_TIERS[t.activeInvestment.tierId]?.raidable || false,
      hoursLeft: Math.max(0, Math.ceil((new Date(t.activeInvestment.matureAt)-Date.now())/3600000)),
    })))
  } catch(err) { res.status(500).json({ error:'Server error' }) }
})

router.post('/investments/raid', async (req, res) => {
  try {
    const { targetUsername } = req.body
    const attacker = await Player.findById(req.playerId)
    if (!attacker) return res.status(404).json({ error:'Not found' })

    // ENFORCER only
    if (attacker.specializationPath !== 'ENFORCER') {
      return res.status(403).json({ error:'Enforcer specialization required to raid investments' })
    }

    const target = await Player.findOne({ username:(targetUsername||'').toUpperCase() })
    if (!target) return res.status(404).json({ error:'Target not found' })

    const inv = target.activeInvestment
    if (!inv?.matureAt || new Date(inv.matureAt) < new Date() || inv.resolvedAt) {
      return res.status(400).json({ error:'Target has no raidable investment' })
    }

    const tier = INVESTMENT_TIERS[inv.tierId]
    if (!tier?.raidable) {
      return res.status(400).json({ error:'This investment tier cannot be raided' })
    }

    // Cooldown: 1 raid per 24h
    if (attacker.lastInvestmentRaid && Date.now() - new Date(attacker.lastInvestmentRaid).getTime() < 86400000) {
      const hoursLeft = Math.ceil((new Date(attacker.lastInvestmentRaid).getTime() + 86400000 - Date.now()) / 3600000)
      return res.status(429).json({ error:`Investment raid on cooldown: ${hoursLeft}h` })
    }

    // Raid success chance: 45% base (you're intercepting a running operation)
    // ENFORCER perk stack: combat_spec adds +15%
    const hasCombatSpec = (attacker.perks || []).includes('combat_spec')
    const successChance = hasCombatSpec ? 0.60 : 0.45
    const succeeded     = Math.random() < successChance

    attacker.lastInvestmentRaid = new Date()
    attacker.markModified('lastInvestmentRaid')

    if (succeeded) {
      // Steal 20-40% of locked capital
      const stealPct    = 0.20 + Math.random() * 0.20
      const stolen      = Math.floor(inv.amount * stealPct)

      target.activeInvestment.amount -= stolen
      target.activeInvestment.amount = Math.max(0, target.activeInvestment.amount)
      target.markModified('activeInvestment')
      attacker.cash = (attacker.cash || 0) + stolen

      // [I-6] Pain signal to target
      const io = req.app?.get?.('io')
      if (io && target._socketId) {
        io.to(target._socketId).emit('player:pain', {
          type:  'investment_raided',
          icon:  '💀',
          title: 'Investment RAIDED',
          body:  `${attacker.username} intercepted your operation. Lost $${stolen.toLocaleString()} (${Math.round(stealPct*100)}% of locked capital)`,
          color: '#ff0000',
          flash: true,
        })
      }

      // Feed broadcast
      FeedEvent.create({ type:'economy', icon:'💀',
        text:`${attacker.username} raided ${target.username}'s investment — stole $${stolen.toLocaleString()}!` }).catch(()=>{})

      await Promise.all([attacker.save(), target.save()])
      res.json({ ok:true, outcome:'success', stolen, message:`Raided. Seized $${stolen.toLocaleString()}.`, player:attacker.toPrivateJSON() })
    } else {
      // Failed raid — tip-off fee
      const TIPOFF_FEE = 5000
      attacker.cash = Math.max(0, (attacker.cash || 0) - TIPOFF_FEE)
      attacker.heat = Math.min(100, (attacker.heat || 0) + 12)  // heat from failed raid

      await attacker.save()
      res.json({ ok:false, outcome:'failed', tipoffFee:TIPOFF_FEE, message:`Raid failed. Paid $${TIPOFF_FEE.toLocaleString()} informant fee. +12 heat.`, player:attacker.toPrivateJSON() })
    }
  } catch(err) {
    console.error('[Investment Raid]', err)
    res.status(500).json({ error:'Server error' })
  }
})

// ═══════════════════════════════════════════════════════════════
//  [I-3] TERRITORY DECAY — harder, tiered by inactivity duration
// ═══════════════════════════════════════════════════════════════

async function decayGangTerritory(_districtControl) {
  const gangs = await Gang.find({}).select('name members').lean()

  for (const gang of gangs) {
    const memberIds = gang.members.map(m => m.playerId)

    // Check last active member
    const lastActive = await Player.findOne({ _id:{ $in:memberIds } })
      .sort({ lastActivity:-1 }).select('lastActivity').lean()
    const lastActTime = lastActive?.lastActivity ? new Date(lastActive.lastActivity).getTime() : 0
    const idleHours   = (Date.now() - lastActTime) / 3600000

    if (idleHours < 48) continue  // active within 48h — no decay

    // [I-3] Tiered decay rate based on how long inactive
    let decayPct
    if (idleHours >= 72)      decayPct = 0.30  // >3 days: 30%/day
    else if (idleHours >= 48) decayPct = 0.15  // 2-3 days: 15%/day

    for (const [, scores] of Object.entries(_districtControl)) {
      if (!scores[gang.name]) continue
      const current  = scores[gang.name]
      const decayAmt = Math.max(1, Math.floor(current * decayPct))
      scores[gang.name] = Math.max(0, current - decayAmt)
    }
  }
}
module.exports.decayGangTerritory = decayGangTerritory

// ═══════════════════════════════════════════════════════════════
//  [I-7] ITEM CONFISCATION — INFERNO heat penalty
// ═══════════════════════════════════════════════════════════════
// Cron: runs every 30min. Players at INFERNO heat (90+) have a 25%
// chance per cycle to lose a random non-equipped inventory item.
// "Police raided your stash."

async function runConfiscation(io) {
  const players = await Player.find({ heat:{ $gte:90 } })
    .select('_id username heat inventory equippedWeapon equippedArmor _socketId')

  for (const p of players) {
    if (Math.random() > 0.25) continue  // 25% chance per cycle
    const confiscatable = (p.inventory || []).filter(i =>
      i.itemId !== p.equippedWeapon && i.itemId !== p.equippedArmor
    )
    if (!confiscatable.length) continue

    const victim = confiscatable[Math.floor(Math.random() * confiscatable.length)]
    p.inventory = p.inventory.filter(i => i.itemId !== victim.itemId)
    p.markModified('inventory')
    await p.save()

    if (io && p._socketId) {
      io.to(p._socketId).emit('player:pain', {
        type:  'confiscation',
        icon:  '🚨',
        title: 'ITEM CONFISCATED',
        body:  `Police raid seized your ${victim.itemId}. Cool your heat or lose more.`,
        color: '#ff0000',
        flash: true,
      })
    }
    FeedEvent.create({ type:'system', icon:'🚨',
      text:`🚨 ${p.username} had gear confiscated — INFERNO heat!` }).catch(()=>{})
  }
}
module.exports.runConfiscation = runConfiscation

// ═══════════════════════════════════════════════════════════════
//  [I-8] POLICE WIPE CHAOS EVENT
// ═══════════════════════════════════════════════════════════════
// Triggered by chaos event system. All players above heat 70 lose
// one item. Creates mass panic and urgency to cool heat.

async function runPoliceWipe(io) {
  const players = await Player.find({ heat:{ $gte:70 } })
    .select('_id username heat inventory equippedWeapon equippedArmor _socketId')

  let wiped = 0
  for (const p of players) {
    const confiscatable = (p.inventory || []).filter(i =>
      i.itemId !== p.equippedWeapon && i.itemId !== p.equippedArmor
    )
    if (!confiscatable.length) continue
    const victim = confiscatable[Math.floor(Math.random() * confiscatable.length)]
    p.inventory = p.inventory.filter(i => i.itemId !== victim.itemId)
    p.markModified('inventory')
    await p.save()
    wiped++

    if (io && p._socketId) {
      io.to(p._socketId).emit('player:pain', {
        type:  'police_wipe',
        icon:  '🚔',
        title: 'POLICE WIPE EVENT',
        body:  `Citywide raid seized your ${victim.itemId}. Keep heat low.`,
        color: '#ff0000',
        flash: true,
      })
    }
  }
  console.log(`[PoliceWipe] Confiscated from ${wiped} players`)
  FeedEvent.create({ type:'system', icon:'🚔',
    text:`🚔 CITYWIDE POLICE WIPE — ${wiped} players had gear seized!` }).catch(()=>{})
}
module.exports.runPoliceWipe = runPoliceWipe

// ═══════════════════════════════════════════════════════════════
//  [LT-5] CHAOS EVENTS ENGINE (retained from v1)
// ═══════════════════════════════════════════════════════════════

const CHAOS_EVENTS = [
  { id:'supply_shock',    icon:'📦', name:'Supply Chain Disruption', desc:'Random weapon tier removed from market for 6 hours',                         affects:['market_supply'],  type:'supply_shock',    duration:6*3600000, color:'#ff8c00', isNegative:true  },
  { id:'conflict_window', icon:'⚔️', name:'Gang War Window',         desc:'All PvP and war rewards 2× for 2 hours',                                     affects:['pvp_reward'],     type:'conflict_window', duration:2*3600000, color:'#f87171', mult:2.0         },
  { id:'price_surge',     icon:'💹', name:'Black Market Surge',       desc:'All item prices +50% for 3 hours',                                           affects:['market_price'],   type:'price_surge',     duration:3*3600000, color:'#ffd700', mult:1.5         },
  { id:'police_sweep',    icon:'🚨', name:'Citywide Police Sweep',    desc:'Bust chances +20% — only attempt what you can afford to lose',               affects:['bust_chance'],    type:'bust_increase',   duration:2*3600000, color:'#f87171', mult:0.20, isNegative:true },
  { id:'turf_bonus',      icon:'🏙', name:'Turf Takeover Bonus',      desc:'District control gains 3× for 2 hours',                                      affects:['district_control'],type:'district_boost',  duration:2*3600000, color:'#a78bfa', mult:3.0         },
  { id:'heat_amnesty',    icon:'🧊', name:'Police Amnesty',           desc:'Heat decays 3× faster for 2 hours',                                          affects:['heat_decay'],     type:'heat_amnesty',    duration:2*3600000, color:'#60a5fa', mult:3.0         },
  { id:'police_wipe',     icon:'🚔', name:'Police City Raid',         desc:'All players above heat 70 lose a random item — cool down NOW',               affects:['inventory'],      type:'police_wipe',     duration:0,         color:'#ff0000', isNegative:true  },
]
module.exports.CHAOS_EVENTS = CHAOS_EVENTS

function scheduleChaosEvents(eventManager, io) {
  const CHAOS_INTERVAL_MS = 8 * 3600000

  function fireChaosEvent() {
    const evt = CHAOS_EVENTS[Math.floor(Math.random() * CHAOS_EVENTS.length)]

    // Instant events (duration=0) fire and resolve immediately
    if (evt.duration === 0) {
      if (evt.type === 'police_wipe') runPoliceWipe(io)
      if (io) io.emit('server:event_start', { ...evt, endsAt: new Date().toISOString(), instant:true })
      const next = CHAOS_INTERVAL_MS * (0.75 + Math.random() * 0.5)
      setTimeout(fireChaosEvent, next)
      return
    }

    const active = { ...evt, endsAt:new Date(Date.now()+evt.duration).toISOString(), startedAt:new Date().toISOString() }
    if (eventManager) eventManager.activeEvent = active
    if (io) {
      io.emit('server:event_start', active)
      FeedEvent.create({ type:'system', icon:evt.icon, text:`CHAOS: ${evt.name} — ${evt.desc}` }).catch(()=>{})
    }

    setTimeout(() => {
      if (eventManager) eventManager.activeEvent = null
      if (io) io.emit('server:event_end', { id:evt.id, name:evt.name })
      const next = CHAOS_INTERVAL_MS * (0.75 + Math.random() * 0.5)
      setTimeout(fireChaosEvent, next)
    }, evt.duration)
  }

  const initialDelay = 30*60000 + Math.floor(Math.random() * 60*60000)
  setTimeout(fireChaosEvent, initialDelay)
  console.log('[ChaosEvents] v2 — first chaos event in', Math.round(initialDelay/60000), 'min')
}
module.exports.scheduleChaosEvents = scheduleChaosEvents

module.exports = router
