'use strict'
// ─────────────────────────────────────────────────────────────────
//  routes/economy.js  (server)
//
//  PLAYER-DRIVEN ECONOMY:
//  [E-1] Supply/demand: item prices shift based on buy/sell volume
//  [E-2] Gang market control: gangs that hold Financial District
//        collect a 2% tax on ALL market transactions
//  [E-3] Price manipulation: KINGPIN can "corner" an item type
//        — buy up supply, force price up, dump at peak
//  [E-4] Resource scarcity: high-tier items have limited server
//        supply that replenishes weekly
//  [E-5] Crime proceeds devaluation: flooding crimes creates
//        temporary cash inflation in crime yields
// ─────────────────────────────────────────────────────────────────
const express = require('express')
const router  = express.Router()
const { Player, Gang, MarketplaceListing } = require('./database/models')

// ── [E-1] PRICE INDEX — server-maintained, updated every 30 min ──
// Tracks buy/sell velocity per item to compute dynamic pricing.
// Stored in memory (fast reads); persisted to DB every hour.
let _priceIndex = {}
// Shape: { [itemId]: { basePrice, currentMult, buyVol24h, sellVol24h, lastUpdate } }

function getPriceMult(itemId) {
  const p = _priceIndex[itemId]
  if (!p) return 1.0
  return Math.max(0.5, Math.min(3.0, p.currentMult || 1.0))
}

function recordTransaction(itemId, type /* 'buy' | 'sell' */, quantity, playerId, transactionValue) {
  if (!_priceIndex[itemId]) {
    _priceIndex[itemId] = { basePrice:0, currentMult:1.0, buyVol24h:0, sellVol24h:0, lastUpdate:Date.now() }
  }
  const p = _priceIndex[itemId]

  // [AC-3] Cap per-player influence — prevents single-player price manipulation
  let effectiveQty = quantity
  if (playerId && transactionValue !== undefined) {
    const { effectiveMarketInfluence } = require('./anti-cheat')
    effectiveQty = effectiveMarketInfluence(playerId, itemId, quantity, transactionValue)
  }
  if (effectiveQty <= 0) return  // no influence — under threshold or capped

  if (type === 'buy')  p.buyVol24h  += effectiveQty
  if (type === 'sell') p.sellVol24h += effectiveQty

  // Recompute multiplier: high buy volume → price up, high sell volume → price down
  const netPressure = (p.buyVol24h - p.sellVol24h) / Math.max(1, p.buyVol24h + p.sellVol24h)
  p.currentMult = 1.0 + (netPressure * 0.8)  // max ±80% swing
  p.currentMult = Math.max(0.5, Math.min(3.0, p.currentMult))
  p.lastUpdate  = Date.now()
}

// Decay volume every 30 min (items trend back toward 1.0 over time)
async function decayPriceIndex() {
  for (const id of Object.keys(_priceIndex)) {
    const p = _priceIndex[id]
    p.buyVol24h  = Math.floor(p.buyVol24h  * 0.85)
    p.sellVol24h = Math.floor(p.sellVol24h * 0.85)
    // Trend toward 1.0
    p.currentMult = p.currentMult + (1.0 - p.currentMult) * 0.1
  }
}
module.exports.decayPriceIndex = decayPriceIndex

// ── [E-2] GANG MARKET TAX ────────────────────────────────────────
// Gang that holds Financial District collects 2% of all trades.
// Injected into vault, not individual members.
let _financialGang = null  // set by district system when financial captured

async function collectMarketTax(amount, io) {
  if (!_financialGang) return
  await Gang.findOneAndUpdate(
    { name: _financialGang },
    { $inc: { vault: Math.floor(amount * 0.02) } }
  )
}
module.exports.setFinancialGang = (gangName) => { _financialGang = gangName }
module.exports.collectMarketTax = collectMarketTax

// ── [E-3] PRICE MANIPULATION (KINGPIN path) ──────────────────────
// Corner an item: lock up supply by buying all listings.
// While cornered, price is forced +50%. You set the dump timing.
let _corners = {}  // { itemId: { gangName, corneredAt, dumpAt } }

