// Dev-mode LINK SCOPE — signal strength, packet loss, drop-outs and battery of
// every Strike Node on one time axis, so a drop can be read against what the
// radio and the battery were doing at that moment.
//
// Data sources (nothing new on the wire):
//   • every WS frame        → RSSI per frame, folded into 1 s buckets (avg/min/max)
//   • /api/nodes (2 s poll) → packetsRx / seqGaps deltas (true ESP-NOW loss — the
//                             WS stream is downsampled, so its seq can't be used),
//                             ageMs (drop-outs), uptime (reboots), battMv/% / charging
//   • /api/status (1.5 s)   → hub-side counters: queue overflow, WS backpressure drops
//
// Collection is always on (it is a few adds per frame); drawing only happens
// while dev mode is on and the panel is on screen.

import { state, SLOT_NAMES } from './state.js';

const BUCKET_MS     = 1000;
const MAX_BUCKETS   = 1800;          // 30 min of RSSI buckets per node
const MAX_POLLS     = 3600;          // 2 h of link / power samples per node
const MAX_EVENTS    = 200;
const DROP_AGE_MS   = 3000;          // node silent this long = "หลุด"
const RSSI_LO = -95, RSSI_HI = -30;
const BATT_EMPTY_MV = 3300;

const WINDOWS = [
  { k: '1m',  ms: 60e3 },
  { k: '5m',  ms: 300e3 },
  { k: '15m', ms: 900e3 },
  { k: '30m', ms: 1800e3 },
  { k: '2h',  ms: 7200e3 },
];

const SLOT_COLORS = { 1: '#ff5a64', 2: '#4ac294', 3: '#e0b252', 4: '#6aa9ff' };
const EXTRA_COLORS = ['#b48cff', '#ff8fd0', '#7fe0e0', '#c8c86a'];

const QUALITY = [
  { min: -50,  label: 'EXCELLENT', color: '#4ac294' },
  { min: -62,  label: 'GOOD',      color: '#8fd16a' },
  { min: -72,  label: 'FAIR',      color: '#e0b252' },
  { min: -82,  label: 'WEAK',      color: '#f0804b' },
  { min: -999, label: 'VERY WEAK', color: '#d62631' },
];
export const rssiQuality = (r) => QUALITY.find(q => r >= q.min);

// ───────────────────────── store ─────────────────────────
const nodes = new Map();          // mac -> node record
const slotMac = new Map();        // slot -> mac (null when ambiguous)
const hub = [];                   // [{t, dt, rx, qDrop, wsDrop, quiet, heap, minHeap, ws}]
let hubPrev = null;
let extraIdx = 0;
const t0 = Date.now();

function nodeRec(mac, slot) {
  let r = nodes.get(mac);
  if (!r) {
    r = {
      mac, slot: slot ?? 0, color: null,
      rssi: [],        // {t, n, sum, mn, mx}
      link: [],        // {t, dt, rx, gaps, pps, loss, age, online, rssi}
      power: [],       // {t, mv, pct, chg}
      events: [],      // {t, kind, dur, rssi, mv, pct}
      prev: null, online: null, offSince: 0,
    };
    nodes.set(mac, r);
  }
  if (slot != null) r.slot = slot;
  r.color = SLOT_COLORS[r.slot] || r.color || EXTRA_COLORS[extraIdx++ % EXTRA_COLORS.length];
  return r;
}

const push = (arr, v, cap) => { arr.push(v); if (arr.length > cap) arr.splice(0, arr.length - cap); };

/** Every decoded IMU frame (WS or demo). Hot path — keep it allocation-light. */
export function scopeFrame(slot, rssi, mac) {
  if (!rssi) return;
  const key = mac || slotMac.get(slot);
  if (!key) return;                              // unknown or two nodes share slot 0
  const r = nodes.get(key);
  if (!r) return;
  const now = Date.now();
  const bt = now - (now % BUCKET_MS);
  const last = r.rssi[r.rssi.length - 1];
  if (last && last.t === bt) {
    last.n++; last.sum += rssi;
    if (rssi < last.mn) last.mn = rssi;
    if (rssi > last.mx) last.mx = rssi;
  } else {
    push(r.rssi, { t: bt, n: 1, sum: rssi, mn: rssi, mx: rssi }, MAX_BUCKETS);
  }
  r.lastWsAt = now;
}

