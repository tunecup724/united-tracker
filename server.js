const express = require('express');
const cors = require('cors');
const path = require('path');
const flightview = require('./flightview');
const discovery = require('./discovery');
const fetchers = require('./fetchers');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const TURNAROUND_MIN = 35;
// AUTO: runs the delay search again and again (like pressing SEARCH FLIGHTS) until turned off.
const AUTO_GAP_MIN = Math.max(0, parseFloat(process.env.FV_AUTO_GAP_MIN || '2'));   // pause between searches
const MAX_DATA_AGE_MS = 2 * 60 * 60 * 1000;

let autoMode = false;
let autoTimer = null;

let cache = {
  data: [], total: 0, confirmedDelays: 0, predictedDelays: 0,
  lastUpdated: null, refreshing: false, refreshStartedAt: null,
  lastError: null, operatorStats: {}, rateLimitHits: 0, scanProgress: '', source: null, jetblue: {}
};

let acc = { confirmed: [], predicted: [], candidates: [], seen: new Set(), totalScanned: 0, stats: {} };

function fmtTime(isoStr, timezone) {
  if (!isoStr) return '-';
  try {
    return new Date(isoStr).toLocaleTimeString('en-US', {
      hour: '2-digit', minute: '2-digit', hour12: true,
      timeZone: timezone || 'America/New_York'
    });
  } catch { return '-'; }
}

function getUAIdent(f) {
  const iata = f.ident_iata || '';
  if (iata.startsWith('UA')) return iata;
  const cs = f.codeshares_iata || [];
  const ua = cs.find(c => typeof c === 'string' && c.startsWith('UA'));
  return ua || null;
}

function baseEligible(f, now, maxDurMins = 130) {
  if (!f._uaIdent) return false;
  const s = (f.status || '').toLowerCase();
  if (f.actual_off) return false;
  if (s.includes('taxiing') || s.includes('en route') || s.includes('landed') || s.includes('arrived')) return false;
  if (!f.scheduled_out) return false;
  if ((new Date(f.scheduled_out) - now) / 60000 < 30) return false;
  if (!f.scheduled_in) return false;
  const durMins = (new Date(f.scheduled_in) - new Date(f.scheduled_out)) / 60000;
  if (durMins > maxDurMins || durMins <= 0) return false;
  return true;
}

function mapFlight(f, extra = {}) {
  const tz = f.origin?.timezone || 'America/New_York';
  const depDelayMins = Math.round((f.departure_delay || 0) / 60);
  const arrDelayMins = Math.round((f.arrival_delay || 0) / 60);
  const durMins = Math.round((new Date(f.scheduled_in) - new Date(f.scheduled_out)) / 60000);
  let risk;
  if (depDelayMins >= 90) risk = 'high';
  else if (depDelayMins >= 45) risk = 'med';
  else risk = 'low';
  return {
    flightNum: f._uaIdent,
    operatedAs: f.ident_iata || f.ident || '-',
    depAirport: f.origin?.code_iata || '-',
    dest: f.destination?.code_iata || '-',
    gate: f.gate_origin || '-',
    terminal: f.terminal_origin || '-',
    schedDep: fmtTime(f.scheduled_out, tz),
    estDep: fmtTime(f.estimated_out || f.estimated_off, tz),
    schedArr: fmtTime(f.scheduled_in, f.destination?.timezone),
    estArr: fmtTime(f.estimated_in, f.destination?.timezone),
    duration: durMins,
    depDelay: depDelayMins,
    arrDelay: arrDelayMins,
    status: f.status || '-',
    operatedBy: f.operator || '-',
    risk,
    estDepIso: f.estimated_out || f.estimated_off || f.scheduled_out,
    schedDepIso: f.scheduled_out,
    _inboundId: f.inbound_fa_flight_id || null,
    _tz: tz,
    ...extra
  };
}

