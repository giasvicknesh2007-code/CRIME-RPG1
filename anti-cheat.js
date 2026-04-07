'use strict'
// ─────────────────────────────────────────────────────────────────
//  utils/anti-cheat.js  v2
//
//  Design principles (unchanged):
//  1. Never auto-ban. Flag + reduce rewards. False positives happen.
//  2. Everything server-side. Client cannot see thresholds or scores.
//  3. Every detection writes to player.flags[] for manual review.
//  4. Diminishing returns for most exploits. Hard blocks only for
//     provably impossible behaviour (same-device fights).
//
//  v1 CHECKS (retained):
//  [AC-1] Multi-account IP detection
//  [AC-2] PvP target fatigue
//  [AC-3] Economy manipulation cap (per-player)
//  [AC-4] Consumable stacking
//  [AC-5] AFK/macro detection — basic CV check
//  [AC-6] Gang abuse — join cooldown, vault membership gate
//  [AC-7] Event sniping — participation multiplier
//
//  v2 NEW CHECKS:
//  [AC-8]  Behavior fingerprinting — VPN bypass defence
//          Detects multi-accounting without relying on IP alone.
//          Tracks: login hours, target patterns, action sequences,
//          crime type distribution. Correlates across accounts.
//  [AC-9]  Coordinated PvP ring detection
//          Detects groups of accounts farming each other in rotation.
//          Reduces rewards across the entire ring, not just per pair.
//  [AC-10] Cluster economy detection
//          Extends per-player caps to detect split-trade rings.
//          Tracks which accounts consistently trade with each other.
//  [AC-11] Consumable timing lock
//          Minimum delay between "use consumable" and "use buff action"
//          prevents instant burst abuse.
//  [AC-12] Gang contract griefing validation
//          Re-validates all member state before execution.
//  [AC-13] Dynamic event scaling
//          If activity spikes > threshold during event, multiplier
//          decays automatically toward 1.0.
//  [AC-14] Statistical AFK variance (upgrade of AC-5)
//          Tracks long-run variance, not just last 10 actions.
//          Detects jitter-added scripts.
//  [AC-15] Progressive wealth tax
//          Economy sink for hoarded wealth. Applied on upkeep cron.
// ─────────────────────────────────────────────────────────────────
const { Player, Gang } = require('./database/models')

// ══════════════════════════════════════════════════════════════════
//  SHARED UTILITIES
// ══════════════════════════════════════════════════════════════════

async function flagPlayer(playerId, reason, evidence) {
  try {
    await Player.findByIdAndUpdate(playerId, {
      $push: {
        flags: {
          reason,
          evidence: JSON.stringify(evidence).slice(0, 500),
          flaggedAt: new Date(),
          reviewed: false,
        }
      }
    })
    console.warn(`[AntiCheat] Flagged ${playerId}: ${reason}`)
  } catch(e) { console.error('[AntiCheat] flagPlayer error:', e.message) }
}
module.exports.flagPlayer = flagPlayer

// ══════════════════════════════════════════════════════════════════
//  [AC-1] MULTI-ACCOUNT IP DETECTION
// ══════════════════════════════════════════════════════════════════

const _ipRegistry = new Map()  // ip → Set<playerId>

function registerIP(playerId, ip) {
  if (!ip || ip === '127.0.0.1' || ip === '::1') return
  if (!_ipRegistry.has(ip)) _ipRegistry.set(ip, new Set())
  _ipRegistry.get(ip).add(String(playerId))
}
module.exports.registerIP = registerIP

function multiAccountPvPMult(attackerIp, attackerId, defenderId) {
  if (!attackerIp) return 1.0
  const ipAccounts = _ipRegistry.get(attackerIp)
  if (!ipAccounts) return 1.0
  if (ipAccounts.has(String(defenderId))) {
    console.warn(`[AntiCheat AC-1] Shared IP fight: ${attackerId} → ${defenderId}`)
    return 0.0
  }
  return 1.0
}
module.exports.multiAccountPvPMult = multiAccountPvPMult

// ══════════════════════════════════════════════════════════════════
//  [AC-8] BEHAVIOR FINGERPRINTING (VPN bypass defence)
// ══════════════════════════════════════════════════════════════════
//
//  IP checks fail against VPNs. Behavior does not lie.
//  We track a fingerprint per player:
//    - Which hours of day they play (UTC hour buckets)
//    - Which targets they consistently attack
//    - Which crimes they run and in what order
//    - Action rate per session
//
//  Two accounts with >85% fingerprint overlap → likely same human.
//  We don't hard-block (false positive risk). We flag + apply mult.

