const { loadCode, bookCode, SportyError } = require('../lib/sporty');
const { assessLeg, stageCounts, seededRng, STAGES, TRIM_RATE } = require('../lib/model');
const { statsForEvents } = require('../lib/stats');

// Scaled 8-2-3-2-2 audit with the real Suf brain: every leg's probability is
// estimated from team stats (ESPN home/away splits, blank rates, two-direction
// xG, league environment, lower-league grind penalty) for the EXACT selection
// loaded. Displayed odds and SportyBet's implied probability are never used
// for ranking — odds are only shown and multiplied for the kept total.

function parseCode(input) {
  const text = String(input || '').trim();
  const m = text.match(/shareCode=([A-Za-z0-9]+)/) || text.match(/^([A-Za-z0-9]{5,10})$/);
  return m ? m[1].toUpperCase() : null;
}

module.exports = async (req, res) => {
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const code = parseCode(body.code);
    if (!code) return res.status(400).json({ error: 'Paste a valid SportyBet code (or share link).' });
    const seed = String(body.seed || '').trim() || String(Math.floor(100000 + Math.random() * 900000));

    const data = await loadCode(code);
    const sels = data.ticket.selections;
    const outcomes = data.outcomes || [];
    const byKey = new Map();
    outcomes.forEach((o) => (o.markets || []).forEach((m) =>
      byKey.set(`${o.eventId}|${m.id}|${m.specifier || ''}`, o)));
    const outcomeFor = (s) => byKey.get(`${s.eventId}|${s.marketId}|${s.specifier || ''}`) ||
      outcomes.find((o) => o.eventId === s.eventId);

    // Unique events -> real team stats (cached 6h in lib/stats.js). Deadline
    // keeps the audit inside the function limit; legs whose stats do not load
    // stay labelled proxy instead of blocking or falling back to odds.
    const eventsById = new Map();
    for (const s of sels) {
      const o = outcomeFor(s);
      if (!o || eventsById.has(o.eventId)) continue;
      eventsById.set(o.eventId, {
        eventId: o.eventId,
        homeTeamName: o.homeTeamName, awayTeamName: o.awayTeamName,
        category: (o.sport && o.sport.category && o.sport.category.name) || '',
        tournament: (o.sport && o.sport.category && o.sport.category.tournament &&
          o.sport.category.tournament.name) || '',
        estimateStartTime: o.estimateStartTime,
      });
    }
    let statsMap = new Map();
    try {
      statsMap = await statsForEvents([...eventsById.values()],
        { maxMatches: 60, deadlineMs: 30000 });
    } catch { statsMap = new Map(); }

    let legs = sels.map((s) => {
      const o = outcomeFor(s);
      const market = o && (o.markets || []).find((m) =>
        String(m.id) === String(s.marketId) && (m.specifier || '') === (s.specifier || '')) ||
        (o && (o.markets || [])[0]);
      const oc = market && ((market.outcomes || []).find((x) =>
        String(x.id) === String(s.outcomeId)) || (market.outcomes || [])[0]);
      const desc = market ? market.desc : `Market ${s.marketId}`;
      const pick = oc ? oc.desc : '';
      const event = o ? eventsById.get(o.eventId) : null;
      const assessed = assessLeg(s, event, desc, pick,
        o ? statsMap.get(o.eventId) || null : null);
      const started = o && o.estimateStartTime && o.estimateStartTime <= Date.now();
      const unavailable = !o || o.bookingStatus === 'Unavailable' || started ||
        (o.matchStatus && o.matchStatus !== 'Not start');
      return {
        eventId: s.eventId, marketId: String(s.marketId), specifier: s.specifier ?? null,
        outcomeId: String(s.outcomeId),
        match: o ? `${o.homeTeamName} v ${o.awayTeamName}` : s.eventId,
        tournament: event ? event.tournament : '',
        kickoff: o ? o.estimateStartTime : null,
        market: pick ? `${desc} — ${pick}` : desc,
        odds: oc ? parseFloat(oc.odds) : null, // shown + total maths only
        ...assessed,
        unavailable: !!unavailable,
        unavailableReason: started ? 'already started/live' : 'suspended/unavailable',
      };
    });
    const startCount = legs.length;
    const coverage = {
      candidates: startCount,
      full: legs.filter((l) => l.statsQuality === 'full').length,
      table: legs.filter((l) => l.statsQuality === 'table').length,
      proxy: legs.filter((l) => l.statsQuality === 'proxy').length,
    };

    // 1) Suspended/live out first.
    const suspended = legs.filter((l) => l.unavailable);
    legs = legs.filter((l) => !l.unavailable);

    // 2) Duplicates: keep the safer leg per match (model rank, not odds).
    const duplicates = [];
    const seen = new Map();
    for (const leg of legs.slice().sort((a, b) => b.rankProb - a.rankProb)) {
      if (seen.has(leg.eventId)) duplicates.push(leg); else seen.set(leg.eventId, leg);
    }
    legs = [...seen.values()];

    // 3) Scaled stage removals: 37.8% of original, minus already-removed.
    const totalTrim = Math.round(startCount * TRIM_RATE);
    let stageTotal = Math.max(0, totalTrim - suspended.length - duplicates.length);
    stageTotal = Math.min(stageTotal, Math.max(0, legs.length - 1));
    const counts = stageCounts(stageTotal);
    const removed = { audit: [], simulation: [], likely: [], random: [], crazy: [] };
    const take = (stage, n, picker) => {
      for (let i = 0; i < n && legs.length > 1; i++) {
        const leg = picker();
        if (!leg) break;
        legs = legs.filter((l) => l !== leg);
        removed[stage].push(leg);
      }
    };
    // Riskiest = highest modelled outright-loss probability (push protects).
    const riskiest = () => legs.slice().sort((a, b) => a.rankProb - b.rankProb)[0];

    take('audit', counts[0], riskiest);
    // Simulation: loss chance widened by data uncertainty; flagged legs only,
    // never pure simulation rank on an unflagged leg.
    take('simulation', counts[1], () => {
      const flagged = legs.filter((l) => l.flags.length);
      if (!flagged.length) return null;
      const simLoss = (l) => (1 - l.rankProb) *
        (1 + l.flags.length * 0.1) +
        (l.statsQuality === 'proxy' ? 0.05 : l.statsQuality === 'table' ? 0.02 : 0);
      return flagged.sort((a, b) => simLoss(b) - simLoss(a))[0];
    });
    take('likely', counts[2], riskiest);
    const rng = seededRng(`${code}:${seed}`);
    take('random', counts[3], () => legs[Math.floor(rng() * legs.length)]);
    // Crazy upset: looks safe on the model but carries a structural flag.
    take('crazy', counts[4], () => {
      const flaggedSafe = legs.filter((l) => l.flags.length && l.rankProb >= 0.68)
        .sort((a, b) => b.rankProb - a.rankProb)[0];
      return flaggedSafe || legs.slice().sort((a, b) => b.rankProb - a.rankProb)[0];
    });

    if (!legs.length) return res.status(422).json({ error: 'No legs survived the audit — nothing to book.' });
    const booked = await bookCode(legs);
    const fmt = (l) => ({
      match: l.match, tournament: l.tournament, market: l.market, odds: l.odds,
      kickoff: l.kickoff,
      prob: Math.round(l.prob * 1000) / 1000,
      pushProb: l.pushProb, lossProb: l.lossProb,
      rankProb: Math.round(l.rankProb * 1000) / 1000,
      statsQuality: l.statsQuality, flags: l.flags, reason: l.reason,
    });
    const stageLines = STAGES.map((s, i) => ({
      stage: s.label, planned: counts[i], removed: removed[s.key].map(fmt),
    }));
    const arithmetic = `${startCount} legs − ${suspended.length} suspended/live − ${duplicates.length} duplicates − ` +
      stageLines.map((s) => s.removed.length).join(' − ') + ` = ${legs.length} kept`;

    if (res.setHeader) res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      sourceCode: code, code: booked.shareCode,
      shareUrl: `https://www.sportybet.com/?shareCode=${booked.shareCode}&c=ng`,
      seed, arithmetic, startCount, keptCount: legs.length, coverage,
      totalOdds: Math.round(legs.reduce((t, l) => t * (l.odds || 1), 1) * 100) / 100,
      suspended: suspended.map((l) => ({ ...fmt(l), reason: l.unavailableReason })),
      duplicates: duplicates.map(fmt),
      stages: stageLines,
      kept: legs.slice().sort((a, b) => b.rankProb - a.rankProb).map(fmt),
      randomNote: 'Random cuts are pure variance reduction (seeded draw), never a prediction.',
      auditNote: 'Leg probabilities are modelled from team stats (home/away splits, blank rates, xG) for the exact selection. Odds never rank safety.',
    });
  } catch (e) {
    res.status(e instanceof SportyError && e.status ? 502 : 500)
      .json({ error: e.message || 'Something went wrong. Retry.' });
  }
};
