'use strict';

function setSystemTab(name, options = {}) {
  // System & Network are merged into one "Sistema" view; map any legacy 'net'.
  if (name === 'net') name = 'main';
  if (!['main', 'volume', 'mic', 'history'].includes(name)) return;
  // The History tab only exists while sensor history is available (opt-in or AI
  // Guardian). A persisted 'history' selection falls back to the Sistema view
  // when it's off, so the tile never lands on a hidden pane.
  if (name === 'history' && !(typeof window.systemHistoryAvailable === 'function' && window.systemHistoryAvailable())) {
    name = 'main';
  }
  currentSysTab = name;
  document.querySelectorAll('.sys-tab').forEach(b => {
    b.classList.toggle('active', b.dataset.systab === name);
  });
  const main = document.getElementById('sys-grid-main');
  const net  = document.getElementById('sys-grid-net');
  const audio = document.getElementById('sys-grid-audio');
  const micPane = document.getElementById('sys-grid-mic');
  const histPane = document.getElementById('sys-grid-history');
  const netLabel = document.getElementById('sys-net-label');
  const cap  = document.getElementById('gpu-caption');
  
  const isCircles = (typeof sysMonitorView !== 'undefined' && sysMonitorView === 'circles');
  
  if (main) main.hidden = (name !== 'main' || isCircles);
  if (net)  net.hidden  = (name !== 'main' || isCircles);
  if (netLabel) netLabel.hidden = (name !== 'main' || isCircles);
  // The "Optimize performance" button is contextual to the Sistema view.
  const optBtn = document.getElementById('sys-optimize-btn');
  if (optBtn) optBtn.hidden = (name !== 'main');
  if (audio) audio.hidden = (name !== 'volume');
  if (micPane) micPane.hidden = (name !== 'mic');
  if (histPane) histPane.hidden = (name !== 'history');
  if (cap)  cap.style.display = (name === 'main') ? '' : 'none';

  // Fetch + render the history charts when its tab opens (one-shot, like the
  // overlay; the underlying data only changes every few minutes).
  if (name === 'history' && typeof window.mountSystemHistory === 'function') {
    window.mountSystemHistory();
  }

  // The network stats are shown inside the Sistema view, so poll while it's active.
  if (name === 'main') {
    fetchNetwork();
    if (!netInterval) netInterval = setInterval(fetchNetwork, 3000);
  } else if (netInterval) {
    clearInterval(netInterval);
    netInterval = null;
  }

  if (!options.silent && typeof persistDashboardSystemTab === 'function') {
    persistDashboardSystemTab(name);
  }
}

// Recent traffic for the graph on the network card, oldest first: [down, up] in bytes/s.
const NET_GRAPH_POINTS = 40;          // two minutes at one reading every 3 s
const NET_GRAPH_FLOOR = 125000;       // 1 Mbps: idle chatter stays near the bottom
const netHistory = [];

// Pure: SVG paths for one direction in a 100 x 40 box, newest reading at the right edge.
function netGraphPaths(values, max) {
  if (values.length < 2) return { line: '', area: '' };
  const step = 100 / (NET_GRAPH_POINTS - 1);
  const x0 = 100 - (values.length - 1) * step;
  const pts = values.map((v, i) => (x0 + i * step).toFixed(1) + ' ' + (39 - 37 * Math.min(1, v / max)).toFixed(1));
  const line = 'M' + pts.join('L');
  return { line, area: line + 'L100 40L' + x0.toFixed(1) + ' 40Z' };
}

function paintNetGraph(root) {
  const max = Math.max(NET_GRAPH_FLOOR, ...netHistory.flat());
  ['down', 'up'].forEach((dir, i) => {
    const p = netGraphPaths(netHistory.map(h => h[i]), max);
    ['line', 'area'].forEach(part => {
      const path = sf(root, 'net-graph-' + dir + '-' + part);
      if (path) path.setAttribute('d', p[part]);
    });
  });
}

// ── Data used today / this week / this month ────────────────────────────────
const USAGE_PERIODS = ['month', 'week', 'day'];
const USAGE_KEY = 'xeneonedge.netUsagePeriod.v1';
const USAGE_REFRESH_MS = 10 * 60 * 1000;
let usagePeriod = 'month';
try { const saved = localStorage.getItem(USAGE_KEY); if (USAGE_PERIODS.includes(saved)) usagePeriod = saved; } catch { /* default */ }
let usageDays = null;      // [{ date: 'YYYY-MM-DD', rx, tx }], oldest first
let usageAskedAt = 0;

// Pure: bytes used in the calendar day, week or month that `now` falls in.
function sumUsage(days, period, now, weekStart) {
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (period === 'week') from.setDate(from.getDate() - (from.getDay() - weekStart + 7) % 7);
  else if (period === 'month') from.setDate(1);
  const two = (n) => String(n).padStart(2, '0');
  const first = from.getFullYear() + '-' + two(from.getMonth() + 1) + '-' + two(from.getDate());
  return days.reduce((sum, d) => d.date >= first ? sum + d.rx + d.tx : sum, 0);
}