const _behaviorProfiles = new Map()
// Shape: {
//   playerId: {
//     hourBuckets:    number[24],   // login activity per UTC hour
//     targetHistory:  string[],     // last 50 defender usernames
//     crimeSequence:  string[],     // last 30 crime IDs in order
//     actionRates:    number[],     // actions/minute per session
//     lastUpdated:    number,
//   }
// }

function updateBehaviorProfile(playerId, event) {
  const pid = String(playerId)
  if (!_behaviorProfiles.has(pid)) {
    _behaviorProfiles.set(pid, {
      hourBuckets:   new Array(24).fill(0),
      targetHistory: [],
      crimeSequence: [],
      actionRates:   [],
      lastUpdated:   Date.now(),
    })
  }
  const p = _behaviorProfiles.get(pid)
  p.lastUpdated = Date.now()

  if (event.type === 'pvp') {
    p.hourBuckets[new Date().getUTCHours()]++
    p.targetHistory.push(event.target)
    if (p.targetHistory.length > 50) p.targetHistory.shift()
  }

  if (event.type === 'crime') {
    p.hourBuckets[new Date().getUTCHours()]++
    p.crimeSequence.push(event.crimeId)
    if (p.crimeSequence.length > 30) p.crimeSequence.shift()
  }
}
module.exports.updateBehaviorProfile = updateBehaviorProfile

/**
 * Compare two behavior profiles. Returns similarity 0.0–1.0.
 * Called periodically by a background job, not per-request.
 */
function _profileSimilarity(a, b) {
  if (!a || !b) return 0

  // Hour overlap: cosine similarity on hour buckets
  const dotAB  = a.hourBuckets.reduce((s, v, i) => s + v * b.hourBuckets[i], 0)
  const magA   = Math.sqrt(a.hourBuckets.reduce((s, v) => s + v*v, 0))
  const magB   = Math.sqrt(b.hourBuckets.reduce((s, v) => s + v*v, 0))
  const hourSim = (magA && magB) ? dotAB / (magA * magB) : 0

  // Target overlap: Jaccard similarity
  const setA = new Set(a.targetHistory)
  const setB = new Set(b.targetHistory)
  const intersection = [...setA].filter(t => setB.has(t)).length
  const union = new Set([...setA, ...setB]).size
  const targetSim = union > 0 ? intersection / union : 0

  // Crime sequence overlap: Jaccard on unique crimes
  const crimeA = new Set(a.crimeSequence)
  const crimeB = new Set(b.crimeSequence)
  const crimeInter = [...crimeA].filter(c => crimeB.has(c)).length
  const crimeUnion = new Set([...crimeA, ...crimeB]).size
  const crimeSim = crimeUnion > 0 ? crimeInter / crimeUnion : 0

  // Weighted average: hours matter most, then targets
  return hourSim * 0.5 + targetSim * 0.35 + crimeSim * 0.15
}

/**
 * Periodic job: scan all profiles for suspicious similarity pairs.
 * Run every 6 hours. Flags pairs above 85% similarity.
 * Not called per-request — too expensive.
 */
async function runBehaviorAudit() {
  const SIMILARITY_THRESHOLD = 0.85
  const pids   = [..._behaviorProfiles.keys()]
  const flagged = new Set()

  for (let i = 0; i < pids.length; i++) {
    for (let j = i + 1; j < pids.length; j++) {
      const sim = _profileSimilarity(
        _behaviorProfiles.get(pids[i]),
        _behaviorProfiles.get(pids[j])
      )
      if (sim >= SIMILARITY_THRESHOLD) {
        const evidence = { similarity: sim.toFixed(3), pairB: pids[j] }
        if (!flagged.has(pids[i])) {
          await flagPlayer(pids[i], 'behavior_fingerprint_match', evidence)
          flagged.add(pids[i])
        }
        if (!flagged.has(pids[j])) {
          await flagPlayer(pids[j], 'behavior_fingerprint_match', { ...evidence, pairB: pids[i] })
          flagged.add(pids[j])
        }
      }
    }
  }

  console.log(`[AntiCheat AC-8] Behavior audit: ${flagged.size} accounts flagged from ${pids.length} profiles`)
}
module.exports.runBehaviorAudit = runBehaviorAudit

// ══════════════════════════════════════════════════════════════════
//  [AC-2] PVP TARGET FATIGUE (retained from v1)
// ══════════════════════════════════════════════════════════════════

const FATIGUE_CONFIG = {
  windowHours: 24,
  softCap:      3,
  hardCap:      8,
  zeroCap:     10,
}