/** /api/nodes reply. */
export function scopeNodes(list) {
  const now = Date.now();
  const bySlot = new Map();
  for (const n of list || []) {
    if (!n?.mac) continue;
    bySlot.set(n.slot, bySlot.has(n.slot) ? null : n.mac);
    const r = nodeRec(n.mac, n.slot);
    const online = (n.ageMs ?? 0) < DROP_AGE_MS;
    const rx = n.packetsRx || 0, gaps = n.seqGaps || 0;

    if (r.prev) {
      const dt = Math.max(1, now - r.prev.t);
      // counters reset on hub reboot / link-reset → treat a negative delta as 0
      const dRx   = rx   >= r.prev.rx   ? rx   - r.prev.rx   : rx;
      const dGaps = gaps >= r.prev.gaps ? gaps - r.prev.gaps : gaps;
      const tot = dRx + dGaps;
      push(r.link, {
        t: now, dt, rx: dRx, gaps: dGaps,
        pps: dRx * 1000 / dt,
        loss: tot ? (dGaps / tot) * 100 : (online ? 0 : null),
        age: n.ageMs ?? 0, online, rssi: n.rssi,
      }, MAX_POLLS);

      if (n.nodeUptimeMs && r.prev.up && n.nodeUptimeMs + 1000 < r.prev.up) {
        addEvent(r, { t: now, kind: 'reboot', rssi: n.rssi, mv: n.battMv, pct: n.batteryPct });
      }
    }
    if (r.online === true && !online) {
      r.offSince = now - (n.ageMs || 0);
      addEvent(r, { t: r.offSince, kind: 'drop', rssi: n.rssi, mv: n.battMv, pct: n.batteryPct });
    } else if (r.online === false && online) {
      addEvent(r, { t: now, kind: 'back', dur: r.offSince ? now - r.offSince : 0, rssi: n.rssi, mv: n.battMv, pct: n.batteryPct });
      const d = [...r.events].reverse().find(e => e.kind === 'drop');
      if (d && !d.dur) d.dur = now - d.t;
      r.offSince = 0;
    }
    r.online = online;

    if (!n.battUnwired && (n.battMv || n.batteryPct)) {
      push(r.power, { t: now, mv: n.battMv || 0, pct: n.batteryPct || 0, chg: !!n.charging }, MAX_POLLS);
    }
    r.prev = { t: now, rx, gaps, up: n.nodeUptimeMs || 0 };
    r.last = n;
  }
  slotMac.clear();
  for (const [s, m] of bySlot) if (m) slotMac.set(s, m);
  if (visible()) draw();
}

/** /api/status reply. */
export function scopeStatus(s) {
  if (!s) return;
  const now = Date.now();
  const cur = { rx: s.rx || 0, q: s.dropped || 0, ws: s.wsDropped || 0, quiet: s.quietDrops || 0 };
  if (hubPrev) {
    const dt = Math.max(1, now - hubPrev.t);
    const d = (a, b) => (a >= b ? a - b : a);
    push(hub, {
      t: now, dt,
      rx: d(cur.rx, hubPrev.rx) * 1000 / dt,
      qDrop: d(cur.q, hubPrev.q), wsDrop: d(cur.ws, hubPrev.ws), quiet: d(cur.quiet, hubPrev.quiet),
      heap: s.heap || 0, minHeap: s.minHeap || 0, ws: s.wsClients || 0,
    }, MAX_POLLS);
  }
  hubPrev = { t: now, ...cur };
}

function addEvent(r, e) {
  push(r.events, e, MAX_EVENTS);
}

// ───────────────────────── stats ─────────────────────────
function inWin(arr, from) {
  // arrays are time-ordered: binary search the first index ≥ from
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m].t < from) lo = m + 1; else hi = m; }
  return arr.slice(lo);
}

function nodeStats(r, from, to) {
  const rs = inWin(r.rssi, from);
  let n = 0, sum = 0, sq = 0, mn = 0, mx = -999;
  for (const b of rs) {
    n += b.n; sum += b.sum;
    const a = b.sum / b.n; sq += a * a * b.n;
    if (!mn || b.mn < mn) mn = b.mn;
    if (b.mx > mx) mx = b.mx;
  }
  const avg = n ? sum / n : null;
  const sd = n ? Math.sqrt(Math.max(0, sq / n - avg * avg)) : null;
  const lastB = r.rssi[r.rssi.length - 1];
  const now = lastB && to - lastB.t < 3000 ? lastB.sum / lastB.n : r.last?.rssi ?? null;

  const ls = inWin(r.link, from);
  let rx = 0, gaps = 0, dt = 0, onMs = 0;
  for (const l of ls) { rx += l.rx; gaps += l.gaps; dt += l.dt; if (l.online) onMs += l.dt; }
  const ev = inWin(r.events, from);
  const drops = ev.filter(e => e.kind === 'drop');
  const longest = drops.reduce((m, e) => Math.max(m, e.dur || (r.offSince === e.t ? to - e.t : 0)), 0);

  const ps = inWin(r.power, Math.max(from, to - 600e3)).filter(p => p.mv);
  const slope = regress(ps.map(p => [p.t / 60e3, p.mv]));          // mV / min
  const lastP = r.power[r.power.length - 1];
  const eta = slope != null && slope < -0.3 && lastP?.mv > BATT_EMPTY_MV
    ? (lastP.mv - BATT_EMPTY_MV) / -slope : null;                   // minutes

  return {
    now, avg, sd, mn: n ? mn : null, mx: n ? mx : null,
    loss: rx + gaps ? gaps / (rx + gaps) * 100 : null, lost: gaps,
    pps: dt ? rx * 1000 / dt : null,
    up: dt ? onMs / dt * 100 : null,
    drops: drops.length, reboots: ev.filter(e => e.kind === 'reboot').length, longest,
    mv: lastP?.mv || 0, pct: lastP?.pct ?? null, chg: !!lastP?.chg,
    slope: ps.length >= 5 && ps[ps.length - 1].t - ps[0].t > 60e3 ? slope : null, eta,
  };
}

