const { loadCode, bookCode, SportyError } = require('../lib/sporty');
const { stageCounts, seededRng, STAGES, TRIM_RATE, clampProb } = require('../lib/model');

function parseCode(input) {
  const text = String(input || '').trim();
  const m = text.match(/shareCode=([A-Za-z0-9]+)/) || text.match(/^([A-Za-z0-9]{5,10})$/);
  return m ? m[1].toUpperCase() : null;
}

// Structural risk flags for a loaded leg (odds never used for ranking).
function assess(sel, outcome) {
  const market = outcome && (outcome.markets || [])[0];
  const oc = market && (market.outcomes || [])[0];
  const desc = market ? market.desc : `Market ${sel.marketId}`;
  const pick = oc ? oc.desc : '';
  const spec = sel.specifier || '';
  const line = parseFloat((spec.match(/total=([\d.]+)/) || [])[1]);
  const p = oc && oc.probability ? parseFloat(oc.probability) : null;
  const prob = p ? clampProb(p) : 0.6;
  const flags = [];
  if (!p) flags.push('no probability data (proxy rating)');
  if (prob < 0.65) flags.push('low model probability');
  if (isFinite(line) && line >= 2.5 && /over/i.test(pick)) flags.push('high goals line');
  if (/under/i.test(pick) && isFinite(line) && line <= 2.5) flags.push('low under line — one goal burst kills it');
  if (/team over|over\/under/i.test(desc) && ['19', '20'].includes(String(sel.marketId))) flags.push('single-team scoring risk');
  if (/draw no bet|double chance|handicap/i.test(desc)) flags.push('result-dependent market');
  if (/both halves|half/i.test(desc)) flags.push('half-market variance');
  const started = outcome && outcome.estimateStartTime && outcome.estimateStartTime <= Date.now();
  const unavailable = !outcome || outcome.bookingStatus === 'Unavailable' || started ||
    (outcome.matchStatus && outcome.matchStatus !== 'Not start');
  return {
    eventId: sel.eventId, marketId: String(sel.marketId), specifier: sel.specifier ?? null,
    outcomeId: String(sel.outcomeId),
    match: outcome ? `${outcome.homeTeamName} v ${outcome.awayTeamName}` : sel.eventId,
    kickoff: outcome ? outcome.estimateStartTime : null,
    market: pick ? `${desc} — ${pick}` : desc,
    odds: oc ? parseFloat(oc.odds) : null,
    prob, flags, unavailable: !!unavailable,
    unavailableReason: started ? 'already started/live' : 'suspended/unavailable',
  };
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
    // outcomes align with selections by eventId+market where possible.
    const byKey = new Map();
    outcomes.forEach((o) => (o.markets || []).forEach((m) =>
      byKey.set(`${o.eventId}|${m.id}|${m.specifier || ''}`, o)));
    let legs = sels.map((s) => assess(s, byKey.get(`${s.eventId}|${s.marketId}|${s.specifier || ''}`) ||
      outcomes.find((o) => o.eventId === s.eventId)));
    const startCount = legs.length;

    // 1) Suspended/live out first.
    const suspended = legs.filter((l) => l.unavailable);
    legs = legs.filter((l) => !l.unavailable);

    // 2) Duplicates: keep safer leg per match.
    const duplicates = [];
    const seen = new Map();
    for (const leg of legs.slice().sort((a, b) => b.prob - a.prob)) {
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
    const riskiest = () => legs.slice().sort((a, b) =>
      (a.prob - a.flags.length * 0.02) - (b.prob - b.flags.length * 0.02))[0];

    take('audit', counts[0], riskiest);
    // Simulation: failure chance with randomness widening; flagged legs only.
    take('simulation', counts[1], () => {
      const flagged = legs.filter((l) => l.flags.length);
      if (!flagged.length) return null;
      return flagged.sort((a, b) => (1 - a.prob) * (1 + a.flags.length * 0.1) <
        (1 - b.prob) * (1 + b.flags.length * 0.1) ? 1 : -1)[0];
    });
    take('likely', counts[2], riskiest);
    const rng = seededRng(`${code}:${seed}`);
    take('random', counts[3], () => legs[Math.floor(rng() * legs.length)]);
    // Crazy upset: looks safe on surface but carries a flag; else safest-looking.
    take('crazy', counts[4], () => {
      const flaggedSafe = legs.filter((l) => l.flags.length && l.prob >= 0.68)
        .sort((a, b) => b.prob - a.prob)[0];
      return flaggedSafe || legs.slice().sort((a, b) => b.prob - a.prob)[0];
    });

    if (!legs.length) return res.status(422).json({ error: 'No legs survived the audit — nothing to book.' });
    const booked = await bookCode(legs);
    const fmt = (l) => ({
      match: l.match, market: l.market, odds: l.odds, kickoff: l.kickoff,
      prob: Math.round(l.prob * 1000) / 1000, flags: l.flags,
    });
    const stageLines = STAGES.map((s, i) => ({
      stage: s.label, planned: counts[i], removed: removed[s.key].map(fmt),
    }));
    const arithmetic = `${startCount} legs − ${suspended.length} suspended/live − ${duplicates.length} duplicates − ` +
      stageLines.map((s) => s.removed.length).join(' − ') + ` = ${legs.length} kept`;

    res.status(200).json({
      sourceCode: code, code: booked.shareCode,
      shareUrl: `https://www.sportybet.com/?shareCode=${booked.shareCode}&c=ng`,
      seed, arithmetic, startCount, keptCount: legs.length,
      totalOdds: Math.round(legs.reduce((t, l) => t * (l.odds || 1), 1) * 100) / 100,
      suspended: suspended.map((l) => ({ ...fmt(l), reason: l.unavailableReason })),
      duplicates: duplicates.map(fmt),
      stages: stageLines,
      kept: legs.slice().sort((a, b) => b.prob - a.prob).map(fmt),
      randomNote: 'Random cuts are pure variance reduction (seeded draw), never a prediction.',
    });
  } catch (e) {
    res.status(e instanceof SportyError && e.status ? 502 : 500)
      .json({ error: e.message || 'Something went wrong. Retry.' });
  }
};
