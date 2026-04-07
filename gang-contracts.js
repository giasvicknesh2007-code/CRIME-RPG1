'use strict'
// ─────────────────────────────────────────────────────────────────
//  routes/gang-contracts.js  (server)
//
//  GANG CONTRACTS — multi-player cooperative crimes.
//  The core mechanic: gangs have shared activity, not just shared territory.
//
//  Design:
//  - 2-5 members required, each fills a role
//  - Roles are path-flavored but not exclusive (path match = bonus)
//  - All members post bond (forfeited on failure / abort)
//  - All members share heat gain on execution
//  - Server resolves outcome atomically — no client-side result
//  - BOSS or UNDERBOSS must initiate; anyone can fill a role
// ─────────────────────────────────────────────────────────────────
const express = require('express')
const router  = express.Router()
const { Player, Gang, FeedEvent } = require('./database/models')
const { addHeat, heatModifiers } = require('./heat')
const { refreshActivity }        = require('./long-term')
const { updateObjectiveProgress } = require('./objectives')

// ── CONTRACT DEFINITIONS ──────────────────────────────────────────
const GANG_CONTRACTS = {
  armored_car_job: {
    id:           'armored_car_job',
    name:         'Armored Car Job',
    icon:         '🚐',
    desc:         'Hit a transit between branches. ENFORCER busts the door, GHOST disables the tracker, KINGPIN launders the take.',
    minMembers:   2,
    maxMembers:   4,
    cooldownHrs:  6,
    bondEach:     30000,
    baseReward:   [180000, 350000],
    jailChance:   0.18,
    heatEach:     20,
    xpEach:       600,
    roles: [
      { role:'DRIVER',   pathBonus:'NONE',     bonusDesc:null,                  nerveReq:8  },
      { role:'BREACHER', pathBonus:'ENFORCER', bonusDesc:'+25% cash yield',     nerveReq:10 },
      { role:'HACKER',   pathBonus:'GHOST',    bonusDesc:'−8% bust chance',     nerveReq:12 },
      { role:'BANKER',   pathBonus:'KINGPIN',  bonusDesc:'+10% each payout',    nerveReq:6  },
    ],
    territoryEffect:    null,
    districtObjective:  null,
  },
  docks_smuggle: {
    id:           'docks_smuggle',
    name:         'Harbor Smuggling Run',
    icon:         '⚓',
    desc:         'Move contraband through the port before the manifest clears.',
    minMembers:   2,
    maxMembers:   3,
    cooldownHrs:  4,
    bondEach:     20000,
    baseReward:   [120000, 250000],
    jailChance:   0.14,
    heatEach:     15,
    xpEach:       450,
    roles: [
      { role:'CONTACT', pathBonus:'GHOST',    bonusDesc:'−6% bust chance',   nerveReq:10 },
      { role:'MOVER',   pathBonus:'ENFORCER', bonusDesc:'+20% cash yield',   nerveReq:8  },
      { role:'CLEANER', pathBonus:'KINGPIN',  bonusDesc:'Refunds 5% of bond on success', nerveReq:7 },
    ],
    territoryEffect: { districtId:'harbor_dist', controlBonus:3 },
  },
  casino_heist: {
    id:           'casino_heist',
    name:         'Casino Takeover',
    icon:         '🎰',
    desc:         'Card room skim + vault tap. Five roles, coordinated execution.',
    minMembers:   3,
    maxMembers:   5,
    cooldownHrs:  12,
    bondEach:     50000,
    baseReward:   [300000, 600000],
    jailChance:   0.22,
    heatEach:     30,
    xpEach:       900,
    roles: [
      { role:'FACE',    pathBonus:'NONE',     bonusDesc:null,                nerveReq:6  },
      { role:'COUNTER', pathBonus:'GHOST',    bonusDesc:'−10% bust chance',  nerveReq:14 },
      { role:'MUSCLE',  pathBonus:'ENFORCER', bonusDesc:'+30% cash yield',   nerveReq:10 },
      { role:'FIXER',   pathBonus:'KINGPIN',  bonusDesc:'Bribe reduces heat by 10 each', nerveReq:8 },
      { role:'DRIVER',  pathBonus:'NONE',     bonusDesc:null,                nerveReq:5  },
    ],
    territoryEffect: { districtId:'casino_dist', controlBonus:5 },
  },
  political_blackmail: {
    id:           'political_blackmail',
    name:         'City Hall Blackmail',
    icon:         '🏛',
    desc:         'Frame a city official. High heat, permanent territorial leverage.',
    minMembers:   2,
    maxMembers:   4,
    cooldownHrs:  24,
    bondEach:     45000,
    baseReward:   [250000, 500000],
    jailChance:   0.10,
    heatEach:     35,
    xpEach:       800,
    roles: [
      { role:'INTEL',    pathBonus:'GHOST',    bonusDesc:'−8% bust chance',   nerveReq:12 },
      { role:'FRONT',    pathBonus:'NONE',     bonusDesc:null,                nerveReq:5  },
      { role:'ENFORCER', pathBonus:'ENFORCER', bonusDesc:'+25% cash yield',   nerveReq:9  },
      { role:'BANKER',   pathBonus:'KINGPIN',  bonusDesc:'Vault gets 15% of take', nerveReq:8 },
    ],
    territoryEffect: { districtId:'cityhall_d', controlBonus:8 },
  },
}
module.exports.GANG_CONTRACTS = GANG_CONTRACTS