function regress(pts) {
  if (pts.length < 3) return null;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  const x0 = pts[0][0];
  for (const [x1, y] of pts) { const x = x1 - x0; sx += x; sy += y; sxx += x * x; sxy += x * y; }
  const n = pts.length, den = n * sxx - sx * sx;
  return den ? (n * sxy - sx * sy) / den : null;
}

// ───────────────────────── UI ─────────────────────────
let el = {};
let enabled = false;
let winMs = 300e3;
let paused = false, pausedAt = 0;
let focus = 'all';             // 'all' | mac
let hoverFrac = null;
let timer = null;

export function initLinkScope() {
  const $ = id => document.getElementById(id);
  el = {
    block: $('scopeBlock'), win: $('scopeWin'), nodes: $('scopeNodes'), hub: $('scopeHub'),
    sum: $('scopeSum'), events: $('scopeEvents'),
    pause: $('scopePause'), full: $('scopeFull'), csv: $('scopeCsv'), clear: $('scopeClear'),
    back: $('scopeBack'), live: $('scopeLive'),
    cv: { rssi: $('scopeRssi'), loss: $('scopeLoss'), rate: $('scopeRate'), batt: $('scopeBatt') },
  };
  if (!el.block) return;

  el.win.innerHTML = WINDOWS.map(w =>
    `<button class="chip ghost${w.ms === winMs ? ' chip-on' : ''}" data-win="${w.ms}" type="button">${w.k}</button>`).join('');
  el.win.addEventListener('click', e => {
    const b = e.target.closest('[data-win]'); if (!b) return;
    winMs = +b.dataset.win;
    el.win.querySelectorAll('[data-win]').forEach(x => x.classList.toggle('chip-on', x === b));
    draw();
  });
  el.nodes.addEventListener('click', e => {
    const b = e.target.closest('[data-node]'); if (!b) return;
    focus = b.dataset.node; draw();
  });
  el.pause.addEventListener('click', () => {
    paused = !paused; pausedAt = Date.now();
    el.pause.textContent = paused ? '▶ ต่อ' : '⏸ หยุดภาพ';
    el.pause.classList.toggle('chip-on', paused);
    if (el.live) { el.live.textContent = paused ? '❚❚ PAUSED' : '● LIVE'; el.live.classList.toggle('paused', paused); }
    draw();
  });
  el.full.addEventListener('click', openScopePage);
  el.back?.addEventListener('click', closeScopePage);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && isOpen()) closeScopePage();
  });
  // /#dev is the page's address: bookmarkable, survives a refresh, and the
  // phone's back button closes it.
  window.addEventListener('hashchange', () => {
    if (location.hash === '#dev') { if (!isOpen()) setFull(true); }
    else if (isOpen()) setFull(false);
  });
  el.clear.addEventListener('click', () => {
    for (const r of nodes.values()) { r.rssi.length = 0; r.link.length = 0; r.power.length = 0; r.events.length = 0; }
    hub.length = 0; draw();
  });
  el.csv.addEventListener('click', exportCsv);

  for (const cv of Object.values(el.cv)) {
    cv.addEventListener('pointermove', e => {
      const rc = cv.getBoundingClientRect();
      const f = (e.clientX - rc.left - PAD.l) / (rc.width - PAD.l - PAD.r);
      hoverFrac = f >= 0 && f <= 1 ? f : null;
      draw();
    });
    cv.addEventListener('pointerleave', () => { hoverFrac = null; draw(); });
  }
  window.addEventListener('resize', () => visible() && draw());
}

const isOpen = () => !!el.block?.classList.contains('scope-full');
let homeMarker = null;          // where the block lives inside the SYSTEM tab
let pushedHash = false;

/** Open the full-size DEV page (topbar 🛠, the G key, or the SYSTEM-tab button). */
export function openScopePage() {
  if (!el.block || isOpen()) return;
  if (location.hash !== '#dev') { pushedHash = true; location.hash = 'dev'; }   // hashchange → setFull
  else setFull(true);
}

export function closeScopePage() {
  if (!isOpen()) return;
  if (location.hash === '#dev') {
    if (pushedHash) { pushedHash = false; history.back(); return; }             // hashchange → setFull
    history.replaceState(null, '', location.pathname + location.search);
  }
  setFull(false);
}

