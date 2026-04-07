'use strict'
// ─────────────────────────────────────────────────────────────────
//  routes/objectives.js  (server)  +  objectives-panel.js (client)
//
//  DAILY OBJECTIVES ENGINE
//  Purpose: push players into conflict every day, regardless of path.
//
//  Design rules:
//  - 3 objectives per day, reset at midnight UTC
//  - At least 1 must involve conflict (PvP or gang war)
//  - Path-specific objectives give bonus rewards
//  - Objectives are served by the server, not randomly picked client-side
//  - Completion verified server-side — no client claiming rewards
//
//  SERVER SECTION: route + objective generation
//  CLIENT SECTION: objectives-panel.js UI
// ─────────────────────────────────────────────────────────────────

// ══════════════════════════════════════════════════════════════════
//  SERVER — routes/objectives.js
// ══════════════════════════════════════════════════════════════════
const express = require('express')
const router  = express.Router()
const { Player } = require('./database/models')

// ── OBJECTIVE POOL ──────────────────────────────────────────────
// Each objective has:
//   id, label, desc, type, target (count), reward { cash, xp, rep }
//   path: null = all paths | 'GHOST'|'ENFORCER'|'KINGPIN' = path-exclusive bonus
//   conflict: true = this objective forces player interaction
const OBJECTIVE_POOL = {

  // ── COMBAT (conflict=true) ──────────────────────────────────
  win_fights_3: {
    id:'win_fights_3', label:'Street Justice',
    desc:'Win 3 fights today',
    type:'pvp_wins', target:3, conflict:true,
    reward:{ cash:15000, xp:200, rep:30 },
  },
  win_fights_1: {
    id:'win_fights_1', label:'First Blood',
    desc:'Win 1 fight',
    type:'pvp_wins', target:1, conflict:true,
    reward:{ cash:5000, xp:80, rep:10 },
  },
  beat_stronger: {
    id:'beat_stronger', label:'Punch Up',
    desc:'Beat someone with higher power than you',
    type:'pvp_upset', target:1, conflict:true,
    reward:{ cash:20000, xp:350, rep:50 },
  },
  revenge_complete: {
    id:'revenge_complete', label:'Payback',
    desc:'Complete a revenge fight',
    type:'pvp_revenge', target:1, conflict:true,
    reward:{ cash:25000, xp:400, rep:60 },
  },
  district_raid: {
    id:'district_raid', label:'Territory Threat',
    desc:'Raid an enemy district',
    type:'district_raids', target:1, conflict:true,
    path:'GHOST',
    reward:{ cash:18000, xp:250, rep:40 },
    bonusReward:{ cash:10000, xp:100 },
  },
  attack_war_zone: {
    id:'attack_war_zone', label:'War Effort',
    desc:'Win a fight while your gang is at war',
    type:'war_kills', target:1, conflict:true,
    reward:{ cash:20000, xp:300, rep:45 },
  },

  // ── CRIMES ──────────────────────────────────────────────────
  crimes_5: {
    id:'crimes_5', label:'Crime Spree',
    desc:'Commit 5 crimes',
    type:'crimes', target:5,
    reward:{ cash:8000, xp:120, rep:15 },
  },
  crimes_10: {
    id:'crimes_10', label:'Career Criminal',
    desc:'Commit 10 crimes',
    type:'crimes', target:10,
    reward:{ cash:18000, xp:250, rep:25 },
  },
  tier2_crime: {
    id:'tier2_crime', label:'Mid-Level Hustle',
    desc:'Commit a Tier 2 crime (mugging, carjack, or higher)',
    type:'crimes_tier2', target:3,
    reward:{ cash:12000, xp:180, rep:20 },
  },
  ghost_crime: {
    id:'ghost_crime', label:'Professional Job',
    desc:'Complete a Tier 3 Ghost-exclusive crime',
    type:'crimes_ghost', target:1,
    path:'GHOST',
    reward:{ cash:30000, xp:500, rep:80 },
    bonusReward:{ cash:20000, xp:200 },
  },
  no_bust: {
    id:'no_bust', label:'Clean Run',
    desc:'Commit 5 crimes without getting busted',
    type:'crimes_clean', target:5,
    reward:{ cash:14000, xp:200, rep:20 },
  },

  // ── ECONOMY ─────────────────────────────────────────────────
  earn_50k: {
    id:'earn_50k', label:'Money Maker',
    desc:'Earn $50,000 from any source today',
    type:'income', target:50000,
    reward:{ cash:10000, xp:150, rep:10 },
  },
  earn_200k: {
    id:'earn_200k', label:'Big Earner',
    desc:'Earn $200,000 today',
    type:'income', target:200000,
    reward:{ cash:25000, xp:350, rep:30 },
  },
  collect_territory: {
    id:'collect_territory', label:'Tribute Collection',
    desc:'Collect territory income',
    type:'territory_collect', target:1,
    reward:{ cash:5000, xp:60, rep:5 },
  },
  market_sell: {
    id:'market_sell', label:'Moving Product',
    desc:'Sell an item on the marketplace',
    type:'market_sells', target:1,
    reward:{ cash:8000, xp:100, rep:8 },
  },
  fund_district: {
    id:'fund_district', label:'Capital Investment',
    desc:'Fund a territory zone ($50K)',
    type:'zone_funded', target:1,
    path:'KINGPIN',
    reward:{ cash:40000, xp:600, rep:100 },
    bonusReward:{ cash:30000, xp:300 },
  },
  collect_bounty: {
    id:'collect_bounty', label:'Bounty Hunter',
    desc:'Collect a bounty from the board',
    type:'bounties_collected', target:1,
    path:'ENFORCER',
    reward:{ cash:35000, xp:500, rep:90 },
    bonusReward:{ cash:25000, xp:250 },
  },

  // ── SOCIAL/GANG ─────────────────────────────────────────────
  vault_deposit: {
    id:'vault_deposit', label:'Gang Loyalty',
    desc:'Deposit $10,000+ into the gang vault',
    type:'vault_deposits', target:10000,
    reward:{ cash:8000, xp:100, rep:15 },
  },
  war_declaration: {
    id:'war_declaration', label:'Warmonger',
    desc:'Participate in 3 gang war attacks',
    type:'war_attacks', target:3, conflict:true,
    reward:{ cash:22000, xp:320, rep:50 },
  },

  // ── TRAINING ────────────────────────────────────────────────
  train_3: {
    id:'train_3', label:'Grind',
    desc:'Train 3 stats at the gym',
    type:'gym_sessions', target:3,
    reward:{ cash:3000, xp:80, rep:5 },
  },
}