// During an AUTO search the previous search's rows stay on screen until the new search finishes;
// rows the new search has already found replace them as it goes.
let carryRows = null;
const rowKey = f => `${f.flightNum}|${f.schedDepIso}`;
function commit() {
  let rows = [...acc.confirmed, ...acc.predicted];
  if (carryRows) { const have = new Set(rows.map(rowKey)); rows = rows.concat(carryRows.filter(f => !have.has(rowKey(f)))); }
  cache.data = rows.sort((a, b) => {
    const r = { high: 0, med: 1, low: 2 };
    return (r[a.risk] - r[b.risk]) || (b.depDelay - a.depDelay);
  });
  cache.total = acc.totalScanned;
  cache.confirmedDelays = acc.confirmed.length;
  cache.predictedDelays = acc.predicted.length;
  cache.lastUpdated = new Date().toISOString();
  cache.operatorStats = acc.stats;
}

// ===================== FlightView on-demand search =====================
// Runs when SEARCH FLIGHTS is pressed, or again and again while AUTO is on. One search at a time (cache.refreshing).

function localDateIn(iso, tz) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
  } catch { return null; }
}

// When the search box is empty, search the flights currently on the dashboard.
function fvTargetsFromDashboard() {
  return liveData()
    .map(f => {
      const m = String(f.flightNum || '').match(/^([A-Z0-9]{2})(\d{1,4})$/);
      if (!m) return null;
      return {
        airline: m[1], number: String(parseInt(m[2], 10)),
        depapt: f.depAirport && f.depAirport !== '-' ? f.depAirport : null,
        date: f.schedDepIso ? localDateIn(f.schedDepIso, f._tz) : null
      };
    })
    .filter(Boolean);
}

// Inbound math, fed from FlightView's previous-flight data.
function fillInbound(flight, inb, inbEstArrIso) {
  const tz = flight._tz;
  flight.inboundFlightNum = inb.ident_iata || inb.ident || '-';
  flight.inboundOrigin = inb.origin?.code_iata || '-';
  flight.inboundSchedArr = fmtTime(inb.scheduled_in, tz);
  flight.inboundEstArr = fmtTime(inbEstArrIso, tz);
  flight.inboundActualArr = fmtTime(inb.actual_in || inb.actual_on, tz);
  flight.inboundLanded = !!(inb.actual_in || inb.actual_on);
  if (inbEstArrIso && flight.estDepIso && !flight.inboundLanded) {
    const readyTime = new Date(inbEstArrIso).getTime() + TURNAROUND_MIN * 60000;
    const estDepTime = new Date(flight.estDepIso).getTime();
    const slipMins = Math.round((readyTime - estDepTime) / 60000);
    if (slipMins > 0) { flight.willSlip = true; flight.slipMins = slipMins; }
    else { flight.willSlip = false; }
  }
  return flight;
}

// PREDICTED rule: inbound-driven ready time 30+ min past scheduled departure.
function isPredicted(f) {
  if (!f.inboundEstArr || f.inboundLanded || !f.willSlip) return false;
  const schedDep = new Date(f.schedDepIso).getTime();
  const estDep = new Date(f.estDepIso).getTime();
  const readyTime = estDep + f.slipMins * 60000;
  return (readyTime - schedDep) / 60000 >= 30;
}

// Search Flights keeps flights up to 135 min long.
const FV_MAX_DURATION_MIN = parseInt(process.env.FV_MAX_DURATION_MIN, 10) || 135;

