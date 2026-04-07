'use strict'
const express = require('express')
const router  = express.Router()
const { Player, Gang, Territory, FeedEvent, Notification } = require('./database/models')
const C = require('./constants/game')

// ── GET DISTRICT STATUS ──────────────────────────────────────────

router.get('/territories', async (req, res) => {
  try {
    const list = await Territory.find({}).lean()
    res.json(list)
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ── START RAID ──────────────────────────────────────────────────

router.post('/territory/:id/raid', async (req, res) => {
  try {
    const player = await Player.findById(req.playerId)
    if (!player || !player.gangId) return res.status(400).json({ error: 'Must be in a gang to raid' })

    const t = await Territory.findOne({ id: req.params.id })
    if (!t) return res.status(404).json({ error: 'District not found' })

    if (t.underAttack) return res.status(400).json({ error: 'District is already under siege' })
    if (t.ownerId && t.ownerId.toString() === player.gangId.toString()) {
      return res.status(400).json({ error: 'You already own this district' })
    }

    // RAID COST: 500 Intel (Group focus)
    const gang = await Gang.findById(player.gangId)
    if (!gang || (gang.vault.intel || 0) < 500) {
      return res.status(400).json({ error: 'Gang needs 500 Intel in vault' })
    }

    gang.vault.intel -= 500
    t.underAttack = true
    t.attackerId = gang._id
    t.warEndsAt = new Date(Date.now() + 60 * 60 * 1000) // 1 Hour Siege
    t.warScores = new Map()
    t.warScores.set(gang._id.toString(), 0)
    if (t.ownerId) t.warScores.set(t.ownerId.toString(), 0)

    await Promise.all([gang.save(), t.save()])

    broadcastFeed({
      type: 'war',
      icon: '🚩',
      text: `${gang.name} has launched a Siege on ${t.name}!`,
    })

    res.json({ ok: true, territory: t })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ── ADD SCORE (via PVP logic normally, but here's a direct endpoint for actions) ──

router.post('/territory/:id/contribute', async (req, res) => {
  try {
    const { amount } = req.body // How much "Influence" to add
    const player = await Player.findById(req.playerId)
    if (!player || !player.gangId) return res.status(400).json({ error: 'Gang required' })

    const t = await Territory.findOne({ id: req.params.id })
    if (!t || !t.underAttack) return res.status(400).json({ error: 'No active siege' })

    const now = new Date()
    if (t.warEndsAt && now > t.warEndsAt) {
      // Wars are usually resolved by a loop, but we can trigger it here if it's over
      return resolveWar(t, res)
    }

    const gId = player.gangId.toString()
    const current = t.warScores.get(gId) || 0
    t.warScores.set(gId, current + (amount || 1))
    
    await t.save()
    res.json({ ok: true, score: t.warScores.get(gId) })
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

async function resolveWar(t, res) {
  let winnerId = null
  let maxScore = -1

  for (let [gId, score] of t.warScores) {
    if (score > maxScore) {
      maxScore = score
      winnerId = gId
    }
  }

  if (winnerId) {
    const oldOwnerId = t.ownerId
    t.ownerId = winnerId
    t.underAttack = false
    t.attackerId = null
    t.warEndsAt = null
    t.warScores = new Map()
    await t.save()

    const winGang = await Gang.findById(winnerId)
    if (winGang) {
      if (!winGang.territories.includes(t.id)) winGang.territories.push(t.id)
      await winGang.save()
      
      broadcastFeed({
        type: 'war_won',
        icon: '🏆',
        text: `${winGang.name} has captured ${t.name}!`,
      })
    }
    
    if (oldOwnerId) {
      const loseGang = await Gang.findById(oldOwnerId)
      if (loseGang) {
        loseGang.territories = loseGang.territories.filter(x => x !== t.id)
        await loseGang.save()
      }
    }
  }

  if (res) res.json({ ok: true, msg: 'War resolved', winner: winnerId })
}

module.exports = router
