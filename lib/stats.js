// Real team stats for the Suf model, from ESPN's public soccer endpoints
// (no key required): league standings (season GF/GA/W-D-L for every team,
// one call per league) + per-team season schedule (results with scores, for
// home/away splits, blank rates, clean-sheet rates, draw rates).
// Odds are never used here. Everything is cached in memory for 6 hours;
// every call has a timeout; failures degrade to labelled proxy ratings,
// never invented stats.

const ESPN = 'https://site.api.espn.com';
const HEADERS = { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (compatible; SufModel/2.0)' };
const CACHE_MS = 6 * 3600e3;
const _standings = new Map(); // code -> {at, teams:Map(normName->team), leagueGoals}
const _schedules = new Map(); // code:id -> {at, form}

// SportyBet "Category | Tournament" -> ESPN league code.
const LEAGUE_MAP = {
  'england|premier league': 'eng.1', 'england|championship': 'eng.2',
  'england|league one': 'eng.3', 'england|league two': 'eng.4',
  'england|national league': 'eng.5', 'england|fa cup': 'eng.fa',
  'england|efl cup': 'eng.league_cup', 'england|league cup': 'eng.league_cup',
  'scotland|premiership': 'sco.1', 'scotland|championship': 'sco.2',
  'scotland|league 1': 'sco.3', 'scotland|league one': 'sco.3',
  'scotland|league 2': 'sco.4', 'scotland|league two': 'sco.4',
  'wales|cymru premier': 'wal.1', 'wales|premier league': 'wal.1',
  'spain|laliga': 'esp.1', 'spain|la liga': 'esp.1', 'spain|laliga 2': 'esp.2',
  'spain|segunda division': 'esp.2', 'spain|copa del rey': 'esp.copa_del_rey',
  'italy|serie a': 'ita.1', 'italy|serie b': 'ita.2', 'italy|coppa italia': 'ita.coppa_italia',
  'germany|bundesliga': 'ger.1', 'germany|2. bundesliga': 'ger.2', 'germany|dfb pokal': 'ger.dfb_pokal',
  'france|ligue 1': 'fra.1', 'france|ligue 2': 'fra.2',
  'netherlands|eredivisie': 'ned.1', 'netherlands|eerste divisie': 'ned.2',
  'portugal|primeira liga': 'por.1', 'portugal|liga portugal': 'por.1',
  'belgium|pro league': 'bel.1', 'belgium|first division a': 'bel.1',
  'turkey|super lig': 'tur.1', 'greece|super league': 'gre.1',
  'austria|bundesliga': 'aut.1', 'denmark|superliga': 'den.1',
  'norway|eliteserien': 'nor.1', 'sweden|allsvenskan': 'swe.1',
  'russia|premier league': 'rus.1', 'israel|premier league': 'isr.1',
  'cyprus|1st division': 'cyp.1', 'cyprus|first division': 'cyp.1',
  'saudi arabia|saudi pro league': 'ksa.1', 'saudi arabia|pro league': 'ksa.1',
  'australia|a-league': 'aus.1', 'japan|j1 league': 'jpn.1', 'japan|j.league': 'jpn.1',
  'china|super league': 'chn.1', 'india|super league': 'ind.1',
  'thailand|thai league 1': 'tha.1', 'malaysia|super league': 'mys.1',
  'indonesia|super league': 'idn.1', 'indonesia|liga 1': 'idn.1',
  'south africa|premiership': 'rsa.1', 'south africa|premier division': 'rsa.1',
  'nigeria|premier league': 'nga.1', 'nigeria|npfl': 'nga.1',
  'ghana|premier league': 'gha.1', 'kenya|premier league': 'ken.1',
  'zambia|super league': 'zam.1', 'malta|premier league': 'mlt.1',
  'usa|mls': 'usa.1', 'usa|major league soccer': 'usa.1',
  'mexico|liga mx': 'mex.1', 'brazil|serie a': 'bra.1', 'brazil|serie b': 'bra.2',
  'argentina|liga profesional': 'arg.1', 'argentina|primera division': 'arg.1',
  'chile|primera division': 'chi.1', 'colombia|primera a': 'col.1',
  'peru|liga 1': 'per.1', 'uruguay|primera division': 'uru.1',
  'paraguay|primera division': 'par.1', 'ecuador|liga pro': 'ecu.1',
  'bolivia|primera division': 'bol.1', 'venezuela|primera division': 'ven.1',
  'costa rica|primera division': 'crc.1', 'honduras|liga nacional': 'hon.1',
  'europe|champions league': 'uefa.champions', 'europe|europa league': 'uefa.europa',
  'europe|conference league': 'uefa.europa.conf',
  'uefa|champions league': 'uefa.champions', 'uefa|europa league': 'uefa.europa',
  'uefa|conference league': 'uefa.europa.conf',
};

const norm = (s) => String(s || '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/&/g, ' and ')
  .replace(/[^a-z0-9 ]/g, ' ')
  .replace(/\b(fc|sc|cf|afc|cd|sd|ud|rc|ac|as|ss|us|club|de|the|city|town|united|utd)\b/g, ' ')
  .replace(/\s+/g, ' ').trim();

const ALIASES = {
  wolves: 'wolverhampton wanderers', 'manchester': 'manchester',
  'man': 'manchester', spurs: 'tottenham hotspur', brighton: 'brighton hove albion',
  'west ham': 'west ham', newcastle: 'newcastle', leeds: 'leeds',
  'sheffield': 'sheffield', 'nottm forest': 'nottingham forest',
  'nottingham': 'nottingham forest', bournemouth: 'bournemouth',
  'psg': 'paris saint germain', 'paris sg': 'paris saint germain',
  inter: 'internazionale', milan: 'milan', atletico: 'atletico madrid',
  'athletic club': 'athletic bilbao', betis: 'real betis',
  'bayern': 'bayern munich', dortmund: 'borussia dortmund',
  'rb leipzig': 'rb leipzig', leverkusen: 'bayer leverkusen',
  gladbach: 'borussia monchengladbach', frankfurt: 'eintracht frankfurt',
  sporting: 'sporting cp', benfica: 'benfica', porto: 'porto',
  ajax: 'ajax', psv: 'psv eindhoven', feyenoord: 'feyenoord',
  celtic: 'celtic', rangers: 'rangers', hearts: 'heart midlothian',
  hibs: 'hibernian', aberdeen: 'aberdeen',
};

function leagueCodeFor(event) {
  const key = `${String(event.category || '').toLowerCase().trim()}|${String(event.tournament || '').toLowerCase().trim()}`;
  // Exact category+tournament only: tournament names repeat across countries
  // (National League, Ligue 1, Premier League) and a wrong league is worse
  // than an honest proxy.
  return LEAGUE_MAP[key] || null;
}

async function espn(path, timeoutMs = 8000) {
  const res = await fetch(ESPN + path, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`ESPN HTTP ${res.status}`);
  return res.json();
}

function parseStandings(json) {
  const teams = new Map();
  let totalGF = 0, totalGP = 0;
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o.entries)) {
      for (const en of o.entries) {
        const name = en.team && (en.team.displayName || en.team.name);
        if (!name || !en.team.id) continue;
        const stat = (n) => {
          const s = (en.stats || []).find((x) => x.name === n);
          return s ? parseFloat(s.value ?? s.displayValue) : NaN;
        };
        const gp = stat('gamesPlayed'), gf = stat('pointsFor'), ga = stat('pointsAgainst');
        if (!isFinite(gp) || gp <= 0) continue;
        const rec = {
          id: String(en.team.id), name, gp, gf, ga,
          wins: stat('wins') || 0, draws: stat('ties') || 0, losses: stat('losses') || 0,
        };
        teams.set(norm(name), rec);
        if (en.team.shortDisplayName) teams.set(norm(en.team.shortDisplayName), rec);
        totalGF += gf || 0; totalGP += gp;
      }
    }
    Object.values(o).forEach(walk);
  };
  walk(json);
  const leagueGoals = totalGP > 0 ? (2 * totalGF) / totalGP : null; // goals per match
  return { teams, leagueGoals };
}