// ── DAILY OBJECTIVE SELECTION ────────────────────────────────
// Server picks 3 objectives per player per day.
// Rules:
//   1. Always include at least 1 conflict objective
//   2. Include 1 path-specific objective if player has a path
//   3. Scale difficulty to player level
function selectDailyObjectives(player) {
  const path    = player.specializationPath || 'NONE'
  const level   = player.level || 1
  const pool    = Object.values(OBJECTIVE_POOL)
  const today   = new Date().toISOString().slice(0, 10)  // YYYY-MM-DD
  const seed    = parseInt(today.replace(/-/g,'')) + (player._id?.toString?.().charCodeAt(0) || 0)

  // Seeded shuffle so same player sees same objectives all day
  function seededRand(n, offset) {
    return ((seed + offset * 13) * 7919) % n
  }

  // Eligible pools
  const conflictPool = pool.filter(o => o.conflict && (!o.path || o.path === path))
  const pathPool     = pool.filter(o => o.path === path)
  const generalPool  = pool.filter(o => !o.conflict && !o.path)

  // Difficulty filter: low level = simpler targets
  function levelOk(o) {
    if (level < 5)  return o.type === 'crimes' || o.type === 'pvp_wins' && o.target <= 1 || o.type === 'gym_sessions'
    if (level < 15) return o.type !== 'crimes_ghost' && o.id !== 'earn_200k' && o.id !== 'beat_stronger'
    return true
  }

  const eligible = {
    conflict: conflictPool.filter(levelOk),
    path:     pathPool.filter(levelOk),
    general:  generalPool.filter(levelOk),
  }

  const chosen = []
  const used   = new Set()

  function pick(arr, offset) {
    if (!arr.length) return null
    const i = seededRand(arr.length, offset)
    for (let j = 0; j < arr.length; j++) {
      const o = arr[(i + j) % arr.length]
      if (!used.has(o.id)) { used.add(o.id); return o }
    }
    return null
  }

  // Slot 1: conflict
  const c1 = pick(eligible.conflict, 0)
  if (c1) chosen.push(c1)

  // Slot 2: path-specific or general
  const c2 = path !== 'NONE' ? pick(eligible.path, 1) : null
  if (c2) chosen.push(c2)
  else {
    const c2g = pick(eligible.general, 1)
    if (c2g) chosen.push(c2g)
  }

  // Slot 3: general (different from above)
  const c3 = pick(eligible.general, 2)
  if (c3) chosen.push(c3)

  // Ensure we always have 3
  while (chosen.length < 3) {
    const fallback = pick(pool.filter(o => !used.has(o.id)), chosen.length * 100)
    if (fallback) chosen.push(fallback)
    else break
  }

  return chosen
}