function setFull(on) {
  if (!el.block) return;
  // The SYSTEM tab pane is display:none while another tab is showing, which
  // would hide a fixed child too — so the page is lifted out to <body>.
  if (on && el.block.parentNode !== document.body) {
    homeMarker = document.createComment('scope-home');
    el.block.parentNode.insertBefore(homeMarker, el.block);
    document.body.appendChild(el.block);
  } else if (!on && homeMarker) {
    homeMarker.parentNode.insertBefore(el.block, homeMarker);
    homeMarker.remove(); homeMarker = null;
  }
  el.block.classList.toggle('scope-full', on);
  document.body.classList.toggle('scope-lock', on);
  Object.assign(PAD, on ? PAD_BIG : PAD_SMALL);
  if (on) el.block.scrollTop = 0;
  hoverFrac = null;
  draw();
}

/** Called by the dev-mode toggle. */
export function setLinkScopeEnabled(on) {
  enabled = !!on;
  if (timer) { clearInterval(timer); timer = null; }
  if (!enabled) { closeScopePage(); return; }
  timer = setInterval(() => { if (visible()) draw(); }, 500);
}

function visible() {
  return enabled && el.block && !document.hidden &&
    (el.block.classList.contains('scope-full') || el.block.offsetParent !== null);
}

// Naming follows the SENSORS-tab node cards: the full MAC identifies the board,
// the slot name says where it is worn.
const slotName = (r) => r.slot ? (SLOT_NAMES[r.slot] || `Slot ${r.slot}`) : 'Unassigned';
const label = (r) => r.slot ? slotName(r) : '…' + r.mac.slice(-5);
const fmt = (v, d = 0, unit = '') => v == null || Number.isNaN(v) ? '—' : v.toFixed(d) + unit;
const fmtDur = (ms) => !ms ? '—' : ms < 60e3 ? (ms / 1000).toFixed(1) + ' วิ' : (ms / 60e3).toFixed(1) + ' นาที';
const clock = (t) => new Date(t).toTimeString().slice(0, 8);

