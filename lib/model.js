// Suf model + scaled 8-2-3-2-2 audit logic.
// Probabilities: each team's scoring rate (lambda) is estimated from its
// Team Over 0.5 probability, then option probabilities come from a Poisson
// score grid with low-score correlation and a calibration haircut.
// Displayed odds never rank safety; they are used only for the 1.18 floor
// (quality tier) and target-total arithmetic.

const HAIRCUT = 0.03; // legs ran ~3pts below expectation in scoring history

function poissonPmf(lambda, k) {
  let p = Math.exp(-lambda);
  for (let i = 1; i <= k; i++) p *= lambda / i;
  return p;
}

// Score grid P(home=i, away=j) with Dixon-Coles style low-score adjustment.
function scoreGrid(lh, la) {
  const rho = -0.08, max = 8, grid = [];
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
  return grid;
}

function optionProbs(lh, la) {
  const g = scoreGrid(lh, la);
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

const clampProb = (p) => Math.min(0.97, Math.max(0.02, p - HAIRCUT));

// Extract the allowed Suf options for one event. Returns candidate legs.
function candidatesForEvent(e) {
  const markets = e.markets || [];
  const find = (id, spec) => markets.find((m) => String(m.id) === id && (spec === undefined || m.specifier === spec));
  const outcome = (m, oid) => m && (m.outcomes || []).find((o) => String(o.id) === oid && o.isActive !== 0);
  const probOf = (o) => (o && o.probability ? parseFloat(o.probability) : null);

  // Team scoring rates from Team Over 0.5 probabilities (proxy when absent).
  const h05 = outcome(find('19', 'total=0.5'), '12');
  const a05 = outcome(find('20', 'total=0.5'), '12');
  const lambda = (o, fallback) => {
    const p = probOf(o);
    return p && p > 0.05 && p < 0.99 ? -Math.log(1 - p) : fallback;
  };
  const lh = lambda(h05, 1.35), la = lambda(a05, 1.1);
  const probs = optionProbs(lh, la);
  const noStats = !probOf(h05) || !probOf(a05);

  const defs = [
    { key: 'over15', label: 'Over 1.5', market: find('18', 'total=1.5'), oid: '12', p: probs.over15 },
    { key: 'over2', label: 'Over 2', market: find('18', 'total=2'), oid: '12', p: probs.over2win + probs.over2push * 0.85 },
    { key: 'over25', label: 'Over 2.5', market: find('18', 'total=2.5'), oid: '12', p: probs.over25 },
    { key: 'homeOrOver25', label: 'Home or Over 2.5', market: find('854', 'total=2.5'), oid: '74', p: probs.homeOrOver25 },
    { key: 'awayOrOver25', label: 'Away or Over 2.5', market: find('858', 'total=2.5'), oid: '74', p: probs.awayOrOver25 },
    { key: 'homeOver05', label: 'Home Team Over 0.5', market: find('19', 'total=0.5'), oid: '12', p: probs.homeOver05, selective: true },
    { key: 'awayOver05', label: 'Away Team Over 0.5', market: find('20', 'total=0.5'), oid: '12', p: probs.awayOver05, selective: true },
  ];
  // Draw or Over 2.5 detector: even, draw-prone games only.
  const drawProfile = Math.abs(lh - la) <= 0.35 && probs.draw >= 0.25;
  if (drawProfile) {
    defs.push({ key: 'drawOrOver25', label: 'Draw or Over 2.5', market: find('856', 'total=2.5'), oid: '74', p: probs.drawOrOver25, selective: true });
  }

  const legs = [];
  for (const d of defs) {
    const o = outcome(d.market, d.oid);
    if (!o) continue;
    legs.push({
      eventId: e.eventId, marketId: String(d.market.id), specifier: d.market.specifier ?? null,
      outcomeId: d.oid, match: `${e.homeTeamName} v ${e.awayTeamName}`,
      home: e.homeTeamName, away: e.awayTeamName, tournament: e.tournament || '',
      kickoff: e.estimateStartTime, market: d.label, odds: parseFloat(o.odds),
      prob: clampProb(d.p), selective: !!d.selective, noStats,
    });
  }
  // Most probable allowed option per game; selective options must clearly
  // beat the best total-goals option (risk concentration / detector rule).
  if (!legs.length) return null;
  const core = legs.filter((l) => !l.selective).sort((a, b) => b.prob - a.prob);
  const best = core[0] || legs.slice().sort((a, b) => b.prob - a.prob)[0];
  const selective = legs.filter((l) => l.selective && l.prob >= best.prob + 0.02)
    .sort((a, b) => b.prob - a.prob)[0];
  const pick = selective || best;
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

module.exports = { candidatesForEvent, stageCounts, seededRng, STAGES, TRIM_RATE, clampProb };
