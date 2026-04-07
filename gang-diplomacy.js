'use strict'
// ─────────────────────────────────────────────────────────────────
//  routes/gang-diplomacy.js  (server)
//
//  SOCIAL COMPLEXITY — GANG POLITICS:
//  [S-1] Alliances: gangs can form mutual-aid pacts
//        Alliance = share 5% of each other's territory income
//        Allied gangs cannot attack each other's members
//  [S-2] Betrayal mechanics: break an alliance mid-war
//        Betrayal is permanent on the record (public)
//        Betrayed gang gets +20% attack bonus vs traitor gang for 7 days
//  [S-3] Non-aggression pacts (NAP): cheaper than alliance
//        Just prevents attacks, no income share
//  [S-4] War seasons: gang leaderboard resets monthly
//        Season winner gets exclusive badge + bonus
//  [S-5] Gang politics: internal roles with real power
//        BOSS can negotiate diplomacy
//        UNDERBOSS can declare war
//        ENFORCER role gets war score bonus
//        TREASURER role gets vault access
// ─────────────────────────────────────────────────────────────────
const express = require('express')
const router  = express.Router()
const { Player, Gang, FeedEvent } = require('./database/models')

// ── GANG SCHEMA ADDITIONS ────────────────────────────────────────
// Add these fields to your Gang model (models/Gang.js):
/*
  alliances: [{ gangName: String, formedAt: Date, terms: String }],
  naps:      [{ gangName: String, formedAt: Date, expiresAt: Date }],
  diplomacyLog: [{
    type:      { type: String, enum: ['alliance_formed','alliance_broken','nap_formed','nap_broken','betrayal','war_declared','war_ended'] },
    with:      String,
    initiator: String,
    timestamp: Date,
    notes:     String,
  }],
  seasonStats: {
    wins:       { type: Number, default: 0 },
    losses:     { type: Number, default: 0 },
    territory:  { type: Number, default: 0 },
    rank:       { type: Number, default: 0 },
    badge:      String,
  },
  roles: [{
    playerId:   ObjectId,
    username:   String,
    role:       { type: String, enum: ['BOSS','UNDERBOSS','ENFORCER','TREASURER','SOLDIER'] },
    assignedAt: Date,
  }],
  vault:       { type: Number, default: 0 },
  vaultLimit:  { type: Number, default: 500000 },
*/

// ── HELPERS ───────────────────────────────────────────────────────
async function getPlayerGang(playerId) {
  const player = await Player.findById(playerId).select('gang')
  if (!player || !player.gang || player.gang === 'NONE') return null
  return Gang.findOne({ name: player.gang })
}

function getRole(gang, playerId) {
  if (!gang || !gang.roles) return null
  const member = gang.roles.find(r => r.playerId?.toString() === playerId?.toString())
  return member?.role || null
}

function hasPermission(role, action) {
  const PERMISSIONS = {
    BOSS:       ['declare_war','form_alliance','break_alliance','form_nap','assign_roles','kick','deposit_vault','withdraw_vault'],
    UNDERBOSS:  ['declare_war','form_nap','kick','deposit_vault'],
    TREASURER:  ['deposit_vault','withdraw_vault'],
    ENFORCER:   ['deposit_vault'],
    SOLDIER:    ['deposit_vault'],
  }
  return (PERMISSIONS[role] || []).includes(action)
}