function draw() {
  if (!el.block) return;
  const to = paused ? pausedAt : Date.now();
  const from = to - winMs;
  const list = [...nodes.values()].sort((a, b) => (a.slot || 9) - (b.slot || 9) || a.mac.localeCompare(b.mac));
  if (focus !== 'all' && !nodes.has(focus)) focus = 'all';
  const shown = focus === 'all' ? list : list.filter(r => r.mac === focus);

  // node filter chips
  el.nodes.innerHTML = list.length
    ? [`<button class="chip ghost${focus === 'all' ? ' chip-on' : ''}" data-node="all" type="button">ทั้งหมด</button>`,
       ...list.map(r => `<button class="chip ghost${focus === r.mac ? ' chip-on' : ''}" data-node="${r.mac}" type="button">
         <span class="scope-dot" style="background:${r.color}"></span>${slotName(r)} <span class="dim">${r.mac.slice(-5)}</span>${r.online === false ? ' ⨯' : ''}</button>`)].join('')
    : '<span class="dim small">— ยังไม่เห็นโหนด —</span>';

  // hub strip
  const hw = inWin(hub, from);
  if (hw.length) {
    const lastH = hw[hw.length - 1];
    const q = hw.reduce((a, h) => a + h.qDrop, 0), w = hw.reduce((a, h) => a + h.wsDrop, 0);
    const minHeap = Math.min(...hw.map(h => h.heap));
    el.hub.innerHTML = `HUB · รับ <b>${fmt(lastH.rx)}</b> pkt/s · คิวเต็มทิ้ง <b class="${q ? 'bad' : ''}">${q}</b>` +
      ` · WS ทิ้ง <b class="${w ? 'warn' : ''}">${w}</b> · heap ต่ำสุด <b>${(minHeap / 1024).toFixed(0)} KB</b> · WS ${lastH.ws} เครื่อง`;
  } else el.hub.textContent = 'HUB · —';

  // per-node summary cards
  el.sum.innerHTML = shown.map(r => {
    const s = nodeStats(r, from, to);
    const q = s.now != null ? rssiQuality(s.now) : null;
    const lossCls = s.loss == null ? '' : s.loss >= 5 ? 'bad' : s.loss >= 1 ? 'warn' : 'ok';
    const battTxt = s.mv ? `${(s.mv / 1000).toFixed(2)} V · ${s.pct}%${s.chg ? ' ⚡' : ''}` : s.pct != null ? `${s.pct}%` : '—';
    return `<div class="scope-card" style="--c:${r.color}">
      <div class="scope-card-h"><span class="scope-dot" style="background:${r.color}"></span>
        <b class="mono">${r.mac}</b>
        <span class="scope-state ${r.online === false ? 'bad' : 'ok'}">${r.online === false ? 'หลุด' : 'ONLINE'}</span></div>
      <div class="scope-slot"><i>SLOT</i><span>${slotName(r)}</span>${r.last?.firmware != null ? `<i>FW</i><span class="mono">${r.last.firmware >> 8}.${r.last.firmware & 0xff}</span>` : ''}</div>
      ${r.last?.wakeUnwired ? '<div class="scope-fault">⚠ สายปลุก INT→GPIO3 ไม่ถึง — โหนดปิดโหมดหลับไว้</div>' : ''}
      ${r.last?.sensorFault ? '<div class="scope-fault">⚠ อ่านเซนเซอร์ไม่ได้</div>' : ''}
      <div class="scope-grid mono">
        <div><i>RSSI ตอนนี้</i><b style="color:${q?.color || 'inherit'}">${fmt(s.now, 0, ' dBm')}</b><small>${q?.label || ''}</small></div>
        <div><i>เฉลี่ย / ต่ำสุด</i><b>${fmt(s.avg, 0)} / ${fmt(s.mn, 0)}</b><small>แกว่ง ±${fmt(s.sd, 1)} dB</small></div>
        <div><i>แพ็กเก็ตหาย</i><b class="${lossCls}">${fmt(s.loss, 2, '%')}</b><small>${s.lost} แพ็กเก็ต</small></div>
        <div><i>หลุด</i><b class="${s.drops ? 'bad' : 'ok'}">${s.drops} ครั้ง</b><small>นานสุด ${fmtDur(s.longest)}</small></div>
        <div><i>อัตรารับ</i><b>${fmt(s.pps, 0)}</b><small>pkt/s · ออนไลน์ ${fmt(s.up, 0, '%')}</small></div>
        <div><i>แบต</i><b>${battTxt}</b><small>${s.slope != null ? `${s.slope >= 0 ? '+' : ''}${s.slope.toFixed(1)} mV/นาที` : 'กำลังเก็บข้อมูล…'}${s.eta ? ` · เหลือ ~${s.eta >= 90 ? (s.eta / 60).toFixed(1) + ' ชม.' : Math.round(s.eta) + ' นาที'}` : ''}${s.reboots ? ` · รีบูต ${s.reboots}` : ''}</small></div>
      </div></div>`;
  }).join('') || '<div class="dim small">— เปิด Strike Node แล้วรอสักครู่ —</div>';

  // charts
  const hoverT = hoverFrac == null ? null : from + hoverFrac * winMs;
  const X = { from, to, hoverT };
  drawRssi(el.cv.rssi, shown, X);
  drawLoss(el.cv.loss, shown, X);
  drawRate(el.cv.rate, shown, X);
  drawBatt(el.cv.batt, shown, X);

  // event log
  const evs = shown.flatMap(r => inWin(r.events, from).map(e => ({ ...e, r }))).sort((a, b) => b.t - a.t).slice(0, 12);
  el.events.innerHTML = evs.length ? evs.map(e => `<div class="scope-ev mono">
      <span class="dim">${clock(e.t)}</span><span class="scope-dot" style="background:${e.r.color}"></span><b>${label(e.r)}</b>
      <span class="${e.kind === 'drop' ? 'bad' : e.kind === 'reboot' ? 'warn' : 'ok'}">${e.kind === 'drop' ? '✖ หลุด' : e.kind === 'reboot' ? '↻ รีบูต' : '✔ กลับมา'}</span>
      <span>${e.dur ? fmtDur(e.dur) : ''}</span>
      <span class="dim">rssi ${e.rssi ?? '—'} · แบต ${e.mv ? (e.mv / 1000).toFixed(2) + 'V' : (e.pct ?? '—') + '%'}</span></div>`).join('')
    : '<div class="dim small">— ไม่มีการหลุด/รีบูตในช่วงนี้ —</div>';
}

// ───────────────────────── canvas ─────────────────────────
const PAD_SMALL = { l: 36, r: 8, t: 8, b: 16, font: 10, lh: 13 };
const PAD_BIG   = { l: 46, r: 12, t: 10, b: 20, font: 12, lh: 16 };
const PAD = { ...PAD_SMALL };

function cssVar(name, fb) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fb;
}

