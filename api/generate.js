const { upcomingEvents, bookCode, SportyError } = require('../lib/sporty');
const { candidatesForEvent } = require('../lib/model');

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

module.exports = async (req, res) => {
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
    const pool = events
      .filter((e) => e.estimateStartTime > now + 10 * 60e3 && e.estimateStartTime >= from && e.estimateStartTime < to)
      .map(candidatesForEvent)
      .filter(Boolean)
      .filter((l) => isFinite(l.odds) && l.odds > 1.0);

    if (!pool.length) {
      return res.status(422).json({ error: `No eligible ${day} games found on SportyBet right now. Try another day.` });
    }

    // Tiers: quality (>=1.18 and strong prob), then >=1.18, then chase (<1.18
    // or weak prob, labelled). Within a tier, safest (highest prob) first.
    const tier = (l) => (l.odds >= 1.18 && l.prob >= 0.65 ? 0 : l.odds >= 1.18 ? 1 : 2);
    pool.sort((a, b) => tier(a) - tier(b) || b.prob - a.prob);

    const legs = [];
    let total = 1;
    for (const leg of pool) {
      if (total >= target || legs.length >= 50) break;
      leg.chase = tier(leg) === 2 || leg.prob < 0.6;
      legs.push(leg); total *= leg.odds;
    }
    const reached = total >= target;

    const booked = await bookCode(legs);
    const joint = legs.reduce((p, l) => p * l.prob, 1);
    const riskiest = legs.slice().sort((a, b) => a.prob - b.prob).slice(0, 3)
      .map((l) => ({ match: l.match, market: l.market, prob: l.prob }));

    res.status(200).json({
      code: booked.shareCode,
      shareUrl: `https://www.sportybet.com/?shareCode=${booked.shareCode}&c=ng`,
      day, target, reached,
      totalOdds: Math.round(total * 100) / 100,
      jointChance: joint, riskiest,
      legs: legs.map((l) => ({
        match: l.match, tournament: l.tournament, kickoff: l.kickoff,
        market: l.market, odds: l.odds, prob: Math.round(l.prob * 1000) / 1000,
        chase: !!l.chase, noStats: !!l.noStats,
      })),
      note: reached ? null : 'Fixture pool ran out before the target — this is the closest the pool supports. Try the weekend pool for bigger targets.',
    });
  } catch (e) {
    res.status(e instanceof SportyError && e.status ? 502 : 500)
      .json({ error: e.message || 'Something went wrong. Retry.' });
  }
};
