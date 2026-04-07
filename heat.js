'use strict'
// ─────────────────────────────────────────────────────────────────
//  utils/heat.js  v3
//
//  NEW in v3 (long-term consequence layer):
//  [LT-1] repDecayModifier() — idle rep decay → territory income penalty
//  [LT-2] withdrawalModifiers() re-exported (also in long-term.js)
//  [LT-3] investmentIncomeBoost() — active investment → territory income +bonus
//
//  All v2 cross-system links retained:
//  [L-1] crimeActivityBonus   — crime → PvP dodge
//  [L-2] pvpReputationBonus   — PvP wins → territory income
//  [L-3] economyTerritoryBonus— cash/funding → territory yield
//  [L-4] pathCombatModifiers  — path → combat
// ─────────────────────────────────────────────────────────────────

function heatModifiers(heat) {
  heat = Math.max(0, Math.min(100, heat || 0))
  if (heat < 25) return { tier:'COLD', crimeYield:1.00, bustBonus:0.00, incomeEff:1.00, pvpVulnerable:false, stealBonus:1.00, lockoutMult:1.00, disabled:false, label:'COLD', consequence:'' }
  if (heat < 50) return { tier:'WARM', crimeYield:0.90, bustBonus:0.05, incomeEff:1.00, pvpVulnerable:false, stealBonus:1.00, lockoutMult:1.00, disabled:false, label:'WARM', consequence:'Crimes −10%' }
  if (heat < 75) return { tier:'HOT',  crimeYield:0.75, bustBonus:0.12, incomeEff:1.00, pvpVulnerable:true,  stealBonus:1.20, lockoutMult:1.50, disabled:false, label:'HOT',  consequence:'Crimes −25% · PvP exposed' }
  if (heat < 90) return { tier:'SCORCHED', crimeYield:0.60, bustBonus:0.20, incomeEff:0.70, pvpVulnerable:true, stealBonus:1.50, lockoutMult:2.00, disabled:false, label:'SCORCHED', consequence:'Income −30% · crimes −40%' }
  return             { tier:'INFERNO',  crimeYield:0.00, bustBonus:0.35, incomeEff:0.40, pvpVulnerable:true, stealBonus:2.00, lockoutMult:3.00, disabled:true,  label:'INFERNO',  consequence:'ALL CRIMES & MISSIONS DISABLED' }
}

// ── [L-1] CRIME → PvP ────────────────────────────────────────────
function crimeActivityBonus(player) {
  const crimes = player.weeklyStats?.crimesCommitted || 0
  if (crimes >= 50) return 0.08
  if (crimes >= 25) return 0.05
  if (crimes >= 10) return 0.02
  return 0
}

// ── [L-2] PvP → ECONOMY ──────────────────────────────────────────
function pvpReputationBonus(player) {
  const wins   = player.pvpWinStreak  || 0
  const losses = player.pvpLossStreak24h || 0
  const totalW = player.history?.totalWins || 0
  const streakBonus   = wins >= 15 ? 0.20 : wins >= 10 ? 0.12 : wins >= 5 ? 0.06 : 0
  const prestigeBonus = totalW >= 300 ? 0.15 : totalW >= 100 ? 0.08 : totalW >= 30 ? 0.03 : 0
  const lossPenalty   = losses >= 5 ? -0.15 : losses >= 3 ? -0.08 : losses >= 1 ? -0.03 : 0
  return Math.max(0.5, 1.0 + streakBonus + prestigeBonus + lossPenalty)
}

// ── [L-3] ECONOMY → TERRITORY ────────────────────────────────────
function economyTerritoryBonus(player) {
  const funded  = (player.fundedZones || []).length
  const cash    = player.cash || 0
  const debtFree = (player.hospitalDebt || 0) === 0 && (player.weeklyUpkeep?.amountOwed || 0) === 0
  const fundBonus = Math.min(0.30, funded * 0.10)
  const cashBonus = cash >= 500000 ? 0.10 : cash >= 100000 ? 0.05 : 0
  const debtBonus = debtFree ? 0.05 : -0.10
  return Math.max(0.4, 1.0 + fundBonus + cashBonus + debtBonus)
}

// ── [LT-1] REP DECAY → TERRITORY PENALTY ─────────────────────────
// Players whose reputation is actively decaying take an income hit.
// "Your territory earns less when your crew loses faith in you."
//
// @param {object} player
// @returns {number} multiplier (0.7-1.0)
function repDecayModifier(player) {
  const lastAct   = player.lastActivity ? new Date(player.lastActivity) : new Date(0)
  const idleDays  = (Date.now() - lastAct.getTime()) / 86400000
  const graceDays = 3
  if (idleDays <= graceDays) return 1.0  // active player, no penalty
  const excess = Math.min(7, idleDays - graceDays)  // max 7 excess days
  return Math.max(0.70, 1.0 - (excess * 0.04))       // -4% per idle day, floor 70%
}