function frame(cv, X, yMin, yMax, yTicks, yFmt) {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w || !h) return null;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const pw = w - PAD.l - PAD.r, ph = h - PAD.t - PAD.b;
  const x = t => PAD.l + (t - X.from) / (X.to - X.from) * pw;
  const y = v => PAD.t + (1 - (v - yMin) / (yMax - yMin)) * ph;
  const ink = cssVar('--paper-3', '#6f6c64'), rule = cssVar('--rule', '#26262e');
  ctx.font = PAD.font + 'px ' + cssVar('--f-mono', 'monospace');
  ctx.lineWidth = 1;

  // y grid
  ctx.fillStyle = ink; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (const v of yTicks) {
    const yy = Math.round(y(v)) + 0.5;
    ctx.strokeStyle = rule; ctx.beginPath(); ctx.moveTo(PAD.l, yy); ctx.lineTo(w - PAD.r, yy); ctx.stroke();
    ctx.fillText(yFmt(v), PAD.l - 4, yy);
  }
  // x ticks (relative to the right edge)
  const span = X.to - X.from;
  const step = [10e3, 15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3].find(s => span / s <= 6) || 1800e3;
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let k = 0; k * step <= span; k++) {
    const t = X.to - k * step, xx = Math.round(x(t)) + 0.5;
    ctx.strokeStyle = rule; ctx.beginPath(); ctx.moveTo(xx, PAD.t); ctx.lineTo(xx, PAD.t + ph); ctx.stroke();
    const s = k * step / 1000;
    ctx.fillText(k === 0 ? (paused ? 'หยุด' : 'ตอนนี้') : s < 60 ? `-${s}s` : `-${s / 60}m`, Math.min(w - 16, Math.max(PAD.l + 10, xx)), PAD.t + ph + 3);
  }
  return { ctx, w, h, pw, ph, x, y, ink };
}

/** Polyline that breaks across gaps longer than maxGap ms. */
function line(ctx, pts, x, y, color, maxGap, width = 1.6, dashFn = null) {
  ctx.strokeStyle = color; ctx.lineWidth = width;
  let prevT = null, dashed = null;
  ctx.beginPath();
  for (const [t, v] of pts) {
    if (v == null) { prevT = null; continue; }
    const d = dashFn ? dashFn(t) : false;
    if (d !== dashed && prevT != null) { ctx.lineTo(x(t), y(v)); ctx.stroke(); ctx.beginPath(); ctx.moveTo(x(t), y(v)); }
    if (d !== dashed) { ctx.setLineDash(d ? [4, 3] : []); dashed = d; }
    if (prevT == null || t - prevT > maxGap) ctx.moveTo(x(t), y(v)); else ctx.lineTo(x(t), y(v));
    prevT = t;
  }
  ctx.stroke(); ctx.setLineDash([]);
}

function nearest(arr, t) {
  if (!arr.length) return null;
  let lo = 0, hi = arr.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m].t < t) lo = m + 1; else hi = m; }
  const a = arr[Math.max(0, lo - 1)], b = arr[lo];
  return Math.abs(a.t - t) < Math.abs(b.t - t) ? a : b;
}

function hoverBox(F, X, rows) {
  if (X.hoverT == null) return;
  const { ctx, x, ph } = F;
  const xx = Math.round(x(X.hoverT)) + 0.5;
  ctx.strokeStyle = cssVar('--paper-2', '#b7b3a8'); ctx.lineWidth = 1; ctx.setLineDash([2, 2]);
  ctx.beginPath(); ctx.moveTo(xx, PAD.t); ctx.lineTo(xx, PAD.t + ph); ctx.stroke(); ctx.setLineDash([]);
  const lines = [clock(X.hoverT), ...rows.filter(Boolean)];
  const bw = Math.max(...lines.map(l => ctx.measureText(typeof l === 'string' ? l : l.text).width)) + 14;
  const bx = xx + bw + 8 > F.w - PAD.r ? xx - bw - 6 : xx + 6;
  ctx.fillStyle = cssVar('--ink-0', '#07070a') + 'e6';
  ctx.fillRect(bx, PAD.t + 2, bw, lines.length * PAD.lh + 6);
  ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  lines.forEach((l, i) => {
    ctx.fillStyle = typeof l === 'string' ? cssVar('--paper-2', '#b7b3a8') : l.color;
    ctx.fillText(typeof l === 'string' ? l : l.text, bx + 7, PAD.t + 5 + i * PAD.lh);
  });
}

function eventMarks(F, X, list) {
  const { ctx, x, ph } = F;
  for (const r of list) for (const e of inWin(r.events, X.from)) {
    const xx = Math.round(x(e.t)) + 0.5;
    ctx.strokeStyle = e.kind === 'drop' ? '#d62631' : e.kind === 'reboot' ? '#f0a04b' : '#4ac29488';
    ctx.lineWidth = e.kind === 'back' ? 1 : 1.5;
    ctx.setLineDash(e.kind === 'reboot' ? [3, 2] : []);
    ctx.beginPath(); ctx.moveTo(xx, PAD.t); ctx.lineTo(xx, PAD.t + ph); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = r.color; ctx.fillRect(xx - 2, PAD.t, 4, 4);
    if (e.kind === 'drop' && e.dur) {          // shade the outage
      ctx.fillStyle = 'rgba(214,38,49,.12)';
      ctx.fillRect(xx, PAD.t, Math.max(1, x(e.t + e.dur) - xx), ph);
    }
  }
}