async function standingsFor(code) {
  const hit = _standings.get(code);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  try {
    const data = parseStandings(await espn(`/apis/v2/sports/soccer/${code}/standings`));
    _standings.set(code, { at: Date.now(), data });
    return data;
  } catch {
    _standings.set(code, { at: Date.now(), data: null }); // don't hammer a failing league
    return null;
  }
}

function matchTeam(teams, sportyName) {
  if (!teams) return null;
  const n = norm(sportyName);
  if (teams.has(n)) return teams.get(n);
  const alias = ALIASES[n] || ALIASES[n.split(' ')[0]];
  if (alias && teams.has(norm(alias))) return teams.get(norm(alias));
  // Token containment: all tokens of the shorter name inside the longer.
  const toks = n.split(' ').filter((w) => w.length > 2);
  let best = null, bestScore = 0;
  for (const [key, rec] of teams) {
    const kt = key.split(' ').filter((w) => w.length > 2);
    if (!kt.length || !toks.length) continue;
    const shared = toks.filter((w) => kt.includes(w)).length;
    const score = shared / Math.min(toks.length, kt.length);
    if (shared >= 1 && score > bestScore) { bestScore = score; best = rec; }
  }
  return bestScore >= 0.99 ? best : null; // require full containment, no guessing
}

function formFromResults(results) {
  // results: [{gf, ga, home, date}] most recent last.
  const split = (list) => {
    const n = list.length;
    if (!n) return null;
    const sum = (f) => list.reduce((a, r) => a + f(r), 0);
    return {
      n,
      scored: sum((r) => r.gf) / n,
      conceded: sum((r) => r.ga) / n,
      blankRate: sum((r) => (r.gf === 0 ? 1 : 0)) / n,
      cleanSheetRate: sum((r) => (r.ga === 0 ? 1 : 0)) / n,
      drawRate: sum((r) => (r.gf === r.ga ? 1 : 0)) / n,
      winToNilRate: sum((r) => (r.gf > r.ga && r.ga === 0 ? 1 : 0)) / n,
      bttsRate: sum((r) => (r.gf > 0 && r.ga > 0 ? 1 : 0)) / n,
      avgTotal: sum((r) => r.gf + r.ga) / n,
    };
  };
  const last10 = results.slice(-10);
  return {
    overall: split(last10),
    home: split(results.filter((r) => r.home).slice(-10)),
    away: split(results.filter((r) => !r.home).slice(-10)),
    played: results.length,
  };
}