// ---------- JetBlue award availability (one check per route + date shown on the dashboard) ----------
const JB_MAX_PAGES = parseInt(process.env.FV_JETBLUE_MAX_PAGES, 10) || 60;
const sources = require('./sources');
const jbKey = f => `${f.depAirport}-${f.dest}-${f.schedDepIso ? localDateIn(f.schedDepIso, f._tz) : ''}`;
function jbSummary(r, flightNum) {
  if (!r) return null;
  const own = r.options && r.options.find(o => o.flights.includes(flightNum));
  return { status: r.status, url: r.url, checkedAt: r.checkedAt, minPoints: r.minPoints, nonstop: r.nonstop,
    count: r.options ? r.options.length : 0, own: own ? { points: own.points, fee: own.fee } : null };
}
async function checkJetBlue() {
  if (fetchers.sourceMode('jetblue') === 'disabled') return null;
  const rows = [...acc.confirmed, ...acc.predicted].sort((a, b) => new Date(a.schedDepIso) - new Date(b.schedDepIso));
  const todo = [...new Map(rows.map(f => [jbKey(f), f])).entries()].filter(([k]) => !cache.jetblue[k]);
  const L = fetchers.createLoader({ maxPages: JB_MAX_PAGES });
  let done = 0, refused = null, jbSample = null;
  const base = cache.scanProgress;
  const apply = () => { for (const f of cache.data) { const r = cache.jetblue[jbKey(f)]; if (r) f.jetblue = jbSummary(r, f.flightNum); } };
  try {
    const queue = todo.slice();
    await Promise.all([1, 2].map(async () => {
      for (let item; (item = queue.shift());) {
        const [k, f] = item;
        if (refused) return;
        const url = sources.jetblueUrl(f.depAirport, f.dest, localDateIn(f.schedDepIso, f._tz));
        let r;
        try {
          const pg = await L.get('jetblue', url);
          r = sources.parseJetBlue(pg);
          if (r.status === 'unknown' && !jbSample) jbSample = String(pg.text || '').replace(/\s+/g, ' ').trim().slice(0, 160) || '(blank page)';
        }
        catch (e) {
          if (e instanceof fetchers.SiteBlockedError) { refused = e.message; return; }
          if (e instanceof fetchers.LimitError) { refused = `JetBlue page limit (${JB_MAX_PAGES}) reached`; return; }
          r = { status: 'unknown', options: [], minPoints: null, nonstop: 0 };
        }
        cache.jetblue[k] = { ...r, url, checkedAt: new Date().toISOString() };
        done++; apply();
        cache.scanProgress = `${base} | JetBlue: checking ${done}/${todo.length} routes`;
      }
    }));
  } finally { await L.close(); }
  const avail = Object.values(cache.jetblue).filter(r => r.status === 'available').length;
  return `JetBlue: ${done} route(s) checked, ${avail} with award seats` + (refused ? ` (stopped: ${refused})` : '') +
    (jbSample ? ` | JetBlue page not readable, it showed: "${jbSample}"` : '');
}

// Turns FlightView records into dashboard rows with the same rules as before.
// Records are keyed by flight + scheduled departure, so a flight can only appear once.
function assembleFlightView(records, chains) {
  acc = { confirmed: [], predicted: [], candidates: [], seen: new Set(), totalScanned: 0, stats: acc.stats || {} };
  const now = new Date();
  for (const [key, f] of records) {
    const uaIdent = getUAIdent(f);
    if (!uaIdent) continue;
    f._uaIdent = uaIdent;
    acc.totalScanned++;
    if (!baseEligible(f, now, FV_MAX_DURATION_MIN)) continue;
    const isConfirmed = (f.departure_delay || 0) >= 1800;
    const flight = mapFlight(f, { predicted: !isConfirmed });
    if (f._fv.tail) flight.tail = f._fv.tail;
    if (f._fv.fleet) flight.fleet = f._fv.fleet;
    // Plane's tail number for the dashboard links. A flight linked to its inbound by FlightView's
    // "Aircraft's Previous Flight" is the same plane, so it takes the inbound's tail if it has none.
    {
      const prevRec = f._fv.prevKey ? records.get(f._fv.prevKey) : null;
      const t = f._fv.tail || f._fv.tailSeen || (prevRec && (prevRec._fv.tail || prevRec._fv.tailSeen)) || null;
      if (t) { flight.tailNum = t; flight.tailConfirmed = !!(f._fv.tail || (prevRec && prevRec._fv.tail)); }
    }
    const jb = cache.jetblue && cache.jetblue[jbKey(flight)];
    if (jb) flight.jetblue = jbSummary(jb, flight.flightNum);
    const prev = f._fv.prevKey ? records.get(f._fv.prevKey) : null;
    if (prev) {
      const pc = chains.get(f._fv.prevKey);
      const inbEstIso = pc && pc.effArrMs
        ? new Date(pc.effArrMs).toISOString()
        : (prev.estimated_in || prev.scheduled_in);
      fillInbound(flight, prev, inbEstIso);
    }
    if (isConfirmed) acc.confirmed.push(flight);
    else if (prev && isPredicted(flight)) acc.predicted.push(flight);
  }
  commit();
}