function paintUsage(root) {
  const label = sf(root, 'net-usage-label'), value = sf(root, 'net-usage-value');
  if (!label || !value) return;
  label.textContent = t('net_usage_' + usagePeriod);
  value.textContent = usageDays ? formatBytes(sumUsage(usageDays, usagePeriod, new Date(), calendarWeekStart())) : '--';
}
const eachSystem = (fn) => { if (window.DashboardGrid && window.DashboardGrid.forEachInstance) window.DashboardGrid.forEachInstance('system', fn); };

function cycleUsagePeriod() {
  usagePeriod = USAGE_PERIODS[(USAGE_PERIODS.indexOf(usagePeriod) + 1) % USAGE_PERIODS.length];
  try { localStorage.setItem(USAGE_KEY, usagePeriod); } catch { /* this session only */ }
  eachSystem(root => {
    paintUsage(root);
    const row = root.querySelector('.net-usage');
    if (row && !document.body.classList.contains('perf-mode') && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      row.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
  });
}

// Rides on the network poll, which only runs while a System tile is on screen.
async function refreshUsage() {
  if (sysMonitorView !== 'circles' || Date.now() - usageAskedAt < USAGE_REFRESH_MS) return;
  usageAskedAt = Date.now();
  const r = await apiJson('/network/usage');
  if (r && Array.isArray(r.days)) usageDays = r.days;
  else usageAskedAt = Date.now() - USAGE_REFRESH_MS + 60 * 1000;   // try again in a minute
  eachSystem(paintUsage);
}

function applyNetworkInto(root, data) {
  const ping = data.ping;
  const lat  = data.latency;
  const fps  = data.fps;

  const pingVal = sf(root, 'net-ping-value');
  const pingFill = sf(root, 'net-ping-fill');
  if (pingVal) pingVal.textContent = (ping == null ? '--' : ping);
  if (pingFill) setFill(pingFill, ping == null ? 0 : 100 - (ping / 2));

  const fpsVal = sf(root, 'net-fps-value');
  const fpsFill = sf(root, 'net-fps-fill');
  if (fpsVal) fpsVal.textContent = (fps == null ? '--' : Math.round(fps));
  if (fpsFill) setFill(fpsFill, fps == null ? 0 : fps / 2.4);
  // Hide the "N/D" badge + the "requires PresentMon" hint once a real FPS reading
  // is available; show them again when no game/FPS source is detected.
  const fpsTag = sf(root, 'net-fps-tag');
  if (fpsTag) fpsTag.hidden = fps != null;
  const fpsBox = fpsVal ? fpsVal.closest('[data-system-card="fps"]') : null;
  const fpsSub = fpsBox ? fpsBox.querySelector('.stat-sub') : null;
  if (fpsSub) fpsSub.hidden = fps != null;

  const latVal = sf(root, 'net-latency-value');
  const latFill = sf(root, 'net-latency-fill');
  if (latVal) latVal.textContent = (lat == null ? '--' : lat);
  if (latFill) setFill(latFill, lat == null ? 0 : 100 - (lat * 5));

  const dn = formatBandwidth(data.downloadBps);
  const up = formatBandwidth(data.uploadBps);
  const dnVal = sf(root, 'net-down-value');
  const dnUnit = sf(root, 'net-down-unit');
  const upVal = sf(root, 'net-up-value');
  const upUnit = sf(root, 'net-up-unit');
  if (dnVal)  dnVal.textContent  = dn.value;
  if (dnUnit) dnUnit.textContent = dn.unit;
  if (upVal)  upVal.textContent  = up.value;
  if (upUnit) upUnit.textContent = up.unit;

  // --- Circle UI Update ---
  const set = (name, text) => { const el = sf(root, name); if (el) el.textContent = text; };
  set('net-circle-pri-down', '↓ ' + dn.value + ' ' + dn.unit);
  set('net-circle-pri-up', '↑ ' + up.value + ' ' + up.unit);
  set('net-fact-ping', ping == null ? '--' : ping + ' ms');
  const fpsFact = sf(root, 'net-fact-fps');
  if (fpsFact) { fpsFact.hidden = fps == null; set('net-fact-fps-value', fps == null ? '' : String(Math.round(fps))); }
  paintNetGraph(root);
  paintUsage(root);
}

function applyNetwork(data) {
  netHistory.push([Number(data.downloadBps) || 0, Number(data.uploadBps) || 0]);
  if (netHistory.length > NET_GRAPH_POINTS) netHistory.shift();
  if (window.DashboardGrid && window.DashboardGrid.forEachInstance) {
    window.DashboardGrid.forEachInstance('system', root => applyNetworkInto(root, data));
  }
}

async function fetchNetwork() {
  if (fetchingNetwork) return;
  // The 3s /network poll is the only frequent fetcher without a visibility gate.
  // Skip it while the tab is hidden, or while every System tile sits on a
  // non-current pager page (mounted but off-screen) — nobody can see the stats.
  if (document.hidden) return;
  const sys = Array.from(document.querySelectorAll('[data-dashboard-widget="system"]'));
  if (sys.length && !sys.some(onVisiblePage)) return;
  fetchingNetwork = true;
  refreshUsage();
  try {
    const res = await fetch(SERVER + '/network');
    if (!res.ok) throw new Error('Network unavailable');
    const data = await res.json();
    applyNetwork(data);
  } catch { }
  fetchingNetwork = false;
}
