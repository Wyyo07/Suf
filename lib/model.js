// Suf model (real brain) + scaled 8-2-3-2-2 audit logic.
//
// Generate probabilities come from actual team stats (lib/stats.js):
// two-direction expected goals from home/away splits (home scored/conceded
// at home, away scored/conceded away, last ~10), blank-risk and clean-sheet
// rates shaping the low-score grid, league goals environment, low-tempo
// penalty, calibration haircut and shrinkage toward league base rates.
// Displayed odds NEVER rank safety or estimate probabilities; they are used
// only for the 1.18 quality floor and target-total arithmetic. Matches with
// no stats get a labelled proxy rating with a bigger haircut — stats are
// never invented.

const HAIRCUT = { full: 0.03, table: 0.045, proxy: 0.07 };
// Lower-league grind penalty (2027-01-01, Yusuf approved after HRPLMZ was
// cut by Port Vale 0-1 and Accrington 1-0, both League Two; same 1-0/0-0
// pattern 2026-12-30): extra haircut for low-scoring lower divisions,
// tighter Team Over 0.5 detector there.
const LOWER_LEAGUE_HAIRCUT = 0.035;
const LOWER_CODES = new Set(['eng.3','eng.4','eng.5','sco.2','sco.3','sco.4']);
function isLowerLeague(e, stats) {
  if (stats && stats.code && LOWER_CODES.has(stats.code)) return true;
  const cat = String(e.category || '').toLowerCase().trim();
  const tour = String(e.tournament || '').toLowerCase().trim();
  if (cat === 'england' && ['league one','league two','national league'].includes(tour)) return true;
  if (cat === 'scotland' && ['championship','league 1','league one','league 2','league two'].includes(tour)) return true;
  // Similarly low-scoring lower divisions elsewhere (name-based, conservative).
  return /^(serie c|segunda divisi[oó]n|segunda liga|ligue 2|2\. bundesliga|eerste divisie|challenger pro league|laliga 2|la liga 2|national league|league one|league two)$/.test(tour)
    && cat !== 'england' ? /serie c|segunda|ligue 2|bundesliga|eerste|challenger|laliga 2|la liga 2/.test(tour) : false;
}
const BASE_RATES = { // league-average option rates, for shrinkage
  over15: 0.68, over2: 0.62, over25: 0.48, homeOrOver25: 0.72,
  awayOrOver25: 0.66, drawOrOver25: 0.66, homeOver05: 0.74, awayOver05: 0.68,
};

function poissonPmf(lambda, k) {
  let p = Math.exp(-lambda);
  for (let i = 1; i <= k; i++) p *= lambda / i;
  return p;
}

// Score grid with Dixon-Coles low-score correlation (rho deepens when both
// sides are draw-prone) and blank-risk zero-inflation: each team's P(0) is
// pulled toward its observed failed-to-score rate, so blank-prone sides hurt
// plain Over 1.5 more than combo / team-total covers — the core Suf lesson.
function scoreGrid(lh, la, opts = {}) {
  const rho = opts.rho ?? -0.08, max = 8, grid = [];
  let total = 0;
  for (let i = 0; i <= max; i++) {
    grid.push([]);
    for (let j = 0; j <= max; j++) {
      let p = poissonPmf(lh, i) * poissonPmf(la, j);
      if (i === 0 && j === 0) p *= 1 - lh * la * rho;
      else if (i === 0 && j === 1) p *= 1 + lh * rho;
      else if (i === 1 && j === 0) p *= 1 + la * rho;
      else if (i === 1 && j === 1) p *= 1 - rho;
      grid[i].push(p); total += p;
    }
  }
  for (let i = 0; i <= max; i++) for (let j = 0; j <= max; j++) grid[i][j] /= total;
  const blankFactor = (target, lambda) => {
    if (target == null || !isFinite(target)) return 1;
    const poissonBlank = Math.exp(-lambda);
    return Math.min(1.7, Math.max(0.65, target / Math.max(poissonBlank, 0.02)));
  };
  const fh = blankFactor(opts.homeBlank, lh);
  const fa = blankFactor(opts.awayBlank, la);
  if (fh !== 1 || fa !== 1) {
    let t2 = 0;
    for (let i = 0; i <= max; i++) for (let j = 0; j <= max; j++) {
      if (i === 0) grid[i][j] *= fh;
      if (j === 0) grid[i][j] *= fa;
      t2 += grid[i][j];
    }
    for (let i = 0; i <= max; i++) for (let j = 0; j <= max; j++) grid[i][j] /= t2;
  }
  return grid;
}