function targetFatigueMult(attacker, defenderUsername) {
  const rivalry = (attacker.rivalries || []).find(r => r.username === defenderUsername)
  if (!rivalry) return { cashMult:1.0, xpMult:1.0, fatigued:false }

  const recentAttacks = rivalry.timesAttackedThem24h || 0
  if (recentAttacks < FATIGUE_CONFIG.softCap) return { cashMult:1.0, xpMult:1.0, fatigued:false }

  if (recentAttacks >= FATIGUE_CONFIG.zeroCap) {
    return { cashMult:0.0, xpMult:0.3, fatigued:true, reason:'Target exhausted' }
  }

  const range = FATIGUE_CONFIG.hardCap - FATIGUE_CONFIG.softCap
  const over  = recentAttacks - FATIGUE_CONFIG.softCap
  const mult  = Math.max(0.1, 1.0 - (over / range) * 0.9)
  return { cashMult:mult, xpMult:Math.max(0.5, mult), fatigued:true,
    reason:`Diminishing returns (${recentAttacks} attacks today)` }
}
module.exports.targetFatigueMult = targetFatigueMult

function incrementTargetAttacks(attacker, defenderUsername) {
  const rivalry = (attacker.rivalries || []).find(r => r.username === defenderUsername)
  if (!rivalry) return
  rivalry.timesAttackedThem24h = (rivalry.timesAttackedThem24h || 0) + 1
  rivalry.lastAttackAt = new Date()
  attacker.markModified('rivalries')
}
module.exports.incrementTargetAttacks = incrementTargetAttacks

async function resetTargetFatigue() {
  const players = await Player.find({ 'rivalries.0': { $exists: true } }).select('_id rivalries')
  const bulk = players.map(p => {
    p.rivalries.forEach(r => { r.timesAttackedThem24h = 0 })
    return { updateOne: { filter:{ _id:p._id }, update:{ $set:{ rivalries:p.rivalries } } } }
  })
  if (bulk.length) await Player.bulkWrite(bulk)
  console.log(`[AntiCheat AC-2] Target fatigue reset for ${bulk.length} players`)
}
module.exports.resetTargetFatigue = resetTargetFatigue

// ══════════════════════════════════════════════════════════════════
//  [AC-9] COORDINATED PVP RING DETECTION
// ══════════════════════════════════════════════════════════════════
//
//  Target fatigue only tracks A→B pairs. A ring (A→B, B→C, C→A)
//  evades it. We detect rings by tracking a fight graph and finding
//  clusters of accounts that fight exclusively within the group.
//
//  Ring signal: if >70% of a player's fights in 24h are within
//  a group of N players who also fight only within that group.

const _fightGraph = new Map()
// Shape: { playerId: Set<opponentId> (last 24h) }

function recordFight(attackerId, defenderId) {
  const a = String(attackerId), d = String(defenderId)
  if (!_fightGraph.has(a)) _fightGraph.set(a, new Set())
  if (!_fightGraph.has(d)) _fightGraph.set(d, new Set())
  _fightGraph.get(a).add(d)
  _fightGraph.get(d).add(a)
}
module.exports.recordFight = recordFight

/**
 * Detect if this attacker is in a PvP ring.
 * Returns reward multiplier for ring members.
 * 1.0 = clean, 0.2 = ring detected.
 */
function pvpRingMult(attackerId) {
  const RING_MIN_SIZE      = 3    // need at least 3 people to be a ring
  const RING_INSULAR_RATIO = 0.7  // 70%+ fights within group = ring
  const RING_REWARD_MULT   = 0.2

  const a   = String(attackerId)
  const nbr = _fightGraph.get(a)
  if (!nbr || nbr.size < RING_MIN_SIZE) return 1.0

  // For each neighbour, check what fraction of their fights are within this group
  const group   = new Set([a, ...nbr])
  let   inGroup = 0, total = 0

  for (const member of group) {
    const memberNbr = _fightGraph.get(member)
    if (!memberNbr) continue
    for (const opp of memberNbr) {
      total++
      if (group.has(opp)) inGroup++
    }
  }

  const insularity = total > 0 ? inGroup / total : 0

  if (insularity >= RING_INSULAR_RATIO) {
    console.warn(`[AntiCheat AC-9] PvP ring detected: ${[...group].join(',')} insularity=${insularity.toFixed(2)}`)
    return RING_REWARD_MULT
  }

  return 1.0
}
module.exports.pvpRingMult = pvpRingMult

// Clear fight graph daily
async function resetFightGraph() {
  _fightGraph.clear()
  console.log('[AntiCheat AC-9] Fight graph reset')
}
module.exports.resetFightGraph = resetFightGraph