const fmtSecs = s => `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;

// job: { targets } = check the listed flights; { discover: true } = find delays automatically
let fvRunId = 0;
async function runFlightViewSearch(job) {
  const myRun = ++fvRunId;                 // a newer search takes over if this one got stuck
  cache.refreshing = true;                 // set before any await: blocks overlapping runs
  cache.refreshStartedAt = Date.now();
  cache.rateLimitHits = 0;
  cache.scanProgress = job.discover ? 'Discovery search starting' : 'FlightView search starting';
  cache.source = 'flightview';
  cache.lastError = null;
  cache.coverage = null;
  if (job.auto) {                          // AUTO: keep JetBlue results under an hour old, keep rows on screen
    const cutoff = Date.now() - 60 * 60000;
    for (const [k, r] of Object.entries(cache.jetblue || {})) if (Date.parse(r.checkedAt) < cutoff) delete cache.jetblue[k];
    carryRows = cache.data.slice();
  } else { cache.jetblue = {}; carryRows = null; }
  const t0 = Date.now();
  let progress = '';
  const soFar = () => ` | ${acc.confirmed.length} confirmed, ${acc.predicted.length} predicted so far` + (job.auto ? ' in this search (last search\'s results stay until it finishes)' : '');
  try {
    acc = { confirmed: [], predicted: [], candidates: [], seen: new Set(), totalScanned: 0, stats: {} };
    if (job.discover && !job.auto) commit();   // pressed SEARCH: clear the previous results
    const onProgress = m => { progress = m; cache.scanProgress = m + (job.discover ? soFar() : ''); };
    const onUpdate = snap => { assembleFlightView(snap.records, snap.chains); cache.scanProgress = progress + soFar(); };
    const result = job.discover
      ? await discovery.discover({ onProgress, onUpdate })
      : await flightview.search(job.targets, { onProgress });
    const chains = result.chains || flightview.computeChains(result.records, TURNAROUND_MIN);
    acc.stats = result.counts
      ? { FlightView: { fetched: result.counts.flightview, error: result.stoppedReason || null },
          adsbLol: { fetched: result.counts.adsb || 0, error: null } }
      : { FlightView: { fetched: result.pages, error: result.stoppedReason || null } };
    cache.source = 'flightview';
    cache.discoveryStats = result.stats || null;
    cache.coverage = result.coverage || null;
    carryRows = null;                      // search finished: show only what it found
    assembleFlightView(result.records, chains);
    cache.lastError = result.stoppedReason || null;
    const secs = Math.round((Date.now() - t0) / 1000);
    const cov = result.coverage;
    const notes = result.notes.length ? ` | notes: ${result.notes.slice(0, 5).join('; ')}` : '';
    if (cov) {
      const st = result.stats;
      const label = cov.partial
        ? `PARTIAL - ${cov.reason || 'not finished'}: ${cov.airportsChecked} of ${cov.airportsQueued}+ airports checked, ${cov.tasksNotDone} checks not done`
        : (cov.airportsFailed || cov.airportsNoList)
          ? `FINISHED WITH GAPS - ${cov.airportsChecked} of ${cov.airportsQueued} airports checked` +
            (cov.airportsNoList ? `, ${cov.airportsNoList} where FlightView said it couldn't list flights (often none departing now)` : '') +
            (cov.airportsFailed ? `, ${cov.airportsFailed} board(s) unreadable` : '')
          : `DISCOVERED AIRPORTS CHECKED - all ${cov.airportsChecked} airports found on the hub boards were checked (not a verified full-network list)`;
      cache.scanProgress = `Discovery ${label} in ${fmtSecs(secs)} - ${st.flightsChecked} flights checked, ` +
        `${st.aircraftFollowed} late aircraft followed, ${st.legsLinked + st.fallbackLinks} later flights linked, ` +
        `${cov.pages} pages | ${acc.confirmed.length} confirmed, ${acc.predicted.length} predicted` +
        (cov.sitesRefused && cov.sitesRefused.length ? ` | ${cov.sitesRefused.join(', ')} refused connections (skipped after the first refusal)` : '') + notes;
    } else {
      cache.scanProgress = `FlightView search ${result.stoppedReason ? 'STOPPED' : 'complete'} in ${secs}s - ` +
        `${result.pages} pages, ${result.records.size} flights` + notes;
    }
    const final = (job.auto ? 'AUTO: ' : '') + cache.scanProgress;
    cache.scanProgress = final;
    const jbNote = await checkJetBlue();
    cache.scanProgress = final + (jbNote ? ` | ${jbNote}` : '');
    console.log(cache.scanProgress);
  } catch (e) {
    cache.lastError = e.message;
    cache.scanProgress = 'FlightView search failed';
    console.error('FlightView search failed:', e.message);
  } finally {
    if (myRun === fvRunId) { cache.refreshing = false; cache.refreshStartedAt = null; carryRows = null; }
  }
}