function optionProbs(lh, la, opts) {
  const g = scoreGrid(lh, la, opts);
  const sum = (fn) => { let s = 0; for (let i = 0; i < g.length; i++) for (let j = 0; j < g.length; j++) if (fn(i, j)) s += g[i][j]; return s; };
  return {
    over15: sum((i, j) => i + j >= 2),
    over2win: sum((i, j) => i + j >= 3),
    over2push: sum((i, j) => i + j === 2),
    over25: sum((i, j) => i + j >= 3),
    homeOrOver25: sum((i, j) => i > j || i + j >= 3),
    awayOrOver25: sum((i, j) => j > i || i + j >= 3),
    drawOrOver25: sum((i, j) => i === j || i + j >= 3),
    homeOver05: sum((i) => i >= 1),
    awayOver05: sum((j, i) => i >= 1),
    draw: sum((i, j) => i === j),
  };
}

const clampProb = (p, quality = 'full') =>
  Math.min(0.97, Math.max(0.02, p - (HAIRCUT[quality] ?? 0.03)));
const shrink = (rate, n, base, k = 6) => (rate * n + base * k) / (n + k);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// One side's relevant split (home form for the home team, away form for the
// away team), blended with overall form when the split sample is thin, or
// season table rates when no schedule loaded. Null when no stats at all.
function sideSplit(side, isHome, leagueTeamAvg) {
  if (!side) return null;
  if (side.form) {
    const split = isHome ? side.form.home : side.form.away;
    const overall = side.form.overall;
    if (split && split.n >= 4) return { ...split, source: 'split' };
    if (split && overall) {
      const w = split.n / 6; // thin split: blend toward overall
      const mix = (a, b) => a * w + b * (1 - w);
      return {
        n: split.n + overall.n / 2, source: 'split+overall',
        scored: mix(split.scored, overall.scored),
        conceded: mix(split.conceded, overall.conceded),
        blankRate: mix(split.blankRate, overall.blankRate),
        cleanSheetRate: mix(split.cleanSheetRate, overall.cleanSheetRate),
        drawRate: mix(split.drawRate, overall.drawRate),
        winToNilRate: mix(split.winToNilRate, overall.winToNilRate),
        avgTotal: mix(split.avgTotal, overall.avgTotal),
      };
    }
    if (overall) return { ...overall, source: 'overall' };
  }
  if (side.table && side.table.gp > 0) {
    const t = side.table;
    // Season rates; home/away tilt applied by caller via lambda factors.
    // Blank/CS rates are not in the table — estimate from Poisson on the
    // rates themselves (labelled table quality, bigger haircut).
    const scored = t.gf / t.gp, conceded = t.ga / t.gp;
    return {
      n: t.gp, source: 'table', scored, conceded,
      blankRate: Math.exp(-scored), cleanSheetRate: Math.exp(-conceded),
      drawRate: t.draws / t.gp, winToNilRate: null,
      avgTotal: scored + conceded,
    };
  }
  return null;
}

// Expected goals both directions + risk profile for one match.
function matchProfile(stats) {
  const leagueGoals = stats && isFinite(stats.leagueGoals) && stats.leagueGoals > 1.2
    ? stats.leagueGoals : 2.7;
  const leagueTeamAvg = leagueGoals / 2;
  const home = sideSplit(stats && stats.home, true, leagueTeamAvg);
  const away = sideSplit(stats && stats.away, false, leagueTeamAvg);
  const quality = home && away ? (stats.quality || 'table') : 'proxy';

  if (!home || !away) {
    // Proxy: league-average lambdas only. No odds, no invented team stats.
    return {
      lh: leagueTeamAvg * 1.12, la: leagueTeamAvg * 0.9, quality: 'proxy',
      leagueGoals, home, away, blankRisk: null, lowTempo: false, drawProne: false,
    };
  }

  const hs = shrink(home.scored, home.n, leagueTeamAvg);
  const hc = shrink(home.conceded, home.n, leagueTeamAvg);
  const as = shrink(away.scored, away.n, leagueTeamAvg);
  const ac = shrink(away.conceded, away.n, leagueTeamAvg);
  // Attack vs opponent defence, both directions. Table rates carry no
  // home/away split, so apply a home tilt only then.
  const tiltH = home.source === 'table' ? 1.12 : 1.0;
  const tiltA = away.source === 'table' ? 0.9 : 1.0;
  // Damped multiplicative strengths (exponent <1): raw attack x defence
  // products explode on small split samples and overstate xG.
  const strength = (att, def) =>
    leagueTeamAvg * Math.pow(att / leagueTeamAvg, 0.72) * Math.pow(def / leagueTeamAvg, 0.72);
  let lh = clamp(strength(hs, ac), 0.25, 2.9) * tiltH;
  let la = clamp(strength(as, hc), 0.2, 2.8) * tiltA;

  // Low-tempo / defensive matchup penalty: both sides' recent matches and
  // the league environment say goals are scarce — shrink lambdas.
  const recentTotal = (home.avgTotal + away.avgTotal) / 2;
  const tempo = clamp(recentTotal / Math.max(leagueGoals, 0.1), 0.9, 1.06);
  lh *= tempo; la *= tempo;
  const lowTempo = recentTotal < 2.3 && leagueGoals < 2.6;

  // Blank risk: observed failed-to-score vs opponent clean sheets.
  const homeBlank = clamp(shrink(home.blankRate, home.n, Math.exp(-lh), 3), 0.02, 0.75);
  const awayBlank = clamp(shrink(away.blankRate, away.n, Math.exp(-la), 3), 0.02, 0.75);
  const blankRisk = Math.max(homeBlank, awayBlank);
  const drawProne = home.drawRate >= 0.22 && away.drawRate >= 0.22;
  const rho = drawProne ? -0.14 : -0.08;

  return {
    lh, la, quality, leagueGoals, home, away,
    homeBlank, awayBlank, blankRisk, lowTempo, drawProne, rho,
    homeWinToNil: home.winToNilRate, awayWinToNil: away.winToNilRate,
    homeDrawRate: home.drawRate, awayDrawRate: away.drawRate,
  };
}

