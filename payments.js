'use strict'
// ─────────────────────────────────────────────────────────────────
//  payments.js
//
//  Fix from v4:
//  [1] Idempotent gold grant — uses payments[] array with $ne check
//      so replayed webhooks or double-submits never grant twice
// ─────────────────────────────────────────────────────────────────
const express = require('express')
const router  = express.Router()
const crypto  = require('crypto')

const { GOLD_PACKAGES } = require('./constants/game')
const { Player } = require('./database/models')

let razorpay = null
try {
  if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_ID !== 'rzp_test_your_key_id') {
    const Razorpay = require('razorpay')
    razorpay = new Razorpay({
      key_id:     process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    })
    console.log('[Payments] Razorpay initialised')
  } else {
    console.log('[Payments] Razorpay keys not set — payments disabled')
  }
} catch (e) {
  console.warn('[Payments] Razorpay not available:', e.message)
}

router.get('/packages', (req, res) => {
  res.json(Object.entries(GOLD_PACKAGES).map(([id, pkg]) => ({ id, ...pkg })))
})

router.post('/order', async (req, res) => {
  try {
    if (!razorpay) return res.status(503).json({ error: 'Payments not configured' })
    const { packageId } = req.body
    const pkg = GOLD_PACKAGES[packageId]
    if (!pkg) return res.status(400).json({ error: 'Invalid package' })
    const order = await razorpay.orders.create({
      amount:   pkg.price,
      currency: 'INR',
      receipt:  'uw_' + req.playerId + '_' + Date.now(),
      notes:    { playerId: req.playerId.toString(), packageId, gold: pkg.gold },
    })
    res.json({
      orderId:  order.id,
      amount:   order.amount,
      currency: order.currency,
      keyId:    process.env.RAZORPAY_KEY_ID,
      package:  pkg,
    })
  } catch (err) {
    console.error('[Payment Order]', err)
    res.status(500).json({ error: 'Could not create order' })
  }
})

// [1] Idempotent verify — payments[] array prevents double-grant
router.post('/verify', async (req, res) => {
  try {
    const { orderId, paymentId, signature, packageId } = req.body
    if (!orderId || !paymentId || !signature) return res.status(400).json({ error: 'Missing fields' })

    const expected = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '')
      .update(orderId + '|' + paymentId)
      .digest('hex')
    if (expected !== signature) return res.status(400).json({ error: 'Invalid signature' })

    const pkg = GOLD_PACKAGES[packageId]
    if (!pkg) return res.status(400).json({ error: 'Invalid package' })

    // [1] Atomic: only update if paymentId NOT already in payments array
    const player = await Player.findOneAndUpdate(
      { _id: req.playerId, 'payments.paymentId': { $ne: paymentId } },
      {
        $inc: { gold: pkg.gold },
        $push: {
          payments: {
            paymentId, orderId, packageId,
            gold: pkg.gold, paidAt: new Date(),
          },
        },
      },
      { new: true }
    )

    if (!player) {
      // Already processed
      const existing = await Player.findById(req.playerId).select('gold')
      return res.json({ ok: true, gold: existing?.gold || 0, granted: 0, duplicate: true })
    }

    console.log('[Payment] Granted', pkg.gold, 'gold to', player.username)
    res.json({ ok: true, gold: player.gold, granted: pkg.gold })
  } catch (err) {
    console.error('[Payment Verify]', err)
    res.status(500).json({ error: 'Verification failed' })
  }
})

router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const sig    = req.headers['x-razorpay-signature']
    const digest = crypto
      .createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET || '')
      .update(req.body)
      .digest('hex')
    if (sig !== digest) return res.status(400).json({ error: 'Invalid webhook signature' })
    const event = JSON.parse(req.body)
    if (event.event === 'payment.captured') {
      console.log('[Webhook] Payment captured:', event.payload.payment.entity.id)
    }
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: 'Webhook error' })
  }
})

module.exports = router
