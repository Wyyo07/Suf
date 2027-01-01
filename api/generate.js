const { upcomingEvents, bookCode, SportyError } = require('../lib/sporty');
const { candidatesForEvent } = require('../lib/model');
const { statsForEvents } = require('../lib/stats');

// Day window in Africa/Lagos (UTC+1, no DST).
function lagosDayStart(offsetDays) {
  const now = new Date(Date.now() + 3600e3); // shift to Lagos wall time
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays);
  return start - 3600e3;
}
function windowFor(day) {
  if (day === 'tomorrow') return [lagosDayStart(1), lagosDayStart(2)];
  if (day === 'weekend') {
    // Next Fri 00:00 Lagos through Sun 23:59 (or this weekend if already in it).
    const nowLagos = new Date(Date.now() + 3600e3);
    const dow = nowLagos.getUTCDay(); // 0 Sun .. 6 Sat
    let toFri = (5 - dow + 7) % 7;
    if (dow === 6 || dow === 0) toFri = dow === 6 ? -1 : -2; // already weekend
    return [Math.max(Date.now(), lagosDayStart(toFri)), lagosDayStart(toFri + 3)];
  }
  return [Date.now(), lagosDayStart(1)];
}

// Simulated-reality and youth/reserve fixtures are not real Suf-model games.
const EXCLUDE = /simulated reality|\bSRL\b|primavera|youth|reserve|\bU1[5-9]\b|\bU2[0-3]\b/i;

module.exports = async (req, res) => {
  const started = Date.now();
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const day = ['today', 'tomorrow', 'weekend'].includes(body.day) ? body.day : 'today';
    let target = parseFloat(body.target);
    if (!isFinite(target) || target < 2) target = 20;
    target = Math.min(2000, target);

    const [from, to] = windowFor(day);
    const hours = Math.min(168, Math.max(24, Math.ceil((to - Date.now()) / 3600e3) + 2));
    const events = await upcomingEvents(hours, from, to);
    const now = Date.now();
    const fixtures = events.filter((e) =>
      e.estimateStartTime > now + 10 * 60e3 &&
      e.estimateStartTime >= from && e.estimateStartTime < to &&
      !EXCLUDE.test(`${e.category} ${e.tournament} ${e.homeTeamName} ${e.awayTeamName}`));

    // Real team stats (ESPN standings + schedules, cached 6h). Deadline keeps
    // total generate time well inside the function limit; matches whose stats
    // do not load in time stay labelled proxy instead of blocking the code.
    let statsMap = new Map();
    try {
      statsMap = await statsForEvents(fixtures, { maxMatches: 84, deadlineMs: 30000 });
    } catch { statsMap = new Map(); }

    const pool = fixtures
      .map((e) => candidatesForEvent(e, statsMap.get(e.eventId) || null))
      .filter(Boolean)
      .filter((l) => isFinite(l.odds) && l.odds > 1.0);

    if (!pool.length) {
      return res.status(422).json({ error: `No eligible ${day} games found on SportyBet right now. Try another day.` });
    }
    const coverage = {
      candidates: pool.length,
      full: pool.filter((l) => l.statsQuality === 'full').length,
      table: pool.filter((l) => l.statsQuality === 'table').length,
      proxy: pool.filter((l) => l.statsQuality === 'proxy').length,
    };

    // Tiers: quality (real stats, >=1.18, strong prob), then >=1.18, then
    // chase (<1.18 or weak/proxy, labelled). Within a tier, highest model
    // probability first. Odds never rank safety.
    const tier = (l) => (l.odds >= 1.18 && l.prob >= 0.65 && l.statsQuality !== 'proxy'
      ? 0 : l.odds >= 1.18 && l.statsQuality !== 'proxy' ? 1 : 2);
    pool.sort((a, b) => tier(a) - tier(b) || b.prob - a.prob);

    const legs = [];
    let total = 1;
    // Correlation guard: cap legs from the same lower league (shared
    // low-scoring round can sink several together). Second pass fills
    // only if the target is still unreached (site reaches its target).
    const lowerCount = {};
    const deferred = [];
    for (const leg of pool) {
      if (total >= target || legs.length >= 50) break;
      if (leg.lowerLeague && (lowerCount[leg.leagueKey] || 0) >= 3) { deferred.push(leg); continue; }
      leg.chase = tier(leg) === 2 || leg.prob < 0.6;
      legs.push(leg); total *= leg.odds;
      if (leg.lowerLeague) lowerCount[leg.leagueKey] = (lowerCount[leg.leagueKey] || 0) + 1;
    }
    for (const leg of deferred) {
      if (total >= target || legs.length >= 50) break;
      leg.chase = tier(leg) === 2 || leg.prob < 0.6;
      legs.push(leg); total *= leg.odds;
    }
    // Final guard immediately before booking: fresh list only, one leg per
    // match, and every kickoff still in the future (stats fetching can take
    // ~30s, so re-check against the clock now, not pool-build time).
    const seenEvents = new Set();
    const finalLegs = legs.filter((l) => {
      if (seenEvents.has(l.eventId)) return false;
      seenEvents.add(l.eventId);
      return l.kickoff > Date.now() + 5 * 60e3;
    });
    if (!finalLegs.length) {
      return res.status(422).json({ error: 'All candidate games are about to start. Try tomorrow or the weekend pool.' });
    }
    legs.length = 0; legs.push(...finalLegs);
    total = legs.reduce((p, l) => p * l.odds, 1);
    const reached = total >= target;

    const booked = await bookCode(legs);
    const joint = legs.reduce((p, l) => p * l.prob, 1);
    const riskiest = legs.slice().sort((a, b) => a.prob - b.prob).slice(0, 3)
      .map((l) => ({ match: l.match, market: l.market, prob: l.prob }));

    if (res.setHeader) res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      code: booked.shareCode,
      shareUrl: `https://www.sportybet.com/?shareCode=${booked.shareCode}&c=ng`,
      day, target, reached,
      totalOdds: Math.round(total * 100) / 100,
      jointChance: joint, riskiest, coverage,
      generateMs: Date.now() - started,
      legs: legs.map((l) => ({
        match: l.match, tournament: l.tournament, kickoff: l.kickoff,
        market: l.market, odds: l.odds, prob: Math.round(l.prob * 1000) / 1000,
        chase: !!l.chase, noStats: !!l.noStats, statsQuality: l.statsQuality, lowerLeague: !!l.lowerLeague,
        xgHome: l.xgHome, xgAway: l.xgAway, reason: l.reason,
      })),
      note: reached ? null : 'Fixture pool ran out before the target — this is the closest the pool supports. Try the weekend pool for bigger targets.',
    });
  } catch (e) {
    res.status(e instanceof SportyError && e.status ? 502 : 500)
      .json({ error: e.message || 'Something went wrong. Retry.' });
  }
};