// Extract the allowed Suf options for one event and pick the most probable,
// with the selective detectors. `stats` may be null (proxy rating).
function candidatesForEvent(e, stats) {
  const markets = e.markets || [];
  const find = (id, spec) => markets.find((m) => String(m.id) === id && (spec === undefined || m.specifier === spec));
  const outcome = (m, oid) => m && (m.outcomes || []).find((o) => String(o.id) === oid && o.isActive !== 0);

  const prof = matchProfile(stats);
  const probs = optionProbs(prof.lh, prof.la, {
    rho: prof.rho, homeBlank: prof.homeBlank, awayBlank: prof.awayBlank,
  });
  const lowerLeague = isLowerLeague(e, stats);
  const shrinkW = prof.quality === 'full' ? 0.12 : prof.quality === 'table' ? 0.16 : 0.35;
  const adj = (key, p) => Math.max(0.02,
    clampProb(p * (1 - shrinkW) + (BASE_RATES[key] ?? 0.65) * shrinkW, prof.quality)
    - (lowerLeague ? LOWER_LEAGUE_HAIRCUT : 0));

  const defs = [
    { key: 'over15', label: 'Over 1.5', market: find('18', 'total=1.5'), oid: '12', p: probs.over15 },
    { key: 'over2', label: 'Over 2', market: find('18', 'total=2'), oid: '12', p: probs.over2win + probs.over2push * 0.85 },
    { key: 'over25', label: 'Over 2.5', market: find('18', 'total=2.5'), oid: '12', p: probs.over25 },
    { key: 'homeOrOver25', label: 'Home or Over 2.5', market: find('854', 'total=2.5'), oid: '74', p: probs.homeOrOver25 },
    { key: 'awayOrOver25', label: 'Away or Over 2.5', market: find('858', 'total=2.5'), oid: '74', p: probs.awayOrOver25 },
    { key: 'homeOver05', label: 'Home Team Over 0.5', market: find('19', 'total=0.5'), oid: '12', p: probs.homeOver05, selective: 'team' },
    { key: 'awayOver05', label: 'Away Team Over 0.5', market: find('20', 'total=0.5'), oid: '12', p: probs.awayOver05, selective: 'team' },
  ];
  // Draw or Over 2.5 detector: even, draw-prone, neither side wins to nil
  // often. Fails only on 1-0, 0-1, 2-0, 0-2.
  const xgDiff = Math.abs(prof.lh - prof.la);
  const winToNilOk = (prof.homeWinToNil == null || prof.homeWinToNil <= 0.32) &&
    (prof.awayWinToNil == null || prof.awayWinToNil <= 0.32);
  const drawProfile = prof.quality !== 'proxy' && xgDiff <= 0.35 &&
    probs.draw >= 0.26 && prof.drawProne && winToNilOk;
  if (drawProfile) {
    defs.push({ key: 'drawOrOver25', label: 'Draw or Over 2.5', market: find('856', 'total=2.5'), oid: '74', p: probs.drawOrOver25, selective: 'draw' });
  }

  const legs = [];
  for (const d of defs) {
    const o = outcome(d.market, d.oid);
    if (!o) continue;
    legs.push({
      eventId: e.eventId, marketId: String(d.market.id), specifier: d.market.specifier ?? null,
      outcomeId: d.oid, match: `${e.homeTeamName} v ${e.awayTeamName}`,
      home: e.homeTeamName, away: e.awayTeamName, tournament: e.tournament || '',
      kickoff: e.estimateStartTime, market: d.label, key: d.key,
      odds: parseFloat(o.odds), // floor + target arithmetic only, never ranking
      prob: adj(d.key, d.p), selective: d.selective || null,
      statsQuality: prof.quality, noStats: prof.quality === 'proxy', lowerLeague,
      leagueKey: `${e.category || ''}|${e.tournament || ''}`.toLowerCase(),
      xgHome: Math.round(prof.lh * 100) / 100, xgAway: Math.round(prof.la * 100) / 100,
    });
  }
  if (!legs.length) return null;

  // Pick score: probability, with the model's structural preferences.
  // - Tight/blank-risk/low-tempo games: combo cover beats plain Over 1.5
  //   when close (1-0/0-0 grinds are what kill Over 1.5).
  // - Team Over 0.5: selective, must clearly beat the best core option and
  //   the side must rarely blank against a defence that rarely keeps CS.
  // - Draw or Over 2.5: selective detector above; small bonus when profiled.
  const tight = prof.lowTempo || (prof.blankRisk != null && prof.blankRisk >= 0.3) ||
    prof.lh + prof.la < 2.5;
  for (const l of legs) {
    l.score = l.prob;
    if ((l.key === 'homeOrOver25' || l.key === 'awayOrOver25') && tight) l.score += 0.02;
    if (l.key === 'drawOrOver25') l.score += 0.015;
    if (l.key === 'over15' && prof.blankRisk != null && prof.blankRisk >= 0.35) l.score -= 0.015;
    if (l.key === 'over15' && lowerLeague) {
      const bothHigh = prof.home && prof.away && prof.home.scored >= 1.5 && prof.away.scored >= 1.3
        && prof.home.avgTotal >= 2.7 && prof.away.avgTotal >= 2.7;
      if (!bothHigh) l.score -= 0.02; // 1-0/0-1 grinds kill plain Over 1.5 here
    }
  }
  const core = legs.filter((l) => !l.selective);
  const bestCoreScore = Math.max(...core.map((l) => l.score), 0);
  for (const l of legs.filter((x) => x.selective === 'team')) {
    const side = l.key === 'homeOver05' ? prof.home : prof.away;
    const opp = l.key === 'homeOver05' ? prof.away : prof.home;
    const blankOk = side && side.blankRate <= (lowerLeague ? 0.20 : 0.28);
    const csOk = opp && opp.cleanSheetRate <= (lowerLeague ? 0.25 : 0.32);
    // Concentrates risk on one team: require a clear edge, else park it.
    // Lower leagues: bigger required edge (Port Vale blanked at 83.7%).
    const edge = lowerLeague ? 0.02 : 0.01;
    l.score = (blankOk && csOk && l.prob >= bestCoreScore + edge) ? l.prob + 0.01 : -1;
    l.teamProfile = !!(blankOk && csOk);
  }

  // Most probable allowed option; respect the 1.18 floor when an option
  // clears it (next most probable at/above 1.18), else best overall (chase).
  const ranked = legs.filter((l) => l.score > 0).sort((a, b) => b.score - a.score);
  const pick = ranked.find((l) => l.odds >= 1.18) || ranked[0] || legs[0];
  pick.reason =
    pick.key === 'drawOrOver25' ? 'even, draw-prone profile — Draw or Over 2.5 detector'
    : pick.selective === 'team' ? 'strong attack, low blank rate vs leaky defence'
    : (pick.key === 'homeOrOver25' || pick.key === 'awayOrOver25') && tight
      ? 'tight/blank-risk game — combo cover over plain Over 1.5'
    : prof.quality === 'proxy' ? 'no team stats — proxy rating'
    : `xG ${pick.xgHome}–${pick.xgAway} from home/away splits`;
  if (lowerLeague) pick.reason += ' · lower-league grind penalty applied';
  pick.alternatives = legs.filter((l) => l !== pick).sort((a, b) => b.prob - a.prob);
  return pick;
}

// ---- Scaled 8-2-3-2-2 -------------------------------------------------------
const STAGES = [
  { key: 'audit', label: 'Audit / risk ranking', weight: 8 },
  { key: 'simulation', label: 'Simulation', weight: 2 },
  { key: 'likely', label: 'Likely to fail', weight: 3 },
  { key: 'random', label: 'Random', weight: 2 },
  { key: 'crazy', label: 'Crazy upset', weight: 2 },
];
const TRIM_RATE = 17 / 45; // 37.8%

function stageCounts(totalRemovals) {
  const raw = STAGES.map((s) => (totalRemovals * s.weight) / 17);
  const counts = raw.map(Math.floor);
  let left = totalRemovals - counts.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i]).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) { if (left <= 0) break; counts[i]++; left--; }
  return counts;
}

// Deterministic seeded RNG (xmur3 + mulberry32): same seed, same draw.
function seededRng(seedText) {
  let h = 1779033703 ^ seedText.length;
  for (let i = 0; i < seedText.length; i++) {
    h = Math.imul(h ^ seedText.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = { candidatesForEvent, matchProfile, stageCounts, seededRng, STAGES, TRIM_RATE, clampProb, isLowerLeague };