// ══════════════════════════════════════════════════════════════════
//  [AC-3] ECONOMY MANIPULATION CAP (per-player, retained)
// ══════════════════════════════════════════════════════════════════

const ECONOMY_CAPS = {
  maxVolumePerPlayerPerHour: 20,
  minTransactionValue:       1000,
}

const _playerVolume = new Map()

function effectiveMarketInfluence(playerId, itemId, quantity, transactionValue) {
  if (transactionValue < ECONOMY_CAPS.minTransactionValue) return 0

  const pid = String(playerId)
  const now = Date.now()
  if (!_playerVolume.has(pid)) _playerVolume.set(pid, {})
  const pv = _playerVolume.get(pid)

  if (!pv[itemId] || now - pv[itemId].windowStart > 3600000) {
    pv[itemId] = { count:0, windowStart:now }
  }

  const remaining = Math.max(0, ECONOMY_CAPS.maxVolumePerPlayerPerHour - pv[itemId].count)
  const effective = Math.min(remaining, quantity)
  pv[itemId].count += effective
  return effective
}
module.exports.effectiveMarketInfluence = effectiveMarketInfluence

// ══════════════════════════════════════════════════════════════════
//  [AC-10] CLUSTER ECONOMY DETECTION
// ══════════════════════════════════════════════════════════════════
//
//  Players split trades across alts to bypass per-player caps.
//  We track a trade graph: who buys from whom.
//  If a cluster of accounts exclusively trades within itself,
//  their collective volume is counted as one player's volume.

const _tradeGraph = new Map()
// Shape: { sellerId: Map<buyerId, totalValue> }

function recordTrade(sellerId, buyerId, value) {
  const s = String(sellerId), b = String(buyerId)
  if (s === b) return  // self-trade already blocked upstream
  if (!_tradeGraph.has(s)) _tradeGraph.set(s, new Map())
  const buyerMap = _tradeGraph.get(s)
  buyerMap.set(b, (buyerMap.get(b) || 0) + value)
}
module.exports.recordTrade = recordTrade

/**
 * Check if this trade is within a cluster.
 * If the buyer and seller are in a trading cluster,
 * return a volume multiplier of 0 (don't count toward price index).
 *
 * @returns {number} 0 (ignore) or 1 (count normally)
 */
function clusterTradeMult(sellerId, buyerId) {
  const CLUSTER_THRESHOLD = 0.8  // 80%+ of trades within group = cluster

  const s = String(sellerId), b = String(buyerId)
  const sellerBuyers = _tradeGraph.get(s)
  if (!sellerBuyers || sellerBuyers.size < 2) return 1

  // Check if buyer accounts for >80% of seller's total trade value
  const totalSellerValue = [...sellerBuyers.values()].reduce((a, v) => a + v, 0)
  const buyerValue       = sellerBuyers.get(b) || 0
  const concentration    = totalSellerValue > 0 ? buyerValue / totalSellerValue : 0

  if (concentration >= CLUSTER_THRESHOLD) {
    console.warn(`[AntiCheat AC-10] Trade cluster: ${s} → ${b} (${Math.round(concentration*100)}% concentration)`)
    return 0  // don't count this trade in price index
  }

  return 1
}
module.exports.clusterTradeMult = clusterTradeMult

// ══════════════════════════════════════════════════════════════════
//  [AC-4] CONSUMABLE STACKING (retained)
// ══════════════════════════════════════════════════════════════════

const CONSUMABLE_CATEGORIES = {
  nerve_refill:       'resource',
  energy_boost:       'resource',
  bust_immunity:      'crime_shield',
  combat_boost:       'combat',
  heat_reduction:     'heat',
  crime_tier3_access: 'crime_access',
}

const CATEGORY_FIELDS = {
  resource:      null,
  crime_shield:  'bustImmunity',
  combat:        'combatBoost',
  heat:          null,
  crime_access:  'crimeTier3Until',
}

function canUseConsumable(player, consumableDef) {
  const category = CONSUMABLE_CATEGORIES[consumableDef.effect]
  if (!category) return { allowed:true }
  const field = CATEGORY_FIELDS[category]
  if (!field) return { allowed:true }

  if (category === 'combat') {
    const active = player.combatBoost?.expiresAt && new Date(player.combatBoost.expiresAt) > new Date()
    if (active) return { allowed:false, reason:'A combat boost is already active.' }
  }
  if (category === 'crime_shield') {
    if (player.bustImmunity) return { allowed:false, reason:'Bust immunity already active.' }
  }
  if (category === 'crime_access') {
    const active = player.crimeTier3Until && new Date(player.crimeTier3Until) > new Date()
    if (active) return { allowed:false, reason:'Crime tier-3 access already active.' }
  }
  return { allowed:true }
}
module.exports.canUseConsumable = canUseConsumable

