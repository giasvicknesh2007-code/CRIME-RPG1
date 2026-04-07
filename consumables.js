'use strict'
// ─────────────────────────────────────────────────────────────────
//  routes/consumables.js  (server)
//
//  Consumables are single-use items bought with cash that buff
//  exactly one system for one session. They connect the economy
//  to crimes, PvP, and missions in a single spend-and-burn loop.
//
//  No client prediction. Buy → hydrate. Use → hydrate.
//  Effects written to player doc, read by relevant routes.
// ─────────────────────────────────────────────────────────────────
const express = require('express')
const router  = express.Router()
const { Player } = require('./database/models')

// ── CONSUMABLE DEFINITIONS ───────────────────────────────────────
// Single source of truth. Client renders from this via GET /api/consumables.
const CONSUMABLES = {
  adrenaline: {
    id:     'adrenaline',
    name:   'Adrenaline Shot',
    icon:   '💉',
    cost:   3000,
    effect: 'nerve_refill',
    value:  20,
    desc:   'Instantly restores 20 nerve',
    detail: 'Bypass the 5min nerve regen timer. Use when you need to run crimes right now.',
    path:   null,  // available to all
  },
  energy_bar: {
    id:     'energy_bar',
    name:   'Energy Bar',
    icon:   '⚡',
    cost:   1500,
    effect: 'energy_boost',
    value:  30,
    desc:   'Instantly restores 30 energy',
    detail: 'Skip the energy regen wait. Useful before a mission chain.',
    path:   null,
  },
  ghost_mask: {
    id:     'ghost_mask',
    name:   'Ghost Mask',
    icon:   '🎭',
    cost:   5000,
    effect: 'bust_immunity',
    value:  1,
    desc:   'Your next crime cannot result in a bust',
    detail: 'One guaranteed success. Doesn\'t protect from cooldowns or heat. One use per purchase.',
    path:   null,
  },
  war_drum: {
    id:     'war_drum',
    name:   'War Drum',
    icon:   '🥁',
    cost:   8000,
    effect: 'combat_boost',
    value:  0.15,
    desc:   '+15% win chance in your next fight (1 hour)',
    detail: 'Activated on purchase. Expires after 1 hour or your next fight, whichever comes first.',
    path:   null,
  },
  heat_purge: {
    id:     'heat_purge',
    name:   'Heat Purge',
    icon:   '🧊',
    cost:   12000,
    effect: 'heat_reduction',
    value:  25,
    desc:   'Instantly reduces heat by 25 points',
    detail: 'Emergency escape from SCORCHED/INFERNO. Faster than waiting for decay.',
    path:   null,
  },
  // Path-exclusive consumables
  ghost_wire: {
    id:     'ghost_wire',
    name:   'Ghost Wire Tap',
    icon:   '📡',
    cost:   15000,
    effect: 'crime_tier3_access',
    value:  1,
    desc:   'Unlocks one Tier-3 crime attempt (GHOST only)',
    detail: 'Allows one Tier-3 crime run regardless of cooldowns. Ghost path only.',
    path:   'GHOST',
  },
  bounty_shield: {
    id:     'bounty_shield',
    name:   'Witness Silence',
    icon:   '🤐',
    cost:   10000,
    effect: 'bounty_immunity',
    value:  1,
    desc:   'Prevents bounty placement on you for 6 hours (ENFORCER only)',
    detail: 'Nobody can put a bounty on you for 6 hours. Enforcer path only.',
    path:   'ENFORCER',
  },
  market_tip: {
    id:     'market_tip',
    name:   'Inside Market Tip',
    icon:   '📊',
    cost:   6000,
    effect: 'market_fee_zero',
    value:  1,
    desc:   'Your next market sale has 0% fee (KINGPIN only)',
    detail: 'One free market transaction. Kingpin path only.',
    path:   'KINGPIN',
  },
}

module.exports.CONSUMABLES = CONSUMABLES

