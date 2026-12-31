// SportyBet Nigeria unauthenticated web endpoints (the same ones sportybet.com/ng
// uses to load a booking code and to Book Bet without login).
// No login, no deposit, no bet placement — booking a share code only.
const BASE = 'https://www.sportybet.com/api/ng';
const HEADERS = {
  accept: 'application/json',
  clientid: 'web',
  origin: 'https://www.sportybet.com',
  referer: 'https://www.sportybet.com/ng/',
  // CloudFront blocks generic desktop UAs on this API; a mobile UA is required.
  'user-agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
};

class SportyError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function request(path, init = {}) {
  let res;
  try {
    res = await fetch(BASE + path, {
      ...init,
      headers: { ...HEADERS, ...(init.headers || {}) },
      signal: AbortSignal.timeout(25000),
    });
  } catch (e) {
    throw new SportyError('Could not reach SportyBet. Check connection and retry.');
  }
  if (res.status === 429 || res.status === 403) {
    // Hard stop: do not retry around a block/rate limit.
    throw new SportyError(`SportyBet is limiting requests right now (HTTP ${res.status}). Wait a few minutes and retry.`, res.status);
  }
  if (!res.ok) throw new SportyError(`SportyBet returned HTTP ${res.status}. Retry in a moment.`, res.status);
  const json = await res.json().catch(() => null);
  if (!json || (typeof json.bizCode === 'number' && json.bizCode !== 10000)) {
    throw new SportyError(`SportyBet rejected the request${json && json.message ? ': ' + json.message : ''}.`);
  }
  return json.data;
}

const get = (path) => request(path);
const post = (path, body) => request(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json;charset=UTF-8' },
  body: JSON.stringify(body),
});

// Upcoming football events with only the markets the Suf model uses:
// 18 Over/Under, 19 Home team O/U, 20 Away team O/U,
// 854 Home or Over 2.5, 856 Draw or Over 2.5, 858 Away or Over 2.5.
const _cache = new Map(); // in-memory slate cache: fast repeats, fewer SportyBet calls
const OPTION_SELS = [
  ['18', 'total=1.5', '12'], ['18', 'total=2', '12'], ['18', 'total=2.5', '12'],
  ['19', 'total=0.5', '12'], ['20', 'total=0.5', '12'],
  ['854', 'total=2.5', '74'], ['856', 'total=2.5', '74'], ['858', 'total=2.5', '74'],
];
// Fixtures via schedule (1 call) + batched Outcomes validation for exactly
// the Suf-model markets. pcUpcomingEvents rate-limits hard; this does not.
async function upcomingEvents(hours = 96, from = 0, to = Infinity) {
  const key = `up:${hours}:${Math.floor(from / 3600e3)}:${Math.floor(to / 3600e3)}`;
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < 3 * 60e3) return hit.events;
  const q = new URLSearchParams({
    sportId: 'sr:sport:1', startTimeline: '0', timeline: String(hours), _t: String(Date.now()),
  });
  const data = await get(`/factsCenter/schedule?${q}`);
  const now = Date.now();
  const events = (data || [])
    .filter((e) => e.estimateStartTime > now + 10 * 60e3 &&
      e.estimateStartTime >= from && e.estimateStartTime < to)
    .sort((a, b) => a.estimateStartTime - b.estimateStartTime)
    .slice(0, 140);
  const sels = [];
  for (const e of events) for (const [marketId, specifier, outcomeId] of OPTION_SELS) {
    sels.push({ eventId: e.eventId, marketId, specifier, outcomeId });
  }
  const byEvent = new Map(events.map((e) => [e.eventId, { ...e, markets: [],
    tournament: e.sport?.category?.tournament?.name || '', category: e.sport?.category?.name || '' }]));
  for (let i = 0; i < sels.length; i += 200) {
    const validated = await post('/factsCenter/Outcomes', sels.slice(i, i + 200));
    for (const v of validated || []) {
      const ev = byEvent.get(v.eventId);
      if (ev && v.markets && v.markets[0]) ev.markets.push(v.markets[0]);
    }
  }
  const out = [...byEvent.values()].filter((e) => e.markets.length);
  _cache.set(key, { at: Date.now(), events: out });
  return out;
}

async function loadCode(code) {
  const data = await get(`/orders/share/${encodeURIComponent(code)}`);
  if (!data || !data.ticket || !Array.isArray(data.ticket.selections) || !data.ticket.selections.length) {
    throw new SportyError('That code loaded no selections. Check the code is a SportyBet Nigeria code and try again.');
  }
  return data;
}

// Book selections as a share/booking code. Stakes nothing.
async function bookCode(selections) {
  const clean = selections.map((s) => ({
    eventId: s.eventId, marketId: String(s.marketId),
    specifier: s.specifier ?? null, outcomeId: String(s.outcomeId),
  }));
  const data = await post('/orders/share?throwInvalidEvent=true', { selections: clean });
  if (!data || !data.shareCode) throw new SportyError('SportyBet did not return a booking code. Retry.');
  return data;
}

module.exports = { upcomingEvents, loadCode, bookCode, SportyError };