// ══════════════════════════════════════════════════════════════════
//  [AC-11] CONSUMABLE TIMING LOCK
// ══════════════════════════════════════════════════════════════════
//
//  Without a timing lock, a player can:
//  1. Use war drum (combat +15%)
//  2. Instantly fire the attack before any risk window
//
//  Fix: track when a combat consumable was activated.
//  Attack routes check if enough time has passed.
//  The window is short (10s) — enough to prevent scripted instant-bursts,
//  not enough to inconvenience normal players.

const TIMING_LOCK_MS = 10000  // 10 seconds
const _consumableActivation = new Map()
// Shape: { playerId+category: activatedAt (ms) }

function recordConsumableActivation(playerId, category) {
  _consumableActivation.set(String(playerId) + ':' + category, Date.now())
}
module.exports.recordConsumableActivation = recordConsumableActivation

/**
 * Check if a combat action is attempted too quickly after a buff.
 * Returns { allowed: bool, waitMs?: number }
 */
function checkConsumableTiming(playerId, category) {
  const key       = String(playerId) + ':' + category
  const activated = _consumableActivation.get(key)
  if (!activated) return { allowed:true }

  const elapsed = Date.now() - activated
  if (elapsed < TIMING_LOCK_MS) {
    return {
      allowed: false,
      waitMs:  TIMING_LOCK_MS - elapsed,
      reason:  `Wait ${Math.ceil((TIMING_LOCK_MS - elapsed) / 1000)}s after activating a buff before acting`,
    }
  }
  return { allowed:true }
}
module.exports.checkConsumableTiming = checkConsumableTiming

// ══════════════════════════════════════════════════════════════════
//  [AC-5 v2] STATISTICAL AFK VARIANCE (jitter-resistant)
// ══════════════════════════════════════════════════════════════════
//
//  v1 checked last 10 actions. A script that adds ±500ms random
//  jitter will pass the CV check easily.
//
//  v2 tracks a long-run rolling buffer (50 actions) and checks:
//  1. Short-run CV (last 10) — catches naive scripts
//  2. Long-run variance — humans naturally drift; scripts have
//     stable variance even with jitter added
//  3. Min-interval floor — any burst <3s is still flagged
//  4. Autocorrelation of intervals — human intervals have low
//     correlation; jittered scripts have higher autocorrelation
//     because jitter is bounded by script params.

const AFK_CONFIG = {
  shortWindow:   10,
  longWindow:    50,
  shortCVThresh: 0.15,  // CV below this = basic script
  longCVThresh:  0.08,  // long-run CV below this = jitter script
  autocorrThresh: 0.65, // autocorrelation above this = scripted
  minInterval:   3000,
}

const _actionTimings = new Map()  // playerId → number[] (timestamps, max longWindow+1)

function recordActionTiming(playerId) {
  const pid = String(playerId)
  if (!_actionTimings.has(pid)) _actionTimings.set(pid, [])
  const times = _actionTimings.get(pid)
  times.push(Date.now())
  if (times.length > AFK_CONFIG.longWindow + 1) times.shift()
}
module.exports.recordActionTiming = recordActionTiming

function _computeIntervals(times) {
  const intervals = []
  for (let i = 1; i < times.length; i++) intervals.push(times[i] - times[i-1])
  return intervals
}

function _cv(intervals) {
  if (!intervals.length) return 1
  const mean   = intervals.reduce((a,b) => a+b, 0) / intervals.length
  const stddev = Math.sqrt(intervals.reduce((s,v) => s + Math.pow(v-mean,2), 0) / intervals.length)
  return mean > 0 ? stddev / mean : 1
}

function _autocorr(intervals) {
  // Lag-1 autocorrelation
  if (intervals.length < 3) return 0
  const mean = intervals.reduce((a,b)=>a+b,0) / intervals.length
  const diffs = intervals.map(v => v - mean)
  const num = diffs.slice(0,-1).reduce((s,v,i) => s + v * diffs[i+1], 0)
  const den = diffs.reduce((s,v) => s + v*v, 0)
  return den > 0 ? num / den : 0
}

