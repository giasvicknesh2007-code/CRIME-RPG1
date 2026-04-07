'use strict';
// ══════════════════════════════════════════════════════════════
//  antiAbuse.js  — Server-side anti-abuse middleware
//
//  Features:
//  [1] Per-player sliding window rate limiter (5 actions / 2 s)
//  [2] Cooldown enforcer (reads cooldowns from DB before acting)
//  [3] Pattern detector — flags suspicious timing and spam
//  [4] Soft penalty system — reduced rewards, added delay, logged
//  [5] Structured abuse log with severity levels
//
//  Usage in routes:
//    const { rateLimit, withCooldown, detectAbuse } = require('./antiAbuse')
//
//    app.post('/api/crime/run', auth,
//      rateLimit(5, 2000),        // 5 req per 2 s
//      detectAbuse('crime'),      // pattern detection
//      withCooldown('crime'),     // DB cooldown check
//      async (req, res) => { ... }
//    )
// ══════════════════════════════════════════════════════════════

// ── [1] Per-player sliding-window rate limiter ────────────────
// Stores timestamps of recent actions per player in memory.
// Cleans itself up every 5 minutes to avoid memory leaks.
const _actionWindows = new Map();

setInterval(function () {
  const now = Date.now();
  for (const [id, times] of _actionWindows) {
    const trimmed = times.filter(t => now - t < 60000);
    if (!trimmed.length) _actionWindows.delete(id);
    else _actionWindows.set(id, trimmed);
  }
}, 300000);

/**
 * rateLimit(max, windowMs)
 * Middleware: allows max requests per windowMs per player.
 * Returns 429 immediately if exceeded.
 */
function rateLimit(max, windowMs) {
  max      = max      || 30;
  windowMs = windowMs || 60000;

  return function rateLimitMiddleware(req, res, next) {
    const id  = String(req.playerId || req.ip);
    const now = Date.now();
    const key = id + ':' + req.path;

    let times = _actionWindows.get(key) || [];
    times = times.filter(t => now - t < windowMs);

    if (times.length >= max) {
      _log('RATE_LIMIT', id, req.path, { count: times.length, max, windowMs });
      return res.status(429).json({
        error:     'Too many requests — slow down',
        retryInMs: windowMs - (now - times[0]),
      });
    }

    times.push(now);
    _actionWindows.set(key, times);
    next();
  };
}

// ── [2] DB cooldown enforcer ──────────────────────────────────
// Reads cooldowns from the player document — server owns all cooldowns.
// type: 'attack' | 'mission' | 'crime'
/**
 * withCooldown(type)
 * Middleware: checks player.cooldowns[type] before allowing the action.
 * Requires req.playerId and that Player is available on req.app.
 */
function withCooldown(type) {
  return async function cooldownMiddleware(req, res, next) {
    try {
      const Player = req.app.get('Player');
      if (!Player) { next(); return; } // skip if not wired

      const player = await Player.findById(req.playerId).select('cooldowns');
      if (!player) return res.status(404).json({ error: 'Not found' });

      const cdField = player.cooldowns && player.cooldowns[type];
      if (cdField) {
        const remaining = new Date(cdField).getTime() - Date.now();
        if (remaining > 0) {
          return res.status(400).json({
            error:     type.charAt(0).toUpperCase() + type.slice(1) + ' on cooldown',
            retryInMs: remaining,
          });
        }
      }

      req._player = player; // pass through to avoid second DB hit
      next();
    } catch (err) {
      console.error('[AntiAbuse] cooldown check error:', err.message);
      next(); // fail open — game continues
    }
  };
}

// ── [3] Pattern detector ──────────────────────────────────────
// Tracks timing patterns per player per action type.
// Flags: identical interval spacing, impossible speed, burst after idle.
const _patternStore = new Map();

/**
 * detectAbuse(actionType)
 * Middleware: attaches abuse score to req._abuse.
 * Downstream route can read req._abuse.score and apply soft penalties.
 */
