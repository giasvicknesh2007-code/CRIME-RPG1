'use strict'
// ─────────────────────────────────────────────────────────────────
//  server.js  UNDERWORLD  v6 — Anti-abuse + player snapshots  — Server-authoritative
//
//  Exploits removed from v4:
//  [x] DELETE /api/player/cash  — direct cash setter, gone
//  [x] DELETE /api/player/energy — direct energy setter, gone
//  [x] /api/player/sync no longer accepts cash/xp/level from client
//  [x] /api/missions/local-sync deleted — client-reported rewards gone
//  [x] /api/territories/income deleted — client-triggered income gone
//  [x] /api/crime/sync deleted — moved to /api/crime/run (server rolls)
//  [x] /api/energy/sync deleted — server computes via computeEnergy()
//
//  New in v5:
//  [+] /api/crime/run — server rolls crime outcome + applies heat
//  [+] /api/missions/:id/run — server computes energy check + heat penalty
//  [+] /api/heat/bribe — cash sink to reduce heat
//  [+] Territory income: server setInterval, heat reduces per-member income
//  [+] toPrivateJSON() on login/me — never leaks other players' cash
//
//  Core loop: Crime → Heat → PvP → Territory → Income → Gear → Crime
// ─────────────────────────────────────────────────────────────────

const express  = require('express')
const mongoose = require('mongoose')
const bcrypt   = require('bcryptjs')
const jwt      = require('jsonwebtoken')
const path     = require('path')
const cors     = require('cors')
require('dotenv').config()

const app  = express()
const http = require('http').createServer(app)
const io   = require('socket.io')(http, {
  cors: { origin: process.env.CORS_ORIGIN || '*', methods: ['GET','POST'] }
})

const JWT_SECRET    = process.env.JWT_SECRET || 'CHANGE_THIS_IN_PRODUCTION_NOW'
const BCRYPT_ROUNDS = 12

app.use(cors({ origin: process.env.CORS_ORIGIN || '*' }))
app.use(express.json({ limit: '50kb' }))

// ── DB ────────────────────────────────────────────────────────────
mongoose.connect(process.env.MONGO_URI || 'mongodb://localhost:27017/underworld')
  .then(() => console.log('[DB] Connected'))
  .catch(err => console.error('[DB] Error:', err))

const {
  Player, Gang, Territory,
  CombatLog, FeedEvent, ChatMessage,
  Notification, MarketplaceListing, TerritoryIncomeLog,
} = require('./database/models')

const C = require('./constants/game')
const antiAbuse = require('./antiAbuse')
app.set('Player', Player) // make Player accessible in antiAbuse middleware

// ── STATIC ────────────────────────────────────────────────────────
const clientPath = require('fs').existsSync(path.join(__dirname, '../client'))
  ? path.join(__dirname, '../client') : path.join(__dirname, '.')
app.use(express.static(clientPath))
app.get('/favicon.ico', (req, res) => res.status(204).end())

// ── SOCKET ENGINE ─────────────────────────────────────────────────
const {
  initSockets, broadcastFeed, notifyPlayer, pushCash,
  getOnlineCount, startWarResolutionTimer,
} = require('./socket')

initSockets(io, { Player, Gang, Territory, FeedEvent, ChatMessage, CombatLog })
startWarResolutionTimer({ Territory, Gang, FeedEvent })

// ── AUTH MIDDLEWARE ───────────────────────────────────────────────
function auth(req, res, next) {
  const header = req.headers['authorization'] || ''
  const token  = header.startsWith('Bearer ') ? header.slice(7) : null
  if (!token) return res.status(401).json({ error: 'No token' })
  try {
    const d      = jwt.verify(token, JWT_SECRET)
    req.playerId = d.id
    req.username = d.username
    if (req.path === '/districts') console.log('[Server] Auth OK for /districts');
    next()
  } catch (e) {
    if (e.name === 'TokenExpiredError')
      return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' })
    return res.status(401).json({ error: 'Invalid token', code: 'TOKEN_INVALID' })
  }
}

function optAuth(req, res, next) {
  const header = req.headers['authorization'] || ''
  const token  = header.startsWith('Bearer ') ? header.slice(7) : null
  if (token) {
    try {
      const d = jwt.verify(token, JWT_SECRET)
      req.playerId = d.id
      req.username = d.username
    } catch (e) {}
  }
  next()
}

// ── RATE LIMITER (in-memory, per player) ─────────────────────────
const _buckets = {}
function rateLimit(playerId, max = 30) {
  const now = Date.now()
  _buckets[playerId] = (_buckets[playerId] || []).filter(t => now - t < 60000)
  if (_buckets[playerId].length >= max) return false
  _buckets[playerId].push(now)
  return true
}
setInterval(() => {
  const now = Date.now()
  Object.keys(_buckets).forEach(id => {
    _buckets[id] = (_buckets[id] || []).filter(t => now - t < 60000)
    if (!_buckets[id].length) delete _buckets[id]
  })
}, 300000)

