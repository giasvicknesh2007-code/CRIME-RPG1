'use strict'
// ─────────────────────────────────────────────────────────────────
//  socket.js  (server)
//
//  Fixes from v4:
//  [1] player:join validates JWT — username spoofing impossible
//  [2] gang:war_contribution has per-player DB cooldown
//  [3] player:attack_notify blocked — notifyAttack() is server-initiated
//  [4] War resolution uses setInterval polling warEndsAt, not setTimeout
//  [5] notifyPlayer pushes player:cash after territory income tick
// ─────────────────────────────────────────────────────────────────
const jwt = require('jsonwebtoken')
const JWT_SECRET = process.env.JWT_SECRET || 'CHANGE_THIS_IN_PRODUCTION_NOW'

let _io       = null
let _models   = null
const _rooms  = {}         // username → socket.id
let _onlineCount = 0

function initSockets(io, models) {
  _io     = io
  _models = models

  // [1] JWT auth before connection
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token
    if (!token) return next(new Error('No token'))
    try {
      const decoded       = jwt.verify(token, JWT_SECRET)
      socket.playerId     = decoded.id
      socket.username     = decoded.username
      next()
    } catch (e) {
      next(new Error('Invalid token'))
    }
  })

  io.on('connection', (socket) => {
    _onlineCount++

    socket.on('player:join', async ({ token } = {}) => {
      // [1] Re-verify token from payload — never trust socket.username alone
      let username
      try {
        const decoded = jwt.verify(token, JWT_SECRET)
        username      = decoded.username
      } catch (e) {
        socket.emit('auth:logout')
        return
      }

      socket.username = username
      _rooms[username] = socket.id
      socket.join('global')
      socket.join('player:' + username)

      try {
        const player = await _models.Player.findOne({ username: username.toUpperCase() })
        if (player) {
          player.online    = true
          player.lastSeen  = new Date()
          await player.save()

          // Join gang room
          if (player.gang && player.gang !== 'NONE') {
            socket.join('gang:' + player.gang)
          }

          socket.emit('server:welcome', { onlineCount: _onlineCount })
          io.emit('server:online_count', { count: _onlineCount })
        }
      } catch (e) {
        console.error('[Socket] join error:', e.message)
      }
    })

    socket.on('disconnect', async () => {
      _onlineCount = Math.max(0, _onlineCount - 1)
      if (socket.username) {
        delete _rooms[socket.username]
        try {
          await _models.Player.findOneAndUpdate(
            { username: socket.username },
            { $set: { online: false, lastSeen: new Date() } }
          )
        } catch (e) {}
      }
      io.emit('server:online_count', { count: _onlineCount })
    })

    // Chat
    socket.on('chat:send', async ({ channel, text, gangName }) => {
      if (!socket.username) return
      if (!text || typeof text !== 'string' || text.trim().length > 200) return
      const safe = text.trim().replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const ch   = channel === 'gang' ? 'gang' : 'global'
      const msg  = { from: socket.username, text: safe, timestamp: new Date() }
      if (ch === 'gang' && gangName) {
        msg.gangName = gangName
        io.to('gang:' + gangName).emit('chat:message', msg)
      } else {
        io.to('global').emit('chat:message', msg)
      }
      try {
        await _models.ChatMessage.create({ channel: ch, gangName: gangName || '', from: socket.username, text: safe })
      } catch (e) {}
    })

    // [2] War contribution — server checks DB cooldown, never trust client score
    socket.on('gang:war_contribution', async ({ territory }) => {
      if (!socket.username || !socket.playerId) return
      try {
        const player = await _models.Player.findById(socket.playerId)
        if (!player || !player.gang || player.gang === 'NONE') return

        const cdKey  = territory + '_warcontrib'
        const last   = player.warContribCooldowns?.[cdKey]
          ? new Date(player.warContribCooldowns[cdKey]).getTime() : 0
        const now    = Date.now()
        if (now - last < 60000) return  // 1-min cooldown per player per territory

        player.warContribCooldowns              = player.warContribCooldowns || {}
        player.warContribCooldowns[cdKey]        = new Date(now)
        player.markModified('warContribCooldowns')
        await player.save()

        // Increment attacker war score
        await _models.Territory.findOneAndUpdate(
          { name: territory.toUpperCase(), underAttack: true, attackingGang: player.gang },
          { $inc: { 'warScore.attacker': 1 } }
        )

        socket.to('gang:' + player.gang).emit('gang:war_score_update', { territory, gang: player.gang })
      } catch (e) {
        console.error('[warContrib]', e.message)
      }
    })

    // [3] Block player:attack_notify from client — server-initiated only
    socket.on('player:attack_notify', () => {
      // silently ignore — notifyAttack() is called from the REST route after DB write
    })
  })
}

// ── Server-initiated helpers ──────────────────────────────────────

// Called from /api/combat/attack after CombatLog is written
function notifyAttack(log) {
  if (!_io) return
  const room = 'player:' + log.defender
  _io.to(room).emit('player:attacked', {
    attacker:   log.attacker,
    outcome:    log.outcome,
    cashChange: log.cashChange || 0,
    damage:     log.damage     || 0,
    isCrit:     log.isCrit     || false,
  })
}

// Notify a specific player by username
function notifyPlayer(username, event, data) {
  if (!_io) return
  _io.to('player:' + username).emit(event, data)
}

// [5] Push cash to a player after territory income tick
function pushCash(username, cash, source) {
  if (!_io) return
  _io.to('player:' + username).emit('player:cash', { cash, source: source || 'territory' })
}

// Broadcast to all online players
function broadcastFeed(event) {
  if (!_io) return
  _io.to('global').emit('feed:event', event)
  // Persist
  if (_models?.FeedEvent) {
    _models.FeedEvent.create(event).catch(() => {})
  }
}

function getOnlineCount() { return _onlineCount }

// [4] War resolution — setInterval polling, survives restarts
function startWarResolutionTimer({ Territory, Gang, FeedEvent }) {
  setInterval(async () => {
    try {
      const now  = new Date()
      const wars = await Territory.find({ underAttack: true, warEndsAt: { $lte: now } })
      for (const t of wars) {
        const atkScore = t.warScore?.attacker || 0
        const defScore = t.warScore?.defender || 0
        const attackerWon = atkScore > defScore

        if (attackerWon) {
          const prevOwner = t.owner
          t.owner         = t.attackingGang || t.owner
          // Update gang territory lists
          await Gang.findOneAndUpdate({ name: t.owner },      { $addToSet: { territories: t.name } })
          await Gang.findOneAndUpdate({ name: prevOwner },     { $pull:    { territories: t.name } })
          if (_io) {
            _io.to('global').emit('territory:captured', { territory: t.name, capturedBy: t.owner })
            FeedEvent.create({ type:'war', icon:'⚑', text: t.owner + ' seized ' + t.name }).catch(() => {})
          }
        }

        t.underAttack   = false
        t.attackingGang = ''
        t.warScore      = { attacker: 0, defender: 0 }
        t.warEndsAt     = null
        t.warStarted    = null
        await t.save()
      }
    } catch (e) {
      console.error('[WarResolution]', e.message)
    }
  }, 30000) // check every 30s
}

module.exports = {
  initSockets,
  notifyAttack,
  notifyPlayer,
  pushCash,
  broadcastFeed,
  getOnlineCount,
  startWarResolutionTimer,
}
