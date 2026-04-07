'use strict'
const express = require('express')
const router = express.Router()
const { Bounty, Player, FeedEvent } = require('./database/models')

// ── GET ACTIVE BOUNTIES ──────────────────────────────────────────
router.get('/bounties', async (req, res) => {
  try {
    const list = await Bounty.find({ active: true }).sort({ amount: -1 }).limit(30).lean()
    res.json(list)
  } catch (err) { res.status(500).json({ error: 'Server error' }) }
})

// ── PLACE BOUNTY ──────────────────────────────────────────────────
router.post('/bounties/place', async (req, res) => {
  try {
    const { targetUsername, amount, reason } = req.body
    if (!targetUsername || !amount) return res.status(400).json({ error: 'Target and amount required' })
    if (amount < 5000) return res.status(400).json({ error: 'Minimum bounty is $5,000' })
    
    // Find placer and target
    const [placer, target] = await Promise.all([
      Player.findById(req.playerId),
      Player.findOne({ username: targetUsername.toUpperCase() })
    ])
    
    if (!placer) return res.status(404).json({ error: 'Placer not found' })
    if (!target) return res.status(404).json({ error: 'Target player not found' })
    if (placer.username === target.username) return res.status(400).json({ error: 'Cannot place bounty on yourself' })
    if (placer.cash < amount) return res.status(400).json({ error: 'Insufficient funds' })
    
    // Deduct cash
    placer.cash -= amount
    await placer.save()
    
    // Create bounty
    const bounty = await Bounty.create({
      target: target.username,
      placer: placer.username,
      amount,
      reason: reason || 'Hit Contract'
    })
    
    // Broadcast to feed
    await FeedEvent.create({
      type: 'bounty',
      icon: '🎯',
      text: `${placer.username} placed a $${amount.toLocaleString()} bounty on ${target.username}!`
    })
    
    res.json({ ok: true, bounty, player: placer.toPrivateJSON() })
  } catch (err) {
    console.error('[Bounty Place]', err)
    res.status(500).json({ error: 'Server error' })
  }
})

module.exports = router