// ── GET DAILY OBJECTIVES ────────────────────────────────────
router.get('/objectives/daily', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
      .select('level specializationPath _id dailyObjectives')
    if (!player) return res.status(404).json({ error: 'Not found' })

    const today = new Date().toISOString().slice(0, 10)

    // Check if we already have today's objectives
    if (player.dailyObjectives?.date === today) {
      return res.json({
        date:       today,
        objectives: player.dailyObjectives.list,
        progress:   player.dailyObjectives.progress || {},
      })
    }

    // Generate fresh objectives for today
    const selected = selectDailyObjectives(player)

    player.dailyObjectives = {
      date:     today,
      list:     selected.map(o => ({ ...o })),
      progress: {},
      claimed:  {},
    }
    player.markModified('dailyObjectives')
    await player.save()

    res.json({
      date:       today,
      objectives: selected,
      progress:   {},
    })
  } catch (err) {
    console.error('[Objectives]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ── CLAIM REWARD ────────────────────────────────────────────
router.post('/objectives/claim/:id', async (req, res) => {
  try {
    const { id } = req.params
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })

    const today = new Date().toISOString().slice(0, 10)
    if (player.dailyObjectives?.date !== today) {
      return res.status(400).json({ error: 'Objectives expired — refresh to get today\'s' })
    }

    const obj = (player.dailyObjectives?.list || []).find(o => o.id === id)
    if (!obj) return res.status(404).json({ error: 'Objective not found' })

    if (player.dailyObjectives.claimed?.[id]) {
      return res.status(400).json({ error: 'Already claimed' })
    }

    // Verify progress meets target
    const progress = (player.dailyObjectives.progress || {})[id] || 0
    if (progress < obj.target) {
      return res.status(400).json({
        error: `Not complete — progress: ${progress}/${obj.target}`,
        progress, target: obj.target,
      })
    }

    // Apply rewards
    const isPathMatch = obj.path && obj.path === player.specializationPath
    const reward = obj.reward
    const bonus  = isPathMatch && obj.bonusReward ? obj.bonusReward : { cash:0, xp:0 }

    player.cash       = (player.cash || 0) + reward.cash + (bonus.cash || 0)
    player.xp         = (player.xp   || 0) + reward.xp   + (bonus.xp   || 0)
    player.reputation = (player.reputation || 0) + (reward.rep || 0)

    player.dailyObjectives.claimed = player.dailyObjectives.claimed || {}
    player.dailyObjectives.claimed[id] = Date.now()
    player.markModified('dailyObjectives')

    await player.save()

    res.json({
      ok:         true,
      rewardCash: reward.cash + (bonus.cash || 0),
      rewardXp:   reward.xp   + (bonus.xp   || 0),
      bonusApplied: isPathMatch && !!obj.bonusReward,
      player:     player.toPrivateJSON(),
    })
  } catch (err) {
    console.error('[Claim Objective]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ── PROGRESS TRACKING ───────────────────────────────────────
// Called from crime, combat, territory, market routes
async function updateObjectiveProgress(playerId, type, amount) {
  try {
    const today  = new Date().toISOString().slice(0, 10)
    const player = await Player.findById(playerId).select('dailyObjectives specializationPath')
    if (!player || player.dailyObjectives?.date !== today) return

    const list = player.dailyObjectives?.list || []
    let changed = false

    list.forEach(function(obj) {
      if (obj.type !== type) return
      const current  = (player.dailyObjectives.progress || {})[obj.id] || 0
      const newVal   = Math.min(obj.target, current + (amount || 1))
      if (newVal !== current) {
        player.dailyObjectives.progress = player.dailyObjectives.progress || {}
        player.dailyObjectives.progress[obj.id] = newVal
        changed = true

        // Emit completion signal if just completed
        if (newVal >= obj.target && current < obj.target) {
          // This will be picked up by the player's socket room
          // io.to(player._socketId).emit('objective:complete', { id: obj.id, label: obj.label })
        }
      }
    })

    if (changed) {
      player.markModified('dailyObjectives')
      await player.save()
    }
  } catch(err) {
    console.error('[ObjectiveProgress]', err)
  }
}
module.exports.updateObjectiveProgress = updateObjectiveProgress
module.exports = router