// ─────────────────────────────────────────────────────────────────
//  AUTH
// ─────────────────────────────────────────────────────────────────

app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, password } = req.body
    if (!username || !password)         return res.status(400).json({ error: 'Credentials required' })
    if (password.length < 6)            return res.status(400).json({ error: 'Password min 6 chars' })
    if (username.length > 20)           return res.status(400).json({ error: 'Username max 20 chars' })
    if (!/^[A-Z0-9_]+$/i.test(username)) return res.status(400).json({ error: 'Letters, numbers, underscores only' })
    if (await Player.findOne({ username: username.toUpperCase() }))
      return res.status(400).json({ error: 'Username taken' })
    const hash   = await bcrypt.hash(password, BCRYPT_ROUNDS)
    const player = await Player.create({ username: username.toUpperCase(), passwordHash: hash })
    const token  = jwt.sign({ id: player._id, username: player.username }, JWT_SECRET, { expiresIn: '30d' })
    res.json({ token, player: player.toPrivateJSON() })
  } catch (err) {
    console.error('[Register]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body
    if (!username || !password) return res.status(400).json({ error: 'Credentials required' })
    const player = await Player.findOne({ username: username.toUpperCase() }).select('+passwordHash')
    if (!player || !await bcrypt.compare(password, player.passwordHash))
      return res.status(400).json({ error: 'Invalid credentials' })
    if (typeof player.computeEnergy === 'function') player.computeEnergy()
    if (typeof player.decayHeat === 'function')    player.decayHeat()
    player.online               = true
    player.analytics            = player.analytics || { sessionCount: 0 }
    player.analytics.lastLogin  = new Date()
    player.analytics.sessionCount = (player.analytics.sessionCount || 0) + 1
    await player.save()
    const token = jwt.sign({ id: player._id, username: player.username }, JWT_SECRET, { expiresIn: '30d' })
    res.json({ token, player: player.toPrivateJSON() })
  } catch (err) {
    console.error('[Login]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

app.post('/api/auth/refresh', async (req, res) => {
  try {
    const header = req.headers['authorization'] || ''
    const token  = header.startsWith('Bearer ') ? header.slice(7) : null
    if (!token) return res.status(401).json({ error: 'No token' })
    const decoded = jwt.verify(token, JWT_SECRET, { ignoreExpiration: true })
    if (Date.now() - decoded.iat * 1000 > 31 * 86400000)
      return res.status(401).json({ error: 'Token too old to refresh' })
    const player = await Player.findById(decoded.id)
    if (!player) return res.status(401).json({ error: 'Player not found' })
    res.json({ token: jwt.sign({ id: player._id, username: player.username }, JWT_SECRET, { expiresIn: '30d' }) })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

app.post('/api/auth/logout', auth, async (req, res) => {
  try {
    await Player.findByIdAndUpdate(req.playerId, { $set: { online: false, lastSeen: new Date() } })
    res.json({ ok: true })
  } catch (err) { res.json({ ok: true }) }
})

// ─────────────────────────────────────────────────────────────────
//  PLAYER
// ─────────────────────────────────────────────────────────────────

// /api/auth/me — hydrate on load (alias for /api/player/me)
app.get('/api/auth/me', auth, async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Player not found' })
    if (typeof player.computeEnergy === 'function') player.computeEnergy()
    if (typeof player.decayHeat === 'function')    player.decayHeat()
    player.online               = true
    player.analytics            = player.analytics || { sessionCount: (player.analytics && player.analytics.sessionCount) || 0 }
    player.analytics.lastSeen    = new Date()
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) {
    console.error('[Auth Me Error]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

app.get('/api/player/me', auth, async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Player not found' })
    if (typeof player.computeEnergy === 'function') player.computeEnergy()
    if (typeof player.decayHeat === 'function')    player.decayHeat()
    player.online               = true
    player.analytics            = player.analytics || { sessionCount: (player.analytics && player.analytics.sessionCount) || 0 }
    player.analytics.lastSeen    = new Date()
    await player.save()
    res.json(player.toPrivateJSON())
  } catch (err) {
    console.error('[Player Me Error]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

app.get('/api/player/:username', optAuth, async (req, res) => {
  try {
    const player = await Player.findOne({ username: req.params.username.toUpperCase() })
    if (!player) return res.status(404).json({ error: 'Player not found' })
    // Return private JSON only to owner
    if (req.playerId && req.playerId.toString() === player._id.toString()) {
      if (typeof player.computeEnergy === 'function') player.computeEnergy()
      if (typeof player.decayHeat === 'function')    player.decayHeat()
      await player.save()
      return res.json(player.toPrivateJSON())
    }
    res.json(player.toPublicJSON())
  } catch (err) {
    console.error('[Get Player Profile Error]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// Analytics-only sync — never accepts cash/xp/level from client
app.post('/api/player/sync', auth, async (req, res) => {
  try {
    await Player.findByIdAndUpdate(req.playerId, { $set: { 'analytics.lastSync': new Date() } })
    res.json({ ok: true, serverTime: Date.now() })
  } catch (err) {
    console.error('[Sync Player Error]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// Inventory sync — equipped only, no economy impact
app.post('/api/auth/sync-inventory', auth, async (req, res) => {
  try {
    const { equipped } = req.body
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    if (equipped?.weapon && C.ITEMS[equipped.weapon]) player.equipped.weapon = equipped.weapon
    if (equipped?.armor  && C.ITEMS[equipped.armor])  player.equipped.armor  = equipped.armor
    await player.save()
    res.json({ ok: true })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ─────────────────────────────────────────────────────────────────
//  CRIME  — server rolls outcome, applies heat
// ─────────────────────────────────────────────────────────────────

app.get('/api/crimes', (req, res) => {
  res.json(Object.entries(C.CRIMES).map(([id, c]) => ({
    id, name: c.name, chance: c.chance,
    cashRange: [c.cashMin, c.cashMax],
    xp: c.xp, heat: c.heat, cdMs: c.cdMs,
    nerveReq: c.nerveReq || 0,
  })))
})

app.post('/api/crime/rest', auth, async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })

    const now = Date.now()
    if (player.cooldowns.rest && new Date(player.cooldowns.rest).getTime() > now) {
      return res.status(400).json({ error: 'Still resting' })
    }

    player.computeNerve()
    player.nerve.current = Math.min(player.nerve.max || 40, (player.nerve.current || 0) + (C.NERVE.restGain || 5))
    player.cooldowns.rest = new Date(now + (C.NERVE.restCD || 15000))
    await player.save()

    res.json({ ok:true, player:player.toPrivateJSON() })
  } catch (err) {
    console.error('[Rest]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

app.post('/api/crime/run', auth, ...antiAbuse.protect('crime', 5, 2000), async (req, res) => {
  try {
    const { crimeId } = req.body
    const crime = C.CRIMES[crimeId]
    if (!crime) return res.status(400).json({ error: 'Unknown crime' })

    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })

    const now = Date.now()
    if (player.cooldowns.crime) {
      const cdEnd = new Date(player.cooldowns.crime).getTime()
      if (now < cdEnd) return res.status(400).json({ error: 'Crime on cooldown', retryInMs: cdEnd - now })
    }

    player.computeNerve()
    if ((player.nerve?.current || 0) < crime.nerveReq) {
      return res.status(400).json({ error: 'Need ' + crime.nerveReq + ' nerve', need: crime.nerveReq, have: player.nerve.current })
    }
    player.nerve.current -= crime.nerveReq

    player.decayHeat()
    const heatBand  = C.getHeatBand(player.heat.value)
    // Heat penalises success chance — Crime raises heat → future crimes harder
    const adjChance = Math.max(0.05, crime.chance - heatBand.winPenalty)
    const success   = Math.random() < adjChance

    let cash = 0, xp = 0, jailMins = 0

    if (success) {
      cash = Math.floor(crime.cashMin + Math.random() * (crime.cashMax - crime.cashMin))
      xp   = crime.xp
      player.cash           += cash
      player.heat.value      = Math.min(100, player.heat.value + crime.heat)
      player.heat.lastDecayAt = new Date(now)
      player.xp             += xp
      player.history.totalCashEarned += cash
      player.history.crimesCommitted  = (player.history.crimesCommitted || 0) + 1
      player.daily.cashEarned = (player.daily.cashEarned  || 0) + cash
      player.daily.crimesDone = (player.daily.crimesDone  || 0) + 1
      broadcastFeed({ type:'crime', icon:'💰', text: player.username + ' pulled off a ' + crime.name })
    } else {
      jailMins = crime.jailMins
      // Busted: lock attack cooldown slot (serves as jail timer)
      player.cooldowns.attack  = new Date(now + jailMins * 60000)
      player.heat.value        = Math.min(100, player.heat.value + crime.heat * 2)
      player.heat.lastDecayAt  = new Date(now)
      xp                       = Math.floor(crime.xp * 0.1)
      player.xp               += xp
    }

    player.cooldowns.crime = new Date(now + crime.cdMs)
    await player.save()

    // Apply soft penalty based on abuse score
    const crimeAbuse = req._abuse || { score: 0 }
    const crimeReward = antiAbuse.applySoftPenalty({ cash, xp }, crimeAbuse.score)
    if (crimeReward._penaltyDelay) await new Promise(r => setTimeout(r, crimeReward._penaltyDelay))

    res.json({
      success, busted: !success,
      cash:      crimeReward.cash,
      xp:        crimeReward.xp,
      jailMins,
      heat:      player.heat.value,
      cooldownMs: crime.cdMs,
      player:    player.toPrivateJSON(),  // client hydrates from this
    })
  } catch (err) {
    console.error('[Crime]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ─────────────────────────────────────────────────────────────────
//  MISSIONS — server computes energy + heat effects
// ─────────────────────────────────────────────────────────────────

app.post('/api/missions/:id/run', auth, ...antiAbuse.protect('mission', 3, 2000), async (req, res) => {
  try {
    const diff = req.body.difficulty || req.body.approach || 'medium'
    const mDef = C.MISSIONS[diff]
    if (!mDef) return res.status(400).json({ error: 'Invalid difficulty' })

    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })

    const now = Date.now()
    if (player.cooldowns.mission) {
      const cdEnd = new Date(player.cooldowns.mission).getTime()
      if (now < cdEnd) return res.status(400).json({ error: 'Mission on cooldown', retryInMs: cdEnd - now })
    }

    // Server computes real energy
    player.computeEnergy()
    if (player.energy.current < mDef.energyCost)
      return res.status(400).json({ error: 'Not enough energy', need: mDef.energyCost, have: player.energy.current })

    // Heat penalises win chance
    player.decayHeat()
    const heatBand  = C.getHeatBand(player.heat.value)
    const adjChance = Math.max(0.05, mDef.chance - heatBand.winPenalty)
    const won       = Math.random() < adjChance

    const cash = won ? Math.round(mDef.cash * (0.8 + Math.random() * 0.4)) : 0
    const xp   = won ? Math.round(mDef.xp   * (0.8 + Math.random() * 0.4))
                     : Math.round(mDef.xp * 0.15)
    const rep  = won ? Math.round(cash * 0.05) : -5

    player.energy.current = Math.max(0, player.energy.current - mDef.energyCost)

    if (won) {
      player.cash        += cash
      player.heat.value   = Math.min(100, player.heat.value + mDef.heat)
      player.heat.lastDecayAt = new Date(now)
      player.history.totalCashEarned    += cash
      player.history.missionsCompleted   = (player.history.missionsCompleted || 0) + 1
      player.daily.cashEarned  = (player.daily.cashEarned  || 0) + cash
      player.daily.missionsDone = (player.daily.missionsDone || 0) + 1
    }
    player.xp         += xp
    player.reputation  = Math.max(0, (player.reputation || 0) + rep)
    player.cooldowns.mission = new Date(now + mDef.cdMs)
    await player.save()

    const missionAbuse = req._abuse || { score: 0 }
    const missionReward = antiAbuse.applySoftPenalty({ cash, xp, rep }, missionAbuse.score)
    if (missionReward._penaltyDelay) await new Promise(r => setTimeout(r, missionReward._penaltyDelay))

    res.json({
      won,
      cash:            missionReward.cash,
      xp:              missionReward.xp,
      rep:             missionReward.rep,
      heat:            player.heat.value,
      energyRemaining: player.energy.current,
      cooldownMs:      mDef.cdMs,
      serverTime:      now,
      player:          player.toPrivateJSON(),  // client hydrates from this
    })
  } catch (err) {
    console.error('[Mission]', err)
    res.status(500).json({ error: 'Server error' })
  }
})



app.get('/api/missions/cooldown', auth, async (req, res) => {
  try {
    const player = await Player.findById(req.playerId).select('cooldowns')
    if (!player) return res.status(404).json({ error: 'Not found' })
    const cd        = player.cooldowns?.mission ? new Date(player.cooldowns.mission).getTime() : 0
    res.json({ remaining: Math.max(0, cd - Date.now()), cooldownEndsAt: cd || null })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ─────────────────────────────────────────────────────────────────
//  COMBAT — server-authoritative, notifies defender server-side
// ─────────────────────────────────────────────────────────────────

app.post('/api/combat/attack', auth, ...antiAbuse.protect('attack', 3, 5000), async (req, res) => {
  try {
    const { defenderUsername } = req.body
    if (!defenderUsername) return res.status(400).json({ error: 'Defender required' })

    const [attacker, defender] = await Promise.all([
      Player.findById(req.playerId),
      Player.findOne({ username: defenderUsername.toUpperCase() }),
    ])
    if (!attacker) return res.status(404).json({ error: 'Attacker not found' })
    if (!defender) return res.status(404).json({ error: 'Defender not found' })
    if (attacker._id.equals(defender._id)) return res.status(400).json({ error: 'Cannot attack yourself' })

    const now = Date.now()
    if (attacker.cooldowns.attack) {
      const cdEnd = new Date(attacker.cooldowns.attack).getTime()
      if (now < cdEnd) return res.status(400).json({ error: 'Attack on cooldown', retryInMs: cdEnd - now })
    }

    // Heat affects win chance
    attacker.decayHeat()
    defender.decayHeat()
    const atkHeatBand  = C.getHeatBand(attacker.heat.value)
    const atkStr       = (attacker.stats.strength || 50) + (attacker.level || 1) * 5
    const defDef       = (defender.stats.defense  || 50) + (defender.level  || 1) * 5
    let successChance  = Math.min(85, Math.max(15, 50 + (atkStr - defDef) / 2))
    successChance      = Math.max(5, successChance - atkHeatBand.winPenalty * 100)

    // [ELITE] Server-authoritative combat modifiers
    const isOverdrive = attacker.heat.value >= 80
    const pvpStreak   = attacker.history.pvpStreak || 0
    const streakMult  = pvpStreak >= 10 ? 2.0 : pvpStreak >= 5 ? 1.5 : pvpStreak >= 3 ? 1.25 : 1.0
    
    const myTotalPow  = (attacker.stats.strength || 0) + (attacker.stats.defense || 0) + (attacker.stats.speed || 0) + (attacker.stats.dexterity || 0)
    const oppTotalPow = (defender.stats.strength || 0) + (defender.stats.defense || 0) + (defender.stats.speed || 0) + (defender.stats.dexterity || 0)
    let underdogMult = 1.0
    if (myTotalPow < oppTotalPow) {
      const gap = (oppTotalPow - myTotalPow) / (oppTotalPow || 1)
      underdogMult = gap > 0.3 ? 1.6 : gap > 0.15 ? 1.3 : 1.1
    }
    
    const odMult = isOverdrive ? 2.0 : 1.0
    if (isOverdrive) successChance -= 15 // Overdrive penalty: high risk, high reward

    const won      = Math.random() * 100 <= successChance
    const isCrit   = won  && Math.random() * 100 <= (attacker.stats.critChance  || 5)
    const isDodged = !won && Math.random() * 100 <= (defender.stats.dodgeChance || 5)

    const baseDmg    = Math.floor(((attacker.stats.strength || 50) * 0.4) + Math.random() * 20)
    const damage     = isCrit ? Math.floor(baseDmg * 1.8) : baseDmg
    
    // Base cash stolen
    let cashStolen = won
      ? Math.floor(Math.min(defender.cash * C.ECONOMY.pvpCashStealPct, C.ECONOMY.pvpMaxSteal))
      : 0
    
    // Apply server-authoritative multipliers
    if (won) {
      cashStolen = Math.floor(cashStolen * streakMult * underdogMult * odMult)
    }

    const repChange  = won ? 50 : -10
    const xpGained   = won ? 200 : 50
    const heatGained = 15   // PvP raises attacker heat

    if (won) {
      attacker.cash       += cashStolen
      defender.cash        = Math.max(0, defender.cash - cashStolen)
      attacker.reputation += repChange
      attacker.xp         += xpGained

      attacker.history.pvpStreak = (attacker.history.pvpStreak || 0) + 1
      if (attacker.history.pvpStreak > (attacker.history.pvpBestStreak || 0)) {
        attacker.history.pvpBestStreak = attacker.history.pvpStreak
      }
      attacker.history.totalWins++
      defender.history.totalLosses++
      if (isCrit) attacker.history.criticalHits++
    } else {
      attacker.history.pvpStreak = 0 // Reset streak on loss
      attacker.reputation += repChange
      attacker.xp         += xpGained
      if (isDodged) defender.history.dodgesLanded++
      attacker.history.totalLosses++
      defender.history.totalWins++
    }

    attacker.history.totalAttacks++
    attacker.history.totalCashEarned  += cashStolen
    attacker.daily.attacksDone         = (attacker.daily.attacksDone || 0) + 1
    attacker.heat.value                = Math.min(100, attacker.heat.value + heatGained)
    attacker.heat.lastDecayAt           = new Date(now)
    attacker.cooldowns.attack           = new Date(now + C.COOLDOWNS.attack)

    await Promise.all([attacker.save(), defender.save()])

    const log = await CombatLog.create({
      attacker:      attacker.username,
      defender:      defender.username,
      attackerGang:  attacker.gang,
      defenderGang:  defender.gang,
      outcome:       won ? 'WIN' : 'LOSS',
      repChange, cashChange: cashStolen, xpGained, heatGained, damage, isCrit, isDodged,
      successChance, weaponUsed: attacker.equipped.weapon || '',
    })

    // Server notifies defender — client never relays this
    const { notifyAttack } = require('./socket')
    notifyAttack(log)

    const combatAbuse = req._abuse || { score: 0 }
    const combatReward = antiAbuse.applySoftPenalty(
      { cash: cashStolen, xp: xpGained, rep: repChange },
      combatAbuse.score
    )
    if (combatReward._penaltyDelay) await new Promise(r => setTimeout(r, combatReward._penaltyDelay))

    res.json({
      outcome:       won ? 'WIN' : 'LOSS',
      cashStolen:    combatReward.cash,
      xpGained:      combatReward.xp,
      repChange:     combatReward.rep,
      damage, isCrit, isDodged,
      heat:          attacker.heat.value,
      successChance,
      cooldownMs:    C.COOLDOWNS.attack,
      player:        attacker.toPrivateJSON(),  // client hydrates from this
    })
  } catch (err) {
    console.error('[Combat]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ─────────────────────────────────────────────────────────────────
//  HEAT — explicit bribe endpoint (cash sink)
// ─────────────────────────────────────────────────────────────────

app.post('/api/heat/bribe', auth, async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    player.decayHeat()
    const heat = player.heat.value
    if (heat <= 0) return res.status(400).json({ error: 'Heat already zero' })
    const cost = Math.floor(heat * 500)   // higher heat = more expensive to cool
    if (player.cash < cost) return res.status(400).json({ error: 'Need $' + cost + ' to bribe cops' })
    player.cash      -= cost
    player.heat.value = Math.max(0, heat - 30)
    player.heat.lastDecayAt = new Date()
    await player.save()
    res.json({ ok: true, heat: player.heat.value, cashSpent: cost, cash: player.cash })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ── HOSPITAL — xanax (energy) & debt clear ───────────────────────
app.post('/api/hospital/xanax', auth, async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (player.cash < 15000) return res.status(400).json({ error: 'Need $15,000 for Xanax' })
    player.cash -= 15000
    player.energy.current = player.energy.max
    player.heat.value = Math.min(100, player.heat.value + 10)
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

app.post('/api/hospital/pay-debt', auth, async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    const debt = player.hospitalDebt || 0
    if (debt <= 0) return res.status(400).json({ error: 'No debt to pay' })
    if (player.cash < debt) return res.status(400).json({ error: 'Need $' + debt + ' to pay debt' })
    player.cash -= debt
    player.hospitalDebt = 0
    await player.save()
    res.json({ player: player.toPrivateJSON() })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ─────────────────────────────────────────────────────────────────
//  TERRITORY — server-ticked income, heat reduces per-member share
// ─────────────────────────────────────────────────────────────────

app.get('/api/territories', async (req, res) => {
  try { res.json(await Territory.find({}).lean()) }
  catch (err) { res.status(500).json({ error: 'Server error' }) }
})

app.get('/api/territory/:name', async (req, res) => {
  try {
    const t = await Territory.findOne({ name: req.params.name.toUpperCase() }).lean()
    if (!t) return res.status(404).json({ error: 'Not found' })
    res.json(t)
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

async function runTerritoryIncomeTick() {
  try {
    const gangs = await Gang.find({ 'territories.0': { $exists: true } }).lean()
    for (const gang of gangs) {
      if (!gang.territories?.length) continue
      const owned = await Territory.find({ owner: gang.name }).lean()
      if (!owned.length) continue
      const baseIncome = owned.reduce((s, t) => s + (t.income || C.TERRITORY.baseIncome), 0)

      const memberIds = gang.members.map(m => m.playerId)
      const members   = await Player.find({ _id: { $in: memberIds } }).select('_id username heat cash').lean()

      for (const member of members) {
        // Heat reduces each member's income share — interconnection
        const heatBand = C.getHeatBand(member.heat?.value || 0)
        const income   = Math.floor(baseIncome * heatBand.incomeMult)
        if (income <= 0) continue
        await Player.findByIdAndUpdate(member._id, {
          $inc: { cash: income, 'history.totalCashEarned': income },
        })
        // Push to client via socket
        const newCash = (member.cash || 0) + income
        pushCash(member.username, newCash, gang.name)
      }

      TerritoryIncomeLog.create({ gangName: gang.name, income: baseIncome, territories: owned.length }).catch(() => {})
    }
  } catch (err) { console.error('[IncomeTick]', err.message) }
}

setInterval(runTerritoryIncomeTick, C.TERRITORY.incomeIntervalMs)
console.log('[Income] Territory tick every', C.TERRITORY.incomeIntervalMs / 60000, 'min')

// ─────────────────────────────────────────────────────────────────
//  GANG
// ─────────────────────────────────────────────────────────────────

app.get('/api/gangs',       async (req, res) => {
  try { res.json(await Gang.find({}).select('-hq.upgrades').lean()) }
  catch (err) { res.status(500).json({ error: 'Server error' }) }
})
app.get('/api/gangs/:name', async (req, res) => {
  try {
    const g = await Gang.findOne({ name: req.params.name.toUpperCase() }).lean()
    if (!g) return res.status(404).json({ error: 'Not found' })
    res.json(g)
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})
app.get('/api/gang/:name', async (req, res) => {
  try {
    const g = await Gang.findOne({ name: req.params.name.toUpperCase() }).lean()
    if (!g) return res.status(404).json({ error: 'Not found' })
    res.json(g)
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

app.post('/api/gang/create', auth, async (req, res) => {
  try {
    const { name, tag, color } = req.body
    if (!name || !tag) return res.status(400).json({ error: 'Name and tag required' })
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    if (player.gang && player.gang !== 'NONE') return res.status(400).json({ error: 'Leave current gang first' })
    if (player.cash < C.ECONOMY.gangCreateCost) return res.status(400).json({ error: 'Need $' + C.ECONOMY.gangCreateCost })
    if (await Gang.findOne({ name: name.toUpperCase() })) return res.status(400).json({ error: 'Name taken' })

    const gang = await Gang.create({
      name:    name.toUpperCase(),
      tag:     tag.toUpperCase().slice(0, 5),
      color:   color || '#ffffff',
      members: [{ playerId: player._id, username: player.username, role: 'BOSS' }],
    })
    player.gang  -= 0 // touch
    player.gang   = gang.name
    player.cash  -= C.ECONOMY.gangCreateCost
    await player.save()
    broadcastFeed({ type:'gang', icon:'◈', text: player.username + ' founded ' + gang.name })
    res.json({ gang, player: player.toPrivateJSON() })
  } catch (err) {
    console.error('[Gang Create]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

app.post('/api/gang/join', auth, async (req, res) => {
  try {
    const { gangName } = req.body
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    if (player.gang && player.gang !== 'NONE') return res.status(400).json({ error: 'Leave current gang first' })

    // Atomic join — prevents duplicate + overflow
    const gang = await Gang.findOneAndUpdate(
      {
        name: gangName.toUpperCase(),
        'members.playerId': { $ne: player._id },
        $expr: { $lt: [{ $size: '$members' }, C.ECONOMY.gangMaxMembers] },
      },
      { $push: { members: { playerId: player._id, username: player.username, role: 'RECRUIT' } } },
      { new: true }
    )
    if (!gang) {
      const exists = await Gang.findOne({ name: gangName.toUpperCase() })
      if (!exists) return res.status(404).json({ error: 'Gang not found' })
      return res.status(400).json({ error: 'Gang full or already a member' })
    }
    player.gang = gang.name
    await player.save()
    broadcastFeed({ type:'gang', icon:'◈', text: player.username + ' joined ' + gang.name })
    res.json({ gang, player: player.toPrivateJSON() })
  } catch (err) {
    console.error('[Gang Join]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ─────────────────────────────────────────────────────────────────
//  DAILY
// ─────────────────────────────────────────────────────────────────

app.get('/api/daily', auth, async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    const today = new Date().toISOString().slice(0, 10)
    if (!player.daily || player.daily.date !== today) {
      player.daily = { date: today, attacksDone:0, missionsDone:0, cashEarned:0, crimesDone:0, claimed:false }
      await player.save()
    }
    res.json({
      goals: [
        { id:'attack',  label:'Attack 1 player',  done: player.daily.attacksDone  || 0, target:1,    reward:'+150 REP'      },
        { id:'mission', label:'Run 3 missions',   done: player.daily.missionsDone || 0, target:3,    reward:'+$500 · +200 XP'},
        { id:'earn',    label:'Earn $1,000',       done: Math.min(player.daily.cashEarned || 0, 1000), target:1000, reward:'Daily bonus'},
        { id:'crime',   label:'Commit 2 crimes',  done: player.daily.crimesDone   || 0, target:2,    reward:'+Heat resist'  },
      ],
      claimed: player.daily.claimed || false,
      date:    today,
      streak:  player.daily.streak  || 0,
    })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

app.post('/api/daily/claim', auth, async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })
    const today = new Date().toISOString().slice(0, 10)
    if (!player.daily || player.daily.date !== today) return res.status(400).json({ error: 'No daily progress' })
    if (player.daily.claimed) return res.status(400).json({ error: 'Already claimed' })
    const allDone = player.daily.attacksDone >= 1 && player.daily.missionsDone >= 3 && player.daily.cashEarned >= 1000
    if (!allDone) return res.status(400).json({ error: 'Complete all goals first' })
    const cashReward = 1000 + (player.level || 1) * 100
    const xpReward   = 500  + (player.level || 1) * 50
    player.cash                   += cashReward
    player.xp                     += xpReward
    player.history.totalCashEarned += cashReward
    player.daily.claimed           = true
    player.daily.streak            = (player.daily.streak || 0) + 1
    await player.save()
    res.json({ ok: true, cashReward, xpReward, streak: player.daily.streak })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ─────────────────────────────────────────────────────────────────
//  LEADERBOARDS
// ─────────────────────────────────────────────────────────────────

app.get('/api/leaderboard/:type', async (req, res) => {
  try {
    const sort  = req.params.type === 'kills' ? 'history.totalWins'
                : req.params.type === 'rep'   ? 'reputation'
                : 'cash'
    const players = await Player.find({}).select('username level cash reputation history gang')
      .sort({ [sort]: -1 }).limit(20).lean()
    res.json(players)
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})
app.get('/api/leaderboard/players', async (req, res) => {
  try {
    res.json(await Player.find({}).sort({ reputation: -1 }).limit(20).select('username gang level reputation').lean())
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})
app.get('/api/leaderboard/gangs', async (req, res) => {
  try {
    const gangs = await Gang.find({}).sort({ reputation: -1 }).limit(20).select('name reputation members').lean()
    res.json(gangs.map(g => ({ name: g.name, reputation: g.reputation||0, memberCount: (g.members||[]).length })))
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ─────────────────────────────────────────────────────────────────
//  FEED, CHAT, NOTIFICATIONS, PLAYERS
// ─────────────────────────────────────────────────────────────────

app.get('/api/feed', async (req, res) => {
  try {
    const events = await FeedEvent.find({}).sort({ timestamp: -1 }).limit(20).lean()
    res.json(events.reverse())
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

app.get('/api/chat/:channel', auth, async (req, res) => {
  try {
    const channel = req.params.channel === 'gang' ? 'gang' : 'global'
    const query   = { channel }
    if (channel === 'gang') {
      const p = await Player.findById(req.playerId).select('gang')
      if (!p?.gang || p.gang === 'NONE') return res.status(400).json({ error: 'Not in a gang' })
      query.gangName = p.gang
    }
    const messages = await ChatMessage.find(query).sort({ timestamp: -1 }).limit(50).lean()
    res.json(messages.reverse())
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

app.get('/api/notifications', auth, async (req, res) => {
  try {
    res.json(await Notification.find({ username: req.username }).sort({ timestamp: -1 }).limit(30).lean())
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

app.post('/api/notifications/read', auth, async (req, res) => {
  try {
    await Notification.updateMany({ username: req.username }, { read: true })
    res.json({ ok: true })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

app.get('/api/players', optAuth, async (req, res) => {
  try {
    const players = await Player.find({ online: true })
      .select('username gang level reputation stats history online')
      .limit(50).lean()
    res.json(players.map(p => ({
      id:      p._id,
      name:    p.username,
      gang:    p.gang || 'NONE',
      level:   p.level || 1,
      rep:     p.reputation || 0,
      str:     p.stats?.strength || 50,
      def:     p.stats?.defense  || 50,
      spd:     p.stats?.speed    || 50,
      online:  true,
      history: p.history || {},
    })))
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

app.get('/api/players/online', async (req, res) => {
  try { res.json({ count: getOnlineCount() }) }
  catch (err) { res.status(500).json({ error: 'Server error' }) }
})

app.get('/api/status', (req, res) => res.json({ online: getOnlineCount(), ts: Date.now() }))

// ─────────────────────────────────────────────────────────────────
//  SEASON
// ─────────────────────────────────────────────────────────────────

app.get('/api/season', async (req, res) => {
  try {
    const now  = new Date()
    const end  = new Date(now.getFullYear(), now.getMonth() + 1, 1)
    const days = Math.ceil((end - now) / 86400000)
    if (mongoose.connection.readyState !== 1) return res.json({ number:1, daysLeft:days, leaderboard:[] })
    const players = await Player.find({}).sort({ reputation:-1 }).limit(20).select('username gang reputation season').lean()
    res.json({
      number: 1, daysLeft: days,
      leaderboard: players.map(p => ({
        username: p.username, gang: p.gang || 'NONE',
        'season.rep': p.season?.rep || p.reputation || 0,
      })),
    })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ─────────────────────────────────────────────────────────────────
//  SYSTEMS + PAYMENTS ROUTERS
// ─────────────────────────────────────────────────────────────────

// Mount systems under /api — apply auth middleware
const systemsRouter  = require('./systems')
const paymentsRouter = require('./payments')
const buildingsRouter = require('./buildings')
const objectivesRouter = require('./objectives')
const economyRouter  = require('./economy-engine')
const gangDiplomacyRouter = require('./gang-diplomacy')

// Pass req.playerId to systemsRouter via authMiddleware
app.use('/api', auth, systemsRouter)
app.use('/api', auth, buildingsRouter)
app.use('/api', auth, objectivesRouter)
app.use('/api', auth, economyRouter)
app.use('/api', auth, gangDiplomacyRouter)
app.use('/api/payment', auth, paymentsRouter)

// ─────────────────────────────────────────────────────────────────
//  CATCH-ALL
// ─────────────────────────────────────────────────────────────────
app.get(/.*/, (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'API route not found' });
  res.sendFile(path.join(clientPath, 'index.html'));
});

// GLOBAL ERROR HANDLER
app.use((err, req, res, next) => {
  console.error('[Global Error Handler]', err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Server error', message: err.message });
});

const { startEconomyLoops } = require('./loops')
startEconomyLoops()

const PORT = process.env.PORT || 3000
http.listen(PORT, '0.0.0.0', () => console.log('[UW] v6 on http://localhost:' + PORT))