// ── [LT-3] INVESTMENT → TERRITORY BONUS ──────────────────────────
// Active investment signals "serious player" — territory earns more.
// "Capital at work means your operation is running properly."
//
// @param {object} player
// @returns {number} bonus multiplier (1.0-1.08)
function investmentIncomeBoost(player) {
  const inv = player.activeInvestment
  if (!inv || inv.resolvedAt) return 1.0
  if (new Date(inv.matureAt) < new Date()) return 1.0  // matured but uncollected
  // Size of investment relative to tier
  const amt = inv.amount || 0
  if (amt >= 100000) return 1.08
  if (amt >= 25000)  return 1.04
  if (amt >= 5000)   return 1.02
  return 1.0
}

// ── [L-4] PATH COMBAT MODIFIERS ─────────────────────────────────
function pathCombatModifiers(attacker, defender) {
  const atkPath = attacker.specializationPath || 'NONE'
  const defPath = defender.specializationPath || 'NONE'
  const atkMult   = atkPath === 'ENFORCER' ? 1.12 : atkPath === 'GHOST' ? 0.90 : 1.00
  const stealMult = atkPath === 'ENFORCER' ? 1.40 : atkPath === 'GHOST' ? 0.60 : 1.00
  const cdMins    = atkPath === 'ENFORCER' ? 7 : 10
  const defMult   = defPath === 'GHOST'    ? 0.85
                  : defPath === 'KINGPIN'   ? 0.92
                  : defPath === 'ENFORCER'  ? 1.10 : 1.00
  const dodgeBonus = crimeActivityBonus(defender)
  return { atkMult, stealMult, cdMins, defMult, dodgeBonus }
}

// ── [LT-2] WITHDRAWAL MODIFIERS ──────────────────────────────────
function withdrawalModifiers(player) {
  if (!player.withdrawalUntil || new Date(player.withdrawalUntil) < new Date()) {
    return { combatMult:1.0, nerveMax:0, active:false }
  }
  return { combatMult:0.95, nerveMax:-3, active:true, expiresAt:player.withdrawalUntil, type:player.withdrawalType }
}

// ── [L-2b] INFAMY BUST PENALTY ───────────────────────────────────
function infamyBustPenalty(player) {
  const infamy = player.infamy || 0
  if (infamy >= 500) return 0.08
  if (infamy >= 200) return 0.05
  if (infamy >= 100) return 0.03
  if (infamy >= 50)  return 0.01
  return 0
}

// ── [L-2c] CRIME SPECIALIZATION ──────────────────────────────────
function crimeSpecializationMod(player, crimeId) {
  const spec = player.crimeSpecialization
  if (!spec || !spec.crimeId || spec.count < 50) return { nerveDiscount:0, nerveExtra:0 }
  if (spec.crimeId === crimeId) return { nerveDiscount:1, nerveExtra:0 }
  return { nerveDiscount:0, nerveExtra: spec.count >= 100 ? 2 : 1 }
}

// ── HOSPITAL TIME ────────────────────────────────────────────────
function computeHospitalTime(player, { attackerPow, defenderPow, activeBounty = false }) {
  const powerDeficit = Math.max(0, attackerPow - defenderPow)
  const base         = Math.min(20, Math.floor(powerDeficit / 15))
  const heatMod      = Math.floor((player.heat || 0) / 15)
  const lossStreak   = Math.min(20, (player.pvpLossStreak24h || 0) * 5)
  const bountyMod    = activeBounty ? 10 : 0
  let   pathMult     = 1.0
  if (player.specializationPath === 'GHOST')    pathMult = 1.50
  if (player.specializationPath === 'ENFORCER') pathMult = 0.50
  if ((player.perks || []).includes('hospital_fast')) pathMult *= 0.60
  return Math.max(2, Math.round((base + heatMod + lossStreak + bountyMod) * pathMult))
}

// ── HEAT MANAGEMENT ──────────────────────────────────────────────
function addHeat(player, amount, reason) {
  const eventMult = player._activeEventHeatMult || 1
  const actual    = Math.round(amount * eventMult)
  const prev      = player.heat || 0
  player.heat     = Math.max(0, Math.min(100, prev + actual))
  player.heatPeak = Math.max(player.heatPeak || 0, player.heat)
  if (!player.heatHistory) player.heatHistory = []
  player.heatHistory.unshift({ value:player.heat, reason, timestamp:new Date() })
  if (player.heatHistory.length > 20) player.heatHistory.length = 20
  player.markModified('heatHistory')
  if (player.heat >= 80) player.infamy = (player.infamy || 0) + 3
}

function decayHeat(player) {
  if (!player.heat || player.heat <= 0) return 0
  const decayRate = (player.perks || []).includes('heat_resist') ? 1.5 : 1
  player.heat = Math.max(0, (player.heat || 0) - decayRate)
  return player.heat
}

module.exports = {
  heatModifiers,
  crimeActivityBonus,
  pvpReputationBonus,
  economyTerritoryBonus,
  repDecayModifier,
  investmentIncomeBoost,
  pathCombatModifiers,
  withdrawalModifiers,
  infamyBustPenalty,
  crimeSpecializationMod,
  computeHospitalTime,
  addHeat,
  decayHeat,
}