function drawRssi(cv, list, X) {
  const F = frame(cv, X, RSSI_LO, RSSI_HI, [-90, -80, -70, -60, -50, -40], v => v);
  if (!F) return;
  const { ctx, x, y, pw } = F;
  // quality bands
  let top = RSSI_HI;
  for (const q of QUALITY) {
    const lo = Math.max(RSSI_LO, q.min);
    ctx.fillStyle = q.color + '12';
    ctx.fillRect(PAD.l, y(top), pw, y(lo) - y(top));
    top = lo;
  }
  eventMarks(F, X, list);
  const rows = [];
  for (const r of list) {
    const bs = inWin(r.rssi, X.from - BUCKET_MS);
    if (bs.length) {
      // min–max band
      ctx.fillStyle = r.color + '30';
      for (const b of bs) ctx.fillRect(x(b.t), y(b.mx), Math.max(1, x(b.t + BUCKET_MS) - x(b.t)), Math.max(1, y(b.mn) - y(b.mx)));
      line(ctx, bs.map(b => [b.t + BUCKET_MS / 2, b.sum / b.n]), x, y, r.color, 2.5 * BUCKET_MS);
    } else {
      // no IMU stream (node idle / asleep) → fall back to the 2 s poll value
      line(ctx, inWin(r.link, X.from).map(l => [l.t, l.online ? l.rssi : null]), x, y, r.color, 5000, 1.2);
    }
    if (X.hoverT != null) {
      const b = nearest(bs, X.hoverT - BUCKET_MS / 2);
      if (b && Math.abs(b.t - X.hoverT) < 3000) rows.push({ color: r.color, text: `${label(r)} ${(b.sum / b.n).toFixed(0)} dBm (${b.mn}…${b.mx}) ${b.n}pk` });
    }
  }
  hoverBox(F, X, rows);
}

function drawLoss(cv, list, X) {
  // The poll right after an outage carries the whole outage's seq jump (≈100 %).
  // Scaling to that would flatten the everyday 0–3 % that matters for antenna
  // work, so the axis tops out at 20 % and taller bars are clipped + labelled.
  let max = 2;
  for (const r of list) for (const l of inWin(r.link, X.from)) if (l.loss > max) max = l.loss;
  max = max <= 2 ? 2 : max <= 5 ? 5 : max <= 10 ? 10 : 20;
  const F = frame(cv, X, 0, max, [0, max / 2, max], v => v + '%');
  if (!F) return;
  const { ctx, x, y } = F;
  eventMarks(F, X, list);
  const rows = [];
  list.forEach((r, i) => {
    const ls = inWin(r.link, X.from);
    let lastLbl = -1e9;
    for (const l of ls) {
      if (!l.loss) continue;
      const x1 = x(l.t - l.dt), x2 = x(l.t);
      const bw = Math.max(1.5, (x2 - x1) / list.length - 0.5);
      const bx = x1 + i * bw;
      const v = Math.min(l.loss, max);
      ctx.fillStyle = r.color;
      ctx.fillRect(bx, y(v), bw, y(0) - y(v));
      if (l.loss > max && bx - lastLbl > 44) {       // label clipped bars, no pile-ups
        lastLbl = bx;
        ctx.fillStyle = F.ink; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        ctx.fillText(`▲${l.loss.toFixed(0)}%`, bx + bw + 2, PAD.t + 2 + i * (PAD.lh - 2));
      }
    }
    // offline stretches drawn as a red baseline under the bars
    ctx.fillStyle = '#d62631';
    for (const l of ls) if (!l.online) ctx.fillRect(x(l.t - l.dt), y(0) - 3, x(l.t) - x(l.t - l.dt), 3);
    if (X.hoverT != null) {
      const l = nearest(ls, X.hoverT);
      if (l && Math.abs(l.t - X.hoverT) < l.dt + 500)
        rows.push({ color: r.color, text: `${label(r)} ${l.online ? `หาย ${l.loss?.toFixed(1) ?? 0}% (${l.gaps}/${l.rx + l.gaps})` : `หลุด · เงียบ ${(l.age / 1000).toFixed(1)}s`}` });
    }
  });
  hoverBox(F, X, rows);
}

function drawRate(cv, list, X) {
  let max = 50;
  for (const r of list) for (const l of inWin(r.link, X.from)) if (l.pps > max) max = l.pps;
  max = Math.ceil(max / 50) * 50;
  const F = frame(cv, X, 0, max, [0, max / 2, max], v => v.toFixed(0));
  if (!F) return;
  const { ctx, x, y } = F;
  eventMarks(F, X, list);
  const rows = [];
  for (const r of list) {
    const ls = inWin(r.link, X.from);
    line(ctx, ls.map(l => [l.t, l.pps]), x, y, r.color, 6000);
    if (X.hoverT != null) {
      const l = nearest(ls, X.hoverT);
      if (l && Math.abs(l.t - X.hoverT) < l.dt + 500) rows.push({ color: r.color, text: `${label(r)} ${l.pps.toFixed(0)} pkt/s` });
    }
  }
  hoverBox(F, X, rows);
}

