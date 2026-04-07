'use strict'
// ─────────────────────────────────────────────────────────────────
//  nerve.js  —  Nerve Regeneration Utility
//  Centralizes nerve calculations used across systems.
// ─────────────────────────────────────────────────────────────────
const { ENERGY } = require('./constants/game')

/**
 * Computes player nerve based on elapsed time since last regen.
 * Returns current nerve value and updates the player object.
 * 
 * @param {object} player - Mongoose Player document
 * @returns {number} current nerve
 */
function computeNerve(player) {
  const now = Date.now()
  const lastRegen = player.nerve?.lastRegen ? new Date(player.nerve.lastRegen).getTime() : now
  const elapsedMin = Math.max(0, Math.floor((now - lastRegen) / 60000))
  
  // Base 1 per min, Enforcers/Ghosts or specific perks might boost this
  let regenRate = 1
  if ((player.perks || []).includes('nerve_regen')) regenRate = 2
  if (player.specializationPath === 'GHOST')        regenRate += 1

  // Handle migration from old Number to object
  if (!player.nerve || typeof player.nerve !== 'object') {
    player.nerve = { current: 40, max: 40, lastRegen: new Date() }
  }

  const regen = elapsedMin * regenRate
  player.nerve.current   = Math.min(player.nerve.max || 40, (player.nerve.current || 0) + regen)
  player.nerve.lastRegen = new Date(now)
  
  // Ensure changes are tracked
  player.markModified('nerve')
  
  return player.nerve.current
}

module.exports = { computeNerve }