function checkAFKPattern(playerId) {
  const pid   = String(playerId)
  const times = _actionTimings.get(pid)
  if (!times || times.length < AFK_CONFIG.shortWindow) return { suspicious:false }

  const allIntervals   = _computeIntervals(times)
  const shortIntervals = allIntervals.slice(-AFK_CONFIG.shortWindow)

  // Check 1: minimum interval burst
  if (shortIntervals.some(t => t < AFK_CONFIG.minInterval)) {
    return { suspicious:true, reason:'sub-3s burst', score:'burst' }
  }

  // Check 2: short-run CV
  const shortCV = _cv(shortIntervals)
  if (shortCV < AFK_CONFIG.shortCVThresh) {
    return { suspicious:true, reason:`low CV (${shortCV.toFixed(3)})`, score:'short_cv' }
  }

  // Check 3: long-run CV (detects jitter-added scripts)
  if (allIntervals.length >= AFK_CONFIG.longWindow - 1) {
    const longCV = _cv(allIntervals)
    if (longCV < AFK_CONFIG.longCVThresh) {
      return { suspicious:true, reason:`stable long-run variance (cv=${longCV.toFixed(3)})`, score:'long_cv' }
    }

    // Check 4: autocorrelation (detects bounded jitter)
    const ac = _autocorr(allIntervals)
    if (ac > AFK_CONFIG.autocorrThresh) {
      return { suspicious:true, reason:`high autocorrelation (${ac.toFixed(3)})`, score:'autocorr' }
    }
  }

  return { suspicious:false }
}

async function afkRewardMult(playerId) {
  const check = checkAFKPattern(playerId)
  if (!check.suspicious) return 1.0

  const player = await Player.findById(playerId).select('afkScore')
  if (!player) return 1.0

  const score = (player.afkScore || 0) + 1
  await Player.findByIdAndUpdate(playerId, { $inc:{ afkScore:1 } })

  if (score >= 5) {
    await flagPlayer(playerId, 'afk_pattern', { score, reason:check.reason })
    return 0.0
  }

  return score >= 3 ? 0.1 : 0.5
}
module.exports.afkRewardMult = afkRewardMult

// ══════════════════════════════════════════════════════════════════
//  [AC-6] GANG ABUSE (retained + extended)
// ══════════════════════════════════════════════════════════════════

const GANG_CONFIG = {
  joinCooldownHours:  2,
  minMembershipDays:  1,
  loyaltyWindow:      7,
}

function canJoinGang(player) {
  if (!player.lastGangLeaveAt) return { allowed:true }
  const hoursSinceLeave = (Date.now() - new Date(player.lastGangLeaveAt).getTime()) / 3600000
  if (hoursSinceLeave < GANG_CONFIG.joinCooldownHours) {
    const minsLeft = Math.ceil((GANG_CONFIG.joinCooldownHours - hoursSinceLeave) * 60)
    return { allowed:false, reason:`Gang join cooldown: ${minsLeft} minutes remaining` }
  }
  return { allowed:true }
}
module.exports.canJoinGang = canJoinGang

function canWithdrawVault(player, gang) {
  const joined = (gang.members || []).find(m => m.playerId?.toString() === player._id?.toString())
  if (!joined?.joinedAt) return { allowed:true }
  const daysMember = (Date.now() - new Date(joined.joinedAt).getTime()) / 86400000
  if (daysMember < GANG_CONFIG.minMembershipDays) {
    const hoursLeft = Math.ceil((GANG_CONFIG.minMembershipDays - daysMember) * 24)
    return { allowed:false, reason:`Must be a member for ${hoursLeft} more hours to withdraw` }
  }
  return { allowed:true }
}
module.exports.canWithdrawVault = canWithdrawVault

function gangLoyaltyScore(player, gang) {
  if (!player) return 0
  const joined = (gang?.members || []).find(m => m.playerId?.toString() === player._id?.toString())
  const daysAsMember = joined?.joinedAt
    ? Math.min(30, (Date.now() - new Date(joined.joinedAt).getTime()) / 86400000) : 0
  const ws  = player.weeklyStats || {}
  const pts = Math.min(30, (ws.crimesCommitted || 0) * 0.5)
            + Math.min(30, (ws.pvpWins || 0) * 2)
            + Math.min(20, (ws.gangContributions || 0) * 5)
            + Math.min(20, daysAsMember * 0.67)
  return Math.min(100, Math.round(pts))
}
module.exports.gangLoyaltyScore = gangLoyaltyScore

// ══════════════════════════════════════════════════════════════════
//  [AC-12] GANG CONTRACT GRIEFING VALIDATION
// ══════════════════════════════════════════════════════════════════
//
//  Players join a contract, let it execute, then don't actually
//  have the resources they had when they joined.
//  Re-validate all members right before execution resolves.

/**
 * Validate all contract members are still valid to participate.
 * Returns { valid: bool, invalidMembers: string[] }
 */