// safety net: a search stuck far past its time limit no longer blocks new searches
function releaseStuckSearch() {
  const stuckMs = (discovery.config().maxMinutes + 15) * 60000;
  if (cache.refreshing && cache.refreshStartedAt && Date.now() - cache.refreshStartedAt > stuckMs) {
    console.error(`Search stuck for ${Math.round((Date.now() - cache.refreshStartedAt) / 60000)} min - releasing the lock`);
    cache.refreshing = false; cache.refreshStartedAt = null; carryRows = null;
  }
}

app.post('/api/flightview/search', (req, res) => {
  if (flightview.mode() === 'disabled') {
    return res.json({ success: false, disabled: true,
      message: 'FlightView live retrieval is OFF (Railway variable FLIGHTVIEW_LIVE is not "true") - no pages were requested.' });
  }
  releaseStuckSearch();
  if (cache.refreshing) {
    return res.status(409).json({ success: false, busy: true, message: autoMode
      ? 'AUTO is already searching - results appear as they are found.' : 'A search is already running - wait for it to finish.' });
  }
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.date || '') ? req.body.date : null;
  const raw = Array.isArray(req.body?.flights) ? req.body.flights : String(req.body?.flights || '').split(/[,\n]+/);
  const entries = raw.map(s => String(s).trim()).filter(Boolean);
  let targets = entries.map(s => flightview.parseTarget(s, date)).filter(Boolean);
  const ignored = entries.filter(s => !flightview.parseTarget(s, date));
  if (!entries.length) {                       // empty box: find delays automatically
    runFlightViewSearch({ discover: true });
    return res.json({ success: true, message: 'Searching hub boards and every airport they list for delayed and likely-delayed United flights', ignored });
  }
  if (!targets.length) {
    return res.json({ success: false, message: 'No valid flight numbers (e.g. UA1234, UA567/EWR). Leave the box empty to search automatically.', ignored });
  }
  runFlightViewSearch({ targets });
  res.json({ success: true, message: `Searching ${Math.min(targets.length, flightview.CONFIG.maxFlights)} flights from your list on FlightView`, ignored });
});

app.get('/api/flightview/status', (req, res) => {
  const c = flightview.CONFIG;
  // Checks the browser is installed without launching it or contacting any site.
  let browser = { playwright: false, chromium: false };
  try {
    const pw = require('playwright');
    browser.playwright = true;
    const exe = process.env.FV_CHROMIUM_PATH || pw.chromium.executablePath();
    browser.chromium = !!exe && require('fs').existsSync(exe);
  } catch (e) { browser.error = e.message.split('\n')[0]; }
  const sources = { flightview: fetchers.sourceMode('flightview'), adsb: fetchers.sourceMode('adsb'), jetblue: fetchers.sourceMode('jetblue') };
  res.json({ mode: flightview.mode(), sources, browser, maxFlights: c.maxFlights, maxPages: c.maxPages, prevDepth: c.prevDepth, pageGapMs: c.pageGapMs,
    discovery: discovery.config(), speed: fetchers.speedConfig(), maxDurationMin: FV_MAX_DURATION_MIN, lastDiscovery: cache.discoveryStats || null, coverage: cache.coverage || null, busy: cache.refreshing, auto: { on: autoMode, gapMin: AUTO_GAP_MIN, searchesDone: autoRuns } });
});
// =================== end FlightView on-demand search ===================