async function scheduleFor(code, teamId) {
  const key = `${code}:${teamId}`;
  const hit = _schedules.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.form;
  let form = null;
  try {
    const json = await espn(`/apis/site/v2/sports/soccer/${code}/teams/${teamId}/schedule`);
    const results = [];
    for (const ev of json.events || []) {
      const comp = (ev.competitions || [])[0];
      if (!comp || !comp.status || !comp.status.type || !comp.status.type.completed) continue;
      const mine = (comp.competitors || []).find((c) => String(c.team && c.team.id) === String(teamId));
      const opp = (comp.competitors || []).find((c) => c !== mine);
      if (!mine || !opp) continue;
      const gf = parseFloat(mine.score && (mine.score.value ?? mine.score.displayValue));
      const ga = parseFloat(opp.score && (opp.score.value ?? opp.score.displayValue));
      if (!isFinite(gf) || !isFinite(ga)) continue;
      results.push({ gf, ga, home: mine.homeAway === 'home', date: ev.date || '' });
    }
    results.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (results.length >= 3) form = formFromResults(results);
  } catch { form = null; }
  _schedules.set(key, { at: Date.now(), form });
  return form;
}

async function pool(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; await fn(items[idx]); }
  }));
}

// Attach stats to events. Returns Map eventId -> {home, away, leagueGoals,
// quality: 'full'|'table'|'proxy'}. home/away carry split form when the
// schedule loaded, else season table rates, else null (proxy).
async function statsForEvents(events, { maxMatches = 56, deadlineMs = 30000 } = {}) {
  const started = Date.now();
  const out = new Map();
  const mapped = events
    .map((e) => ({ e, code: leagueCodeFor(e) }))
    .sort((a, b) => (b.code ? 1 : 0) - (a.code ? 1 : 0) ||
      a.e.estimateStartTime - b.e.estimateStartTime);
  const targets = mapped.filter((m) => m.code).slice(0, maxMatches);

  const codes = [...new Set(targets.map((t) => t.code))];
  const standings = new Map();
  await pool(codes, 8, async (code) => standings.set(code, await standingsFor(code)));

  const jobs = [];
  for (const { e, code } of targets) {
    const st = standings.get(code);
    if (!st || !st.teams.size) continue;
    const homeRec = matchTeam(st.teams, e.homeTeamName);
    const awayRec = matchTeam(st.teams, e.awayTeamName);
    if (!homeRec && !awayRec) continue;
    const entry = {
      leagueGoals: st.leagueGoals, code,
      home: homeRec ? { table: homeRec, form: null } : null,
      away: awayRec ? { table: awayRec, form: null } : null,
      quality: 'table',
    };
    out.set(e.eventId, entry);
    if (homeRec) jobs.push({ entry, side: 'home', code, id: homeRec.id });
    if (awayRec) jobs.push({ entry, side: 'away', code, id: awayRec.id });
  }

  // Schedules with a hard deadline: whatever has not loaded by then simply
  // stays at table quality instead of blowing the function timeout.
  const uniqueJobs = [...new Map(jobs.map((j) => [`${j.code}:${j.id}`, j])).values()];
  const byKey = new Map();
  await Promise.race([
    pool(uniqueJobs, 10, async (j) => {
      byKey.set(`${j.code}:${j.id}`, await scheduleFor(j.code, j.id));
    }),
    new Promise((r) => setTimeout(r, Math.max(1000, deadlineMs - (Date.now() - started)))),
  ]);
  for (const j of jobs) {
    const form = byKey.get(`${j.code}:${j.id}`);
    if (form) j.entry[j.side].form = form;
  }
  for (const entry of out.values()) {
    const sides = [entry.home, entry.away].filter(Boolean);
    entry.quality = sides.length === 2 && sides.every((s) => s.form) ? 'full' : 'table';
  }
  return out;
}

module.exports = { statsForEvents, leagueCodeFor, norm };