async function validateContractMembers(contractMembers, contract) {
  const invalid = []
  for (const m of contractMembers) {
    const player = await Player.findById(m.playerId)
      .select('gang nerve hospitalUntil jailUntil lastActivity')
    if (!player) { invalid.push(m.username + ' (not found)'); continue }

    // Must still be in the same gang
    if (!player.gang || player.gang === 'NONE') {
      invalid.push(m.username + ' (left gang)'); continue
    }

    // Must not be in hospital or jail
    if (player.hospitalUntil && new Date(player.hospitalUntil) > new Date()) {
      invalid.push(m.username + ' (hospitalized)'); continue
    }
    if (player.jailUntil && new Date(player.jailUntil) > new Date()) {
      invalid.push(m.username + ' (jailed)'); continue
    }

    // Must have been active recently (not AFK since joining)
    const minsInactive = (Date.now() - new Date(player.lastActivity || 0).getTime()) / 60000
    if (minsInactive > 30) {
      invalid.push(m.username + ' (AFK)'); continue
    }
  }

  return { valid: invalid.length === 0, invalidMembers: invalid }
}
module.exports.validateContractMembers = validateContractMembers

// ══════════════════════════════════════════════════════════════════
//  [AC-7] EVENT SNIPING (retained)
// ══════════════════════════════════════════════════════════════════

const EVENT_PARTICIPATION_CONFIG = {
  fullBonusMinSessions: 3,
  partialBonus:         0.5,
}

function eventParticipationMult(player) {
  const sessions = player.weeklyStats?.sessionCount || 0
  return sessions >= EVENT_PARTICIPATION_CONFIG.fullBonusMinSessions ? 1.0
    : EVENT_PARTICIPATION_CONFIG.partialBonus
}
module.exports.eventParticipationMult = eventParticipationMult

async function recordSession(playerId) {
  await Player.findByIdAndUpdate(playerId, { $inc:{ 'weeklyStats.sessionCount':1 } })
}
module.exports.recordSession = recordSession

// ══════════════════════════════════════════════════════════════════
//  [AC-13] DYNAMIC EVENT SCALING
// ══════════════════════════════════════════════════════════════════
//
//  During bonus events (conflict_window, price_surge) coordinated
//  groups spike activity to extract maximum value.
//  We track actions-per-minute during an event. If activity exceeds
//  a baseline multiplier, the event bonus decays toward 1.0.
//
//  Honest players feel no change. Coordinated groups see the bonus
//  shrink as the spike is detected.

const _eventActivity = {
  count:     0,
  windowStart: Date.now(),
  currentMult: 1.0,
}

const EVENT_SCALING = {
  baselineActionsPerMin: 50,   // expected normal activity during event
  spikeMultiplier:        3.0, // spike = 3× baseline
  decayRate:              0.1, // mult decays by 10% per spike tick
  minMult:                0.5, // floor: bonus can't go below 50% of original
}

function recordEventAction() {
  _eventActivity.count++
  const elapsedMins = (Date.now() - _eventActivity.windowStart) / 60000
  if (elapsedMins >= 1) {
    const apm      = _eventActivity.count / elapsedMins
    const spike    = apm / EVENT_SCALING.baselineActionsPerMin
    if (spike >= EVENT_SCALING.spikeMultiplier) {
      _eventActivity.currentMult = Math.max(
        EVENT_SCALING.minMult,
        _eventActivity.currentMult * (1 - EVENT_SCALING.decayRate)
      )
      console.log(`[AntiCheat AC-13] Event spike detected (${apm.toFixed(0)} apm) → mult=${_eventActivity.currentMult.toFixed(2)}`)
    }
    _eventActivity.count       = 0
    _eventActivity.windowStart = Date.now()
  }
}

function getEventScaleMult() { return _eventActivity.currentMult }

function resetEventScaling() {
  _eventActivity.count       = 0
  _eventActivity.windowStart = Date.now()
  _eventActivity.currentMult = 1.0
}
module.exports.recordEventAction   = recordEventAction
module.exports.getEventScaleMult   = getEventScaleMult
module.exports.resetEventScaling   = resetEventScaling

// ══════════════════════════════════════════════════════════════════
//  [AC-15] PROGRESSIVE WEALTH TAX (economy sink)
// ══════════════════════════════════════════════════════════════════
//
//  Top players accumulate infinite wealth even with upkeep.
//  Progressive tax is the standard MMO fix: the more you hoard,
//  the more it costs to hold it. Applied weekly by cron.
//
//  Brackets (weekly, on liquid cash only — invested cash is exempt):
//    <$500K:    0% tax (no penalty for mid-game players)
//    $500K–$2M: 1% per week
//    $2M–$10M:  3% per week
//    >$10M:     6% per week
//
//  Tax is soft: it's applied to liquid cash only, not investments
//  or vault deposits. This pushes wealthy players to keep money
//  working (invested, in vault, spent on upkeep) rather than sitting.