function detectAbuse(actionType) {
  return function detectAbuseMiddleware(req, res, next) {
    const id  = String(req.playerId || req.ip);
    const now = Date.now();
    const key = id + ':' + actionType;

    let profile = _patternStore.get(key) || { times: [], score: 0 };

    // Keep last 20 timestamps
    profile.times.push(now);
    if (profile.times.length > 20) profile.times.shift();

    let score = 0;

    // Pattern 1: machine-gun speed (< 200ms between actions)
    if (profile.times.length >= 2) {
      const gaps = [];
      for (let i = 1; i < profile.times.length; i++) {
        gaps.push(profile.times[i] - profile.times[i - 1]);
      }
      const minGap = Math.min(...gaps);
      if (minGap < 200)  score += 40;   // likely script
      else if (minGap < 500) score += 15;

      // Pattern 2: suspiciously consistent timing (bot cadence)
      if (gaps.length >= 5) {
        const avg  = gaps.reduce((a, b) => a + b, 0) / gaps.length;
        const variance = gaps.reduce((s, g) => s + Math.pow(g - avg, 2), 0) / gaps.length;
        const stdDev   = Math.sqrt(variance);
        if (stdDev < 50 && avg < 2000) score += 25; // robotic consistency
      }
    }

    // Pattern 3: burst after long idle (script woke up)
    if (profile.times.length >= 2) {
      const timeSinceFirst = now - profile.times[0];
      const actionsPerMin  = (profile.times.length / timeSinceFirst) * 60000;
      if (actionsPerMin > 60) score += 20; // 60+ actions/min
    }

    profile.score = Math.min(100, score);
    _patternStore.set(key, profile);

    req._abuse = { score: profile.score, actionType };

    if (profile.score >= 80) {
      _log('ABUSE_HIGH', id, actionType, { score: profile.score });
    } else if (profile.score >= 40) {
      _log('ABUSE_MEDIUM', id, actionType, { score: profile.score });
    }

    next();
  };
}

// ── [4] Soft penalty applier ──────────────────────────────────
/**
 * applySoftPenalty(rewardObj, abuseScore)
 * Call this inside a route handler to reduce rewards for suspected abusers.
 * Returns a (possibly reduced) copy of rewardObj.
 *
 * Example:
 *   const safe = applySoftPenalty({ cash: 5000, xp: 200 }, req._abuse.score)
 *   player.cash += safe.cash
 */
function applySoftPenalty(rewardObj, abuseScore) {
  if (!abuseScore || abuseScore < 40) return rewardObj;

  const result  = Object.assign({}, rewardObj);
  let   mult    = 1.0;
  let   addedMs = 0;

  if (abuseScore >= 80) {
    mult    = 0.10;  // 90% reward reduction
    addedMs = 5000;  // 5 s forced delay before response
    _log('PENALTY_SEVERE', 'unknown', 'reward', { score: abuseScore, mult });
  } else if (abuseScore >= 60) {
    mult    = 0.40;  // 60% reduction
    addedMs = 2000;
    _log('PENALTY_MEDIUM', 'unknown', 'reward', { score: abuseScore, mult });
  } else if (abuseScore >= 40) {
    mult    = 0.75;  // 25% reduction
    addedMs = 500;
  }

  if (result.cash !== undefined) result.cash = Math.floor(result.cash * mult);
  if (result.xp   !== undefined) result.xp   = Math.floor(result.xp   * mult);
  if (result.rep  !== undefined) result.rep  = Math.floor(result.rep  * mult);
  result._penalised    = mult < 1.0;
  result._penaltyDelay = addedMs;

  return result;
}

// ── [5] Structured abuse log ──────────────────────────────────
const _abuseLog = [];
const MAX_LOG   = 1000;

function _log(severity, playerId, context, data) {
  const entry = {
    ts:       new Date().toISOString(),
    severity,
    playerId: String(playerId),
    context,
    data,
  };
  _abuseLog.unshift(entry);
  if (_abuseLog.length > MAX_LOG) _abuseLog.length = MAX_LOG;

  const level = severity.startsWith('ABUSE_HIGH') || severity.startsWith('PENALTY_SEVERE')
    ? 'warn' : 'log';
  console[level]('[AntiAbuse]', JSON.stringify(entry));
}

// Admin endpoint helper — mount separately:
//   app.get('/api/admin/abuse-log', adminAuth, antiAbuse.abuseLogRoute)
function abuseLogRoute(req, res) {
  res.json({ total: _abuseLog.length, entries: _abuseLog.slice(0, 100) });
}

// ── Convenience: full protection stack ───────────────────────
/**
 * protect(type, rateMax, rateWindowMs)
 * Returns [rateLimit, detectAbuse, withCooldown] middleware array.
 * Use with route spread: app.post('/api/crime/run', auth, ...protect('crime'))
 */
function protect(type, rateMax, rateWindowMs) {
  return [
    rateLimit(rateMax || 5, rateWindowMs || 2000),
    detectAbuse(type),
    withCooldown(type),
  ];
}

module.exports = {
  rateLimit,
  withCooldown,
  detectAbuse,
  applySoftPenalty,
  protect,
  abuseLogRoute,
};