function liveData() {
  if (!cache.lastUpdated) return [];
  const age = Date.now() - new Date(cache.lastUpdated).getTime();
  if (age > MAX_DATA_AGE_MS) return [];
  const now = Date.now();
  return cache.data.filter(f => {
    if (!f.estDepIso) return true;
    return new Date(f.estDepIso).getTime() > now;
  });
}

// ---------- AUTO: repeat the delay search until turned off ----------
// Each search runs to the end (up to its 30-minute limit), then the next starts after AUTO_GAP_MIN.
// Turning AUTO off lets the search that is running finish, and starts no more.
// The on/off state is kept in a small file so a crash restart keeps it; a new deploy starts with AUTO off.
const AUTO_FILE = path.join(require('os').tmpdir(), 'united-tracker-auto.json');
let autoRuns = 0;
function saveAuto() { try { require('fs').writeFileSync(AUTO_FILE, JSON.stringify({ on: autoMode })); } catch (e) {} }
function scheduleAuto(delayMs) {
  if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
  if (autoMode) autoTimer = setTimeout(autoTick, delayMs);
}
async function autoTick() {
  autoTimer = null;
  if (!autoMode) return;
  if (flightview.mode() === 'disabled') {
    autoMode = false; saveAuto();
    cache.lastError = 'AUTO turned off: FlightView live retrieval is OFF (Railway variable FLIGHTVIEW_LIVE)';
    return;
  }
  releaseStuckSearch();
  if (cache.refreshing) return scheduleAuto(30000);     // a search is already running: check again shortly
  autoRuns++;
  await runFlightViewSearch({ discover: true, auto: true });
  scheduleAuto(AUTO_GAP_MIN * 60000);
}
function setAuto(on) {
  const was = autoMode;
  autoMode = !!on;
  saveAuto();
  if (autoMode && !was) { autoRuns = 0; console.log('AUTO mode ON'); scheduleAuto(0); }
  if (!autoMode) { scheduleAuto(0); if (was) console.log('AUTO mode OFF'); }
}

app.get('/api/delays', (req, res) => {
  const live = liveData();
  const age = cache.lastUpdated ? Date.now() - new Date(cache.lastUpdated).getTime() : null;
  res.json({
    success: true,
    data: live,
    total: cache.total,
    confirmedDelays: live.filter(f => !f.predicted).length,
    predictedDelays: live.filter(f => f.predicted).length,
    lastUpdated: cache.lastUpdated,
    dataStale: age !== null && age > MAX_DATA_AGE_MS,
    refreshing: cache.refreshing,
    autoMode,
    autoGapMin: AUTO_GAP_MIN,
    rateLimitHits: cache.rateLimitHits,
    scanProgress: cache.scanProgress,
    lastError: cache.lastError,
    operatorStats: cache.operatorStats,
    source: cache.source,
    coverage: cache.coverage || null,
    flightviewMode: flightview.mode(),
    timestamp: new Date().toISOString()
  });
});

app.get('/api/auto', (req, res) => {
  if (req.query.on !== undefined) setAuto(req.query.on === 'true');
  res.json({ success: true, autoMode });
});
app.post('/api/auto', (req, res) => {
  const on = req.query.on === 'true' || req.body?.on === true;
  setAuto(on);
  res.json({ success: true, autoMode });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err?.message || err);
});

app.listen(PORT, () => {
  let resume = false;
  try { resume = JSON.parse(require('fs').readFileSync(AUTO_FILE, 'utf8')).on === true; } catch (e) {}
  console.log(`Server running on port ${PORT} - AUTO ${resume ? 'ON (resumed)' : 'OFF'}`);
  if (resume) setAuto(true);
});