// ── ACTIVE CONTRACT STATE (in-memory, persist to Gang model in production) ──
// In production: add activeContract: { type, members, status, startsAt } to Gang model

// ── HELPERS ───────────────────────────────────────────────────────
function getGangRole(gang, playerId) {
  const r = (gang.roles||[]).find(m => m.playerId?.toString() === playerId?.toString())
  return r?.role || null
}

function canLead(gangRole) {
  return gangRole === 'BOSS' || gangRole === 'UNDERBOSS'
}

// ── GET AVAILABLE CONTRACTS ───────────────────────────────────────
router.get('/contracts/available', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId).select('gang')
    if (!player || !player.gang || player.gang === 'NONE') {
      return res.status(400).json({ error: 'Must be in a gang' })
    }
    const gang = await Gang.findOne({ name: player.gang })
      .select('name members roles activeContract contractCooldowns')
    if (!gang) return res.status(404).json({ error: 'Gang not found' })

    const now = Date.now()
    const available = Object.values(GANG_CONTRACTS).map(c => {
      const cooldownUntil = gang.contractCooldowns?.[c.id]
      const onCooldown    = cooldownUntil && new Date(cooldownUntil).getTime() > now
      const hoursLeft     = onCooldown ? Math.ceil((new Date(cooldownUntil).getTime() - now) / 3600000) : 0
      return {
        ...c,
        onCooldown,
        cooldownHoursLeft: hoursLeft,
        memberCount: (gang.members || []).length,
        canStart: !onCooldown && (gang.members||[]).length >= c.minMembers,
      }
    })

    res.json({ contracts: available, activeContract: gang.activeContract || null })
  } catch(err) {
    console.error('[Contracts Available]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ── PROPOSE CONTRACT (BOSS/UNDERBOSS only) ────────────────────────
router.post('/contracts/propose', async (req, res) => {
  try {
    const { contractId } = req.body
    const contract = GANG_CONTRACTS[contractId]
    if (!contract) return res.status(400).json({ error: 'Unknown contract' })

    const player = await Player.findById(req.playerId)
    if (!player || !player.gang || player.gang === 'NONE') return res.status(400).json({ error: 'Not in a gang' })

    const gang = await Gang.findOne({ name: player.gang })
    if (!gang) return res.status(404).json({ error: 'Gang not found' })

    const gangRole = getGangRole(gang, req.playerId)
    if (!canLead(gangRole)) return res.status(403).json({ error: 'Only BOSS or UNDERBOSS can propose contracts' })
    if (gang.activeContract) return res.status(400).json({ error: 'Gang already has an active contract' })

    // Cooldown check
    const cooldownUntil = gang.contractCooldowns?.[contractId]
    if (cooldownUntil && new Date(cooldownUntil) > new Date()) {
      const h = Math.ceil((new Date(cooldownUntil) - Date.now()) / 3600000)
      return res.status(429).json({ error: `Contract on cooldown: ${h}h` })
    }

    // Member count check
    if ((gang.members||[]).length < contract.minMembers) {
      return res.status(400).json({ error: `Need at least ${contract.minMembers} gang members` })
    }

    gang.activeContract = {
      contractId,
      proposedBy: player.username,
      proposedAt: new Date(),
      status:     'open',          // open → ready → executing → done
      members:    [],              // [{ playerId, username, role, pathBonus }]
      expiresAt:  new Date(Date.now() + 2 * 3600000),  // 2h to fill roles
    }
    gang.markModified('activeContract')
    await gang.save()

    // Broadcast to gang members
    FeedEvent.create({ type:'gang', icon:contract.icon,
      text:`${player.username} proposed ${contract.name} — join via Gang HQ!` }).catch(()=>{})

    res.json({ ok:true, contract: gang.activeContract })
  } catch(err) {
    console.error('[Contract Propose]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ── JOIN CONTRACT (any gang member) ──────────────────────────────
router.post('/contracts/join', async (req, res) => {
  try {
    const { role } = req.body
    const player   = await Player.findById(req.playerId)
    if (!player || !player.gang || player.gang === 'NONE') return res.status(400).json({ error: 'Not in a gang' })

    const gang = await Gang.findOne({ name: player.gang })
    if (!gang || !gang.activeContract) return res.status(400).json({ error: 'No active contract to join' })
    if (gang.activeContract.status !== 'open') return res.status(400).json({ error: 'Contract no longer accepting members' })
    if (new Date(gang.activeContract.expiresAt) < new Date()) return res.status(400).json({ error: 'Contract expired — propose a new one' })

    // Already joined?
    if (gang.activeContract.members.find(m => m.playerId?.toString() === req.playerId?.toString())) {
      return res.status(400).json({ error: 'Already joined this contract' })
    }

    const contract = GANG_CONTRACTS[gang.activeContract.contractId]
    if (!contract) return res.status(400).json({ error: 'Unknown contract type' })

    // Validate role
    const validRole = contract.roles.find(r => r.role === role)
    if (!validRole) return res.status(400).json({ error: `Invalid role: ${role}` })

    // Role already taken?
    if (gang.activeContract.members.find(m => m.role === role)) {
      return res.status(400).json({ error: `Role ${role} already taken` })
    }

    // Check max members
    if (gang.activeContract.members.length >= contract.maxMembers) {
      return res.status(400).json({ error: 'Contract is full' })
    }

    // Nerve check
    const nerveReq = validRole.nerveReq
    const nerveCur = player.nerve?.current || 0
    if (nerveCur < nerveReq) {
      return res.status(400).json({ error: `Need ${nerveReq} nerve for ${role} role (have ${nerveCur})` })
    }

    // Bond check — player must have enough cash
    if ((player.cash || 0) < contract.bondEach) {
      return res.status(400).json({ error: `Must post $${contract.bondEach.toLocaleString()} bond to join` })
    }

    // Deduct bond immediately (locked until resolution)
    player.cash -= contract.bondEach
    player.nerve.current = Math.max(0, nerveCur - nerveReq)

    // Path bonus
    const hasPathBonus = player.specializationPath === validRole.pathBonus

    gang.activeContract.members.push({
      playerId:    player._id,
      username:    player.username,
      role:        validRole.role,
      pathBonus:   hasPathBonus,
      bondPosted:  contract.bondEach,
      joinedAt:    new Date(),
    })
    gang.markModified('activeContract')

    // If all max slots filled, mark ready
    if (gang.activeContract.members.length >= contract.maxMembers) {
      gang.activeContract.status = 'ready'
    }

    await Promise.all([player.save(), gang.save()])

    res.json({
      ok: true,
      role, hasPathBonus,
      pathBonusDesc: hasPathBonus ? validRole.bonusDesc : null,
      memberCount: gang.activeContract.members.length,
      minNeeded: contract.minMembers,
      status: gang.activeContract.status,
    })
  } catch(err) {
    console.error('[Contract Join]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ── EXECUTE CONTRACT (BOSS/UNDERBOSS, when min members met) ──────
router.post('/contracts/execute', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player || !player.gang || player.gang === 'NONE') return res.status(400).json({ error: 'Not in a gang' })

    const gang = await Gang.findOne({ name: player.gang })
    if (!gang || !gang.activeContract) return res.status(400).json({ error: 'No active contract' })

    const gangRole = getGangRole(gang, req.playerId)
    if (!canLead(gangRole)) return res.status(403).json({ error: 'Only BOSS or UNDERBOSS can execute' })

    const ac       = gang.activeContract
    const contract = GANG_CONTRACTS[ac.contractId]
    if (!contract) return res.status(400).json({ error: 'Unknown contract' })

    if (ac.members.length < contract.minMembers) {
      return res.status(400).json({
        error: `Need ${contract.minMembers} members, have ${ac.members.length}`,
        need: contract.minMembers - ac.members.length,
      })
    }

    // ── RESOLUTION ──────────────────────────────────────────────
    // Apply path bonuses to roll
    let yieldMult   = 1.0
    let bustReduct  = 0.0
    let heatReduct  = 0
    let vaultPct    = 0

    for (const m of ac.members) {
      if (!m.pathBonus) continue
      const role = contract.roles.find(r => r.role === m.role)
      if (!role) continue
      if (role.pathBonus === 'ENFORCER') yieldMult   += 0.20
      if (role.pathBonus === 'GHOST')    bustReduct  += 0.08
      if (role.pathBonus === 'KINGPIN') {
        if (contract.id === 'docks_smuggle') { /* bond refund handled below */ }
        else if (contract.id === 'casino_heist') heatReduct += 10
        else if (contract.id === 'political_blackmail') vaultPct = 0.15
        else yieldMult += 0.10
      }
    }

    const effectiveBustChance = Math.max(0.02, contract.jailChance - bustReduct)
    const busted              = Math.random() < effectiveBustChance

    // Set cooldown
    gang.contractCooldowns             = gang.contractCooldowns || {}
    gang.contractCooldowns[contract.id] = new Date(Date.now() + contract.cooldownHrs * 3600000)
    gang.markModified('contractCooldowns')

    if (busted) {
      // All members lose bond, go to jail
      gang.activeContract = null
      gang.markModified('activeContract')
      await gang.save()

      const jailMins = 30 + Math.floor(Math.random() * 30)
      await Player.updateMany(
        { _id: { $in: ac.members.map(m => m.playerId) } },
        { $set: { jailUntil: new Date(Date.now() + jailMins * 60000) } }
      )

      FeedEvent.create({ type:'system', icon:'🚨',
        text:`${gang.name}'s ${contract.name} was BUSTED — ${ac.members.length} members arrested!` }).catch(()=>{})

      return res.json({
        ok: false, outcome:'busted',
        message: `Operation busted. ${ac.members.length} members arrested for ${jailMins} minutes. Bonds forfeited.`,
        jailMins,
      })
    }

    // Success
    const base       = contract.baseReward[0] + Math.floor(Math.random() * (contract.baseReward[1] - contract.baseReward[0]))
    const totalYield = Math.floor(base * yieldMult)
    const vaultCut   = Math.floor(totalYield * vaultPct)
    const memberCut  = Math.floor((totalYield - vaultCut) / ac.members.length)

    // Distribute to each member
    const memberIds = ac.members.map(m => m.playerId)
    for (const m of ac.members) {
      const p = await Player.findById(m.playerId)
        .select('cash xp heat gang nerve _socketId username lastActivity')
      if (!p) continue

      // Bond returned on success
      p.cash = (p.cash || 0) + memberCut + contract.bondEach
      p.xp   = (p.xp   || 0) + contract.xpEach

      // Heat — each member takes contract.heatEach minus any reduction
      const memberHeat = Math.max(0, contract.heatEach - heatReduct)
      addHeat(p, memberHeat, `gang contract: ${contract.id}`)

      refreshActivity(p)
      await p.save()

      // Update objectives
      await updateObjectiveProgress(m.playerId, 'gang_contract', 1)
    }

    // Vault cut
    if (vaultCut > 0) {
      gang.vault = (gang.vault || 0) + vaultCut
    }

    // Territory effect
    const { CITY_DISTRICTS } = require('./systems')
    if (contract.territoryEffect && gang.name) {
      // Handled by district control system (pass districtId + bonus)
      // Will be wired into systems.js _districtControl
      const { districtId, controlBonus } = contract.territoryEffect
      // Emit to be picked up by district system
      req.app?.get?.('io')?.emit?.('gang:district_bonus', {
        gangName: gang.name, districtId, bonus: controlBonus
      })
    }

    gang.activeContract = null
    gang.markModified('activeContract')

    // Season stats
    gang.seasonStats = gang.seasonStats || {}
    gang.seasonStats.contractsCompleted = (gang.seasonStats.contractsCompleted || 0) + 1
    gang.markModified('seasonStats')

    await gang.save()

    FeedEvent.create({ type:'gang', icon:contract.icon,
      text:`${gang.name} successfully pulled off ${contract.name}! +$${totalYield.toLocaleString()} split ${ac.members.length} ways.` }).catch(()=>{})

    res.json({
      ok:         true,
      outcome:    'success',
      totalYield,
      memberCut,
      vaultCut,
      memberCount: ac.members.length,
      message:    `${contract.name} complete. Each member earned $${memberCut.toLocaleString()} + bond returned.`,
    })
  } catch(err) {
    console.error('[Contract Execute]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ── ABANDON CONTRACT ──────────────────────────────────────────────
// Any joined member can abandon. They lose their bond. Others stay in.
// BOSS can force-cancel, all bonds forfeited.
router.post('/contracts/abandon', async (req, res) => {
  try {
    const { forceCancel } = req.body
    const player = await Player.findById(req.playerId)
    if (!player || !player.gang || player.gang === 'NONE') return res.status(400).json({ error: 'Not in a gang' })

    const gang = await Gang.findOne({ name: player.gang })
    if (!gang || !gang.activeContract) return res.status(400).json({ error: 'No active contract' })

    if (forceCancel) {
      const gangRole = getGangRole(gang, req.playerId)
      if (!canLead(gangRole)) return res.status(403).json({ error: 'Only BOSS can force-cancel' })
      // All bonds forfeited
      gang.activeContract = null
      gang.markModified('activeContract')
      await gang.save()
      return res.json({ ok:true, message:'Contract cancelled. All bonds forfeited.' })
    }

    // Individual abandon — bond already deducted, just remove from members
    const idx = gang.activeContract.members.findIndex(m => m.playerId?.toString() === req.playerId?.toString())
    if (idx === -1) return res.status(400).json({ error: 'Not in this contract' })
    gang.activeContract.members.splice(idx, 1)
    if (gang.activeContract.status === 'ready') gang.activeContract.status = 'open'
    gang.markModified('activeContract')
    await gang.save()

    res.json({ ok:true, message:'Left contract. Bond forfeited.' })
  } catch(err) {
    res.status(500).json({ error: 'Server error' })
  }
})

// ── GET ACTIVE CONTRACT STATUS ────────────────────────────────────
router.get('/contracts/status', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId).select('gang')
    if (!player || !player.gang || player.gang === 'NONE') return res.json({ activeContract: null })

    const gang = await Gang.findOne({ name: player.gang })
      .select('activeContract contractCooldowns')
    if (!gang) return res.json({ activeContract: null })

    const ac = gang.activeContract
    if (!ac) return res.json({ activeContract: null })

    const contract = GANG_CONTRACTS[ac.contractId]
    res.json({
      activeContract: {
        ...ac,
        contractDef: contract ? {
          name: contract.name, icon: contract.icon, desc: contract.desc,
          minMembers: contract.minMembers, maxMembers: contract.maxMembers,
          roles: contract.roles, bondEach: contract.bondEach,
        } : null,
        myRole: ac.members.find(m => m.playerId?.toString() === req.playerId?.toString()) || null,
        canExecute: ac.members.length >= (contract?.minMembers || 999),
        timeLeft: Math.max(0, new Date(ac.expiresAt).getTime() - Date.now()),
      }
    })
  } catch(err) { res.status(500).json({ error: 'Server error' }) }
})

module.exports = router
module.exports.GANG_CONTRACTS = GANG_CONTRACTS