// ── GET /api/consumables ─────────────────────────────────────────
// Returns catalogue + player's current inventory counts
router.get('/', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId).select('consumables specializationPath')
    if (!player) return res.status(404).json({ error: 'Not found' })

    const inventory = Object.fromEntries(player.consumables || new Map())
    const path      = player.specializationPath || 'NONE'

    const catalogue = Object.values(CONSUMABLES)
      .filter(c => !c.path || c.path === path) // filter path-exclusives
      .map(c => ({ ...c, owned: inventory[c.id] || 0 }))

    res.json({ catalogue, inventory })
  } catch (err) {
    console.error('[Consumables GET]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ── POST /api/consumable/buy ─────────────────────────────────────
router.post('/buy', async (req, res) => {
  try {
    const { consumableId } = req.body
    const def = CONSUMABLES[consumableId]
    if (!def) return res.status(400).json({ error: 'Unknown consumable' })

    // Path restriction check
    if (def.path) {
      const player = await Player.findById(req.playerId).select('specializationPath')
      if ((player?.specializationPath || 'NONE') !== def.path) {
        return res.status(403).json({ error: def.path + ' specialization required for this item' })
      }
    }

    // Atomic cash deduction
    const player = await Player.findOneAndUpdate(
      { _id: req.playerId, cash: { $gte: def.cost } },
      { $inc: { cash: -def.cost } },
      { new: true }
    )
    if (!player) {
      const check = await Player.findById(req.playerId).select('cash')
      if (!check) return res.status(404).json({ error: 'Player not found' })
      return res.status(400).json({ error: 'Not enough cash — need $' + def.cost.toLocaleString() })
    }

    // Add to consumables inventory
    if (!player.consumables) player.consumables = new Map()
    const current = player.consumables.get(consumableId) || 0
    player.consumables.set(consumableId, current + 1)
    player.markModified('consumables')
    await player.save()

    res.json({ ok: true, consumableId, owned: current + 1, player: player.toPrivateJSON() })
  } catch (err) {
    console.error('[Consumable Buy]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

// ── POST /api/consumable/use ─────────────────────────────────────
router.post('/use', async (req, res) => {
  try {
    const { consumableId } = req.body
    const def = CONSUMABLES[consumableId]
    if (!def) return res.status(400).json({ error: 'Unknown consumable' })

    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error: 'Not found' })

    const owned = player.consumables?.get(consumableId) || 0
    if (owned <= 0) return res.status(400).json({ error: 'None in inventory' })

    // [AC-4] Consumable stacking prevention — one active effect per category
    const { canUseConsumable } = require('./anti-cheat')
    const stackCheck = canUseConsumable(player, def)
    if (!stackCheck.allowed) return res.status(400).json({ error: stackCheck.reason })

    // Deduct from inventory
    player.consumables.set(consumableId, owned - 1)
    player.markModified('consumables')

    // Apply effect
    const effectResult = await _applyEffect(player, def)
    if (effectResult.error) return res.status(400).json({ error: effectResult.error })

    await player.save()
    res.json({ ok: true, effect: def.effect, value: def.value, ...effectResult, player: player.toPrivateJSON() })
  } catch (err) {
    console.error('[Consumable Use]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

async function _applyEffect(player, def) {
  switch (def.effect) {

    case 'nerve_refill': {
      // Compute current nerve before adding
      const { computeNerve } = require('./nerve')
      computeNerve(player)
      const before = player.nerve?.current || 0
      player.nerve = player.nerve || { current: 0, max: 40, lastRegen: new Date() }
      player.nerve.current = Math.min(player.nerve.max || 40, before + def.value)
      return { nerveRestored: player.nerve.current - before, nerveCurrent: player.nerve.current }
    }

    case 'energy_boost': {
      const before = player.energy?.current || 0
      player.energy = player.energy || { current: 0, max: 100, lastRegen: new Date() }
      player.energy.current = Math.min(player.energy.max || 100, before + def.value)
      return { energyRestored: player.energy.current - before, energyCurrent: player.energy.current }
    }

    case 'bust_immunity': {
      player.bustImmunity = true
      player.markModified('bustImmunity')
      return { message: 'Your next crime cannot be busted' }
    }

    case 'combat_boost': {
      // 1-hour combat boost or expires on next fight (crime route clears it)
      player.combatBoost = {
        mult:      1 + def.value,
        expiresAt: new Date(Date.now() + 3600000),
      }
      player.markModified('combatBoost')
      return { message: '+' + Math.round(def.value * 100) + '% win chance for 1 hour', expiresAt: player.combatBoost.expiresAt }
    }

    case 'heat_reduction': {
      const { addHeat } = require('./heat')
      const before = player.heat || 0
      addHeat(player, -def.value, 'Heat Purge consumable')
      return { heatReduced: before - player.heat, heatCurrent: player.heat }
    }

    case 'crime_tier3_access': {
      player.tier3CrimeUnlocked = true
      player.markModified('tier3CrimeUnlocked')
      return { message: 'One Tier-3 crime attempt unlocked' }
    }

    case 'bounty_immunity': {
      player.bountyImmunityUntil = new Date(Date.now() + 6 * 3600000)
      player.markModified('bountyImmunityUntil')
      return { message: 'Immune to bounty placement for 6 hours', until: player.bountyImmunityUntil }
    }

    case 'market_fee_zero': {
      player.nextMarketFeeZero = true
      player.markModified('nextMarketFeeZero')
      return { message: 'Next market sale has 0% fee' }
    }

    default:
      return { error: 'Unknown effect: ' + def.effect }
  }
}

module.exports = router
