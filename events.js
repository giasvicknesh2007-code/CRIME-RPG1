'use strict'
// ─────────────────────────────────────────────────────────────────
//  routes/events.js + eventManager (server)
//
//  Timed global events broadcast via socket every 6 hours.
//  Players online benefit immediately; offline players miss out.
//  This creates: urgency + FOMO + social coordination pressure.
//
//  Usage in server.js:
//    const { eventManager, eventsRouter } = require('./routes/events')
//    eventManager.init(io)
//    app.use('/api/events', eventsRouter)
//
//  Usage in crime/combat routes:
//    const { eventManager } = require('./routes/events')
//    const boost = eventManager.getBoostFor('pickpocket')
// ─────────────────────────────────────────────────────────────────
const express = require('express')
const router  = express.Router()

// ── EVENT DEFINITIONS ─────────────────────────────────────────────
const EVENT_TYPES = [
  {
    id:       'police_distraction',
    icon:     '🔥',
    name:     'Police Distraction',
    desc:     'Pickpocket and mugging pay 3× for 2 hours — cops are busy elsewhere',
    affects:  ['pickpocket', 'mugging'],
    type:     'crime_mult',
    mult:     3.0,
    duration: 2 * 3600000,
    color:    '#4ade80',
  },
  {
    id:       'gang_mobilization',
    icon:     '⚔️',
    name:     'Gang Mobilization',
    desc:     'Territory war attacks deal 2× score for 2 hours',
    affects:  ['territory_war'],
    type:     'war_boost',
    mult:     2.0,
    duration: 2 * 3600000,
    color:    '#f87171',
  },
  {
    id:       'black_market_boom',
    icon:     '📈',
    name:     'Black Market Boom',
    desc:     'All consumables cost 50% less for 2 hours',
    affects:  ['consumables'],
    type:     'cost_reduction',
    mult:     0.5,
    duration: 2 * 3600000,
    color:    '#ffd700',
  },
  {
    id:       'police_crackdown',
    icon:     '🚨',
    name:     'Police Crackdown',
    desc:     'All bust chances +15% for 2 hours — only attempt crimes you can afford to lose',
    affects:  ['all_crimes'],
    type:     'bust_increase',
    mult:     0.15,
    duration: 2 * 3600000,
    color:    '#f87171',
    isNegative: true, // warns player rather than enticing them
  },
  {
    id:       'cartel_showdown',
    icon:     '💀',
    name:     'Cartel Showdown',
    desc:     'PvP cash steal +40% for 2 hours — everyone\'s exposed',
    affects:  ['pvp_steal'],
    type:     'pvp_boost',
    mult:     1.4,
    duration: 2 * 3600000,
    color:    '#a78bfa',
  },
  {
    id:       'heat_wave',
    icon:     '🌡️',
    name:     'Heat Wave',
    desc:     'Heat builds 2× faster for 2 hours — every action risks more',
    affects:  ['heat_gain'],
    type:     'heat_mult',
    mult:     2.0,
    duration: 2 * 3600000,
    color:    '#ff8c00',
    isNegative: true,
  },
]

// ── EVENT MANAGER ─────────────────────────────────────────────────
class EventManager {
  constructor() {
    this.activeEvent = null
    this._io         = null
    this._timer      = null
    this._nextTimer  = null
  }

  init(io) {
    this._io = io
    // Start first event after a random delay (15-60 min) to stagger server restarts
    const initialDelay = 15 * 60000 + Math.floor(Math.random() * 45 * 60000)
    this._nextTimer = setTimeout(() => this._startNextEvent(), initialDelay)
    console.log('[Events] Manager initialized — first event in', Math.round(initialDelay / 60000), 'min')
  }

  _startNextEvent() {
    // Pick a random event type
    const evt     = EVENT_TYPES[Math.floor(Math.random() * EVENT_TYPES.length)]
    const endsAt  = new Date(Date.now() + evt.duration)
    this.activeEvent = { ...evt, endsAt: endsAt.toISOString(), startedAt: new Date().toISOString() }

    console.log('[Events] Starting:', evt.name, '— ends at', endsAt.toLocaleTimeString())

    // Broadcast to all connected clients
    if (this._io) {
      this._io.emit('server:event_start', this.activeEvent)
    }

    // Schedule end
    this._timer = setTimeout(() => {
      console.log('[Events] Ending:', evt.name)
      const ended = { id: evt.id, name: evt.name }
      if (this._io) this._io.emit('server:event_end', ended)
      this.activeEvent = null

      // Schedule next event: 4-8 hours from now
      const nextDelay = (4 + Math.floor(Math.random() * 4)) * 3600000
      this._nextTimer = setTimeout(() => this._startNextEvent(), nextDelay)
    }, evt.duration)
  }

  // Called by crime/combat/market routes to check for active boost
  // Returns the multiplier if an event applies to this action, or 1.0
  getBoostFor(actionType) {
    if (!this.activeEvent) return 1.0
    const evt   = this.activeEvent
    if (new Date(evt.endsAt) < new Date()) { this.activeEvent = null; return 1.0 }

    switch (evt.type) {
      case 'crime_mult':
        if (evt.affects.includes(actionType) || evt.affects.includes('all_crimes')) return evt.mult
        break
      case 'bust_increase':
        if (actionType === 'bust_chance') return evt.mult // caller adds this to bust roll
        break
      case 'heat_mult':
        if (actionType === 'heat_gain') return evt.mult
        break
      case 'pvp_boost':
        if (actionType === 'pvp_steal') return evt.mult
        break
      case 'cost_reduction':
        if (actionType === 'consumable_price') return evt.mult
        break
      case 'war_boost':
        if (actionType === 'territory_war') return evt.mult
        break
    }
    return 1.0
  }

  getCurrent() {
    if (!this.activeEvent) return null
    if (new Date(this.activeEvent.endsAt) < new Date()) { this.activeEvent = null; return null }
    return {
      ...this.activeEvent,
      remainingMs: new Date(this.activeEvent.endsAt).getTime() - Date.now(),
    }
  }
}

const eventManager = new EventManager()

// ── ROUTES ────────────────────────────────────────────────────────

// GET /api/events/current — polled by client on boot
router.get('/current', (req, res) => {
  const evt = eventManager.getCurrent()
  res.json(evt || { active: false })
})

// GET /api/events/types — for UI rendering of event history/descriptions
router.get('/types', (req, res) => {
  res.json(EVENT_TYPES.map(e => ({
    id: e.id, icon: e.icon, name: e.name, desc: e.desc, color: e.color, isNegative: e.isNegative || false,
  })))
})

module.exports = { eventsRouter: router, eventManager, EVENT_TYPES }