// ── [S-6] GET MY GANG ───────────────────────────────────────────
router.get('/gang/me', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId).select('gang username reputation')
    if (!player || !player.gang || player.gang === 'NONE') {
      return res.json({ gang: null, myRole: 'NONE' })
    }

    const gang = await Gang.findOne({ name: player.gang })
    if (!gang) {
      // Inconsistent state: player has gang name but gang object deleted
      player.gang = 'NONE'
      await player.save()
      return res.json({ gang: null, myRole: 'NONE' })
    }

    const myRole = getRole(gang, req.playerId) || 'MEMBER'
    
    // Enrich with member details if needed, but for now just send the gang object
    // Filter out internal MongoDB version keys if desired
    const gangData = gang.toObject ? gang.toObject() : gang
    
    res.json({
      ok: true,
      gang: gangData,
      myRole: myRole,
      player: player.toPrivateJSON ? player.toPrivateJSON() : player
    })
  } catch (err) {
    console.error('[Gang Me]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ── [S-5] ROLE ASSIGNMENT ────────────────────────────────────────
router.post('/gang/roles/assign', async (req, res) => {
  try {
    const { targetUsername, role } = req.body
    const validRoles = ['BOSS','UNDERBOSS','ENFORCER','TREASURER','SOLDIER']
    if (!validRoles.includes(role)) return res.status(400).json({ error:'Invalid role' })

    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error:'Not found' })
    const gang = await getPlayerGang(req.playerId)
    if (!gang) return res.status(400).json({ error:'Not in a gang' })

    const myRole = getRole(gang, req.playerId)
    if (!hasPermission(myRole, 'assign_roles')) {
      return res.status(403).json({ error:'Only BOSS can assign roles' })
    }

    // Cannot assign BOSS without giving it up
    if (role === 'BOSS') {
      const currentBoss = gang.roles.find(r => r.role === 'BOSS')
      if (currentBoss) currentBoss.role = 'UNDERBOSS' // step down
    }

    const target = await Player.findOne({ username: (targetUsername||'').toUpperCase() })
    if (!target) return res.status(404).json({ error:'Target not found' })

    const isMember = gang.members.find(m => m.playerId?.toString() === target._id?.toString())
    if (!isMember) return res.status(400).json({ error:'Not a gang member' })

    if (!gang.roles) gang.roles = []
    const existing = gang.roles.find(r => r.playerId?.toString() === target._id?.toString())
    if (existing) existing.role = role
    else gang.roles.push({ playerId:target._id, username:target.username, role, assignedAt:new Date() })

    gang.markModified('roles')
    await gang.save()

    FeedEvent.create({ type:'gang', icon:'👑', text:`${player.username} assigned ${targetUsername} as ${role} of ${gang.name}` }).catch(()=>{})
    res.json({ ok:true, roles:gang.roles })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

// ── [S-1] FORM ALLIANCE ──────────────────────────────────────────
router.post('/gang/diplomacy/ally', async (req, res) => {
  try {
    const { targetGang } = req.body
    if (!targetGang) return res.status(400).json({ error:'Target gang required' })

    const player = await Player.findById(req.playerId)
    const myGang  = await getPlayerGang(req.playerId)
    if (!myGang) return res.status(400).json({ error:'Not in a gang' })

    const myRole = getRole(myGang, req.playerId)
    if (!hasPermission(myRole, 'form_alliance')) {
      return res.status(403).json({ error:'Only BOSS can form alliances' })
    }

    const theirGang = await Gang.findOne({ name: targetGang.toUpperCase() })
    if (!theirGang) return res.status(404).json({ error:'Gang not found' })

    // Cannot ally with current war enemy
    if (myGang.war?.active && myGang.war.enemy === theirGang.name) {
      return res.status(400).json({ error:'Cannot ally with a gang you are at war with' })
    }

    // Max 2 alliances
    if ((myGang.alliances||[]).length >= 2) {
      return res.status(400).json({ error:'Maximum 2 alliances. Break one first.' })
    }

    // Already allied?
    if ((myGang.alliances||[]).find(a => a.gangName === theirGang.name)) {
      return res.status(400).json({ error:'Already allied' })
    }

    // Check for existing betrayal — betrayed gang gets a warning
    const pastBetrayal = (myGang.diplomacyLog||[]).find(
      d => d.type === 'betrayal' && d.with === theirGang.name
    )
    if (pastBetrayal) {
      // Allow but flag it — their members see the warning
    }

    // Form alliance (requires acceptance — use a pending system)
    // Simple version: immediate for now, add request/accept in next session
    if (!myGang.alliances) myGang.alliances = []
    if (!theirGang.alliances) theirGang.alliances = []

    const allianceEntry = { gangName: theirGang.name, formedAt: new Date(), terms:'mutual_aid' }
    const allianceBack  = { gangName: myGang.name,    formedAt: new Date(), terms:'mutual_aid' }
    myGang.alliances.push(allianceEntry)
    theirGang.alliances.push(allianceBack)

    const logEntry = { type:'alliance_formed', with:theirGang.name, initiator:player.username, timestamp:new Date() }
    if (!myGang.diplomacyLog)    myGang.diplomacyLog   = []
    if (!theirGang.diplomacyLog) theirGang.diplomacyLog = []
    myGang.diplomacyLog.push(logEntry)
    theirGang.diplomacyLog.push({ ...logEntry, with:myGang.name })

    myGang.markModified('alliances')
    myGang.markModified('diplomacyLog')
    theirGang.markModified('alliances')
    theirGang.diplomacyLog.markModified?.('diplomacyLog')

    await Promise.all([myGang.save(), theirGang.save()])

    FeedEvent.create({ type:'gang', icon:'🤝', text:`Alliance formed: ${myGang.name} ↔ ${theirGang.name}` }).catch(()=>{})
    res.json({ ok:true, alliances:myGang.alliances })
  } catch (err) {
    console.error('[Alliance]', err)
    res.status(500).json({ error:'Server error' })
  }
})

// ── [S-2] BREAK ALLIANCE (BETRAYAL) ─────────────────────────────
router.post('/gang/diplomacy/betray', async (req, res) => {
  try {
    const { targetGang } = req.body
    const player = await Player.findById(req.playerId)
    const myGang  = await getPlayerGang(req.playerId)
    if (!myGang) return res.status(400).json({ error:'Not in a gang' })

    const myRole = getRole(myGang, req.playerId)
    if (!hasPermission(myRole, 'break_alliance')) {
      return res.status(403).json({ error:'Only BOSS can break alliances' })
    }

    const allianceIdx = (myGang.alliances||[]).findIndex(a => a.gangName === targetGang?.toUpperCase())
    if (allianceIdx === -1) return res.status(400).json({ error:'No alliance with this gang' })

    // Remove alliance from both gangs
    myGang.alliances.splice(allianceIdx, 1)
    myGang.markModified('alliances')

    const theirGang = await Gang.findOne({ name: targetGang.toUpperCase() })
    if (theirGang) {
      theirGang.alliances = (theirGang.alliances||[]).filter(a => a.gangName !== myGang.name)
      // [S-2] Mark betrayal — permanent record
      if (!theirGang.diplomacyLog) theirGang.diplomacyLog = []
      theirGang.diplomacyLog.push({
        type:'betrayal', with:myGang.name, initiator:player.username, timestamp:new Date(),
        notes:'Alliance broken without consent',
      })
      // Betrayed gang gets +20% combat attack vs traitor for 7 days
      theirGang.betrayalBonuses = theirGang.betrayalBonuses || []
      theirGang.betrayalBonuses.push({
        vs: myGang.name,
        attackBonus: 0.20,
        expiresAt: new Date(Date.now() + 7 * 86400000),
      })
      theirGang.markModified('betrayalBonuses')
      theirGang.markModified('alliances')
      theirGang.markModified('diplomacyLog')
      await theirGang.save()
    }

    if (!myGang.diplomacyLog) myGang.diplomacyLog = []
    myGang.diplomacyLog.push({ type:'betrayal', with:targetGang.toUpperCase(), initiator:player.username, timestamp:new Date() })
    myGang.markModified('diplomacyLog')
    await myGang.save()

    // Public broadcast — betrayal is visible to the whole server
    FeedEvent.create({
      type:'gang', icon:'🗡',
      text:`BETRAYAL: ${myGang.name} has broken their alliance with ${targetGang.toUpperCase()}!`,
    }).catch(()=>{})

    res.json({
      ok: true,
      warning: `${targetGang.toUpperCase()} now has +20% attack bonus vs your gang for 7 days`,
      alliances: myGang.alliances,
    })
  } catch (err) {
    console.error('[Betrayal]', err)
    res.status(500).json({ error:'Server error' })
  }
})

// ── [S-3] NON-AGGRESSION PACT ────────────────────────────────────
router.post('/gang/diplomacy/nap', async (req, res) => {
  try {
    const { targetGang, durationHours = 24 } = req.body
    const player = await Player.findById(req.playerId)
    const myGang  = await getPlayerGang(req.playerId)
    if (!myGang) return res.status(400).json({ error:'Not in a gang' })

    const myRole = getRole(myGang, req.playerId)
    if (!hasPermission(myRole, 'form_nap')) {
      return res.status(403).json({ error:'BOSS or UNDERBOSS can form NAPs' })
    }

    const maxHours = 72
    const hours    = Math.min(maxHours, Math.max(1, durationHours))
    const theirGang = await Gang.findOne({ name: targetGang?.toUpperCase() })
    if (!theirGang) return res.status(404).json({ error:'Gang not found' })

    if (!myGang.naps) myGang.naps = []
    if (!theirGang.naps) theirGang.naps = []

    const expiresAt = new Date(Date.now() + hours * 3600000)
    myGang.naps.push({ gangName:theirGang.name, formedAt:new Date(), expiresAt })
    theirGang.naps.push({ gangName:myGang.name, formedAt:new Date(), expiresAt })
    myGang.markModified('naps')
    theirGang.markModified('naps')

    await Promise.all([myGang.save(), theirGang.save()])

    FeedEvent.create({ type:'gang', icon:'🕊', text:`NAP: ${myGang.name} ↔ ${theirGang.name} (${hours}h)` }).catch(()=>{})
    res.json({ ok:true, expiresAt, hours })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

// ── [S-1] ALLIANCE INCOME SHARE ──────────────────────────────────
// Called from accrueTerritory cron
// Allied gangs share 5% of each other's territory income tick
async function distributeAllianceIncome(gangName, incomeAmount) {
  const gang = await Gang.findOne({ name: gangName })
  if (!gang || !(gang.alliances||[]).length) return

  for (const ally of gang.alliances) {
    const share = Math.floor(incomeAmount * 0.05)
    if (share <= 0) continue
    await Gang.findOneAndUpdate(
      { name: ally.gangName },
      { $inc: { vault: share } }
    )
  }
}
module.exports.distributeAllianceIncome = distributeAllianceIncome

// ── COMBAT CHECK — NAP/ALLIANCE PROTECTION ───────────────────────
// Called from combat route BEFORE resolving fight
async function checkDiplomacyBlock(attackerGangName, defenderGangName) {
  if (!attackerGangName || !defenderGangName) return { blocked:false }
  if (attackerGangName === defenderGangName) return { blocked:false }

  const gang = await Gang.findOne({ name: attackerGangName })
  if (!gang) return { blocked:false }

  // Check NAP
  const nap = (gang.naps||[]).find(n => n.gangName === defenderGangName && new Date(n.expiresAt) > new Date())
  if (nap) return { blocked:true, reason:`NAP active with ${defenderGangName} until ${new Date(nap.expiresAt).toLocaleTimeString()}` }

  // Check Alliance
  const ally = (gang.alliances||[]).find(a => a.gangName === defenderGangName)
  if (ally) return { blocked:true, reason:`You are allied with ${defenderGangName}. Break the alliance first.` }

  return { blocked:false }
}
module.exports.checkDiplomacyBlock = checkDiplomacyBlock

// ── BETRAYAL BONUS LOOKUP ────────────────────────────────────────
// Called from combat route to check if attacker gets betrayal bonus
async function getBetrayalBonus(attackerGangName, defenderGangName) {
  if (!attackerGangName) return 0
  const gang = await Gang.findOne({ name: attackerGangName })
  if (!gang || !(gang.betrayalBonuses||[]).length) return 0
  const bonus = gang.betrayalBonuses.find(b => b.vs === defenderGangName && new Date(b.expiresAt) > new Date())
  return bonus?.attackBonus || 0
}
module.exports.getBetrayalBonus = getBetrayalBonus

// ── GET DIPLOMACY STATUS ─────────────────────────────────────────
router.get('/gang/diplomacy', async (req, res) => {
  try {
    const gang = await getPlayerGang(req.playerId)
    if (!gang) return res.json({ alliances:[], naps:[], diplomacyLog:[], war:null })

    // Filter expired NAPs
    const activeNaps = (gang.naps||[]).filter(n => new Date(n.expiresAt) > new Date())

    res.json({
      alliances:    gang.alliances || [],
      naps:         activeNaps,
      diplomacyLog: (gang.diplomacyLog||[]).slice(-20),
      war:          gang.war || null,
      betrayalBonuses: (gang.betrayalBonuses||[]).filter(b => new Date(b.expiresAt) > new Date()),
      roles:        gang.roles || [],
      vault:        gang.vault || 0,
      vaultLimit:   gang.vaultLimit || 500000,
    })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

// ── [S-4] WAR SEASON LEADERBOARD ────────────────────────────────
router.get('/gang/season', async (req, res) => {
  try {
    const gangs = await Gang.find({})
      .select('name tag color members vault war seasonStats diplomacyLog alliances')
      .lean()
    const board = gangs
      .map(g => ({
        name:         g.name,
        tag:          g.tag,
        members:      (g.members||[]).length,
        vault:        g.vault || 0,
        seasonWins:   g.seasonStats?.wins   || 0,
        seasonLosses: g.seasonStats?.losses || 0,
        territory:    g.seasonStats?.territory || 0,
        alliances:    (g.alliances||[]).length,
        atWar:        g.war?.active || false,
        badge:        g.seasonStats?.badge || null,
        // Betrayal count — social prestige/shame signal
        betrayals:    (g.diplomacyLog||[]).filter(d => d.type==='betrayal').length,
      }))
      .sort((a,b) => (b.seasonWins + b.territory * 2) - (a.seasonWins + a.territory * 2))

    // Compute ranks
    board.forEach((g,i) => { g.rank = i + 1 })

    res.json(board)
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

// Season reset (Sunday midnight)
async function resetGangSeason(io) {
  const gangs = await Gang.find({}).select('name members seasonStats')

  // Award badges to top 3
  const sorted = [...gangs].sort((a,b) =>
    ((b.seasonStats?.wins||0) + (b.seasonStats?.territory||0)*2) -
    ((a.seasonStats?.wins||0) + (a.seasonStats?.territory||0)*2)
  )

  const BADGES = ['🏆 Season Champion', '🥈 Season Runner-Up', '🥉 Season Third']
  for (let i = 0; i < Math.min(3, sorted.length); i++) {
    sorted[i].seasonStats = sorted[i].seasonStats || {}
    sorted[i].seasonStats.badge = BADGES[i]
    sorted[i].markModified?.('seasonStats')
    // Award cash to all members
    const memberIds = sorted[i].members.map(m => m.playerId)
    const prize = [100000, 50000, 25000][i]
    await Player.updateMany({ _id:{ $in:memberIds } }, { $inc:{ cash:prize, xp:1000 } })
    await sorted[i].save?.()
  }

  // Reset all season stats
  await Gang.updateMany({}, { $set:{ 'seasonStats.wins':0, 'seasonStats.losses':0, 'seasonStats.territory':0 } })

  if (io) {
    io.emit('server:feed', {
      type:'season', icon:'🏆',
      text:`Season ended! ${sorted[0]?.name || 'Unknown'} are the Season Champions!`,
      timestamp: Date.now(),
    })
  }

  console.log('[Season] Gang season reset')
}
module.exports.resetGangSeason = resetGangSeason

// ── VAULT DEPOSIT/WITHDRAW ───────────────────────────────────────
router.post('/gang/vault/deposit', async (req, res) => {
  try {
    const { resource, amount } = req.body
    const amt = parseInt(amount)
    if (!amt || amt <= 0) return res.status(400).json({ error:'Invalid amount' })

    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error:'Not found' })
    const gang = await getPlayerGang(req.playerId)
    if (!gang) return res.status(400).json({ error:'Not in a gang' })

    // If resource is not cash, check player's resource inventory
    if (resource === 'cash') {
      if ((player.cash||0) < amt) return res.status(400).json({ error:'Not enough cash' })
      if ((gang.vault?.cash||0) + amt > (gang.vaultLimit||5000000)) return res.status(400).json({ error:'Vault limit reached' })
      player.cash -= amt
      gang.vault = gang.vault || { cash:0, intel:0, parts:0, drugs:0 }
      gang.vault.cash = (gang.vault.cash||0) + amt
    } else {
      const myRes = (player.resources && player.resources[resource]) || 0
      if (myRes < amt) return res.status(400).json({ error:'Not enough '+resource })
      player.resources[resource] -= amt
      gang.vault = gang.vault || { cash:0, intel:0, parts:0, drugs:0 }
      gang.vault[resource] = (gang.vault[resource]||0) + amt
    }

    player.markModified('resources')
    gang.markModified('vault')
    await Promise.all([player.save(), gang.save()])

    res.json({ ok:true, vault:gang.vault, player:player.toPrivateJSON() })
  } catch (err) {
    console.error('[Vault Deposit]', err)
    res.status(500).json({ error:'Server error' })
  }
})

router.post('/gang/vault/withdraw', async (req, res) => {
  try {
    const { resource, amount } = req.body
    const amt = parseInt(amount)
    if (!amt || amt <= 0) return res.status(400).json({ error:'Invalid amount' })

    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error:'Not found' })
    const gang = await getPlayerGang(req.playerId)
    if (!gang) return res.status(400).json({ error:'Not in a gang' })

    const myRole = getRole(gang, req.playerId)
    if (!hasPermission(myRole, 'withdraw_vault')) {
      return res.status(403).json({ error:'Only BOSS and TREASURER can withdraw from vault' })
    }

    gang.vault = gang.vault || { cash:0, intel:0, parts:0, drugs:0 }
    const vaultRes = gang.vault[resource] || 0
    if (vaultRes < amt) return res.status(400).json({ error:'Insufficient '+resource+' in vault' })

    gang.vault[resource] -= amt
    if (resource === 'cash') player.cash = (player.cash||0) + amt
    else {
      player.resources = player.resources || {}
      player.resources[resource] = (player.resources[resource]||0) + amt
    }

    player.markModified('resources')
    gang.markModified('vault')
    await Promise.all([player.save(), gang.save()])
    res.json({ ok:true, vault:gang.vault, player:player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

module.exports = router