function drawBatt(cv, list, X) {
  const pts = list.flatMap(r => inWin(r.power, X.from));
  const useMv = pts.some(p => p.mv);
  let lo, hi, ticks, f;
  if (useMv) {
    const mvs = pts.filter(p => p.mv).map(p => p.mv);
    lo = Math.min(...mvs); hi = Math.max(...mvs);
    const pad = Math.max(40, (hi - lo) * 0.15);
    lo = Math.max(3000, Math.floor((lo - pad) / 50) * 50); hi = Math.min(4350, Math.ceil((hi + pad) / 50) * 50);
    if (hi - lo < 100) hi = lo + 100;
    ticks = [lo, (lo + hi) / 2, hi]; f = v => (v / 1000).toFixed(2);
  } else { lo = 0; hi = 100; ticks = [0, 50, 100]; f = v => v + '%'; }
  const F = frame(cv, X, lo, hi, ticks, f);
  if (!F) return;
  const { ctx, x, y, pw } = F;
  if (useMv && lo < BATT_EMPTY_MV + 100) {      // empty zone
    ctx.fillStyle = 'rgba(214,38,49,.10)';
    ctx.fillRect(PAD.l, y(Math.min(hi, BATT_EMPTY_MV)), pw, y(lo) - y(Math.min(hi, BATT_EMPTY_MV)));
  }
  eventMarks(F, X, list);
  const rows = [];
  for (const r of list) {
    const ps = inWin(r.power, X.from);
    const chgAt = t => nearest(ps, t)?.chg;
    line(ctx, ps.map(p => [p.t, useMv ? (p.mv || null) : p.pct]), x, y, r.color, 30e3, 1.8, chgAt);
    if (X.hoverT != null) {
      const p = nearest(ps, X.hoverT);
      if (p && Math.abs(p.t - X.hoverT) < 5000)
        rows.push({ color: r.color, text: `${label(r)} ${p.mv ? (p.mv / 1000).toFixed(3) + ' V · ' : ''}${p.pct}%${p.chg ? ' ⚡ชาร์จ' : ''}` });
    }
  }
  if (!pts.length) {
    ctx.fillStyle = F.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('ยังไม่มีค่าแบต (โหนดส่งทุก ~1 วิ · บางบอร์ดไม่ได้ต่อวงจรวัด)', PAD.l + pw / 2, PAD.t + F.ph / 2);
  }
  hoverBox(F, X, rows);
}

// ───────────────────────── export ─────────────────────────
function exportCsv() {
  const out = ['time_iso,t_rel_s,mac,slot,kind,rssi_avg,rssi_min,rssi_max,rssi_n,rx_pkts,lost_pkts,loss_pct,rx_pps,age_ms,online,batt_mv,batt_pct,charging,event,event_dur_ms'];
  const iso = t => new Date(t).toISOString();
  const rel = t => ((t - t0) / 1000).toFixed(1);
  const rows = [];
  for (const r of nodes.values()) {
    const base = t => [iso(t), rel(t), r.mac, r.slot];
    for (const b of r.rssi) rows.push([b.t, [...base(b.t), 'rssi', (b.sum / b.n).toFixed(1), b.mn, b.mx, b.n, '', '', '', '', '', '', '', '', '', '', '']]);
    for (const l of r.link) rows.push([l.t, [...base(l.t), 'link', l.rssi ?? '', '', '', '', l.rx, l.gaps, l.loss?.toFixed(2) ?? '', l.pps.toFixed(1), l.age, l.online ? 1 : 0, '', '', '', '', '']]);
    for (const p of r.power) rows.push([p.t, [...base(p.t), 'power', '', '', '', '', '', '', '', '', '', '', p.mv, p.pct, p.chg ? 1 : 0, '', '']]);
    for (const e of r.events) rows.push([e.t, [...base(e.t), 'event', e.rssi ?? '', '', '', '', '', '', '', '', '', '', e.mv ?? '', e.pct ?? '', '', e.kind, e.dur ?? '']]);
  }
  for (const h of hub) rows.push([h.t, [iso(h.t), rel(h.t), 'HUB', '', 'hub', '', '', '', '', h.rx.toFixed(1), h.qDrop, '', '', '', '', '', '', '', `wsDrop=${h.wsDrop};quiet=${h.quiet};heap=${h.heap}`, '']]);
  rows.sort((a, b) => a[0] - b[0]);
  for (const [, cols] of rows) out.push(cols.join(','));
  const blob = new Blob([out.join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `strikesense-link-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// debug handle
if (typeof window !== 'undefined') window.__scope = { nodes, hub };