router.post('/market/corner', async (req, res) => {
  try {
    const { itemId } = req.body
    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error:'Not found' })
    if (player.specializationPath !== 'KINGPIN') {
      return res.status(403).json({ error:'Kingpin specialization required' })
    }

    // Find all active listings for this item
    const listings = await MarketplaceListing.find({ item:itemId, active:true })
    if (!listings.length) return res.status(400).json({ error:'No listings to corner' })

    const totalCost = listings.reduce((sum, l) => sum + l.price, 0)
    if ((player.cash || 0) < totalCost) {
      return res.status(400).json({ error:`Need $${totalCost.toLocaleString()} to corner this item` })
    }

    // Buy all listings atomically
    player.cash -= totalCost
    for (const l of listings) {
      l.active = false
      await l.save()
      player.inventory.push({ itemId:l.item, qty:l.qty, durability:100 })
      // Pay sellers 95%
      await Player.findOneAndUpdate(
        { username: l.seller },
        { $inc: { cash: Math.floor(l.price * 0.95) } }
      )
      recordTransaction(itemId, 'buy', l.qty)
    }

    // Set corner
    _corners[itemId] = {
      gangName:   player.gang,
      playerName: player.username,
      corneredAt: Date.now(),
      dumpAt:     Date.now() + 4 * 3600000,  // 4-hour window to dump
      priceBoost: 1.5,
    }

    // Force price index up
    if (!_priceIndex[itemId]) _priceIndex[itemId] = { currentMult:1.0, buyVol24h:0, sellVol24h:0 }
    _priceIndex[itemId].currentMult = Math.min(3.0, (_priceIndex[itemId].currentMult || 1.0) * 1.5)

    player.markModified('inventory')
    await player.save()

    res.json({
      ok: true,
      itemsCornered: listings.length,
      totalCost,
      priceNow: _priceIndex[itemId].currentMult,
      window: '4 hours to sell at inflated price',
      player: player.toPrivateJSON(),
    })
  } catch (err) {
    console.error('[Corner]', err)
    res.status(500).json({ error:'Server error' })
  }
})

// ── [E-4] RESOURCE SCARCITY ──────────────────────────────────────
// High-tier items have limited weekly supply from the "black market drop".
// Once sold out, they're unavailable until Sunday reset.
let _weeklySupply = {
  assault_rifle: 5,
  sniper:        3,
  exo_vest:      4,
  ceramic_plates:8,
  gang_charter:  2,
}

router.get('/market/scarcity', (req, res) => {
  res.json(_weeklySupply)
})

router.post('/market/drop-buy', async (req, res) => {
  try {
    const { itemId } = req.body
    const { ITEMS_EXPANSION } = require('./content-catalog')
    const item = ITEMS_EXPANSION[itemId]
    if (!item) return res.status(400).json({ error:'Not a drop item' })

    const available = _weeklySupply[itemId]
    if (available === undefined) return res.status(400).json({ error:'Item not in weekly drop' })
    if (available <= 0) return res.status(400).json({ error:'Sold out until Sunday reset' })

    const priceMult = getPriceMult(itemId)
    const price     = Math.floor(item.price * priceMult)

    const player = await Player.findOneAndUpdate(
      { _id:req.playerId, cash:{ $gte:price } },
      { $inc:{ cash:-price } },
      { new:true }
    )
    if (!player) return res.status(400).json({ error:`Need $${price.toLocaleString()}` })

    _weeklySupply[itemId] -= 1
    recordTransaction(itemId, 'buy', 1)

    player.inventory.push({ itemId, qty:1, durability:100 })
    if (item.cat === 'weapon' && !player.weapons.includes(itemId)) player.weapons.push(itemId)
    await player.save()

    // Gang market tax
    await collectMarketTax(price)

    res.json({ ok:true, paid:price, remaining:_weeklySupply[itemId], player:player.toPrivateJSON() })
  } catch (err) {
    res.status(500).json({ error:'Server error' })
  }
})

// Weekly supply reset
function resetWeeklySupply() {
  _weeklySupply = {
    assault_rifle: 5,
    sniper:        3,
    exo_vest:      4,
    ceramic_plates:8,
    gang_charter:  2,
  }
  _corners = {}
  console.log('[Economy] Weekly supply reset')
}
module.exports.resetWeeklySupply = resetWeeklySupply

// ── PRICE INDEX API ───────────────────────────────────────────────
router.get('/market/prices', (req, res) => {
  const output = {}
  for (const [id, p] of Object.entries(_priceIndex)) {
    output[id] = {
      mult:      Math.round(p.currentMult * 100) / 100,
      trend:     p.buyVol24h > p.sellVol24h ? 'rising' : p.sellVol24h > p.buyVol24h ? 'falling' : 'stable',
      buyVol:    p.buyVol24h,
      sellVol:   p.sellVol24h,
      cornered:  !!_corners[id],
    }
  }
  res.json(output)
})