const WEALTH_TAX_BRACKETS = [
  { threshold: 10_000_000, rate: 0.06 },
  { threshold:  2_000_000, rate: 0.03 },
  { threshold:    500_000, rate: 0.01 },
  { threshold:          0, rate: 0.00 },
]

function getWealthTaxRate(liquidCash) {
  for (const bracket of WEALTH_TAX_BRACKETS) {
    if (liquidCash >= bracket.threshold) return bracket.rate
  }
  return 0
}

async function runWealthTax() {
  // Only apply to players with significant liquid cash
  const players = await Player.find({ cash: { $gte: 500_000 } })
    .select('_id username cash activeInvestment')

  const bulk = []
  let totalCollected = 0

  for (const p of players) {
    // Exempt invested cash
    const investedAmt = p.activeInvestment?.amount || 0
    const liquidCash  = Math.max(0, (p.cash || 0) - investedAmt)
    const rate        = getWealthTaxRate(liquidCash)
    if (rate === 0) continue

    const tax = Math.floor(liquidCash * rate)
    if (tax <= 0) continue

    totalCollected += tax
    bulk.push({
      updateOne: {
        filter: { _id: p._id },
        update: { $inc: { cash: -tax } }
      }
    })
  }

  if (bulk.length) await Player.bulkWrite(bulk)
  console.log(`[AntiCheat AC-15] Wealth tax collected $${totalCollected.toLocaleString()} from ${bulk.length} players`)
  return { playersAffected: bulk.length, totalCollected }
}
module.exports.runWealthTax  = runWealthTax
module.exports.getWealthTaxRate = getWealthTaxRate

// ══════════════════════════════════════════════════════════════════
//  CRON SCHEDULE (add to server.js)
// ══════════════════════════════════════════════════════════════════
//
//  Every 6h:   runBehaviorAudit()
//  Every 24h:  resetTargetFatigue(), resetFightGraph()
//  Every 24h:  resetEventScaling() (after event ends)
//  Sunday:     runWealthTax()
//
// ══════════════════════════════════════════════════════════════════
//  WIRE-UP ADDITIONS (on top of v1 wiring)
// ══════════════════════════════════════════════════════════════════
//
//  In /combat/attack:
//    updateBehaviorProfile(req.playerId, { type:'pvp', target:defender.username })
//    recordFight(req.playerId, defender._id)
//    const ringMult = pvpRingMult(req.playerId)
//    // cashStolen *= ringMult, xpGained *= ringMult
//
//  In /crime/run:
//    updateBehaviorProfile(req.playerId, { type:'crime', crimeId })
//
//  In /consumable/use (after applying effect):
//    const cat = CONSUMABLE_CATEGORIES[def.effect]
//    if (cat) recordConsumableActivation(req.playerId, cat)
//
//  In /combat/attack (before fight resolves):
//    const timingCheck = checkConsumableTiming(req.playerId, 'combat')
//    if (!timingCheck.allowed) return res.status(429).json({ error: timingCheck.reason })
//
//  In /gang/contracts/execute (before resolution):
//    const { valid, invalidMembers } = await validateContractMembers(ac.members, contract)
//    if (!valid) return res.status(400).json({ error:'Members ineligible: ' + invalidMembers.join(', ') })
//
//  In /market/buy (in recordTransaction call):
//    const clusterMult = clusterTradeMult(listing.seller, req.playerId)
//    // effectiveQty *= clusterMult (can be 0)
//    recordTrade(listing.seller, req.playerId, listing.price)
//
//  During event reward calculation:
//    recordEventAction()
//    const scaleMult = getEventScaleMult()
//    // eventBonus *= scaleMult

module.exports = {
  // v1
  registerIP, multiAccountPvPMult, flagPlayer,
  targetFatigueMult, incrementTargetAttacks, resetTargetFatigue,
  effectiveMarketInfluence,
  canUseConsumable,
  recordActionTiming, afkRewardMult,
  canJoinGang, canWithdrawVault, gangLoyaltyScore,
  eventParticipationMult, recordSession,
  // v2
  updateBehaviorProfile, runBehaviorAudit,
  recordFight, pvpRingMult, resetFightGraph,
  recordTrade, clusterTradeMult,
  recordConsumableActivation, checkConsumableTiming,
  validateContractMembers,
  recordEventAction, getEventScaleMult, resetEventScaling,
  runWealthTax, getWealthTaxRate,
}