// ── ENHANCED MARKET BUY (applies dynamic pricing + tax) ──────────
// This REPLACES the market/buy/:id route in systems.js
router.post('/market/buy/:id', async (req, res) => {
  try {
    const listing = await MarketplaceListing.findOneAndUpdate(
      { _id:req.params.id, active:true }, { $set:{active:false} }, { new:true }
    )
    if (!listing) return res.status(404).json({ error:'Not found or sold' })

    const buyer = await Player.findById(req.playerId)
    if (!buyer) {
      await MarketplaceListing.findByIdAndUpdate(req.params.id, {active:true})
      return res.status(404).json({ error:'Buyer not found' })
    }
    if (buyer.username === listing.seller) {
      await MarketplaceListing.findByIdAndUpdate(req.params.id, {active:true})
      return res.status(400).json({ error:'Cannot buy own listing' })
    }

    // Apply dynamic price multiplier
    const priceMult   = getPriceMult(listing.item)
    const finalPrice  = Math.floor(listing.price * priceMult)

    if (buyer.cash < finalPrice) {
      await MarketplaceListing.findByIdAndUpdate(req.params.id, {active:true})
      return res.status(400).json({
        error:`Not enough cash (price adjusted to $${finalPrice.toLocaleString()} — demand is ${priceMult > 1 ? 'high' : 'low'})`,
        finalPrice, priceMult,
      })
    }

    // KINGPIN halved fees
    const feePct  = buyer.specializationPath === 'KINGPIN' ? 0.025 : 0.05
    buyer.cash   -= finalPrice
    buyer.inventory.push({ itemId:listing.item, qty:listing.qty, durability:100 })
    await buyer.save()

    // Seller gets 95%
    await Player.findOneAndUpdate(
      { username:listing.seller },
      { $inc:{ cash:Math.floor(finalPrice*(1-feePct)) } }
    )

    // Record transaction for price index
    recordTransaction(listing.item, 'buy', listing.qty)

    // Gang market tax
    await collectMarketTax(finalPrice)

    res.json({ ok:true, finalPrice, priceMult, player:buyer.toPrivateJSON() })
  } catch (err) {
    console.error('[Market Buy]', err)
    res.status(500).json({ error:'Server error' })
  }
})

// Reapply when listing is created — record sell-side pressure
router.post('/market/list', async (req, res) => {
  try {
    const { ITEMS } = require('./constants/game')
    const { item, price, qty } = req.body
    const catalogueItem = ITEMS[item]
    if (!catalogueItem) return res.status(400).json({ error:'Invalid item' })

    const player = await Player.findById(req.playerId)
    if (!player) return res.status(404).json({ error:'Not found' })
    const owned = player.inventory.find(i => i.itemId === item)
    if (!owned || owned.qty < (qty||1)) return res.status(400).json({ error:'Not enough in inventory' })
    const existing = await MarketplaceListing.findOne({ seller:player.username, item, active:true })
    if (existing) return res.status(400).json({ error:'Already listed' })

    owned.qty -= (qty||1)
    if (owned.qty <= 0) player.inventory = player.inventory.filter(i => i.itemId !== item)
    await player.save()

    const listing = await MarketplaceListing.create({
      seller:player.username, item, name:catalogueItem.name,
      rarity:catalogueItem.rarity||'common',
      stat:catalogueItem.atk?'ATK +'+catalogueItem.atk:catalogueItem.def?'DEF +'+catalogueItem.def:'',
      price, qty:qty||1,
    })

    // Record sell pressure
    recordTransaction(item, 'sell', qty||1)

    // Gang market tax on listing fee ($100 flat)
    await collectMarketTax(100)

    res.json({ ok:true, listing, priceIndex:getPriceMult(item) })
  } catch (err) {
    res.status(500).json({ error:'Server error' })
  }
})

router.get('/market/listings', async (req, res) => {
  try {
    const listings = await MarketplaceListing.find({ active:true }).sort({ createdAt:-1 }).limit(100).lean()
    // Attach current price multiplier to each listing
    const enriched = listings.map(l => ({
      ...l,
      priceMult:  getPriceMult(l.item),
      finalPrice: Math.floor(l.price * getPriceMult(l.item)),
      cornered:   !!_corners[l.item],
    }))
    res.json(enriched)
  } catch (err) { res.status(500).json({ error:'Server error' }) }
})

module.exports = router
