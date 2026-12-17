'use strict';
if (location.protocol === 'http:' && !/^(localhost|127\.)/.test(location.hostname)) {
  location.replace('https://' + location.host + location.pathname);
}
const csrf = document.body.dataset.csrf;
const content = document.getElementById('content');
const select = document.getElementById('device');
const homeButton = document.getElementById('home');
const bridgeButton = document.getElementById('bridge');
let bridgeIds = [];
const houseSelect = document.getElementById('house');
const COLORS = ['var(--s1)', 'var(--s2)'];
const TOTAL = 'total';
const OFFLINE_AFTER = 180;
const TITLES = { day: 'Prelievo ora per ora', month: 'Prelievo giornaliero', year: 'Prelievo mensile' };
const COST_TITLES = { day: 'Spesa ora per ora', month: 'Spesa giornaliera', year: 'Spesa mensile' };
let infoId = null; // device whose sheet is open in the dashboard
let infoMode = 'control'; // 'control': big control and measures (tap on the card); 'info': settings and info (gear)
let roomPick = null; // room chosen in the side menu: null = all, '' = without room
let sliding = false; // a shutter bar is being dragged: no refresh until it is released
let cloudSearch = ''; // ricerca nel pannello Shelly Cloud, tenuta tra un aggiornamento e l'altro
const cloudFold = (() => { try { return JSON.parse(localStorage.getItem('cloud-gruppi') || '{}') || {}; } catch (e) { return {}; } })();
let tab = 'live', timer = null, renderToken = 0, chartUnit = 'kwh', editingPrice = null, houses = [], admin = false, arranging = false;
const deviceView = { type: '', order: 'az' };
const TYPE_NAMES = { shellyem: 'Shelly EM', shellyem3: 'Shelly 3EM', shelly1: 'Shelly 1', shelly1pm: 'Shelly 1PM', shelly2: 'Shelly 2', shelly25: 'Shelly 2.5', shellyswitch25: 'Shelly 2.5',
  shellyplus1: 'Shelly Plus 1', shellyplus1pm: 'Shelly Plus 1PM', shellyplus2pm: 'Shelly Plus 2PM', shellyplug: 'Shelly Plug', shellypro3em: 'Shelly Pro 3EM', casabridge: 'Bridge Matter', cloud: 'Shelly Cloud',
  sonoffpow: 'Sonoff POW', sonoffpowr2: 'Sonoff POW R2', shp6: 'BlitzWolf SHP6', sap402: 'Houzetek SAP402', sp111: 'Gosund SP111' };
const today = isoDate(new Date());
const view = { day: today, month: today.slice(0, 7), year: today.slice(0, 4) };

function isoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') node.className = v;
    else if (k === 'on') for (const [e, f] of Object.entries(v)) node.addEventListener(e, f);
    else node.setAttribute(k, v);
  }
  node.append(...children.filter(c => c !== null && c !== undefined));
  return node;
}
function svgEl(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, v);
  return node;
}
const fmt = (n, d = 1) => Number(n).toLocaleString('it-IT', { minimumFractionDigits: d, maximumFractionDigits: d });
const kwh = wh => fmt(wh / 1000, 2);
const euro = v => fmt(v, 2);
const sum = list => list.reduce((a, b) => a + b, 0);
async function api(action, params) {
  const r = await fetch(`api.php?${new URLSearchParams({ a: action, casa: houseSelect.value, ...params })}`, { credentials: 'same-origin' });
  const data = await r.json();
  if (r.status === 401) location.reload();
  if (!r.ok) throw Error(data.error || 'Errore');
  if (action === 'live' && Array.isArray(data.channels)) data.channels.forEach(optimistic);
  return data;
}
// A relay command still waiting is shown as done at once: the device applies it at its next send (within a
// minute), or the bridge of the house within seconds when it has the same device. The icon can be tapped again.
// After the command reached the device the state it reports may still be the old one for a few seconds: the
// requested state is kept until the device reports it, or for 100 s (the site drops a command after 90 s).
const relayHold = {};
function optimistic(c) {
  optimisticCovers(c);
  if (!Array.isArray(c.outs)) return;
  const m = /^(\d):([01])$/.exec(c.pending || '');
  if (m) c.pending = null;
  c.outs.forEach((real, i) => {
    const key = `${c.id}:${i}`, h = relayHold[key];
    let on = m && +m[1] === i ? m[2] === '1' : null;
    if (on === null && h) {
      if (Date.now() > h.until || !!real === h.on) { delete relayHold[key]; return; }
      on = h.on;
    }
    if (on === null) return;
    c.outs = c.outs.slice(); c.outs[i] = on;
    if (i === 0 && c.relay != null) c.relay = on;
  });
}
// Shutters the same way: the position asked is shown at once (stop: it stands still) until the device reports
// that target, or reports standing still after a stop, or for 100 s.
function optimisticCovers(c) {
  if (!Array.isArray(c.covers)) return;
  const m = /^w(\d):(\d{1,3})$/.exec(c.pending || '');
  if (m) c.pending = null;
  c.covers.forEach((real, i) => {
    const key = `${c.id}:w${i}`, h = relayHold[key];
    let pos = m && +m[1] === i ? (+m[2] === 101 ? -1 : +m[2]) : null;
    if (pos === null && h) {
      const done = h.pos < 0 ? !coverMoving(real) : real[1] === h.pos || real[0] === h.pos;
      if (Date.now() > h.until || done) { delete relayHold[key]; return; }
      pos = h.pos;
    }
    if (pos === null) return;
    c.covers = c.covers.slice();
    c.covers[i] = pos < 0 ? [real[0], real[0]] : [pos, pos];
  });
}
async function post(action, body) {
  const r = await fetch(`api.php?a=${action}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF': csrf }, body: JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw Error(data.error || 'Errore');
  // After a command the device sends every 5 s for 2 minutes: refresh as often as for the bridge meanwhile.
  if (action === 'device_cmd') fastUntil = Date.now() + 120000;
  if (action === 'device_cmd' && body.out != null) relayHold[`${body.id}:${body.out}`] = { on: !!body.on, until: Date.now() + 100000 };
  if (action === 'device_cmd' && body.cover != null) relayHold[`${body.id}:w${body.cover}`] = { pos: body.stop ? -1 : body.pos, until: Date.now() + 100000 };
  return data;
}
let fastUntil = 0, cloudLive = false;
// Round axis limits with four-ish ticks on multiples of a 1, 2, 2.5 or 5 step.
function axisTicks(max) {
  const high = max || 1, raw = high / 4, p = 10 ** Math.floor(Math.log10(raw)), n = raw / p;
  const step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
  const ticks = [];
  for (let v = 0; v < high + step; v += step) ticks.push(v);
  return ticks;
}
function legend(items) {
  if (items.length < 2) return null;
  return el('div', { class: 'legend' }, ...items.map(s => { const i = el('i'); i.style.background = s.color; return el('span', null, i, s.name); }));
}
function addTip(box) {
  const tip = el('div', { class: 'tip', hidden: '' });
  box.append(tip);
  return (lines, x, y) => {
    if (lines === null) { tip.hidden = true; return; }
    tip.hidden = false; tip.replaceChildren(...lines);
    const max = box.clientWidth - tip.offsetWidth - 4;
    tip.style.left = `${Math.max(4, Math.min(x + 12, max))}px`; tip.style.top = `${Math.max(0, y - 10)}px`;
  };
}
// Stacked bars of energy drawn from the baseline, one stack per period.
function barChart(labels, series, unit = 'kWh') {
  const W = 920, H = 280, L = 54, R = 12, T = 12, B = 26, GAP = 2;
  const totals = labels.map((_, i) => series.reduce((a, s) => a + s.values[i], 0));
  const ticks = axisTicks(Math.max(...totals)), top = ticks[ticks.length - 1];
  const band = (W - L - R) / labels.length, bar = Math.min(band * .62, 34);
  const y = v => T + (top - v) / top * (H - T - B);
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': unit === '€' ? 'Spesa stimata' : 'Energia prelevata' });
  for (const v of ticks) {
    svg.append(svgEl('line', { class: 'grid', x1: L, x2: W - R, y1: y(v), y2: y(v) }));
    const text = svgEl('text', { class: 'axis', x: L - 8, y: y(v) + 4, 'text-anchor': 'end' });
    text.textContent = `${fmt(v, top < 4 ? (unit === '€' ? 2 : 1) : 0)} ${unit}`; svg.append(text);
  }
  const box = el('div', { class: 'chart' }, svg), show = addTip(box);
  const step = Math.ceil(labels.length / 12);
  labels.forEach((label, i) => {
    const cx = L + band * (i + .5);
    if (i % step === 0) {
      const text = svgEl('text', { class: 'axis', x: cx, y: H - 6, 'text-anchor': 'middle' });
      text.textContent = label; svg.append(text);
    }
    let base = 0;
    series.forEach((s, n) => {
      const v = s.values[i];
      if (v <= 0) return;
      const yTop = y(base + v), height = Math.max(1, y(base) - yTop - (base > 0 ? GAP : 0));
      const roundedTop = series.slice(n + 1).every(o => o.values[i] <= 0);
      const r = Math.min(4, height, bar / 2);
      const d = roundedTop
        ? `M${cx - bar / 2} ${yTop + height}V${yTop + r}Q${cx - bar / 2} ${yTop} ${cx - bar / 2 + r} ${yTop}H${cx + bar / 2 - r}Q${cx + bar / 2} ${yTop} ${cx + bar / 2} ${yTop + r}V${yTop + height}Z`
        : `M${cx - bar / 2} ${yTop + height}V${yTop}H${cx + bar / 2}V${yTop + height}Z`;
      svg.append(svgEl('path', { d, fill: s.color }));
      base += v;
    });
    const hit = svgEl('rect', { x: L + band * i, y: T, width: band, height: H - T - B, fill: 'transparent' });
    hit.addEventListener('pointermove', e => {
      const rect = svg.getBoundingClientRect();
      show([el('strong', null, label), ...series.map(s => el('div', null, `${s.name}: ${fmt(s.values[i], 2)} ${unit}`))], e.clientX - rect.left, e.clientY - rect.top);
    });
    hit.addEventListener('pointerleave', () => show(null));
    svg.append(hit);
  });
  return box;
}
// The type is the device ID without its final serial part: shellyem-777716 → shellyem.
const devicePrefix = id => id.includes('-') ? id.slice(0, id.lastIndexOf('-')) : id;
function deviceType(id) {
  const prefix = devicePrefix(id);
  return TYPE_NAMES[prefix] || prefix;
}
// Line icons on a 24 grid, drawn with the current text colour.
// Icone come in Casa di Apple: lampadina e presa piene, tapparella a lamelle con il bordo tratteggiato.
const BULB_SOLID = 'M12 2a7 7 0 0 0-4.2 12.6c.7.6 1.2 1.4 1.2 2.4h6c0-1 .5-1.8 1.2-2.4A7 7 0 0 0 12 2zM9 18.5h6v1.3H9zM10 21h4v1h-4z';
const PLUG_SOLID = 'M7 3h10a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4zM9 9.5a1.2 1.2 0 0 0-1.2 1.2v1.6a1.2 1.2 0 0 0 2.4 0v-1.6A1.2 1.2 0 0 0 9 9.5zm6 0a1.2 1.2 0 0 0-1.2 1.2v1.6a1.2 1.2 0 0 0 2.4 0v-1.6A1.2 1.2 0 0 0 15 9.5zM12 15a1 1 0 0 0-1 1v.5h2V16a1 1 0 0 0-1-1z';
const SHUTTER_SLATS = 'M8 5h12M8 9h12M8 13h12M8 17h12M4 5v.01M4 9v.01M4 13v.01M4 17v.01M4 21v.01';
const SOLID_PATHS = [BULB_SOLID, PLUG_SOLID];
const ICONS = {
  rename: 'M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4',
  move: 'M3 11l9-7 9 7M5 9.5V20h6M14 16h7M18 13l3 3-3 3',
  pause: 'M9 5v14M15 5v14',
  play: 'M7 5l12 7-12 7z',
  key: 'M9 15a4 4 0 1 1 0-8 4 4 0 0 1 0 8zM12 12l8 8M17 17l2-2',
  open: 'M3 11l9-7 9 7M5 9.5V20h14V9.5M10 20v-6h4v6',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  up: 'M12 19V5M5 12l7-7 7 7',
  down: 'M12 5v14M5 12l7 7 7-7',
  arrange: 'M4 4h6v6H4zM14 14h6v6h-6zM14 7h6M17 4v6M4 17h6',
  done: 'M5 12l5 5L20 7',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  meter: 'M4 16a8 8 0 1 1 16 0M12 16l4-5M3 20h18',
  bulb: BULB_SOLID,
  shutter: SHUTTER_SLATS,
  hub: 'M12 4v4M12 16v4M4 12h4M16 12h4M9 9h6v6H9z',
  thermo: 'M10 14V5a2 2 0 0 1 4 0v9a4 4 0 1 1-4 0zM12 9v7',
  plug: PLUG_SOLID,
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v6M12 7.5v.01',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM4 12h2M18 12h2M12 4v2M12 18v2M6.3 6.3l1.4 1.4M16.3 16.3l1.4 1.4M6.3 17.7l1.4-1.4M16.3 7.7l1.4-1.4',
  cal: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  euro: 'M17 6.5A6.5 6.5 0 1 0 17 17.5M4 10h9M4 14h9',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  bolt: 'M13 2 4 14h7l-1 8 9-12h-7z',
  warn: 'M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
  power: 'M12 3v8M7.5 6.2a7 7 0 1 0 9 0',
  cloud: 'M7 18h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.2 9.2 4.4 4.4 0 0 0 7 18z',
};
// Sfondo scelto (stile Casa): resta nel browser.
(() => {
  const pick = document.getElementById('bg-pick');
  let v = 'tramonto';
  try { v = localStorage.getItem('casa-bg') || v; } catch (e) { /* Private mode: the default background. */ }
  document.documentElement.dataset.bg = v;
  if (pick) {
    pick.value = v;
    pick.addEventListener('change', () => { document.documentElement.dataset.bg = pick.value; try { localStorage.setItem('casa-bg', pick.value); } catch (e) { /* Not remembered. */ } });
  }
})();
function icon(name) {
  const solid = SOLID_PATHS.includes(ICONS[name]);
  const svg = svgEl('svg', { viewBox: '0 0 24 24', class: solid ? 'ico solid' : 'ico', 'aria-hidden': 'true' });
  svg.append(svgEl('path', solid ? { d: ICONS[name], 'fill-rule': 'evenodd' } : { d: ICONS[name] }));
  return svg;
}
function iconButton(name, caption, on) {
  return el('button', { class: 'ghost icon', title: caption, on }, icon(name), el('span', null, caption));
}
function deviceIcon(id, model) {
  const prefix = devicePrefix(id);
  if (prefix === 'casabridge') return 'hub';
  // Shelly Cloud: the id says nothing, the cloud model does (Cloud SHEM, Cloud SNPL-…).
  if (prefix === 'cloud') return /EM/.test(model || '') ? 'meter' : /PL/.test(model || '') ? 'plug' : 'bulb';
  if (/em/.test(prefix)) return 'meter';
  if (/plug|^(shp6|sap402|sp111)$/.test(prefix)) return 'plug';
  if (/25|2pm|shelly2$/.test(prefix)) return 'shutter';
  return 'bulb';
}
function table(head, rows, cls) {
  return el('div', { class: 'scroll' }, el('table', cls ? { class: cls } : null,
    el('thead', null, el('tr', null, ...head.map(h => el('th', { scope: 'col' }, h)))),
    el('tbody', null, ...rows.map(r => el('tr', null, ...r.map(c => el('td', null, c)))))));
}
function tile(label, value, unit, extra, cls) {
  const strong = el('strong', null, value);
  if (unit) strong.append(el('small', null, ` ${unit}`));
  return el('div', { class: cls ? `tile ${cls}` : 'tile' }, el('span', null, label), strong, extra ? el('span', null, extra) : null);
}
// In-page dialogs: embedded browsers can block confirm() and prompt().
function swapIn(node, ...parts) {
  const row = el('div', { class: 'actions' }, ...parts);
  node.replaceWith(row);
  return row;
}
// A label is either plain text or [icon, caption].
function labelButton(label, on) {
  return Array.isArray(label) ? iconButton(label[0], label[1], on) : el('button', { class: 'ghost', on }, label);
}
function confirmButton(label, question, run) {
  const button = labelButton(label, { click: () => {
    const row = swapIn(button, el('span', { class: 'muted' }, question),
      el('button', { on: { click: run } }, 'Conferma'),
      el('button', { class: 'ghost', on: { click: () => row.replaceWith(button) } }, 'Annulla'));
  } });
  return button;
}
function editButton(label, attrs, value, run) {
  const button = labelButton(label, { click: () => {
    const input = el('input', attrs);
    input.value = value;
    const row = swapIn(button, input,
      el('button', { on: { click: () => run(input.value) } }, 'Salva'),
      el('button', { class: 'ghost', on: { click: () => row.replaceWith(button) } }, 'Annulla'));
    input.focus();
  } });
  return button;
}
function shift(value, kind, delta) {
  if (kind === 'day') { const d = new Date(value + 'T12:00:00'); d.setDate(d.getDate() + delta); return isoDate(d); }
  if (kind === 'month') { const [y, m] = value.split('-').map(Number), d = new Date(y, m - 1 + delta, 1); return isoDate(d).slice(0, 7); }
  return String(Number(value) + delta);
}
function periodBar(kind, dev) {
  const change = value => { view[kind] = value; render(); };
  const type = { day: 'date', month: 'month', year: 'number' }[kind];
  const input = el('input', { type, value: view[kind], 'aria-label': 'Periodo', on: { change: e => change(e.target.value) } });
  const query = new URLSearchParams({ a: 'report', casa: houseSelect.value, dev, kind, value: view[kind], csv: 1 });
  const now = { day: today, month: today.slice(0, 7), year: today.slice(0, 4) }[kind];
  const seg = el('div', { class: 'seg', role: 'group', 'aria-label': 'Periodo' }, ...[['day', 'Giorno'], ['month', 'Mese'], ['year', 'Anno']].map(([k, t]) =>
    el('button', { type: 'button', 'aria-pressed': String(k === kind), on: { click: () => { if (k !== kind) { tab = k; render(); } } } }, t)));
  return el('div', { class: 'periodbar' }, seg,
    el('div', { class: 'stepper' },
      el('button', { class: 'ghost', type: 'button', 'aria-label': 'Precedente', on: { click: () => change(shift(view[kind], kind, -1)) } }, '‹'), input,
      el('button', { class: 'ghost', type: 'button', 'aria-label': 'Successivo', on: { click: () => change(shift(view[kind], kind, 1)) } }, '›')),
    view[kind] === now ? null : el('button', { class: 'ghost', type: 'button', on: { click: () => change(now) } }, { day: 'Oggi', month: 'Questo mese', year: 'Quest’anno' }[kind]),
    el('a', { class: 'csv', href: `api.php?${query}` }, icon('down'), ' CSV'));
}
const PERIOD_HEAD = { day: 'Ora', month: 'Giorno', year: 'Mese' };
// Rows say when they are: an hour span, a weekday with its date, a month name.
function periodLabel(kind, label) {
  if (kind === 'day') return `${label}:00–${String((Number(label) + 1) % 24).padStart(2, '0')}:00`;
  if (kind === 'month') return new Date(`${view.month}-${label.padStart(2, '0')}T12:00:00`).toLocaleDateString('it-IT', { weekday: 'short', day: 'numeric' });
  return new Date(Number(view.year), monthIndex(label), 1).toLocaleDateString('it-IT', { month: 'long' });
}
const monthIndex = label => ['Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu', 'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic'].indexOf(label);
function periodName(kind) {
  if (kind === 'day') return new Date(`${view.day}T12:00:00`).toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  if (kind === 'month') return new Date(`${view.month}-01T12:00:00`).toLocaleDateString('it-IT', { month: 'long', year: 'numeric' });
  return `anno ${view.year}`;
}
async function report(kind, dev) {
  const d = await api('report', { dev, kind, value: view[kind] });
  const bar = periodBar(kind, dev);
  const money = d.priced && chartUnit === 'eur';
  const series = d.series.filter(s => sum(s.i) + sum(s.e) > 0).map(s => ({ ...s, color: COLORS[s.index], values: money ? s.c : s.i.map(v => v / 1000) }));
  const climate = climateBox(kind, d);
  if (!series.length) return [bar, climate || el('div', { class: 'box' }, 'Nessun dato per questo periodo.')];
  // With both clamps the sum leads: what was drawn in all, and the balance once fed-in energy is taken off.
  const both = series.length > 1, fed = series.some(s => sum(s.e) > 0);
  const at = (n, k) => sum(series.map(s => s[k][n]));
  const totals = n => both ? [el('strong', null, kwh(at(n, 'i'))), ...(fed ? [kwh(at(n, 'i') - at(n, 'e'))] : [])] : [];
  const rows = d.labels.map((label, n) => [periodLabel(kind, label), ...totals(n), ...series.flatMap(s => [kwh(s.i[n]), kwh(s.e[n]), fmt(s.pk[n], 0), ...(d.priced ? [euro(s.c[n])] : [])])])
    .filter((_, n) => series.some(s => s.i[n] + s.e[n] > 0));
  const pick = (unit, label) => el('button', { type: 'button', 'aria-pressed': String(chartUnit === unit), on: { click: () => { chartUnit = unit; render(); } } }, label);
  return [bar, el('div', { class: 'summary' }, ...series.flatMap(s => [pill('bolt', s.color, `${s.name} · prelievo`, `${kwh(sum(s.i))} kWh · picco ${fmt(Math.max(...s.pk), 0)} W`),
      ...(sum(s.e) > 0 ? [pill('up', '#8a6bff', `${s.name} · immissione`, `${kwh(sum(s.e))} kWh`)] : []),
      ...(d.priced ? [pill('euro', '#30b06e', `${s.name} · spesa stimata`, `${euro(sum(s.c))} €`)] : [])]),
      ...(both ? [pill('meter', '#e8692e', 'Totale · bilancio netto', `${kwh(sum(series.map(s => sum(s.i) - sum(s.e))))} kWh${d.priced ? ` · ${euro(sum(series.map(s => sum(s.c))))} €` : ''}`)] : [])),
    d.uncosted ? el('p', { class: 'muted' }, 'Una parte dei consumi è precedente al primo prezzo e non è conteggiata nella spesa.') : null,
    el('div', { class: 'box' }, el('div', { class: 'boxhead' }, el('h2', null, money ? COST_TITLES[kind] : TITLES[kind]), d.priced ? el('div', { class: 'seg', role: 'group', 'aria-label': 'Unità' }, pick('kwh', 'kWh'), pick('eur', 'Euro')) : null),
      legend(series), barChart(d.labels, series, money ? '€' : 'kWh')),
    detailBox(`Dettaglio · ${periodName(kind)}`, table([PERIOD_HEAD[kind], ...(both ? ['Totale kWh', ...(fed ? ['Netto kWh'] : [])] : []), ...series.flatMap(s => [`${s.name} kWh`, 'Immissione kWh', 'Picco W', ...(d.priced ? ['Spesa €'] : [])])], rows)), climate].filter(Boolean);
}
// Temperature and humidity of the add-on probe: the average as a line, lowest to highest as a band.
function climateBox(kind, d) {
  const c = d.climate;
  if (!c || ![...c.t, ...c.h].some(v => v !== null)) return null;
  const has = k => c[k].some(v => v !== null);
  const span = (k, digits, unit) => {
    const lows = c[k + 'min'].filter(v => v !== null), highs = c[k + 'max'].filter(v => v !== null);
    return `${fmt(Math.min(...lows), digits)} a ${fmt(Math.max(...highs), digits)} ${unit}`;
  };
  const mean = k => { const v = c[k].filter(x => x !== null); return sum(v) / v.length; };
  const rows = d.labels.map((label, n) => [periodLabel(kind, label),
    ...(has('t') ? [c.t[n] === null ? '–' : fmt(c.t[n], 1), c.tmin[n] === null ? '–' : `${fmt(c.tmin[n], 1)} – ${fmt(c.tmax[n], 1)}`] : []),
    ...(has('h') ? [c.h[n] === null ? '–' : fmt(c.h[n], 0), c.hmin[n] === null ? '–' : `${fmt(c.hmin[n], 0)} – ${fmt(c.hmax[n], 0)}`] : [])])
    .filter((_, n) => c.t[n] !== null || c.h[n] !== null);
  return el('div', { class: 'box' }, el('h2', null, 'Temperatura e umidità'),
    el('div', { class: 'summary' },
      has('t') ? pill('thermo', '#e8692e', 'Temperatura media', `${fmt(mean('t'), 1)} °C · da ${span('t', 1, '°C')}`) : null,
      has('h') ? pill('thermo', '#2bb3c0', 'Umidità media', `${fmt(mean('h'), 0)} % · da ${span('h', 0, '%')}`) : null),
    has('t') ? sensorChart(d.labels, c.t, c.tmin, c.tmax, '°C', 'var(--s2)') : null,
    has('h') ? sensorChart(d.labels, c.h, c.hmin, c.hmax, '%', 'var(--s1)') : null,
    detailBox(`Dettaglio · ${periodName(kind)}`, table([PERIOD_HEAD[kind], ...(has('t') ? ['Media °C', 'Min – max °C'] : []), ...(has('h') ? ['Media %', 'Min – max %'] : [])], rows)));
}
// Tabella del dettaglio in un riquadro che si apre e chiude (chiuso all'inizio, resta come lo lasci).
let detailOpen = false;
function detailBox(title, body) {
  const box = el('details', { class: 'box fold detail', on: { toggle: () => { detailOpen = box.open; } } }, el('summary', null, el('h2', null, title)), body);
  box.open = detailOpen;
  return box;
}
// Temperatura o umidità di un dispositivo: media con la fascia min–max (nome diverso dal lineChart di Clima ed Energia).
function sensorChart(labels, avg, low, high, unit, color) {
  const W = 920, H = 220, L = 54, R = 12, T = 12, B = 26;
  const values = [...low, ...high].filter(v => v !== null);
  const pad = Math.max(1, (Math.max(...values) - Math.min(...values)) * .1);
  const bottom = Math.floor(Math.min(...values) - pad), top = Math.ceil(Math.max(...values) + pad);
  const step = (W - L - R) / labels.length, x = i => L + step * (i + .5), y = v => T + (top - v) / (top - bottom) * (H - T - B);
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': unit === '%' ? 'Umidità' : 'Temperatura' });
  for (let i = 0; i <= 4; i++) {
    const v = bottom + (top - bottom) * i / 4;
    svg.append(svgEl('line', { class: 'grid', x1: L, x2: W - R, y1: y(v), y2: y(v) }));
    const text = svgEl('text', { class: 'axis', x: L - 8, y: y(v) + 4, 'text-anchor': 'end' });
    text.textContent = `${fmt(v, top - bottom < 8 ? 1 : 0)} ${unit}`; svg.append(text);
  }
  const every = Math.ceil(labels.length / 12);
  labels.forEach((label, i) => {
    if (i % every) return;
    const text = svgEl('text', { class: 'axis', x: x(i), y: H - 6, 'text-anchor': 'middle' });
    text.textContent = label; svg.append(text);
  });
  // Runs of consecutive readings: a gap in the data stays a gap in the drawing.
  const runs = [];
  avg.forEach((v, i) => { if (v === null) return; const last = runs[runs.length - 1]; if (last && last[last.length - 1] === i - 1) last.push(i); else runs.push([i]); });
  for (const run of runs) {
    const band = run.map(i => `${x(i)},${y(high[i])}`).concat(run.slice().reverse().map(i => `${x(i)},${y(low[i])}`));
    svg.append(svgEl('polygon', { points: band.join(' '), fill: color, 'fill-opacity': '.18' }));
    svg.append(svgEl(run.length > 1 ? 'polyline' : 'circle', run.length > 1
      ? { points: run.map(i => `${x(i)},${y(avg[i])}`).join(' '), fill: 'none', stroke: color, 'stroke-width': 2.5, 'stroke-linejoin': 'round' }
      : { cx: x(run[0]), cy: y(avg[run[0]]), r: 3, fill: color }));
  }
  const box = el('div', { class: 'chart' }, svg), show = addTip(box);
  labels.forEach((label, i) => {
    if (avg[i] === null) return;
    const hit = svgEl('rect', { x: L + step * i, y: T, width: step, height: H - T - B, fill: 'transparent' });
    hit.addEventListener('pointermove', e => {
      const rect = svg.getBoundingClientRect(), d = unit === '%' ? 0 : 1;
      show([el('strong', null, label), el('div', null, `Media ${fmt(avg[i], d)} ${unit}`), el('div', null, `Da ${fmt(low[i], d)} a ${fmt(high[i], d)} ${unit}`)], e.clientX - rect.left, e.clientY - rect.top);
    });
    hit.addEventListener('pointerleave', () => show(null));
    svg.append(hit);
  });
  return box;
}
// Every line stays visible with its own reading; only the ticked ones are added up.
function measureList(d, priced) {
  const rows = d.channels.map(c => {
    const box = el('input', { type: 'checkbox', 'aria-label': `${c.name} nel totale`, on: { change: async e => {
      try { await post('channel', { id: c.id, channel: c.index, total: e.target.checked }); render(); }
      catch (err) { e.target.checked = !e.target.checked; }
    } } });
    box.checked = c.total;
    return el('tr', null, el('td', { class: 'wrap' }, el('label', { class: 'check' }, box, `${c.device} · ${c.name}`)),
      el('td', { 'data-label': 'Nel totale' }, c.total ? 'Sommata' : 'Solo lettura'), el('td', { 'data-label': 'Adesso' }, c.w === null ? relayText(c) || '–' : `${fmt(c.w, 0)} W`),
      el('td', { 'data-label': 'Oggi' }, `${kwh(c.today.i)} kWh`),
      ...(priced ? [el('td', { 'data-label': 'Spesa oggi' }, `${euro(c.today.c)} €`), el('td', { 'data-label': 'Spesa mese' }, `${euro(c.month.c)} €`)] : []));
  });
  const head = ['Linea', 'Nel totale', 'Adesso', 'Oggi', ...(priced ? ['Spesa oggi', 'Spesa mese'] : [])];
  return [el('p', { class: 'muted' }, 'Spunta solo ciò che va sommato. Una presa su una linea già misurata dal quadro resta visibile, ma non va spuntata: la conteresti due volte.'),
    el('div', { class: 'scroll' }, el('table', { class: 'measures' }, el('thead', null, el('tr', null, ...head.map(h => el('th', { scope: 'col' }, h)))), el('tbody', null, ...rows)))];
}
// The add-on probe, when there is one: "22,0° 82%".
function climateText(c, lead = '') {
  if (!c || (c.temp == null && c.hum == null)) return null;
  return lead + [c.temp == null ? null : `${fmt(c.temp, 1)}°`, c.hum == null ? null : `${fmt(c.hum, 0)}%`].filter(Boolean).join(' ');
}
// Relay of a device that switches without measuring (Casa Lite TH and PSF, relays with "r").
const relayText = x => x && x.relay != null ? (x.relay ? 'Acceso' : 'Spento') : null;
// A newer signed firmware the device has found: updated from Dispositivi → Firmware.
const fwBadge = x => x && x.fwNew ? el('span', { class: 'devfw', title: `Installata ${x.fw || '?'}: aggiorna da Dispositivi` }, `Firmware ${x.fwNew} disponibile`) : null;
// One tile per device, lit while it draws power or while its relay is on; a tap opens that device.
function deviceTile(x, now, priced) {
  const known = x.lines.filter(c => c.w !== null), watts = sum(known.map(c => c.w)), first = x.lines[0];
  const offline = now - x.t >= OFFLINE_AFTER, relay = known.length ? null : relayText(first);
  const on = !offline && (known.length ? watts >= 5 : !!(first && first.relay));
  const today = sum(x.lines.map(c => c.today.i)), cost = sum(x.lines.map(c => c.today.c));
  // A device that only switches has no energy of its own: no "Oggi 0 kWh".
  const measures = known.length || today > 0;
  return el('button', { class: `devtile${on ? ' on' : ''}${offline ? ' off' : ''}${first && first.fwNew ? ' upd' : ''}`, 'data-id': x.id, title: x.name, on: { click: () => {
    if (arranging) return;
    infoId = x.id; infoMode = 'control'; render();
  } } }, tapIcons({ ...first, id: x.id, name: x.name, t: x.t }, now, deviceIcon(x.id, first && first.model)), infoButton(x.id), el('strong', null, x.name),
    el('span', { class: 'devwatt' }, offline ? 'Non in linea' : coverText(first) ? [coverText(first), watts >= 5 ? `${fmt(watts, 0)} W` : null].filter(Boolean).join(' · ')
      : known.length ? `${fmt(watts, 0)} W` : relay || '–'),
    offline || !climateText(first) ? null : el('span', { class: 'devclima' }, climateText(first)),
    measures ? el('span', { class: 'devday' }, el('span', null, `Oggi ${kwh(today)} kWh`), priced ? el('span', null, `${euro(cost)} €`) : null) : null,
    fwBadge(first));
}
// Serial number: the MAC the device sends, or the one at the end of a Plus id.
function serialText(x) {
  const m = x.mac || ((x.id || '').match(/-([0-9a-f]{12})$/i) || [])[1];
  return m ? m.toUpperCase().match(/../g).join(':') : x.id;
}
const coverMoving = c => c[1] >= 0 && c[0] >= 0 && c[1] !== c[0];
function coverText(x) {
  const c = x && x.covers && x.covers[0];
  if (!c || c[0] < 0) return null;
  return coverMoving(c) ? (c[1] > c[0] ? `Si apre · ${c[0]}%` : `Si chiude · ${c[0]}%`) : c[0] === 0 ? 'Chiusa' : c[0] === 100 ? 'Aperta' : `Aperta ${c[0]}%`;
}
// A short note at the bottom of the page: embedded browsers can block alert().
function toast(text) {
  const n = el('div', { class: 'toast', role: 'status' }, text);
  document.body.append(n);
  setTimeout(() => n.remove(), 5000);
}
async function deviceCommand(x, body) {
  try { await post('device_cmd', { id: x.id, ...body }); await render(); } catch (e) { toast(e.message); }
}
// The icon of a tile is a switch, as in Apple Home: one per relay (two on a 2.5 or Plus 2PM with two relays),
// a tap on a shutter opens, closes or stops it. Without "Comandi dal sito" it is only an icon.
function tapIcons(x, now, iconName) {
  const offline = now - x.t >= OFFLINE_AFTER;
  const can = x.cmd && !offline && !arranging;
  const tap = (lit, wait, action, label, name) => el('span', can ? { class: `devicon tap${lit ? ' lit' : ''}${wait ? ' wait' : ''}`, role: 'button', tabindex: '0', title: label, 'aria-label': label,
    on: { click: e => { e.stopPropagation(); e.preventDefault(); if (!wait) action(); }, keydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); if (!wait) action(); } } } }
    : { class: `devicon${lit ? ' lit' : ''}` }, icon(name));
  const box = (...icons) => el('span', { class: 'devicons' }, ...icons);
  if (x.covers && x.covers.length) {
    return box(...x.covers.map((c, i) => {
      const moving = coverMoving(c), wait = !!(x.pending && x.pending.startsWith(`w${i}:`));
      return tap(c[0] > 0, wait, () => deviceCommand(x, moving ? { cover: i, stop: true } : { cover: i, pos: c[0] > 0 ? 0 : 100 }),
        moving ? 'Ferma' : c[0] > 0 ? 'Chiudi' : 'Apri', 'shutter');
    }));
  }
  const outs = x.outs || [];
  if (!outs.length) return box(el('span', { class: 'devicon' }, icon(iconName)));
  if (iconName === 'shutter') iconName = 'bulb';   // a 2.5 or Plus 2PM used as relays
  return box(...outs.slice(0, 2).map((on, i) => tap(on, !!(x.pending && x.pending.startsWith(`${i}:`)),
    () => deviceCommand(x, { out: i, on: !on }), `${on ? 'Spegni' : 'Accendi'}${outs.length > 1 ? ` uscita ${i + 1}` : ''}`, iconName)));
}
// Vertical bar for a shutter, as in Apple Home: drag to the position, released it goes there.
function coverBar(x, i, c, disabled) {
  const fill = el('div', { class: 'vfill' }), label = el('div', { class: 'vlabel' });
  // As in Casa the coloured part is the lowered shutter, from the top: 25% open = 75% coloured.
  const show = v => { fill.style.height = `${100 - v}%`; label.textContent = v === 0 ? 'Chiusa' : v === 100 ? 'Aperta' : `${v}%`; };
  show(Math.max(0, c[0]));
  const bar = el('div', { class: `vbar${disabled ? ' off' : ''}`, role: 'slider', 'aria-label': 'Posizione', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.max(0, c[0])) }, fill, el('span', { class: 'vico' }, icon('shutter')));
  if (!disabled) {
    let v = Math.max(0, c[0]);
    const at = e => { const r = bar.getBoundingClientRect(); return Math.round(Math.min(100, Math.max(0, (r.bottom - e.clientY) / r.height * 100))); };
    bar.addEventListener('pointerdown', e => { sliding = true; bar.setPointerCapture(e.pointerId); v = at(e); show(v); });
    bar.addEventListener('pointermove', e => { if (sliding) { v = at(e); show(v); } });
    const done = () => { if (!sliding) return; sliding = false; deviceCommand(x, { cover: i, pos: v }); };
    bar.addEventListener('pointerup', done);
    bar.addEventListener('pointercancel', () => { sliding = false; render(); });
  }
  return el('div', { class: 'vwrap' }, bar, label);
}
// The small "i" in the corner of a tile: info, switches and firmware of that device, without leaving the dashboard.
function infoButton(id) {
  const open = e => { e.stopPropagation(); e.preventDefault(); if (arranging) return; infoId = id; infoMode = 'info'; render(); };
  return el('span', { class: 'devinfo', role: 'button', tabindex: '0', title: 'Impostazioni e info', 'aria-label': 'Impostazioni e info',
    on: { click: open, keydown: e => { if (e.key === 'Enter' || e.key === ' ') open(e); } } }, icon('gear'));
}
const ago = s => s < 90 ? `${Math.max(0, Math.round(s))} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} giorni`;
function infoSheet(x, now, rooms) {
  const close = () => { infoId = null; render(); };
  const message = el('p', { role: 'status' });
  const fail = e => { message.textContent = e.message; message.className = 'error'; };
  // 11/12: come in Case e dispositivi, solo per i dispositivi del sito di questa casa (non quelli del bridge).
  const own = [...select.options].some(o => o.value === x.id);
  const done = (action, body, closeAfter) => async () => {
    try { await post(action, { id: x.id, ...body }); if (closeAfter) infoId = null; await loadDevices(); await render(); } catch (e) { fail(e); }
  };
  const roomSel = own && rooms && rooms.length ? el('select', { 'aria-label': `Stanza di ${x.name}`, on: { change: e => done('device_room', { room: Number(e.target.value) })() } },
    el('option', { value: '0' }, 'Senza stanza'), ...rooms.map(r => el('option', { value: r.id }, r.name))) : null;
  if (roomSel) roomSel.value = String(x.room ?? 0);
  const houseSel = own && houses.length > 1 ? el('select', { 'aria-label': `Sposta ${x.name} in un’altra casa`, on: { change: e => { if (e.target.value) done('move', { house: e.target.value }, true)(); } } },
    el('option', { value: '' }, 'Sposta in…'), ...houses.filter(h => String(h.id) !== houseSelect.value).map(h => el('option', { value: h.id }, h.name))) : null;
  const actions = !own ? null : el('div', null,
    roomSel ? el('div', { class: 'irow' }, el('span', null, 'Stanza'), roomSel) : null,
    houseSel ? el('div', { class: 'irow' }, el('span', null, 'Casa'), houseSel) : null,
    el('div', { class: 'actions icons iacts' },
      editButton(['rename', 'Rinomina'], { maxlength: '40', 'aria-label': 'Nuovo nome del dispositivo' }, x.name, name => done('rename', { name })()),
      confirmButton(['pause', 'Sospendi'], 'Non si vede più qui finché non lo riattivi in Case e dispositivi.', done('toggle', {}, true)),
      confirmButton(['trash', 'Rimuovi'], 'I dati già salvati restano nella casa.', done('remove', {}, true))));
  const offline = now - x.t >= OFFLINE_AFTER;
  const row = (label, value) => value == null || value === '' ? null : el('div', { class: 'irow' }, el('span', null, label), el('b', null, value));
  const signal = x.rssi == null || x.rssi === 0 ? null : `${x.rssi} dBm${x.rssi < -80 ? ' · scarso' : x.rssi < -70 ? ' · debole' : ''}`;
  const since = x.up == null ? null : ago(x.up + (now - x.t));
  const controls = [];
  if (x.covers && x.covers.length) {
    x.covers.forEach((c, i) => {
      const wait = !!(x.pending && x.pending.startsWith(`w${i}:`)), dis = !x.cmd || offline || wait;
      const go = body => () => deviceCommand(x, { cover: i, ...body });
      controls.push(el('div', { class: 'icover' }, coverBar(x, i, c, dis), el('div', { class: 'ibtns' },
        el('div', { class: 'muted' }, wait ? 'In invio…' : coverText(x) || ''),
        el('button', dis ? { type: 'button', disabled: '' } : { type: 'button', on: { click: go({ pos: 100 }) } }, 'Apri'),
        el('button', dis ? { type: 'button', disabled: '' } : { type: 'button', on: { click: go({ stop: true }) } }, 'Stop'),
        el('button', dis ? { type: 'button', disabled: '' } : { type: 'button', on: { click: go({ pos: 0 }) } }, 'Chiudi'))));
    });
    if (!x.cmd) controls.push(el('p', { class: 'muted' }, 'Per comandarla da qui attiva «Comandi dal sito» nella pagina del dispositivo, in Invio consumi.'));
  } else if (x.outs && x.outs.length) {
    if (x.cmd) {
      x.outs.forEach((on, i) => {
        const waiting = x.pending && x.pending.startsWith(`${i}:`);
        controls.push(el('div', { class: 'irow' }, el('span', null, x.outs.length > 1 ? `Uscita ${i + 1}` : 'Uscita'),
          el('b', null, waiting ? 'In invio…' : on ? 'Accesa' : 'Spenta'),
          el('button', offline || waiting ? { type: 'button', disabled: '' } : { type: 'button', on: { click: async () => {
            try { await post('device_cmd', { id: x.id, out: i, on: !on }); message.textContent = 'Comando inviato: arriva al prossimo invio del dispositivo.'; message.className = 'muted'; await render(); } catch (e) { fail(e); }
          } } }, on ? 'Spegni' : 'Accendi')));
      });
    } else {
      controls.push(el('p', { class: 'muted' }, 'Per accenderlo e spegnerlo da qui attiva «Comandi dal sito» nella pagina del dispositivo, in Invio consumi.'));
    }
  }
  // Firmware on one row, with the newer signed version and Aggiorna when there is one.
  const firmware = !x.fw ? null : el('div', { class: 'irow' }, el('span', null, 'Firmware'), el('b', null, x.fwNew ? `${x.fw} → ${x.fwNew}` : x.fw),
    x.fwNew ? el('button', { type: 'button', on: { click: async () => {
      try { await post('fw_update', { id: x.id }); message.textContent = `${x.fwNew} in coda: si installa al prossimo invio.`; message.className = 'muted'; } catch (e) { fail(e); }
    } } }, 'Aggiorna') : null);
  const panel = el('div', { class: 'mpanel', role: 'dialog', 'aria-modal': 'true', 'aria-label': x.name, on: { click: e => e.stopPropagation() } },
    el('div', { class: 'mhead' }, el('span', { class: 'devicon' }, icon(deviceIcon(x.id, x.model))), el('div', { class: 'grow' }, el('div', { class: 'mtn' }, x.name),
      el('div', { class: 'muted' }, offline ? 'Non in linea' : 'In linea')),
      el('button', { class: 'mx', type: 'button', 'aria-label': 'Chiudi', on: { click: close } }, '✕')),
    ...controls,
    el('div', { class: 'ilist' }, row('Tipo', x.model), row('Seriale', serialText(x)), x.ip ? el('div', { class: 'irow' }, el('span', null, 'Indirizzo'),
      el('a', { href: `http://${x.ip}/`, target: '_blank', rel: 'noopener noreferrer' }, x.ip)) : null,
      firmware, row('Segnale', signal), row('Canale Wi-Fi', x.ch ? String(x.ch) : null), row('Acceso da', since), row('Ultimo dato', `${ago(now - x.t)} fa`)),
    actions, message);
  return el('div', { class: 'msheet', on: { click: close } }, panel);
}
const openDevice = id => () => { if (arranging) return; select.value = id; select.dispatchEvent(new Event('change')); };
const bridgeOnline = (b, now) => b.t !== null && now - b.t < OFFLINE_AFTER && !b.quiet;
// The bridge has its own tile, moved like the others; its devices show their state where watts would be.
function bridgeTile(b, now) {
  const online = bridgeOnline(b, now);
  return el('button', { class: `devtile${online ? '' : ' off'}`, 'data-id': b.id, title: b.name, on: { click: openDevice(b.id) } },
    el('span', { class: 'devicon' }, icon('hub')), el('strong', null, b.name),
    el('span', { class: 'devwatt' }, online ? `${b.count} dispositivi` : 'Non in linea'),
    el('span', { class: 'devday' }, online && b.off ? el('span', null, `${b.off} non rispondono`) : null));
}
// A device with only a probe: its readings take the place of the watts.
function sensorTile(x, now) {
  const offline = now - x.t >= OFFLINE_AFTER;
  const on = !offline && !!x.relay;
  return el('button', { class: `devtile${on ? ' on' : ''}${offline ? ' off' : ''}${x.fwNew ? ' upd' : ''}`, 'data-id': x.id, title: x.name, on: { click: () => { if (arranging) return; infoId = x.id; infoMode = 'control'; render(); } } },
    tapIcons(x, now, x.relay == null && !(x.covers && x.covers.length) ? 'thermo' : deviceIcon(x.id, x.model)), infoButton(x.id), el('strong', null, x.name),
    el('span', { class: 'devwatt' }, offline ? 'Non in linea' : [coverText(x) || relayText(x), climateText(x)].filter(Boolean).join(' · ') || '–'), fwBadge(x));
}
function sensorView(x, now) {
  const age = now - x.t, online = age < OFFLINE_AFTER, when = new Date(x.t * 1000).toLocaleTimeString('it-IT');
  return [el('div', { class: 'tiles' }, x.temp == null ? null : tile('Temperatura', fmt(x.temp, 1), '°C'), x.hum == null ? null : tile('Umidità', fmt(x.hum, 0), '%')),
    el('p', { class: `status ${online ? 'ok' : 'off'}` }, online ? `In linea · ultimo dato alle ${when}` : `Nessun dato da ${Math.round(age / 60)} minuti · ultimo alle ${when}`)];
}
function matterTile(b, m, now) {
  const online = bridgeOnline(b, now), k = m.kind, reachable = m.ok || BRIDGE_VIRTUAL.includes(k);
  const on = online && reachable && k !== 4 && k !== 9 && m.cur > 0;
  return el('button', { class: `devtile${on ? ' on' : ''}${online && reachable ? '' : ' off'}`, title: m.name, on: { click: openDevice(b.id) } },
    el('span', { class: 'devicon' }, icon(k === 1 || k === 8 ? 'shutter' : k === 4 || k === 9 ? 'hub' : k === 10 || k === 11 ? 'thermo' : 'bulb')), el('strong', null, m.name),
    el('span', { class: 'devwatt' }, online ? [bridgeState(k, m.cur, m.ok, m.closed, m.clima),
      k === 11 && m.ok && m.t > -32768 ? `stanza ${fmt(m.t / 10, 1)}°` : null].filter(Boolean).join(' · ') : 'Bridge non in linea'));
}
// The arrangement on screen is the one saved: rooms top to bottom, tiles in reading order.
function saveLayout(root) {
  const rooms = [...root.querySelectorAll('.room[data-room]')].map(r => r.dataset.room).filter(Boolean).map(Number);
  const devices = [...root.querySelectorAll('.devgrid')].flatMap(g => [...g.querySelectorAll('.devtile[data-id]')]
    .map(t => ({ id: t.dataset.id, room: g.dataset.room ? Number(g.dataset.room) : null })));
  return post('layout', { house: houseSelect.value, rooms, devices });
}
// Pointer events rather than HTML drag and drop, which phones do not support.
function dragTiles(root, onDrop) {
  root.addEventListener('pointerdown', start => {
    const tile = start.target.closest('.devtile[data-id]');
    if (!tile || start.button > 0) return;
    start.preventDefault();
    const rect = tile.getBoundingClientRect(), dx = start.clientX - rect.left, dy = start.clientY - rect.top;
    const holder = el('div', { class: 'devtile holder' });
    let moved = false, ox = 0, oy = 0;
    const move = e => {
      if (!moved) {
        if (Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) < 6) return;
        moved = true;
        tile.before(holder);
        tile.classList.add('dragging');
        tile.style.width = `${rect.width}px`; tile.style.height = `${rect.height}px`;
        // A blurred background (backdrop-filter on .box) makes that box the reference for position: fixed,
        // so the tile would sit off the pointer by the box offset: measure the real origin and subtract it.
        const probe = document.createElement('div');
        probe.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;visibility:hidden';
        tile.after(probe);
        const origin = probe.getBoundingClientRect();
        ox = origin.left; oy = origin.top;
        probe.remove();
      }
      tile.style.left = `${e.clientX - dx - ox}px`; tile.style.top = `${e.clientY - dy - oy}px`;
      const under = document.elementFromPoint(e.clientX, e.clientY);
      const target = under && under.closest('.devtile[data-id]:not(.dragging)');
      const grid = under && under.closest('.devgrid');
      if (target && root.contains(target)) {
        const r = target.getBoundingClientRect();
        target[e.clientX > r.left + r.width / 2 ? 'after' : 'before'](holder);
      } else if (grid && root.contains(grid) && !grid.contains(holder) && !grid.querySelector('.devtile[data-id]:not(.dragging)')) grid.append(holder);
      if (e.clientY < 70) scrollBy(0, -14); else if (e.clientY > innerHeight - 70) scrollBy(0, 14);
    };
    const end = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', end);
      removeEventListener('pointercancel', end);
      if (!moved) return;
      holder.replaceWith(tile);
      tile.classList.remove('dragging');
      ['width', 'height', 'left', 'top'].forEach(p => tile.style.removeProperty(p));
      onDrop();
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
  });
}
function measureGrid(d, priced) {
  const devices = new Map();
  for (const c of d.channels) {
    if (!devices.has(c.id)) devices.set(c.id, { id: c.id, name: c.device, t: c.t, room: c.room, lines: [] });
    devices.get(c.id).lines.push(c);
  }
  const list = [...devices.values()];
  for (const x of d.sensors || []) list.push({ id: x.id, room: x.room, node: sensorTile(x, d.now) });
  // Matter devices are arranged from the bridge (Ordina), so they stay out of the way while arranging here.
  for (const b of d.bridges || []) {
    list.push({ id: b.id, room: b.room, node: bridgeTile(b, d.now) });
    if (!arranging && d.bridgeDash !== false) for (const m of b.devices) list.push({ room: m.room, node: matterTile(b, m, d.now) });
  }
  const message = el('p', { role: 'status' });
  const fail = e => { message.textContent = e.message; message.className = 'error'; };
  const run = (action, body) => async value => {
    try { await post(action, { house: houseSelect.value, ...body, name: value }); await render(); } catch (e) { fail(e); }
  };
  const root = el('div', { class: arranging ? 'rooms arrange' : 'rooms' });
  const save = async () => { try { await saveLayout(root); message.textContent = ''; } catch (e) { fail(e); } };
  const section = (room, title, tiles) => {
    const head = el('div', { class: 'roomhead' }, el('h3', null, title));
    const box = el('section', { class: 'room', 'data-room': room ? String(room.id) : '' }, head,
      el('div', { class: 'devgrid', 'data-room': room ? String(room.id) : '' }, ...tiles.map(x => x.node || deviceTile(x, d.now, priced))));
    if (arranging && room) {
      const shift = up => async () => {
        const other = up ? box.previousElementSibling : box.nextElementSibling;
        if (!other || !other.dataset.room) return;
        up ? other.before(box) : other.after(box);
        await save();
      };
      head.append(el('div', { class: 'actions icons' },
        iconButton('up', 'Su', { click: shift(true) }), iconButton('down', 'Giù', { click: shift(false) }),
        editButton(['rename', 'Rinomina'], { maxlength: '40', 'aria-label': 'Nuovo nome della stanza' }, room.name, run('room_rename', { room: room.id })),
        confirmButton(['trash', 'Elimina'], 'I suoi dispositivi restano nella casa, fuori dalle stanze.', run('room_remove', { room: room.id }))));
    }
    return box;
  };
  const loose = list.filter(x => !d.rooms.some(r => r.id === x.room));
  const pills = arranging ? null : drawRooms(d.rooms, list, loose.length);
  for (const room of d.rooms) {
    const tiles = list.filter(x => x.room === room.id);
    if ((tiles.length || arranging) && (arranging || roomPick === null || roomPick === room.id)) root.append(section(room, room.name, tiles));
  }
  if ((loose.length || arranging) && (arranging || roomPick === null || roomPick === '')) root.append(section(null, d.rooms.length ? 'Senza stanza' : '', loose));
  if (!arranging) {
    let open = null;
    if (infoId) {
      const lines = d.channels.filter(c => c.id === infoId);
      if (lines.length) open = { ...lines[0], id: infoId, name: lines[0].device, t: lines[0].t };
      else open = (d.sensors || []).find(s => s.id === infoId) || null;
      if (!open) infoId = null;
    }
    return [pills, root, message, open ? (infoMode === 'info' ? infoSheet(open, d.now, d.rooms) : controlSheet(open, d, priced)) : null];
  }
  dragTiles(root, save);
  const name = el('input', { placeholder: 'Soggiorno', maxlength: '40', required: '', 'aria-label': 'Nome della nuova stanza' });
  const add = el('form', { class: 'dates', on: { submit: e => { e.preventDefault(); run('room_add', {})(name.value); } } }, name, el('button', null, 'Aggiungi stanza'));
  return [el('p', { class: 'muted' }, 'Trascina i riquadri per ordinarli o per portarli in un’altra stanza: la disposizione si salva da sola.'), add, root, message];
}
let measureView = 'grid';
try { measureView = localStorage.getItem('misure') === 'list' ? 'list' : 'grid'; } catch (e) { /* Private mode: the grid is fine. */ }
function totalChoice(d) {
  const priced = d.price !== null;
  const pick = (name, caption) => el('button', { class: `ghost icon small${measureView === name ? ' sel' : ''}`, title: caption, 'aria-pressed': String(measureView === name), on: { click: () => {
    measureView = name;
    arranging = false;
    try { localStorage.setItem('misure', name); } catch (e) { /* Not remembered: still switches. */ }
    render();
  } } }, icon(name), el('span', null, caption));
  const arrange = measureView === 'grid' ? el('button', { class: `ghost icon small${arranging ? ' sel' : ''}`, title: arranging ? 'Fine' : 'Disponi', on: { click: () => { arranging = !arranging; render(); } } },
    icon(arranging ? 'done' : 'arrange'), el('span', null, arranging ? 'Fine' : 'Disponi')) : null;
  // With a bridge in the house: show its devices here too, or only the bridge tile.
  let withBridge = null;
  if (d.bridges && d.bridges.length) {
    const box = el('input', { type: 'checkbox', on: { change: async e => {
      try { await post('bridge_dash', { house: houseSelect.value, on: e.target.checked }); render(); }
      catch (err) { e.target.checked = !e.target.checked; }
    } } });
    box.checked = d.bridgeDash !== false;
    withBridge = el('label', { class: 'check bridgedash' }, box, 'Mostra i dispositivi del bridge');
  }
  return el('div', { class: 'box' }, el('div', { class: 'boxhead' }, el('h2', null, 'Misure'), el('div', { class: 'actions icons' }, arrange, pick('grid', 'Griglia'), pick('list', 'Elenco'))),
    withBridge && measureView === 'grid' ? withBridge : null,
    ...(measureView === 'grid' ? measureGrid(d, priced) : measureList(d, priced)));
}
// ---- Stile Casa: pillole riassuntive, stanze, pannello di comando, titolo ----
const TAB_NAMES = { live: 'Adesso', day: 'Giorno', month: 'Mese', year: 'Anno', clima: 'Clima', clim: 'Climatizzazione', energia: 'Energia', price: 'Tariffa', devices: 'Case e dispositivi', cloud: 'Shelly Cloud', account: 'Account' };
const NAV_ICONS = { live: 'bolt', day: 'cal', month: 'cal', year: 'cal', clima: 'thermo', clim: 'thermo', energia: 'meter', price: 'euro', devices: 'list', cloud: 'cloud', account: 'user' };
function pageTitle() {
  const title = document.getElementById('ptitle'), pick = document.querySelector('.devpick');
  if (!title) return;
  const perDevice = ['live', 'day', 'month', 'year'].includes(tab);
  if (pick) pick.hidden = !perDevice;
  if (!perDevice) { title.textContent = TAB_NAMES[tab]; return; }
  const name = select.value === TOTAL ? 'Totale casa' : (select.selectedOptions[0] || { textContent: '' }).textContent;
  title.textContent = tab === 'live' ? name : `${name} · ${TAB_NAMES[tab]}`;
}
// Una pillola: icona tonda, titolo e valore; con un'azione diventa un pulsante.
function pill(iconName, color, label, value, action) {
  const dot = el('span', { class: 'pi' }, icon(iconName));
  dot.style.setProperty('--pc', color);
  const body = el('span', null, el('b', null, label), el('span', { class: 'pv' }, value));
  return action ? el('button', { type: 'button', class: 'pill', on: { click: action } }, dot, body) : el('div', { class: 'pill' }, dot, body);
}
function summaryPills(d, counted) {
  const now = d.now, out = [];
  const devices = new Map();
  for (const c of d.channels) if (!devices.has(c.id)) devices.set(c.id, c);
  for (const x of d.sensors || []) devices.set(x.id, x);
  const all = [...devices.values()];
  out.push(pill('bolt', '#e8692e', 'Adesso', `${fmt(sum(counted.map(c => c.w || 0)), 0)} W`));
  out.push(pill('cal', '#30b06e', 'Oggi', `${kwh(d.today.i)} kWh${d.price !== null ? ` · ${euro(d.today.c)} €` : ''}`));
  out.push(pill('cal', '#2bb3c0', 'Mese', `${kwh(d.month.i)} kWh${d.price !== null ? ` · ${euro(d.month.c)} €` : ''}`));
  if (d.today.e > 0) out.push(pill('up', '#8a6bff', 'Immissione oggi', `${kwh(d.today.e)} kWh`));
  if (d.v !== null) out.push(pill('meter', '#6b7280', 'Tensione', `${fmt(d.v, 1)} V`));
  const switching = all.filter(x => (x.outs && x.outs.length) || x.relay != null);
  if (switching.length) {
    const on = switching.filter(x => now - x.t < OFFLINE_AFTER && ((x.outs || []).some(Boolean) || x.relay)).length;
    out.push(pill('power', '#f5b400', 'Accesi', on ? `${on} di ${switching.length}` : 'Tutto spento'));
  }
  const temps = all.filter(x => now - x.t < OFFLINE_AFTER && x.temp != null).map(x => x.temp);
  if (temps.length) { const a = Math.min(...temps), b = Math.max(...temps); out.push(pill('thermo', '#2bb3c0', 'Clima', a === b ? `${fmt(a, 1)}°` : `${fmt(a, 1)} – ${fmt(b, 1)}°`)); }
  const silent = all.filter(x => now - x.t >= OFFLINE_AFTER).length;
  if (silent) out.push(pill('warn', '#c98a00', 'Non inviano', silent === 1 ? '1 dispositivo' : `${silent} dispositivi`));
  for (const b of d.bridges || []) {
    const online = bridgeOnline(b, now);
    out.push(pill('hub', online ? '#30b06e' : '#c0392b', b.name, online ? `${b.count} dispositivi${b.off ? ` · ${b.off} non rispondono` : ''}` : 'Non in linea', openDevice(b.id)));
  }
  const when = d.t ? new Date(d.t * 1000).toLocaleTimeString('it-IT') : null;
  return el('div', { class: 'summary' }, ...out, when ? el('p', { class: `status ${now - d.t < OFFLINE_AFTER ? 'ok' : 'off'}` }, `Ultimo dato alle ${when}`) : null);
}
// Stanze nel menu laterale (computer) e come pillole (telefono): un tocco mostra solo quella stanza.
function drawRooms(rooms, list, loose) {
  const count = id => list.filter(x => id === '' ? !rooms.some(r => r.id === x.room) : x.room === id).length;
  const pick = id => () => { roomPick = roomPick === id ? null : id; if (tab !== 'live' || select.value !== TOTAL) { tab = 'live'; select.value = TOTAL; } render(); scrollTo(0, 0); };
  const entries = [[null, 'Tutte le stanze', list.length], ...rooms.map(r => [r.id, r.name, count(r.id)]), ...(loose && rooms.length ? [['', 'Senza stanza', loose]] : [])];
  if (roomPick !== null && !entries.some(([id]) => id === roomPick)) roomPick = null;
  const button = ([id, name, n]) => el('button', { type: 'button', 'aria-pressed': String(roomPick === id), on: { click: pick(id) } }, el('span', null, name), n != null ? el('small', null, String(n)) : null);
  const side = document.getElementById('side-rooms');
  if (side) side.replaceChildren(...(rooms.length ? [el('div', { class: 'side-title' }, 'Stanze'), ...entries.map(button)] : []));
  return rooms.length ? el('div', { class: 'room-pills', role: 'group', 'aria-label': 'Stanze' }, ...entries.map(([id, name]) => button([id, id === null ? 'Tutte' : name, null]))) : null;
}
// Pannello di comando (tocco sulla card): grande controllo, misure, storico e rotellina per le informazioni.
function controlSheet(x, d, priced) {
  const now = d.now, offline = now - x.t >= OFFLINE_AFTER, close = () => { infoId = null; render(); };
  const lines = d.channels.filter(c => c.id === x.id), known = lines.filter(c => c.w !== null), watts = sum(known.map(c => c.w));
  let big, buttons = null, state;
  if (x.covers && x.covers.length) {
    const c = x.covers[0], wait = !!(x.pending && x.pending.startsWith('w0:')), dis = !x.cmd || offline || wait;
    big = coverBar(x, 0, c, dis);
    const go = body => () => deviceCommand(x, { cover: 0, ...body });
    buttons = el('div', { class: 'cpb' }, ...[['Apri', { pos: 100 }], ['Ferma', { stop: true }], ['Chiudi', { pos: 0 }]].map(([t, body]) =>
      el('button', dis ? { type: 'button', class: 'ghost', disabled: '' } : { type: 'button', class: 'ghost', on: { click: go(body) } }, t)));
    state = wait ? 'In invio…' : coverText(x) || '';
  } else if (x.outs && x.outs.length) {
    big = el('div', { class: 'bigrow' }, ...x.outs.slice(0, 2).map((on, i) => {
      const wait = !!(x.pending && x.pending.startsWith(`${i}:`)), dis = !x.cmd || offline || wait;
      const b = el('button', { type: 'button', class: `bigpill${on ? ' lit' : ''}${wait ? ' wait' : ''}`, role: 'switch', 'aria-checked': String(!!on),
        'aria-label': `${x.outs.length > 1 ? `Uscita ${i + 1}` : x.name}: ${on ? 'spegni' : 'accendi'}`, ...(dis ? { disabled: '' } : {}),
        on: { click: () => deviceCommand(x, { out: i, on: !on }) } }, el('span', { class: 'fill' }, el('span', { class: 'bico' }, icon(deviceIcon(x.id, x.model) === 'shutter' || deviceIcon(x.id, x.model) === 'meter' ? 'bulb' : deviceIcon(x.id, x.model)))));
      return b;
    }));
    const any = x.outs.some(Boolean);
    state = offline ? 'Non in linea' : any ? 'Acceso' : 'Spento';
  } else {
    big = el('div', { class: 'bigread' }, el('strong', null, known.length ? fmt(watts, 0) : x.temp != null ? fmt(x.temp, 1) : '–'), el('span', null, known.length ? 'W adesso' : x.temp != null ? '°C' : ''));
    state = offline ? 'Non in linea' : 'In linea';
  }
  const rows = lines.map(c => el('div', { class: 'irow' }, el('span', null, c.name),
    el('b', null, [c.w !== null ? `${fmt(c.w, 0)} W` : null, c.a !== null ? `${fmt(c.a, 2)} A` : null, `oggi ${kwh(c.today.i)} kWh`, priced ? `${euro(c.today.c)} €` : null].filter(Boolean).join(' · '))));
  const clima = climateText(x);
  if (clima) rows.push(el('div', { class: 'irow' }, el('span', null, 'Clima'), el('b', null, clima)));
  if (x.rssi) rows.push(el('div', { class: 'irow' }, el('span', null, 'Segnale'), el('b', null, `${x.rssi} dBm${x.rssi < -80 ? ' · scarso' : x.rssi < -70 ? ' · debole' : ''}`)));
  const panel = el('div', { class: 'mpanel cpanel', role: 'dialog', 'aria-modal': 'true', 'aria-label': x.name, on: { click: e => e.stopPropagation() } },
    el('button', { class: 'mx cpx', type: 'button', 'aria-label': 'Chiudi', on: { click: close } }, '✕'),
    el('div', { class: 'cpn' }, x.name), el('div', { class: 'cps' }, state),
    el('div', { class: 'cpc' }, big), buttons,
    !x.cmd && ((x.outs && x.outs.length) || (x.covers && x.covers.length)) ? el('p', { class: 'muted cpnote' }, 'Per comandarlo da qui attiva «Comandi dal sito» nella pagina del dispositivo, in Invio consumi.') : null,
    rows.length ? el('div', { class: 'ilist' }, ...rows) : null,
    el('div', { class: 'cpf' }, el('button', { type: 'button', class: 'ghost', on: { click: () => { infoId = null; select.value = x.id; tab = 'day'; render(); } } }, icon('cal'), ' Storico'),
      el('button', { type: 'button', class: 'cpg', 'aria-label': 'Impostazioni e info', title: 'Impostazioni e info', on: { click: () => { infoMode = 'info'; render(); } } }, icon('gear'))));
  return el('div', { class: 'msheet', on: { click: close } }, panel);
}
// Grande controllo per i dispositivi del bridge: interruttore o barra verticale come nella pagina del Pi.
function bigSwitch(on, label, disabled, action, svg) {
  return el('button', { type: 'button', class: `bigpill${on ? ' lit' : ''}`, role: 'switch', 'aria-checked': String(!!on), 'aria-label': label, ...(disabled ? { disabled: '' } : {}), on: { click: action } },
    el('span', { class: 'fill' }, el('span', { class: 'bico' }, svg)));
}
function bigBar(value, disabled, done, label) {
  const fill = el('div', { class: 'vfill' });
  const bar = el('div', { class: `vbar${disabled ? ' off' : ''}`, role: 'slider', tabindex: disabled ? '-1' : '0', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(value) }, fill, el('span', { class: 'vico' }, icon('shutter')));
  const show = v => { fill.style.height = `${100 - v}%`; bar.setAttribute('aria-valuenow', String(v)); };
  show(value);
  if (!disabled) {
    let v = value;
    const at = e => { const r = bar.getBoundingClientRect(); return Math.round(Math.min(100, Math.max(0, (r.bottom - e.clientY) / r.height * 100))); };
    bar.addEventListener('pointerdown', e => { sliding = true; bar.setPointerCapture(e.pointerId); v = at(e); show(v); });
    bar.addEventListener('pointermove', e => { if (sliding) { v = at(e); show(v); } });
    bar.addEventListener('pointerup', () => { if (!sliding) return; sliding = false; done(v); });
    bar.addEventListener('pointercancel', () => { sliding = false; render(); });
    bar.addEventListener('keydown', e => { const step = { ArrowUp: 10, ArrowDown: -10 }[e.key]; if (step) { e.preventDefault(); done(Math.max(0, Math.min(100, v + step))); } });
  }
  return el('div', { class: 'vwrap' }, bar);
}
const renders = {
  async live(dev) {
    if (devicePrefix(dev) === 'casabridge') return bridgeView(dev);
    const d = await api('live', { dev });
    cloudLive = !!d.cloud;
    if (!d.t && dev === TOTAL && (d.bridges.length || d.sensors.length)) return [totalChoice(d)];
    if (dev !== TOTAL && !d.channels.length && d.sensors.length) return sensorView(d.sensors[0], d.now);
    if (!d.t) return [el('div', { class: 'box' }, 'In attesa del primo dato.')];
    const age = d.now - d.t, online = age < OFFLINE_AFTER, when = new Date(d.t * 1000).toLocaleTimeString('it-IT');
    const tiles = [], counted = d.channels.filter(c => c.total);
    if (dev === TOTAL) return [summaryPills(d, counted), totalChoice(d)];
    else d.channels.forEach(c => tiles.push(tile(c.name, c.w === null ? '–' : fmt(c.w, 0), 'W', c.a === null ? null : `${fmt(c.a, 2)} A`)));
    if (dev !== TOTAL && d.channels.length) {
      const c = d.channels[0];
      if (c.temp != null) tiles.push(tile('Temperatura', fmt(c.temp, 1), '°C'));
      if (c.hum != null) tiles.push(tile('Umidità', fmt(c.hum, 0), '%'));
    }
    if (d.v !== null) tiles.push(tile('Tensione', fmt(d.v, 1), 'V'));
    tiles.push(tile('Prelievo oggi', kwh(d.today.i), 'kWh'), tile('Immissione oggi', kwh(d.today.e), 'kWh'), tile('Prelievo mese', kwh(d.month.i), 'kWh'));
    if (d.price !== null) tiles.push(tile('Spesa oggi', euro(d.today.c), '€'), tile('Spesa mese', euro(d.month.c), '€'));
    const status = el('p', { class: `status ${online ? 'ok' : 'off'}` }, online ? `In linea · ultimo dato alle ${when}` : `Nessun dato da ${Math.round(age / 60)} minuti · ultimo alle ${when}`);
    if (dev !== TOTAL) return [el('div', { class: 'tiles' }, ...tiles), status];
    return [el('div', { class: 'tiles' }, ...tiles), status, totalChoice(d)];
  },
  day: dev => report('day', dev),
  month: dev => report('month', dev),
  year: dev => report('year', dev),
  async price() {
    const d = await api('prices', {});
    const message = el('p', { role: 'status' });
    const fail = e => { message.textContent = e.message; message.className = 'error'; };
    const number = (label, step) => el('input', { type: 'number', min: '0', step, 'aria-label': label, placeholder: label });
    const from = el('input', { type: 'date', value: today, required: '', 'aria-label': 'Valido dal' });
    const price = number('Prezzo €/kWh', '0.0001'), amount = number('Importo bollette €', '0.01'), used = number('kWh delle bollette', '0.01');
    price.required = true;
    const compute = () => { if (amount.value > 0 && used.value > 0) price.value = (amount.value / used.value).toFixed(4); };
    amount.addEventListener('input', compute); used.addEventListener('input', compute);
    const remove = from => async () => {
      try { await post('price_remove', { house: houseSelect.value, from }); await render(); } catch (e) { fail(e); }
    };
    const editRow = p => {
      const date = el('input', { type: 'date', value: p.from, required: '', 'aria-label': 'Valido dal' });
      const value = number('Prezzo €/kWh', '0.0001');
      value.value = p.price;
      const save = async () => {
        try { await post('price', { house: houseSelect.value, from: date.value, price: Number(value.value), previous: p.from }); editingPrice = null; await render(); } catch (e) { fail(e); }
      };
      const cancel = () => { editingPrice = null; render(); };
      return [date, value, el('div', { class: 'actions' }, el('button', { on: { click: save } }, 'Salva'), el('button', { class: 'ghost', on: { click: cancel } }, 'Annulla'))];
    };
    const rows = d.prices.map(p => p.from === editingPrice ? editRow(p) : [new Date(p.from + 'T12:00:00').toLocaleDateString('it-IT'), fmt(p.price, 4),
      el('div', { class: 'actions' }, el('button', { class: 'ghost', on: { click: () => { editingPrice = p.from; render(); } } }, 'Modifica'),
        confirmButton('Elimina', 'La spesa verrà ricalcolata.', remove(p.from)))]);
    const form = el('form', { on: { submit: async e => {
      e.preventDefault();
      try { await post('price', { house: houseSelect.value, from: from.value, price: Number(price.value) }); await render(); } catch (err) { fail(err); }
    } } }, el('div', { class: 'dates' }, from, price), el('p', { class: 'muted' }, 'Oppure somma importi e kWh di più bollette: il prezzo medio si calcola da solo.'),
      el('div', { class: 'dates' }, amount, used, el('button', null, 'Salva prezzo')));
    return [el('div', { class: 'box' }, el('h2', null, `Prezzo medio dell’energia · ${houseName()}`),
      el('p', { class: 'muted' }, 'Importo totale diviso kWh fatturati: comprende quote fisse, oneri e IVA, quindi la spesa mostrata è una stima. Ogni prezzo vale dalla sua data fino al successivo.'), form, message),
      el('div', { class: 'box' }, el('h2', null, 'Prezzi salvati'), rows.length ? table(['Valido dal', '€/kWh', ''], rows) : el('p', { class: 'muted' }, 'Nessun prezzo: la spesa non viene calcolata.'))];
  },
  async devices() {
    const d = await api('devices', {});
    const message = el('p', { role: 'status' });
    const fail = e => { message.textContent = e.message; message.className = 'error'; };
    const act = (action, id) => async () => {
      try {
        await post(action, { id });
        await loadDevices(); await render();
      } catch (e) { fail(e); }
    };
    const rotate = id => async key => {
      try { await post('rotate', { id, key }); await render(); } catch (e) { fail(e); }
    };
    const rename = x => async name => {
      try { await post('rename', { id: x.id, name }); await loadDevices(); await render(); } catch (e) { fail(e); }
    };
    const totalBox = (x, c) => {
      const box = el('input', { type: 'checkbox', on: { change: async e => {
        try { await post('channel', { id: x.id, channel: c.index, total: e.target.checked }); } catch (err) { fail(err); }
      } } });
      box.checked = c.total;
      return el('label', { class: 'check' }, box, `${c.name} nel totale${c.on ? '' : ' (spenta)'}`);
    };
    const move = x => {
      if (d.houses.length < 2) return null;
      const button = iconButton('move', 'Sposta', { click: () => {
        const pick = el('select', { 'aria-label': `Sposta ${x.name} in un’altra casa`, on: { change: async e => {
          try { await post('move', { id: x.id, house: e.target.value }); await loadDevices(); await render(); } catch (err) { fail(err); }
        } } }, el('option', { value: '' }, 'Sposta in…'), ...d.houses.filter(h => String(h.id) !== houseSelect.value).map(h => el('option', { value: h.id }, h.name)));
        const row = swapIn(button, pick, el('button', { class: 'ghost', on: { click: () => row.replaceWith(button) } }, 'Annulla'));
        pick.focus();
      } });
      return button;
    };
    // Firmware as the device declares it: the panel never hosts nor knows the firmware, it only passes the request
    // on in the reply to the next send, and the device installs only the version whose signature it checked.
    const firmwareCell = x => {
      if (!x.fw) return [el('span', { class: 'muted' }, 'Non dichiarato')];
      const info = [x.model, x.rssi ? `${x.rssi} dBm` : null].filter(Boolean).join(' · ');
      const out = [el('div', null, x.fw), info ? el('div', { class: 'muted' }, info) : null];
      if (x.queued && x.queued !== x.fw) out.push(el('div', { class: 'muted' }, `${x.queued} in coda: si installa al prossimo invio`));
      else if (x.fwNew) out.push(el('div', null, `Disponibile ${x.fwNew} `, el('button', { class: 'ghost', type: 'button', on: { click: async () => {
        try { await post('fw_update', { id: x.id }); await render(); } catch (e) { fail(e); }
      } } }, 'Aggiorna')));
      return out.filter(Boolean);
    };
    const row = x => el('tr', null,
      el('td', { class: 'wrap' }, el('strong', null, x.name), el('div', { class: 'muted' }, `${deviceType(x.id)} · ${x.id}`)),
      el('td', null, x.enabled ? 'Accettato' : 'Sospeso'),
      el('td', null, x.last ? new Date(x.last * 1000).toLocaleString('it-IT') : 'Mai'),
      el('td', { class: 'wrap' }, ...firmwareCell(x)),
      el('td', { class: 'wrap' }, ...(x.channels.length ? x.channels.filter(c => c.on).map(c => totalBox(x, c)) : [el('span', { class: 'muted' }, 'Dopo il primo invio')])),
      el('td', null, el('div', { class: 'actions icons' },
        editButton(['rename', 'Rinomina'], { maxlength: '40', 'aria-label': 'Nuovo nome del dispositivo' }, x.name, rename(x)), move(x),
        iconButton(x.enabled ? 'pause' : 'play', x.enabled ? 'Sospendi' : 'Riattiva', { click: act('toggle', x.id) }),
        // Read by the site from Shelly Cloud: nobody sends it signed, so it has no code to change.
        x.site ? null : editButton(['key', 'Codice'], { maxlength: '64', autocomplete: 'off', placeholder: 'Nuovo codice', 'aria-label': 'Nuovo codice del dispositivo' }, '', rotate(x.id)),
        confirmButton(['trash', 'Rimuovi'], 'I dati già salvati restano nella casa.', act('remove', x.id)))));
    const types = [...new Set(d.devices.map(x => deviceType(x.id)))].sort((a, b) => a.localeCompare(b, 'it'));
    if (!types.includes(deviceView.type)) deviceView.type = '';
    const body = el('tbody');
    const count = el('p', { class: 'muted', role: 'status' });
    const draw = () => {
      const list = d.devices.filter(x => !deviceView.type || deviceType(x.id) === deviceView.type)
        .sort((a, b) => a.name.localeCompare(b.name, 'it', { sensitivity: 'base' }) * (deviceView.order === 'az' ? 1 : -1));
      body.replaceChildren(...list.map(row));
      count.textContent = list.length === d.devices.length ? '' : `${list.length} di ${d.devices.length} dispositivi`;
    };
    const choose = (key, options) => {
      const pick = el('select', { on: { change: e => { deviceView[key] = e.target.value; draw(); } } }, ...options.map(([v, t]) => el('option', { value: v }, t)));
      pick.value = deviceView[key];
      return pick;
    };
    const filters = el('div', { class: 'dates' },
      el('label', null, 'Tipo ', choose('type', [['', 'Tutti i tipi'], ...types.map(t => [t, t])])),
      el('label', null, 'Ordine ', choose('order', [['az', 'Nome A → Z'], ['za', 'Nome Z → A']])));
    draw();
    const id = el('input', { placeholder: 'shellyem-777716', required: '', 'aria-label': 'ID dispositivo' });
    const name = el('input', { placeholder: 'Quadro casa', 'aria-label': 'Nome' });
    const code = el('input', { placeholder: 'Codice dispositivo', required: '', maxlength: '64', autocomplete: 'off', 'aria-label': 'Codice dispositivo' });
    const add = el('form', { class: 'dates', on: { submit: async e => {
      e.preventDefault();
      try { await post('add', { house: houseSelect.value, id: id.value.trim().toLowerCase(), name: name.value, key: code.value }); await loadDevices(); await render(); }
      catch (err) { fail(err); }
    } } }, id, name, code, el('button', null, 'Autorizza'));
    // Closed once the house has devices; opens by itself while the house is still empty.
    const authorize = el('details', { class: 'box fold' }, el('summary', null, el('h2', null, `Autorizza un dispositivo in ${houseName()}`)),
      el('p', { class: 'muted' }, 'ID e codice si leggono nella pagina dello Shelly.'), add);
    authorize.open = !d.devices.length;
    const parts = [housesBox(d.houses), authorize, await cloudSummary(), el('details', { class: 'box fold', open: '' }, el('summary', null, el('h2', null, `Dispositivi di ${houseName()}`)),
      ...(d.devices.length ? [filters, count, el('div', { class: 'scroll' }, el('table', { class: 'devices' },
        el('thead', null, el('tr', null, ...['Dispositivo', 'Stato', 'Ultimo dato', 'Firmware', 'Nel totale', ''].map(h => el('th', { scope: 'col' }, h)))), body))] : [el('p', { class: 'muted' }, 'Nessun dispositivo autorizzato.')]),
      message)];
    if (d.rejected.length) {
      parts.push(el('div', { class: 'box' }, el('h2', null, 'Tentativi rifiutati'), table(['Dispositivo', 'Motivo', 'Ultimo', 'Volte', ''],
        d.rejected.map(r => [r.id, r.reason, new Date(r.t * 1000).toLocaleString('it-IT'), String(r.count),
          el('div', { class: 'actions' }, el('button', { class: 'ghost', on: { click: act('forget', r.id) } }, 'Ignora'))]))));
    }
    return parts;
  },
  async account() {
    const current = el('input', { type: 'password', autocomplete: 'current-password', 'aria-label': 'Password attuale', placeholder: 'Password attuale', required: '' });
    const next = el('input', { type: 'password', autocomplete: 'new-password', minlength: '10', 'aria-label': 'Nuova password', placeholder: 'Nuova password', required: '' });
    const done = el('p', { role: 'status' });
    const d = await api('houses', {});
    const parts = [el('div', { class: 'box' }, el('h2', null, 'Cambia password'), el('p', { class: 'muted' }, `Sei entrato come ${d.user}.`), el('form', { class: 'dates', on: { submit: async e => {
      e.preventDefault();
      try { await post('password', { current: current.value, next: next.value }); current.value = next.value = ''; done.textContent = 'Password aggiornata.'; done.className = ''; }
      catch (err) { done.textContent = err.message; done.className = 'error'; }
    } } }, current, next, el('button', null, 'Aggiorna')), done)];
    parts.push(await alertsBox());
    if (admin) parts.push(await accountsBox());
    return parts;
  },
};
function bridgeRam(kb) {
  return kb >= 1024 ? [fmt(kb / 1024, 1), 'MB'] : [fmt(kb, 0), 'KB'];
}

// Bridge Matter: the state it sends every minute and what changed, newest first.
async function bridgeView(dev) {
  const d = await api('bridge', { dev });
  if (!d.t) return [el('div', { class: 'box' }, 'In attesa del primo stato: attiva il sito nella pagina del bridge, Sistema.')];
  const s = d.state, age = d.now - d.t, when = new Date(d.t * 1000).toLocaleTimeString('it-IT');
  const up = s.up < 3600 ? `${Math.round(s.up / 60)} min` : s.up < 172800 ? `${fmt(s.up / 3600, 1)} ore` : `${fmt(s.up / 86400, 1)} giorni`;
  const tiles = [tile('Versione', s.fw), tile('Acceso da', up),
    tile('RAM libera', ...bridgeRam(s.ram), s.min > 0 ? `minima ${bridgeRam(s.min).join(' ')}` : null),
    ...(s.rssi < 0 ? [tile('Wi-Fi', s.rssi, 'dBm')] : []),
    tile('Abbinamenti', s.fab, null, s.fab ? null : 'nessuno: Alexa non lo vede'),
    tile('Dispositivi', s.dev, null, s.off.length ? `${s.off.length} non rispondono` : 'tutti raggiungibili'),
    ...(s.tot != null ? [tile('Consumo casa', s.tot, 'W', (s.shed || []).length ? `limite ${s.lim} W · staccati: ${s.shed.join(', ')}` : `limite ${s.lim} W`, s.tot > s.lim ? 'warn' : null)] : [])];
  const online = age < OFFLINE_AFTER && !d.quiet;
  const parts = [];
  if (s.d && s.d.length) parts.push(...bridgeControls(dev, s.d, d, online));
  parts.push(el('div', { class: 'tiles' }, ...tiles), el('p', { class: `status ${online ? 'ok' : 'off'}` },
    online ? `In linea · ultimo stato alle ${when}` : `Nessuna notizia da ${Math.round(age / 60)} minuti · ultimo stato alle ${when}`));
  if (s.off.length) parts.push(el('div', { class: 'box' }, el('h2', null, 'Non rispondono'),
    table(['Dispositivo', 'Da'], s.off.map(o => [o.n, o.s < 3600 ? `${Math.round(o.s / 60)} min` : `${fmt(o.s / 3600, 1)} ore`]))));
  if (s.err) parts.push(el('div', { class: 'box' }, el('h2', null, 'Ultimo avviso nel log'), el('p', { class: 'muted' }, s.err)));
  parts.push(eventsBox(d.events));
  return parts;
}
// Kept across the automatic refresh: open or closed, chosen type, how many rows.
const eventView = { open: false, type: '', rows: 20 };
const EVENT_TYPES = [['', 'Tutti'], ['bridge', 'Bridge'], ['dev', 'Dispositivi'], ['load', 'Carichi'], ['cmd', 'Comandi']];
function eventType(text) {
  if (text.startsWith('Comando dal sito')) return 'cmd';
  if (text.startsWith('Carico ')) return 'load';
  if (/ non risponde da | di nuovo raggiungibile$/.test(text)) return 'dev';
  return 'bridge';
}
function eventsBox(events) {
  const body = el('div'), count = el('span', { class: 'muted' });
  const draw = () => {
    const list = events.filter(e => !eventView.type || eventType(e.text) === eventView.type), shown = list.slice(0, eventView.rows);
    count.textContent = `(${list.length})`;
    body.replaceChildren(list.length
      ? table(['Quando', 'Cosa'], shown.map(e => [new Date(e.t * 1000).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' }), e.text]))
      : el('p', { class: 'muted' }, 'Nessun evento.'),
      ...(list.length > shown.length ? [el('button', { class: 'ghost', on: { click: () => { eventView.rows += 20; draw(); } } }, `Mostra altri (${list.length - shown.length})`)] : []));
  };
  const pick = el('select', { 'aria-label': 'Tipo di evento', on: { change: e => { eventView.type = e.target.value; eventView.rows = 20; draw(); } } },
    ...EVENT_TYPES.map(([v, t]) => el('option', { value: v }, t)));
  pick.value = eventView.type;
  const box = el('details', { class: 'box fold', on: { toggle: () => { eventView.open = box.open; } } },
    el('summary', null, el('h2', null, 'Eventi'), count), el('div', { class: 'dates' }, el('label', null, 'Tipo ', pick)), body);
  box.open = eventView.open;
  draw();
  return box;
}
// Commands go through the bridge: it reads them in the reply to its state, every few seconds while this view is open.
const BRIDGE_VIRTUAL = [5, 6, 7];
const COMMAND_STATES = { attesa: 'in attesa', inviato: 'inviato', eseguito: 'eseguito', fallito: 'non riuscito', scaduto: 'scaduto: il bridge non l’ha ritirato' };
// Condizionatori del bridge (Pi 0.7.6, kind 11): «modo,gradi» voluti; il sito li accende e li spegne soltanto.
const AC_MODES = { auto: 'Automatico', freddo: 'Raffresca', caldo: 'Riscalda', ventola: 'Ventola', deumidifica: 'Deumidifica' };
function acText(cur, clima) {
  const [mode, deg] = String(clima || '').split(',');
  if (!(cur > 0)) return 'Spento';
  return [AC_MODES[mode] || 'Acceso', mode !== 'ventola' && mode !== 'deumidifica' && deg ? `${deg}°` : null].filter(Boolean).join(' ');
}
function bridgeState(k, cur, ok, closed, clima) {
  if (k === 10) return ok ? 'Sensore' : 'non risponde';
  if (k === 11) return ok ? acText(cur, clima) : 'non risponde';
  if (k === 9) return ok ? (cur ? 'Chiuso' : 'Aperto') : 'non risponde';
  if (k === 4) return closed ? 'Chiuso' : 'Aperto';
  if (!BRIDGE_VIRTUAL.includes(k) && !ok) return 'non risponde';
  if (k === 1) return cur < 0 ? '–' : cur ? `aperta ${cur}%` : 'chiusa';
  if (k === 8) return cur ? 'aperto' : 'chiuso';
  return cur > 0 ? 'Acceso' : 'Spento';
}
function bridgeButtons(k, cur, closed) {
  if (k === 1) return [[100, 'Apri'], [-1, 'Stop'], [0, 'Chiudi']];
  if (k === 8) return [[100, 'Apri'], [0, 'Chiudi']];
  if (k === 5) return [[1, 'Prova']];
  if (k === 4) return [[closed ? 0 : 1, closed ? 'Apri' : 'Chiudi']];
  if (k === 9 || k === 10) return [];
  return [[cur > 0 ? 0 : 1, cur > 0 ? 'Spegni' : 'Accendi']];
}
// Rows clicked in the last half minute show how their command is going, next to the state.
const bridgeSent = {};
const typing = () => document.activeElement && (document.activeElement.classList.contains('pct') || document.activeElement.type === 'range');
function bridgeNote(dev, i, commands) {
  const sent = bridgeSent[`${dev}:${i}`];
  if (!sent || Date.now() - sent.at > 40000) return null;
  const c = commands.find(x => x.q === sent.q && x.i === i);
  if (!c || c.state === 'attesa' || c.state === 'inviato') return ['… invio', 'muted', true];
  if (c.state === 'eseguito') return ['✓ fatto', 'ok', false];
  return [COMMAND_STATES[c.state] || c.state, 'error', false];
}
// The saved order first, rooms in the house's order; places the bridge added since then go last, outside any room.
function bridgeOrder(list, layout, rooms) {
  const order = layout.filter(([i]) => list.some(x => x[0] === i)).map(([i, room, shown]) => [i, rooms.some(r => r.id === room) ? room : null, shown === undefined ? null : shown]);
  for (const x of list) if (!order.some(([i]) => i === x[0])) order.push([x[0], null, null]);
  return order;
}
let bridgeArranging = false;
function bridgeControls(dev, list, d, online) {
  const commands = d.commands, rooms = d.rooms || [];
  const done = el('p', { role: 'status' });
  const fail = err => { done.textContent = err.message; done.className = 'error'; };
  const send = (i, v) => async e => {
    if (e) e.preventDefault();
    const b = e && e.submitter || e && e.currentTarget;
    if (b && b.tagName === 'BUTTON') { b.disabled = true; b.textContent = '…'; }
    try {
      const { q } = await post('bridge_cmd', { dev, i, v });
      bridgeSent[`${dev}:${i}`] = { q, at: Date.now() }; done.textContent = ''; done.className = '';
      if (tab === 'live' && select.value === dev && !typing() && !bridgeArranging) render();
    } catch (err) { fail(err); if (b) b.disabled = false; }
  };
  const percent = (i, cur, busy) => {
    const n = el('input', { type: 'number', class: 'pct', min: '0', max: '100', step: '1', required: '', value: cur >= 0 ? String(cur) : '', 'aria-label': 'Apertura in percentuale' });
    return el('form', { class: 'pct-form', on: { submit: e => { n.blur(); send(i, Math.max(0, Math.min(100, Math.round(Number(n.value)))))(e); } } }, n, '%', el('button', busy ? { class: 'ghost', disabled: '' } : { class: 'ghost' }, 'Vai'));
  };
  const order = bridgeOrder(list, d.layout || [], rooms);
  const save = async () => { try { await post('bridge_layout', { dev, items: order }); await render(); } catch (err) { fail(err); } };
  const shift = (n, up) => () => {
    // Moves past the nearest place in the same room, the only neighbours on screen.
    const room = order[n][1];
    let m = n + (up ? -1 : 1);
    while (m >= 0 && m < order.length && order[m][1] !== room) m += up ? -1 : 1;
    if (m < 0 || m >= order.length) return;
    [order[n], order[m]] = [order[m], order[n]];
    save();
  };
  const row = n => {
    const [i, k, name, cur, ok, closed] = list.find(x => x[0] === order[n][0]);
    if (bridgeArranging) {
      const room = el('select', { 'aria-label': `Stanza di ${name}`, on: { change: () => { order[n][1] = room.value ? Number(room.value) : null; order.push(...order.splice(n, 1)); save(); } } },
        el('option', { value: '' }, 'Senza stanza'), ...rooms.map(r => el('option', r.id === order[n][1] ? { value: String(r.id), selected: '' } : { value: String(r.id) }, r.name)));
      // Shown unless chosen otherwise or already sent by the device itself under the same name.
      const hidden = (d.hidden || []).includes(i), shown = el('input', { type: 'checkbox', 'aria-label': `${name} nella dashboard`, on: { change: () => { order[n][2] = shown.checked; save(); } } });
      shown.checked = !hidden;
      return [name, room, el('div', { class: 'actions icons' },
        el('label', { class: 'check', title: hidden && order[n][2] === null ? 'Nascosto da solo: lo stesso Shelly manda già i suoi dati' : '' }, shown, hidden && order[n][2] === null ? 'In dashboard (già presente)' : 'In dashboard'),
        iconButton('up', 'Su', { click: shift(n, true) }), iconButton('down', 'Giù', { click: shift(n, false) }))];
    }
    const note = online ? bridgeNote(dev, i, commands) : null;
    const busy = !online || (note && note[2]);
    const buttons = bridgeButtons(k, cur, closed).map(([v, label]) => el('button', busy ? { class: 'ghost', disabled: '' } : { class: 'ghost', on: { click: send(i, v) } }, label));
    return [name, el('span', null, bridgeState(k, cur, ok, closed), note ? el('span', { class: note[1] }, ' ' + note[0]) : null),
      el('div', { class: 'actions' }, k === 1 && ok ? percent(i, cur, busy) : null, ...buttons)];
  };
  const head = bridgeArranging ? ['Dispositivo', 'Stanza', ''] : ['Dispositivo', 'Stato', ''];
  const groups = [...rooms.map(r => [r.name, r.id]), [rooms.length ? 'Senza stanza' : '', null]]
    .map(([title, id]) => [title, order.map((x, n) => x[1] === id ? n : -1).filter(n => n >= 0)])
    .filter(([, ns]) => ns.length);
  const sections = groups.flatMap(([title, ns]) => [title && groups.length > 1 ? el('h3', null, title) : null, table(head, ns.map(row), 'cmds')]);
  const last = commands.slice(0, 5).map(c => {
    const target = list.find(x => x[0] === c.i);
    return `${new Date(c.t * 1000).toLocaleTimeString('it-IT')} ${target ? target[2] : '#' + c.i} → ${c.v}: ${COMMAND_STATES[c.state] || c.state}`;
  });
  const toggle = el('button', { class: `ghost icon small${bridgeArranging ? ' sel' : ''}`, title: bridgeArranging ? 'Fine' : 'Ordina', on: { click: () => { bridgeArranging = !bridgeArranging; render(); } } },
    icon(bridgeArranging ? 'done' : 'arrange'), el('span', null, bridgeArranging ? 'Fine' : 'Ordina'));
  const roomRun = (action, room) => async value => {
    try { await post(action, { house: houseSelect.value, room, name: value }); await render(); } catch (err) { fail(err); }
  };
  const name = el('input', { placeholder: 'Soggiorno', maxlength: '40', required: '', 'aria-label': 'Nome della nuova stanza' });
  const add = el('form', { class: 'dates', on: { submit: async e => {
    e.preventDefault();
    try { await post('room_add', { house: houseSelect.value, name: name.value }); await render(); } catch (err) { fail(err); }
  } } }, name, el('button', null, 'Aggiungi stanza'));
  if (!bridgeArranging) return matterBoard(dev, list, d, online, order, toggle);
  return [el('div', { class: 'box' }, el('div', { class: 'boxhead' }, el('h2', null, 'Comandi'), el('div', { class: 'actions icons' }, toggle)),
    online || bridgeArranging ? null : el('p', { class: 'error' }, 'Il bridge non è in linea: i comandi non partirebbero.'),
    bridgeArranging ? el('p', { class: 'muted' }, 'Scegli la stanza di ogni dispositivo e spostalo con Su e Giù: si salva da solo. Le stanze sono quelle della casa. Chi è già in casa come dispositivo che manda i suoi dati (stesso nome o stesso Shelly) resta fuori dalla dashboard; puoi cambiarlo con la casella.') : null,
    bridgeArranging ? add : null, bridgeArranging && rooms.length ? el('div', { class: 'roomlist' }, ...rooms.map(r => el('div', { class: 'row' }, el('span', { class: 'grow' }, r.name),
      el('div', { class: 'actions icons' },
        editButton(['rename', 'Rinomina'], { maxlength: '40', 'aria-label': 'Nuovo nome della stanza' }, r.name, roomRun('room_rename', r.id)),
        confirmButton(['trash', 'Elimina'], 'I dispositivi della stanza restano, senza stanza.', roomRun('room_remove', r.id)))))) : null,
    done, ...sections, ...(bridgeArranging ? [] : last.map(line => el('p', { class: 'muted' }, line))))];
}
// The bridge view draws the bridge page itself: same icons, colours, tiles and controls (Pi 0.2.16 sends icon, watts and room).
const MATTER_PATHS = ['', BULB_SOLID, 'M8 3h8l3 8H5zM12 11v9M8 21h8',
  PLUG_SOLID,'M8 7h8a5 5 0 0 1 0 10H8A5 5 0 0 1 8 7zM8 9.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5z',
  'M12 10.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3zM12 10.5C11 6 12 3 14.5 3s2.5 4-1.2 8M13.4 12.6c4.4 1.4 6.4 3.6 5.2 5.8s-4.6 1-6.2-4.8M10.6 12.6c-3.4 3-6.4 3.6-7.6 1.4s1.4-4.2 7.6-3',
  'M3 5h18v12H3zM8 21h8M12 17v4', SHUTTER_SLATS,'M3 3h18M6 3c0 6 1.5 12 4 18H5M18 3c0 6-1.5 12-4 18h5',
  'M3 21V9l9-6 9 6v12M7 21v-9h10v9M7 15h10M7 18h10', 'M3 20V6M21 20V6M3 9h18M3 17h18M7.5 9v8M12 9v8M16.5 9v8', 'M6 21V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17M4 21h16M14.5 12h.01',
  'M5 3h14v18H5zM12 3v18M5 12h14', 'M4 5h6v14H4zM14 8h6v8h-6z', 'M3 10v4h3l7 4V6l-7 4zM16 9a4 4 0 0 1 0 6M18.5 6.5a7.5 7.5 0 0 1 0 11',
  'M6 16v-5a6 6 0 0 1 12 0v5l2 2H4zM10 21h4', 'M4 9h12v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5zM16 10h2a2 2 0 0 1 0 4h-2M8 3v3M12 3v3',
  'M5 3h14v18H5zM5 7h14M12 10a4 4 0 1 0 0 8a4 4 0 1 0 0-8zM8 5h.01', 'M4 7h16v10H4zM8 7v10M12 7v10M16 7v10M6 17v3M18 17v3', 'M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z',
  'M12 3v8M7.5 6.2a7 7 0 1 0 9 0', 'M4 14h16v6H4zM8 17h.01M12 17h.01M8.5 10.5a5 5 0 0 1 7 0M5.5 7.5a9.5 9.5 0 0 1 13 0', 'M14 14.76V3.5a2.5 2.5 0 0 0-5 0v11.26a4.5 4.5 0 1 0 5 0z',
  'M3 5h18v7H3zM6 9.5h12M8 15c0 2-1 3.5-2 5M12 15v5M16 15c0 2 1 3.5 2 5'];
const MATTER_DEF = { 1: 7, 2: 3, 3: 1, 4: 13, 5: 14, 6: 4, 7: 1, 8: 9, 9: 13, 10: 22, 11: 23 };
const MATTER_COL = { 1: '#3a86ff', 8: '#3a86ff', 3: '#f5b400', 7: '#f5b400', 4: '#ff9500', 5: '#ff9500', 9: '#ff9500', 11: '#2a9fd6' };
// Firmware model names as on the bridge page (Pi 0.2.22).
const MATTER_MODELS = { Shelly1: 'Shelly 1', Shelly1L: 'Shelly 1L', Shelly1PM: 'Shelly 1PM', Shelly25: 'Shelly 2.5', ShellyEM: 'Shelly EM', ShellyPlugS: 'Shelly Plug S',
  ShellyPlus1: 'Shelly Plus 1', ShellyPlus2PM: 'Shelly Plus 2PM', BlitzwolfSHP6: 'BlitzWolf SHP6', HouzetekSAP402: 'Houzetek SAP402',
  SonoffPOW: 'Sonoff POW', SonoffPOWR2: 'Sonoff POW R2', GosundSP111: 'Gosund SP111',
  'Casa Lite SHP6': 'BlitzWolf SHP6 (Casa Lite)', 'Casa Lite PSF': 'Sonoff PSF-B01 (Casa Lite)', 'Casa lite TH': 'Sonoff TH (Casa Lite)' };
const MATTER_UPDATE = 1000; // command value: the bridge updates the firmware of that device
const UPDATE_TEXT = { coda: 'Aggiornamento in coda sul bridge', corso: 'Aggiornamento in corso…', ok: 'Firmware aggiornato',
  errore: 'Aggiornamento non riuscito: il motivo è nel registro del bridge', annullato: 'Aggiornamento annullato' };
const MATTER_KIND = { 1: 'Tapparella', 2: 'Presa', 3: 'Luce', 4: 'Contatto', 5: 'Comando annuncio', 6: 'Presa virtuale', 7: 'Luce virtuale', 8: 'Garage', 9: 'Contatto Shelly', 10: 'Sensore temperatura', 11: 'Condizionatore' };
const matterVirtual = k => [4, 5, 6, 7].includes(k);
function matterSvg(x, size) {
  const d = MATTER_PATHS[x.icon && MATTER_PATHS[x.icon] ? x.icon : MATTER_DEF[x.k]] || MATTER_PATHS[1];
  const solid = SOLID_PATHS.includes(d);
  const svg = svgEl('svg', solid ? { viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'currentColor', 'aria-hidden': 'true' }
    : { viewBox: '0 0 24 24', width: String(size), height: String(size), fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  svg.append(svgEl('path', solid ? { d, 'fill-rule': 'evenodd' } : { d }));
  return svg;
}
function matterActive(x) {
  if (x.k === 4) return x.closed;
  if (x.k === 9) return x.ok && !x.cur;
  return (matterVirtual(x.k) || x.ok) && x.cur > 0;
}
function matterState(x) {
  if (x.k === 10) return x.ok ? 'Sensore' : 'non risponde'; // bridge Pi 0.6.1: la sonda di uno Shelly, i valori seguono
  if (x.k === 11) return x.ok ? acText(x.cur, x.clima) : 'non risponde';   // la temperatura che segue è quella della stanza
  if (x.k === 9) return x.ok ? (x.cur ? 'Chiuso' : 'Aperto') : 'non risponde';
  if (x.k === 4) return x.closed ? 'Chiuso' : 'Aperto';
  if (matterVirtual(x.k)) return x.cur > 0 ? 'Acceso' : 'Spento';
  if (!x.ok) return 'non risponde';
  if (x.k === 8) return x.cur === 100 ? 'Aperto' : x.cur === 0 ? 'Chiuso' : 'In movimento';
  return x.k === 1 ? `${x.cur}% aperta` : x.cur ? 'Acceso' : 'Spento';
}
// Watts, signal and climate where the device has them, in the order of the bridge page: "98 W · -61 dBm · 21,5° 45%".
function matterExtra(x) {
  if (!x.ok) return [];
  const parts = [];
  if (x.w >= 0) parts.push(`${x.w} W`);
  if (x.rssi !== null) parts.push(`${x.rssi} dBm${x.weak === 2 ? ' scarso' : x.weak === 1 ? ' debole' : ''}`);
  const climate = [];
  if (x.t > -32768) climate.push(`${x.k === 11 ? 'stanza ' : ''}${fmt(x.t / 10, 1)}°`);
  if (x.h > -32768) climate.push(`${Math.round(x.h / 10)}%`);
  if (climate.length) parts.push(climate.join(' '));
  return parts;
}
const matterQuick = x => x.k === 4 ? (x.closed ? 0 : 1) : x.k === 5 ? 1 : x.k === 1 || x.k === 8 ? (x.cur > 0 ? 0 : 100) : (x.cur > 0 ? 0 : 1);
// The chosen state shows at once and stays until the bridge confirms it, 8 s at most (as on the bridge page).
const matterHold = {};
function matterHeld(dev, x) {
  const h = matterHold[`${dev}:${x.i}`];
  if (!h) return x;
  if (Date.now() > h.until || (x.k === 4 ? x.closed === !!h.v : (x.cur > 0) === (h.v > 0))) { delete matterHold[`${dev}:${x.i}`]; return x; }
  return x.k === 4 ? { ...x, closed: !!h.v } : x.k === 5 ? x : { ...x, cur: h.v < 0 ? x.cur : h.v };
}
let bridgeSheet = null;
document.addEventListener('keydown', e => { if (e.key === 'Escape' && bridgeSheet) { bridgeSheet = null; render(); } });
function matterBoard(dev, list, d, online, order, toggle) {
  const done = el('p', { role: 'status' });
  const items = list.map(r => matterHeld(dev, { i: r[0], k: r[1], name: r[2], cur: r[3], ok: !!r[4], closed: !!r[5], icon: r[7] || 0, w: r.length > 8 ? r[8] : -1, room: r.length > 9 ? r[9] : null,
    t: r.length > 10 ? r[10] : -32768, h: r.length > 11 ? r[11] : -32768, rssi: r.length > 12 && r[12] < 0 ? r[12] : null,
    model: r[13] || '', fw: r[14] || '', fwNew: r[15] || '', weak: r[16] || 0, upd: r[17] || '', ch: r.length > 18 ? r[18] : null, clima: r[19] || '' }));
  const send = (x, v) => async () => {
    if (!online) return;
    if (v !== MATTER_UPDATE) matterHold[`${dev}:${x.i}`] = { v, until: Date.now() + 8000 };
    render();
    try {
      const { q } = await post('bridge_cmd', { dev, i: x.i, v });
      bridgeSent[`${dev}:${x.i}`] = { q, at: Date.now() };
    } catch (err) { delete matterHold[`${dev}:${x.i}`]; done.textContent = err.message; done.className = 'error'; render(); }
  };
  const open = x => () => { bridgeSheet = { dev, i: x.i }; render(); };
  const sub = x => {
    const parts = [matterState(x), ...matterExtra(x)];
    const note = online ? bridgeNote(dev, x.i, d.commands) : null;
    return el('div', { class: 'mts' }, parts.join(' · '), note ? el('span', { class: note[1] }, ' ' + note[0]) : null);
  };
  const tileOf = x => {
    const off = !online || (!matterVirtual(x.k) && !x.ok);
    const ic = el('button', { class: 'mic', type: 'button', 'aria-label': `Comando rapido: ${x.name}`, on: { click: e => { e.stopPropagation(); x.k === 9 || x.k === 10 ? open(x)() : send(x, matterQuick(x))(); } } }, matterSvg(x, 22));
    const t = el('div', { class: `mtile${online && matterActive(x) ? ' on' : ''}${off ? ' off' : ''}`, role: 'button', tabindex: '0', title: x.name,
      on: { click: open(x), keydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(x)(); } } } },
      ic, el('div', null, el('div', { class: 'mtn' }, x.name), sub(x)));
    t.style.setProperty('--c', MATTER_COL[x.k] || '#30b06e');
    return t;
  };
  // Rooms and order of the bridge page when the Pi sends them, otherwise the arrangement saved here.
  let groups;
  if (items.some(x => x.room !== null)) {
    const names = [];
    items.forEach(x => { if (!names.includes(x.room || '')) names.push(x.room || ''); });
    names.sort((a, b) => (a === '') - (b === ''));
    groups = names.map(n => [names.length > 1 || n ? n || 'Altri dispositivi' : '', items.filter(x => (x.room || '') === n)]);
  } else {
    const rooms = d.rooms || [], byI = new Map(items.map(x => [x.i, x]));
    groups = [...rooms.map(r => [r.name, r.id]), [rooms.length ? 'Senza stanza' : '', null]]
      .map(([title, id]) => [title, order.filter(o => o[1] === id).map(o => byI.get(o[0])).filter(Boolean)]).filter(([, xs]) => xs.length);
    if (groups.length === 1) groups[0][0] = '';
  }
  const board = el('div', { class: 'box mboard' }, el('div', { class: 'boxhead' }, el('h2', null, 'Dispositivi'), el('div', { class: 'actions icons' }, toggle)),
    online ? null : el('p', { class: 'error' }, 'Il bridge non è in linea: i comandi non partirebbero.'), done,
    ...groups.flatMap(([title, xs]) => [title ? el('h3', { class: 'mroom' }, title) : null, el('div', { class: 'mtiles' }, ...xs.map(tileOf))]));
  const parts = [board];
  const x = bridgeSheet && bridgeSheet.dev === dev ? items.find(y => y.i === bridgeSheet.i) : null;
  if (bridgeSheet && !x) bridgeSheet = null;
  if (x) {
    const close = () => { bridgeSheet = null; render(); };
    const btn = (v, label) => el('button', online ? { class: 'ghost', type: 'button', on: { click: send(x, v) } } : { class: 'ghost', type: 'button', disabled: '' }, label);
    const controls = [];
    if (x.k === 1) {
      controls.push(btn(100, 'Apri'), btn(-1, 'Ferma'), btn(0, 'Chiudi'));
    } else if (x.k === 8) controls.push(btn(100, 'Apri'), btn(0, 'Chiudi'));
    else if (x.k === 5) controls.push(btn(1, 'Prova'));
    else if (x.k === 4) controls.push(btn(x.closed ? 0 : 1, x.closed ? 'Apri' : 'Chiudi'));
    const big = el('span', { class: `mic big${online && matterActive(x) ? ' on' : ''}` }, matterSvg(x, 26));
    let bigCtl = null;
    if (x.k === 1) bigCtl = bigBar(x.cur < 0 ? 0 : x.cur, !online || !x.ok, v => send(x, v)(), `Apertura ${x.name}`);
    else if (x.k !== 9 && x.k !== 10) bigCtl = bigSwitch(online && matterActive(x), `${matterActive(x) ? 'Spegni' : 'Accendi'} ${x.name}`, !online || (!matterVirtual(x.k) && !x.ok), send(x, matterQuick(x)), matterSvg(x, 30));
    if (bigCtl) bigCtl.style.setProperty('--c', MATTER_COL[x.k] || '#30b06e');
    big.style.setProperty('--c', MATTER_COL[x.k] || '#30b06e');
    // Two lines as on the bridge: what it is in the house, then the device itself.
    const info = [MATTER_KIND[x.k] || 'Dispositivo', x.room, x.model && x.ch !== null ? `canale ${x.ch}` : null].filter(Boolean).join(' · ');
    const hw = [x.model ? MATTER_MODELS[x.model] || x.model : null, x.fw ? `Firmware ${x.fw}` : null].filter(Boolean).join(' · ');
    const busy = x.upd === 'coda' || x.upd === 'corso';
    const upd = [];
    if (x.fwNew && !busy) {
      upd.push(el('p', { class: 'mupd' }, 'Aggiornamento disponibile: ', el('b', null, `${x.fw} → ${x.fwNew}`), ' ',
        el('button', online && x.ok ? { class: 'ghost', type: 'button', on: { click: send(x, MATTER_UPDATE) } } : { class: 'ghost', type: 'button', disabled: '' }, 'Aggiorna')));
    }
    if (x.upd) upd.push(el('p', { class: x.upd === 'errore' ? 'error' : 'muted' }, UPDATE_TEXT[x.upd] || x.upd));
    const last = d.commands.filter(c => c.i === x.i).slice(0, 3).map(c => el('p', { class: 'muted' }, `${new Date(c.t * 1000).toLocaleTimeString('it-IT')} → ${c.v === MATTER_UPDATE ? 'aggiorna firmware' : c.v}: ${COMMAND_STATES[c.state] || c.state}`));
    const panel = el('div', { class: 'mpanel', role: 'dialog', 'aria-modal': 'true', 'aria-label': x.name, on: { click: e => e.stopPropagation() } },
      el('div', { class: 'mhead' }, big, el('div', { class: 'grow' }, el('div', { class: 'mtn' }, x.name), sub(x)),
        el('button', { class: 'mx', type: 'button', 'aria-label': 'Chiudi', on: { click: close } }, '✕')),
      bigCtl ? el('div', { class: 'cpc' }, bigCtl) : null,
      controls.length ? el('div', { class: 'mctl' }, ...controls) : null,
      el('div', { class: 'mmeta' }, el('div', { class: 'mmeta1' }, info), hw ? el('div', { class: 'mmeta2' }, hw) : null), ...upd, ...last);
    parts.push(el('div', { class: 'msheet', on: { click: close } }, panel));
  }
  return parts;
}
// Where the bridge alerts go, and the address an external scheduler calls to notice a silent bridge.
async function alertsBox() {
  const d = await api('alerts', {});
  const done = el('p', { role: 'status' });
  const say = (text, bad) => { done.textContent = text; done.className = bad ? 'error' : ''; };
  const email = el('input', { type: 'email', value: d.email, 'aria-label': 'Email per gli avvisi', placeholder: 'Email per gli avvisi' });
  const check = `${location.origin}${location.pathname.replace(/[^/]*$/, '')}controllo.php?t=${d.token}`;
  const run = (action, body, text) => async e => {
    if (e) e.preventDefault();
    try { await post(action, body ? body() : {}); say(text); if (action === 'alerts_token') await render(); } catch (err) { say(err.message, true); }
  };
  return el('div', { class: 'box' }, el('h2', null, 'Avvisi del bridge'),
    el('p', { class: 'muted' }, 'Una mail quando il bridge si riavvia, perde l’abbinamento, uno Shelly non risponde da 10 minuti o il bridge tace.'),
    el('form', { class: 'dates', on: { submit: run('alerts', () => ({ email: email.value }), 'Indirizzo salvato.') } }, email, el('button', null, 'Salva')),
    el('div', { class: 'actions' }, el('button', { type: 'button', on: { click: run('alerts_test', null, 'Mail di prova inviata.') } }, 'Invia una prova')),
    el('p', { class: 'muted' }, 'Per accorgersi di un bridge senza corrente o senza internet serve un controllo da fuori: su cron-job.org crea un lavoro ogni minuto con questo indirizzo (serve anche a leggere gli Shelly Cloud a pannello chiuso).'),
    el('p', null, el('code', null, check)),
    el('div', { class: 'actions' }, confirmButton('Nuovo indirizzo', 'Il vecchio indirizzo smetterà di funzionare. Continuare?', run('alerts_token', null, 'Indirizzo cambiato: aggiornalo su cron-job.org.'))),
    done);
}
// Shelly Cloud of the house: the site reads and switches the account's Shelly itself, no bridge needed.
// The key is sent once and never shown again.
async function cloudBox() {
  const d = await api('cloud', {});
  const message = el('p', { role: 'status' });
  const say = (text, bad) => { message.textContent = text; message.className = bad ? 'error' : 'muted'; };
  const run = (action, body, wait) => async e => {
    if (e && e.preventDefault) e.preventDefault();
    say(wait || 'Un momento…');
    try { await post(action, { house: houseSelect.value, ...(body ? body() : {}) }); await loadDevices(); await render(); } catch (err) { say(err.message, true); }
  };
  const server = el('input', { value: d.server || '', placeholder: 'shelly-49-eu.shelly.cloud', required: '', autocomplete: 'off', 'aria-label': 'Server Shelly Cloud' });
  const key = el('input', { type: 'password', placeholder: d.connected ? 'Nuova chiave' : 'Chiave', autocomplete: 'off', 'aria-label': 'Chiave di autorizzazione cloud' });
  if (!d.connected) key.required = true;
  const keyForm = el('form', { class: 'dates', on: { submit: run('cloud_save', () => ({ server: server.value, key: key.value }), 'Provo la chiave…') } },
    server, key, el('button', null, d.connected ? 'Salva' : 'Collega'));
  const where = el('p', { class: 'muted' }, 'Server e chiave: app Shelly → Impostazioni utente → «Chiave di autorizzazione cloud».');
  const head = el('summary', null, el('h2', null, `Shelly Cloud · ${houseName()}`));
  if (!d.connected) {
    return el('details', { class: 'box fold', open: '' }, head, el('p', null, 'Legge e comanda gli Shelly fuori casa senza il bridge.'), where, keyForm, message);
  }
  const ago = s => s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} ore`;
  // Tutti gli Shelly della casa li legge il bridge: il sito non chiede a Shelly, un suo vecchio errore non conta.
  const byBridge = cloudByBridge(d);
  const status = el('p', { class: `status ${d.error && !byBridge ? 'off' : 'ok'}` },
    byBridge ? `Collegato · ${d.server} · gli Shelly di questa casa li legge il bridge${d.bridge ? ` di ${d.bridge}` : ''} dal cloud`
      : d.error ? `${d.error} · ${d.server}` : `Collegato · ${d.server}${d.ok != null ? ` · letto ${ago(d.ok)} fa` : ''}`);
  const change = el('div', { hidden: '' }, where, keyForm);
  const buttons = el('div', { class: 'actions cloudbtn' },
    el('button', { class: 'ghost', type: 'button', on: { click: () => { change.hidden = !change.hidden; if (!change.hidden) key.focus(); } } }, 'Cambia chiave'),
    confirmButton('Scollega', 'La chiave verrà cancellata dal sito; gli Shelly aggiunti restano ma non verranno più letti.', run('cloud_forget')),
    el('span', { class: 'muted' }, 'La chiave non si rivede.'));
  // Pannello Shelly Cloud (08/12): gruppi per casa, poi i nuovi (prima quelli in linea), con la ricerca.
  const here = Number(houseSelect.value);
  const nameOf = id => (houses.find(h => Number(h.id) === id) || { name: 'Casa' }).name;
  // Non aggiunto: «Aggiungi» lo mette nel sito; «Metti in» lo sposta nel gruppo della casa solo per l'ordine; «Togli» lo riporta in «Da aggiungere».
  const group = async (x, to) => {
    say(to ? `Metto ${x.name} in ${nameOf(Number(to))}…` : `Tolgo ${x.name} dal gruppo…`);
    try { await post('cloud_group', { house: houseSelect.value, cid: x.id, to: Number(to) }); await render(); } catch (err) { say(err.message, true); }
  };
  const addTo = x => {
    const pick = el('select', { 'aria-label': `Casa per ${x.name}` }, ...houses.map(h => el('option', { value: h.id }, h.name)));
    pick.value = String(x.house ?? here);
    return el('span', { class: 'cloudadd' }, pick,
      el('button', { type: 'button', class: 'ghost', on: { click: () => group(x, pick.value) } }, 'Metti in'),
      x.house != null ? el('button', { type: 'button', class: 'ghost', on: { click: () => group(x, 0) } }, 'Togli') : null,
      el('button', { type: 'button', on: { click: async () => {
        say(`Aggiungo ${x.name} in ${nameOf(Number(pick.value))}…`);
        try { await post('cloud_add', { house: pick.value, cid: x.id }); await loadDevices(); await render(); } catch (err) { say(err.message, true); }
      } } }, 'Aggiungi'));
  };
  // Già in una casa: «Sposta in…» le altre case (come in Case e dispositivi; la stanza si azzera).
  const moveTo = x => houses.length < 2 || x.house == null ? null : el('select', { class: 'cloudmove', 'aria-label': `Sposta ${x.name} in un’altra casa`,
    on: { change: async e => {
      const to = e.target.value;
      if (!to) return;
      say(`Sposto ${x.name} in ${nameOf(Number(to))}…`);
      try { await post('move', { id: `cloud-${x.id}`, house: to }); await loadDevices(); await render(); } catch (err) { say(err.message, true); }
    } } }, el('option', { value: '' }, 'Sposta in…'), ...houses.filter(h => Number(h.id) !== x.house).map(h => el('option', { value: h.id }, h.name)));
  const stateOf = x => x.state === 'sito' ? el('span', { class: 'cloudadd' }, el('span', { class: 'muted' }, '✔ letto dal sito'), moveTo(x))
    : x.state === 'bridge' ? el('span', { class: 'cloudadd' }, el('span', { class: 'muted' }, `✔ lo legge il bridge${d.bridge ? ` di ${d.bridge}` : ''} dal cloud`), moveTo(x))
    : x.state === 'firmware' ? el('span', { class: 'muted' }, '✔ firmware Casa')
    : x.state === 'altrove' ? el('span', { class: 'muted' }, 'In un altro account')
    : addTo(x);
  const plain = t => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const byName = (a, b) => a.name.localeCompare(b.name, 'it');
  const groups = [
    ...houses.map(h => ({ key: `casa-${h.id}`, title: h.name, items: d.devices.filter(x => x.house === Number(h.id)) }))
      .sort((a, b) => (b.key === `casa-${here}`) - (a.key === `casa-${here}`)),
    { key: 'nuovi-on', title: 'Da aggiungere · in linea', items: d.devices.filter(x => !x.state && x.house == null && x.online !== false) },
    { key: 'nuovi-off', title: 'Da aggiungere · non in linea', items: d.devices.filter(x => !x.state && x.house == null && x.online === false) },
    { key: 'altrove', title: 'In un altro account', items: d.devices.filter(x => x.state === 'altrove') },
  ].filter(g => g.items.length);
  const opened = g => cloudFold[g.key] ?? (g.key === `casa-${here}` || g.key === 'nuovi-on');
  let searching = false;
  const boxes = groups.map(g => {
    const rows = g.items.sort(byName).map(x => el('div', { class: 'cloudrow', 'data-k': plain(`${x.name} ${x.model} ${x.id}`) },
      el('div', { class: 'grow' }, el('strong', null, x.name),
        el('div', { class: 'muted' }, [x.model, x.id, x.online == null ? null : x.online ? 'in linea' : 'non in linea', !x.state && x.house != null ? 'non nel sito' : null].filter(Boolean).join(' · ')),
        x.firmware && x.firmware !== x.name ? el('div', { class: 'muted' }, `Nel sito come «${x.firmware}»`) : null,
        x.dup ? el('div', { class: 'error' }, `Doppio: c’è già «${x.dup}» col firmware Casa. Togli questo da Case e dispositivi, o i consumi contano due volte.`) : null),
      stateOf(x)));
    const count = el('span', { class: 'muted' }, String(rows.length));
    const box = el('details', { class: 'cloudgroup' }, el('summary', null, el('span', { class: 'grow' }, g.title), count), el('div', { class: 'cloudlist' }, ...rows));
    box.open = opened(g);
    box.addEventListener('toggle', () => {
      if (searching) return;
      cloudFold[g.key] = box.open;
      try { localStorage.setItem('cloud-gruppi', JSON.stringify(cloudFold)); } catch (e) { /* Non ricordato: resta per questa visita. */ }
    });
    return { g, box, rows, count };
  });
  const none = el('p', { class: 'muted', hidden: '' }, 'Nessuno Shelly trovato.');
  const filter = () => {
    const q = plain(cloudSearch.trim());
    searching = true;
    let shown = 0;
    for (const b of boxes) {
      const n = b.rows.filter(r => { r.hidden = !!q && !r.dataset.k.includes(q); return !r.hidden; }).length;
      b.box.hidden = !n;
      b.count.textContent = q ? `${n} di ${b.rows.length}` : String(b.rows.length);
      b.box.open = q ? n > 0 : opened(b.g);
      shown += n;
    }
    none.hidden = !q || shown > 0;
    setTimeout(() => { searching = false; }, 0);
  };
  const search = el('input', { type: 'search', class: 'cloudsearch', placeholder: 'Cerca nome, modello o ID…', value: cloudSearch, autocomplete: 'off',
    'aria-label': 'Cerca tra gli Shelly dell’account', on: { input: e => { cloudSearch = e.target.value; filter(); } } });
  if (boxes.length) filter();
  // Without a list (the cloud did not give it) a device can still be added by its ID, from the app: Impostazioni dispositivo → Informazioni.
  const cid = el('input', { placeholder: 'ID cloud, es. 98cdac1f2e3a', maxlength: '16', autocomplete: 'off', 'aria-label': 'ID cloud del dispositivo' });
  const byId = el('form', { class: 'dates', on: { submit: run('cloud_add', () => ({ cid: cid.value.trim().toLowerCase() })) } }, cid, el('button', null, 'Aggiungi'));
  return el('div', { class: 'box' }, el('h2', null, `Shelly Cloud · chiave di ${houseName()}`), status, buttons, change,
    el('div', { class: 'cloudhead' }, el('h3', null, `Shelly dell’account (${d.devices.length})`),
      el('button', { class: 'ghost', type: 'button', on: { click: run('cloud_list', null, 'Leggo l’elenco…') } }, 'Aggiorna elenco')),
    boxes.length ? el('div', null, search, ...boxes.map(b => b.box), none)
      : el('div', null, el('p', { class: 'muted' }, d.listed == null ? 'Elenco non disponibile: aggiungi con l’ID dall’app Shelly (Impostazioni dispositivo → Informazioni).' : 'Nessuno Shelly nell’account.'), byId),
    message,
    el('p', { class: 'muted' }, '«Aggiungi» lo mette nella casa scelta; «Metti in» lo mette solo nel gruppo di quella casa, per ordine, senza aggiungerlo al sito. Quelli col firmware Casa sono già nel sito e stanno nella loro casa. Se il bridge manda già uno Shelly il sito non lo legge due volte. A pannello chiuso le letture continuano solo con il controllo da fuori ogni minuto (indirizzo in Account → Avvisi, su cron-job.org).'));
}
renders.cloud = async () => [await cloudBox()];
function cloudByBridge(d) {
  const mine = (d.devices || []).filter(x => x.house === Number(houseSelect.value) && (x.state === 'sito' || x.state === 'bridge'));
  return mine.length > 0 && mine.every(x => x.state === 'bridge');
}
// Riquadro corto in «Case e dispositivi»: stato della chiave della casa e il pulsante per il pannello Shelly Cloud.
async function cloudSummary() {
  const d = await api('cloud', {});
  const mine = d.connected ? d.devices.filter(x => x.house === Number(houseSelect.value) && x.state).length : 0;
  const byBridge = d.connected && cloudByBridge(d);
  const text = !d.connected ? 'Non collegato' : d.error && !byBridge ? d.error : `Collegato · ${mine} Shelly in questa casa${byBridge ? ', letti dal bridge' : ''}`;
  return el('div', { class: 'box cloudsum' }, el('div', { class: 'grow' }, el('h2', null, `Shelly Cloud · ${houseName()}`),
    el('p', { class: `status ${d.connected && (!d.error || byBridge) ? 'ok' : 'off'}` }, text)),
    el('button', { type: 'button', class: 'ghost', on: { click: () => { tab = 'cloud'; render(); } } }, icon('cloud'), ' Apri Shelly Cloud'));
}
const houseName = () => (houses.find(h => String(h.id) === houseSelect.value) || { name: 'Casa' }).name;
// Each account has its own houses; a house groups devices, totals, reports and its own price.
function housesBox(list) {
  const message = el('p', { role: 'status' });
  const fail = e => { message.textContent = e.message; message.className = 'error'; };
  const run = (action, body, then) => async value => {
    try { const r = await post(action, { ...body, name: value }); if (then) then(r); await loadHouses(); await loadDevices(); await render(); } catch (e) { fail(e); }
  };
  const rows = list.map(h => [el('strong', null, h.name), h.devices === 1 ? '1 dispositivo' : `${h.devices} dispositivi`,
    el('div', { class: 'actions icons' },
      String(h.id) === houseSelect.value ? el('span', { class: 'muted' }, 'Selezionata') : iconButton('open', 'Apri', { click: async () => { houseSelect.value = h.id; remember(); await loadDevices(); await render(); } }),
      editButton(['rename', 'Rinomina'], { maxlength: '40', 'aria-label': 'Nuovo nome della casa' }, h.name, run('house_rename', { house: h.id })),
      list.length > 1 ? confirmButton(['trash', 'Elimina'], h.devices ? 'Prima sposta o rimuovi i suoi dispositivi.' : 'Lo storico e i prezzi della casa verranno cancellati.', run('house_remove', { house: h.id })) : null)]);
  const name = el('input', { placeholder: 'Casa al mare', maxlength: '40', required: '', 'aria-label': 'Nome della nuova casa' });
  const add = el('form', { class: 'dates', on: { submit: e => { e.preventDefault(); run('house_add', {}, r => { houseSelect.dataset.next = r.house; })(name.value); } } },
    name, el('button', null, 'Crea casa'));
  return el('details', { class: 'box fold' }, el('summary', null, el('h2', null, 'Le tue case')), table(['Casa', 'Dispositivi', ''], rows, 'cards'), el('h3', null, 'Nuova casa'), add, message);
}
async function accountsBox() {
  const { accounts } = await api('accounts', {});
  const message = el('p', { role: 'status' });
  const fail = e => { message.textContent = e.message; message.className = 'error'; };
  const run = (action, body) => async value => {
    try { await post(action, { ...body, password: value }); message.textContent = 'Fatto.'; message.className = ''; await render(); } catch (e) { fail(e); }
  };
  const rows = accounts.map(a => [el('strong', null, a.name), `${a.houses === 1 ? '1 casa' : `${a.houses} case`} · ${a.devices === 1 ? '1 dispositivo' : `${a.devices} dispositivi`}`,
    el('div', { class: 'actions' },
      editButton('Nuova password', { type: 'password', minlength: '10', autocomplete: 'new-password', 'aria-label': `Nuova password per ${a.name}` }, '', run('account_password', { account: a.id })),
      a.id === 1 ? null : confirmButton('Elimina', 'Case, dispositivi e storico dell’account verranno cancellati.', run('account_remove', { account: a.id })))]);
  const name = el('input', { placeholder: 'Nome utente', maxlength: '64', required: '', autocomplete: 'off', 'aria-label': 'Nome utente del nuovo account' });
  const pass = el('input', { type: 'password', placeholder: 'Password (minimo 10 caratteri)', minlength: '10', required: '', autocomplete: 'new-password', 'aria-label': 'Password del nuovo account' });
  const add = el('form', { class: 'dates', on: { submit: async e => {
    e.preventDefault();
    try { await post('account_add', { name: name.value, password: pass.value }); await render(); } catch (err) { fail(err); }
  } } }, name, pass, el('button', null, 'Crea account'));
  return el('div', { class: 'box' }, el('h2', null, 'Account'),
    el('p', { class: 'muted' }, 'Ogni account entra con le sue credenziali e vede solo le proprie case e i propri dispositivi.'),
    table(['Utente', 'Contenuto', ''], rows, 'cards'), el('h3', null, 'Nuovo account'), add, message);
}
function remember() {
  try { localStorage.setItem('casa', houseSelect.value); } catch (e) { /* Private mode: the first house is fine. */ }
}
async function loadHouses() {
  const d = await api('houses', {});
  houses = d.houses; admin = d.admin;
  let wanted = houseSelect.dataset.next || houseSelect.value;
  delete houseSelect.dataset.next;
  if (!wanted) try { wanted = localStorage.getItem('casa') || ''; } catch (e) { wanted = ''; }
  houseSelect.replaceChildren(...houses.map(h => el('option', { value: h.id }, h.name)));
  if (houses.some(h => String(h.id) === String(wanted))) houseSelect.value = wanted;
  remember();
}
// A refresh never swaps the page under a finger: the new content waits until the press ends, or a tap would be lost.
let pressing = false, afterPress = null;
addEventListener('pointerdown', () => { pressing = true; }, true);
const released = () => { pressing = false; if (afterPress) { const run = afterPress; afterPress = null; setTimeout(run, 0); } };
addEventListener('pointerup', released, true);
addEventListener('pointercancel', released, true);
// The device sheets go straight under body: inside a glass box (backdrop-filter) «position: fixed» follows the box,
// not the screen, and the sheet opened far from the device (box 2400 px tall).
const sheetHost = document.body.appendChild(el('div', { id: 'sheets' }));
function show(parts) {
  const sheets = parts.flatMap(p => p.matches && p.matches('.msheet') ? [p] : p.querySelectorAll ? [...p.querySelectorAll('.msheet')] : []);
  content.replaceChildren(...parts.filter(p => !sheets.includes(p)));
  sheetHost.replaceChildren(...sheets);
}
async function render() {
  const token = ++renderToken;
  clearInterval(timer);
  if (tab !== 'live' || select.value !== TOTAL) arranging = false;
  if (tab !== 'live' || !devicePrefix(select.value).startsWith('casabridge')) bridgeArranging = false;
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  pageTitle();
  homeButton.classList.toggle('on', tab === 'live' && select.value === TOTAL);
  if (bridgeButton) bridgeButton.classList.toggle('on', tab === 'live' && bridgeIds.includes(select.value));
  if (tab !== 'live' || !bridgeIds.includes(select.value)) bridgeSheet = null;
  try {
    const parts = await renders[tab](select.value);
    if (token !== renderToken) return;
    if (pressing) afterPress = () => { if (token === renderToken) show(parts); };
    else show(parts);
  } catch (e) {
    if (token !== renderToken) return;
    show([el('div', { class: 'box error' }, e.message)]);
  }
  // No refresh while arranging: it would drop a tile in mid-drag.
  if (tab === 'clim') {
    // Climatizzazione: ogni 3 s dopo un comando (il clima manda ogni 5 s per 2 minuti), altrimenti ogni 10 s.
    timer = setInterval(() => { if (!document.hidden && !typing() && !caldEdit) render(); }, Date.now() < fastUntil ? 3000 : 10000);
  }
  if (tab === 'live') {
    // Shelly Cloud read by the site: every 8 s (the site asks the cloud at most every 7 s, one request a second).
    const interval = devicePrefix(select.value) === 'casabridge' || Date.now() < fastUntil ? 2000 : cloudLive ? 8000 : 15000;
    timer = setInterval(() => { if (!document.hidden && !arranging && !bridgeArranging && !typing() && !sliding) render(); }, interval);
  }
}
async function loadDevices() {
  const { devices } = await api('devices', {});
  const known = select.value;
  select.replaceChildren(el('option', { value: TOTAL }, 'Totale casa'), ...devices.map(d => el('option', { value: d.id }, d.name)));
  if (devices.some(d => d.id === known)) select.value = known;
  // Direct button to the bridge view: the first bridge of the house (or the one already open).
  bridgeIds = devices.filter(d => devicePrefix(d.id) === 'casabridge').map(d => d.id);
  if (bridgeButton) {
    bridgeButton.hidden = !bridgeIds.length;
    const one = bridgeIds.length === 1 ? devices.find(d => d.id === bridgeIds[0]) : null;
    bridgeButton.replaceChildren(icon('hub'), el('span', null, one ? one.name : 'Bridge'));
  }
  if (!devices.length && tab !== 'account' && tab !== 'price' && tab !== 'cloud') tab = 'devices';
}
if (document.body.dataset.view === 'app') {
  document.querySelectorAll('nav button').forEach(b => b.prepend(icon(NAV_ICONS[b.dataset.tab] || 'list')));
  homeButton.prepend(icon('open'));
  homeButton.addEventListener('click', () => { roomPick = null; });
  document.querySelectorAll('nav button').forEach(b => b.addEventListener('click', async () => { tab = b.dataset.tab; await loadDevices(); render(); }));
  select.addEventListener('change', render);
  homeButton.addEventListener('click', async () => { tab = 'live'; await loadDevices(); select.value = TOTAL; render(); });
  if (bridgeButton) bridgeButton.addEventListener('click', async () => {
    tab = 'live'; await loadDevices();
    // With more than one bridge (an old one left in the house) the button opens the one heard most recently.
    if (bridgeIds.length > 1) {
      try {
        const { bridges } = await api('live', { dev: TOTAL });
        const heard = (bridges || []).filter(b => bridgeIds.includes(b.id) && b.t !== null).sort((x, y) => (x.quiet - y.quiet) || (y.t - x.t));
        if (heard.length) select.value = heard[0].id;
      } catch (e) { /* Falls back to the first bridge below. */ }
    }
    if (!bridgeIds.includes(select.value) && bridgeIds.length) select.value = bridgeIds[0];
    render();
  });
  houseSelect.addEventListener('change', async () => { remember(); select.value = TOTAL; await loadDevices(); render(); });
  loadHouses().then(loadDevices).then(render);
}

// ---- Clima ed Energia del sito (anche senza bridge): dall'archivio orario di casa_clima e casa_ore ----
let climaSpan = '24h', climaVar = 't', energiaSpan = '7d';
const SERIES_COLORS = ['#f5b400', '#5ac8fa', '#bf5af2', '#30d158', '#ff6b6b', '#ff9f0a', '#64d2ff', '#ffd60a'];
function segButtons(label, items, current, choose) {
  return el('div', { class: 'seg', role: 'group', 'aria-label': label }, ...items.map(([k, t]) =>
    el('button', { type: 'button', 'aria-pressed': String(k === current), on: { click: () => { if (k !== current) { choose(k); render(); } } } }, t)));
}
// Linee nel tempo (o per ora del giorno): series [{name, color, points: [[x, y]]}], fascia e soglia facoltative.
function lineChart(series, o) {
  const W = 920, H = 260, L = 54, R = 12, T = 12, B = 26;
  const all = series.flatMap(s => s.points.map(p => p[1])).filter(v => v != null);
  if (!all.length) return el('p', { class: 'muted' }, o.empty || 'Ancora nessun dato.');
  let lo = o.lo != null ? o.lo : Math.floor(Math.min(...all) - .5), hi = o.hi != null ? o.hi : Math.ceil(Math.max(...all) + .5);
  if (hi - lo < 2) hi = lo + 2;
  const x = v => L + (v - o.x0) / (o.x1 - o.x0) * (W - L - R), y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': o.label });
  if (o.band) svg.append(svgEl('rect', { x: L, y: y(o.band[1]), width: W - L - R, height: y(o.band[0]) - y(o.band[1]), fill: 'rgba(48,209,88,.12)' }));
  const step = o.step || ((hi - lo) > 8 ? Math.ceil((hi - lo) / 5) : 1);
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
    svg.append(svgEl('line', { class: 'grid', x1: L, x2: W - R, y1: y(v), y2: y(v) }));
    const t = svgEl('text', { class: 'axis', x: L - 8, y: y(v) + 4, 'text-anchor': 'end' }); t.textContent = `${fmt(v, 0)}${o.unit}`; svg.append(t);
  }
  if (o.line != null) svg.append(svgEl('line', { x1: L, x2: W - R, y1: y(o.line), y2: y(o.line), stroke: 'rgba(255,159,10,.75)', 'stroke-dasharray': '5 5' }));
  for (const [v, text] of o.ticks) {
    const t = svgEl('text', { class: 'axis', x: x(v), y: H - 6, 'text-anchor': 'middle' }); t.textContent = text; svg.append(t);
  }
  for (const s of series) {
    let d = '', prev = null;
    for (const [px, py] of s.points) {
      if (py == null) { prev = null; continue; }
      d += `${prev === null || px - prev > o.gap ? 'M' : 'L'}${x(px).toFixed(1)} ${y(py).toFixed(1)}`;
      prev = px;
    }
    if (d) svg.append(svgEl('path', { d, fill: 'none', stroke: s.color, 'stroke-width': '2.2', 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
  }
  const box = el('div', { class: 'chart' }, svg), show = addTip(box);
  // Al passaggio: linea verticale, un punto per serie e i valori (o.tipRow può dire di più su ogni serie).
  const cursor = svgEl('line', { y1: T, y2: H - B, stroke: 'currentColor', 'stroke-opacity': '.35', 'stroke-dasharray': '3 3', visibility: 'hidden' });
  const dots = svgEl('g', { visibility: 'hidden' });
  svg.append(cursor, dots);
  svg.addEventListener('pointermove', e => {
    const r = svg.getBoundingClientRect(), vx = o.x0 + ((e.clientX - r.left) / r.width * W - L) / (W - L - R) * (o.x1 - o.x0);
    const near = series.map(s => {
      let best = null;
      for (const p of s.points) if (p[1] != null && (best === null || Math.abs(p[0] - vx) < Math.abs(best[0] - vx))) best = p;
      return best && [s, best];
    }).filter(Boolean);
    if (!near.length) { cursor.setAttribute('visibility', 'hidden'); dots.setAttribute('visibility', 'hidden'); return show(null); }
    const at = near[0][1][0];
    cursor.setAttribute('x1', x(at)); cursor.setAttribute('x2', x(at)); cursor.setAttribute('visibility', 'visible');
    dots.replaceChildren(...near.map(([s, p]) => svgEl('circle', { cx: x(p[0]), cy: y(p[1]), r: '4', fill: s.color, stroke: 'var(--paper, #fff)', 'stroke-width': '1.5' })));
    dots.setAttribute('visibility', 'visible');
    show([el('strong', null, o.tipLabel(at)), ...near.map(([s, p]) => el('div', null, o.tipRow ? o.tipRow(s, p) : `${s.name}: ${fmt(p[1], o.digits)}${o.unit}`)),
      ...(o.tipExtra ? o.tipExtra(at) : [])], e.clientX - r.left, e.clientY - r.top);
  });
  svg.addEventListener('pointerleave', () => { cursor.setAttribute('visibility', 'hidden'); dots.setAttribute('visibility', 'hidden'); show(null); });
  return box;
}
const hm = t => new Date(t * 1000).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
const dm = t => new Date(t * 1000).toLocaleDateString('it-IT', { day: 'numeric', month: 'numeric' });
function timeTicks(x0, x1, hours) {
  const step = hours <= 24 ? 6 * 3600 : hours <= 168 ? 86400 : 5 * 86400, out = [];
  const first = new Date(x0 * 1000); first.setMinutes(0, 0, 0);
  if (step >= 86400) first.setHours(0); else first.setHours(Math.ceil(first.getHours() / 6) * 6);
  for (let t = first.getTime() / 1000; t <= x1; t += step) if (t >= x0) out.push([t, hours <= 24 ? hm(t) : dm(t)]);
  return out;
}
const probeName = s => s.roomName || s.name;

// Pi 0.7.33: riepilogo del bridge (d.pi) in cima a Clima ed Energia: meteo, termostato, elettrodomestici,
// mancanze di corrente, Risparmio. Due comandi passano dal bridge: termostato in automatico, programma sospeso/attivo.
const PI_THERMOSTAT = 900, PI_PLAN = 1000;
const DAY_NAMES = ['lun', 'mar', 'mer', 'gio', 'ven', 'sab', 'dom'];
function piDays(days) {
  const k = (days || []).join();
  return k === '0,1,2,3,4,5,6' ? 'tutti i giorni' : k === '0,1,2,3,4' ? 'dal lunedì al venerdì' : k === '5,6' ? 'sabato e domenica'
    : (days || []).map(n => DAY_NAMES[n]).join(', ');
}
function piStale(pi) {
  return pi.online ? null : el('p', { class: 'muted' }, `Bridge non in linea: dati delle ${hm(pi.t)} del ${dm(pi.t)}.`);
}
// Comando al bridge: il pulsante resta «Invio…» finché il bridge non lo ritira, poi la vista si aggiorna.
function piButton(pi, label, i, v, msg) {
  const b = el('button', { type: 'button', class: 'ghost', on: { click: async () => {
    b.disabled = true; b.textContent = 'Invio…';
    try { await post('bridge_cmd', { dev: pi.dev, i, v }); msg.textContent = 'Inviato al bridge.'; msg.className = 'muted'; setTimeout(render, 6000); }
    catch (e) { msg.textContent = e.message; msg.className = 'error'; b.disabled = false; b.textContent = label; }
  } } }, label);
  if (!pi.online) b.disabled = true;
  return b;
}
function piMeteo(pi) {
  const m = pi && pi.meteo;
  if (!m || m.now == null) return null;
  return el('div', { class: 'cm-pills pi-meteo' }, el('span', null, 'Fuori ', el('b', null, `${fmt(m.now, 1)}°`)),
    m.mean != null ? el('span', null, `Media 24 ore ${fmt(m.mean, 1)}°`) : null, el('span', null, m.place));
}
function piThermostat(pi) {
  const c = pi && pi.clima;
  if (!c) return null;
  const msg = el('p', { role: 'status', class: 'muted' });
  const boiler = c.boiler == null ? 'non risponde' : c.boiler ? 'accesa' : 'spenta';
  const gas = c.gas || {};
  const cost = (label, g) => g ? tile(label, g.eur != null ? euro(g.eur) : fmt(g.smc, 2), g.eur != null ? '€' : 'Smc', `${fmt(g.h, 1)} ore di caldaia`) : null;
  const cmds = (c.cmd || []).map(([t, s, r]) => [`${dm(t)} ${hm(t)}`, s === 1 ? 'Accesa' : s === 0 ? 'Spenta' : 'A mano', r]);
  return climCarta('pi-termostato', 'box fold', true, [el('h2', null, 'Termostato del bridge'), el('span', { class: 'muted' }, `caldaia ${boiler}`)],
    el('div', { class: 'cm-pills' }, el('span', { class: c.boiler ? 'pi-on' : '' }, `Caldaia ${boiler}`),
      c.on ? null : el('span', null, 'Termostato spento'),
      c.ref != null ? el('span', null, `Sonde ${fmt(c.ref, 1)}°`) : null, c.target != null ? el('span', null, `Voluta ${fmt(c.target, 1)}°`) : null,
      ...(c.windows || []).map(w => el('span', { class: 'pi-warn' }, `${w} aperta`))),
    c.reason ? el('p', null, c.reason) : null,
    c.mode === 'manuale' ? el('div', { class: 'actions' }, piButton(pi, 'Torna in automatico', PI_THERMOSTAT, 0, msg)) : null,
    el('div', { class: 'tiles' }, cost('Gas oggi', gas.today), cost('Gas 7 giorni', gas.week), cost('Gas questo mese', gas.month)),
    cmds.length ? el('h3', null, 'Ultimi comandi') : null, cmds.length ? table(['Quando', 'Caldaia', 'Motivo'], cmds) : null,
    msg, piStale(pi));
}
function piPower(pi) {
  const p = pi && pi.energia && pi.energia.power;
  return p && p.length ? el('div', { class: 'pi-power', role: 'status' }, ...p.map(t => el('div', null, '⚡ ', t))) : null;
}
const PI_TYPES = { lavatrice: 'Lavatrice', frigo: 'Frigo', forno: 'Forno', microonde: 'Microonde', altro: 'Elettrodomestico' };
function piAppliances(pi) {
  const list = pi && pi.elettro;
  if (!list || !list.length) return null;
  return el('div', { class: 'box' }, el('h2', null, 'Elettrodomestici'),
    el('div', { class: 'pi-cards' }, ...list.map(x => el('div', { class: `cm-room${x.ok ? '' : ' off'}${x.busy ? ' pi-busy' : ''}` },
      el('b', null, x.name), el('div', { class: 'muted' }, [PI_TYPES[x.type] || x.type, x.room].filter(Boolean).join(' · ')),
      el('div', { class: 'pi-state' }, x.ok ? (x.state || '–') : 'Non risponde', x.ok && x.w != null ? el('span', { class: 'muted' }, ` · ${fmt(x.w, 0)} W`) : null),
      x.warn ? el('div', { class: 'pi-warn' }, x.warn) : null,
      x.facts && x.facts.length ? el('ul', { class: 'en-tips' }, ...x.facts.map(f => el('li', null, f))) : null,
      el('div', { class: 'muted' }, `Oggi ${fmt(x.today, 2)} kWh · ${euro(x.eur)} €`)))),
    piStale(pi));
}
function piPlans(pi) {
  const plans = pi && pi.energia && pi.energia.plans;
  if (!plans || !plans.length) return null;
  const msg = el('p', { role: 'status', class: 'muted' });
  return el('div', { class: 'box' }, el('h2', null, 'Programmi di Risparmio'),
    el('div', { class: 'roomlist' }, ...plans.map(p => el('div', { class: 'row' },
      el('div', { class: 'grow' }, el('b', null, p.name), p.room ? ` · ${p.room}` : '', p.pause ? el('b', { class: 'pi-warn' }, ' · sospeso') : null,
        el('div', { class: 'muted' }, `Spenta alle ${p.off}${p.back ? `, riaccesa alle ${p.on}` : ''}, ${piDays(p.days)}`
          + (p.year != null ? ` · circa ${fmt(p.year, 0)} € l’anno, finora ${euro(p.saved)} €` : ''))),
      piButton(pi, p.pause ? 'Riattiva' : 'Sospendi', PI_PLAN + p.id, p.pause ? 1 : 0, msg)))),
    el('p', { class: 'muted' }, 'Un programma sospeso non spegne e non riaccende finché non lo riattivi (qui o dalla pagina del bridge).'),
    msg, piStale(pi));
}

renders.clima = async () => {
  const d = await api('clima', { range: climaSpan });
  const hum = climaVar === 'h', high = d.humidHigh;
  const color = {};
  d.sensors.forEach((s, n) => { color[s.id] = SERIES_COLORS[n % SERIES_COLORS.length]; });
  if (!d.sensors.length) return [piMeteo(d.pi), el('div', { class: 'box' }, el('h2', null, 'Clima'),
    el('p', { class: 'muted' }, 'Nessuna sonda in questa casa: collega un DHT22 o una DS18B20 all’Add-on di un dispositivo che manda i dati al sito.'))].filter(Boolean);
  const live = d.sensors.filter(s => s.ok && s.t != null);
  const avg = live.length ? live.reduce((a, s) => a + s.t, 0) / live.length : null;
  const cold = live.slice().sort((a, b) => a.t - b.t)[0];
  const pills = el('div', { class: 'cm-pills' },
    el('span', null, avg == null ? 'Nessuna sonda letta' : `Media casa ${fmt(avg, 1)}°`),
    cold && live.length > 1 ? el('span', null, `Più fredda: ${probeName(cold)} ${fmt(cold.t, 1)}°`) : null,
    ...d.sensors.filter(s => s.ok && s.h != null && s.h >= high).map(s => el('span', { class: 'wet' }, `Umidità alta: ${probeName(s)} ${fmt(s.h, 0)}%`)),
    d.days < 14 ? el('span', null, `Dati raccolti: ${fmt(d.days, 1)} giorni`) : null);
  const cards = el('div', { class: 'cm-rooms' }, ...d.sensors.map(s => el('div', { class: `cm-room${s.ok ? '' : ' off'}` },
    el('b', null, (() => { const i = el('i'); i.style.background = color[s.id]; return i; })(), probeName(s)),
    el('span', { class: 't' }, s.t == null ? '—' : `${fmt(s.t, 1)}°`),
    el('div', { class: 'muted' }, s.h != null ? el('span', { class: s.h >= high ? 'cm-wet' : s.h < 35 ? 'cm-dry' : '' }, `${fmt(s.h, 0)}% umidità`) : null,
      s.h != null ? ' · ' : '', s.tmin != null ? `oggi ${fmt(s.tmin, 1)}–${fmt(s.tmax, 1)}°` : 'nessun dato oggi', s.ok ? '' : ' · non risponde'),
    el('div', { class: 'muted' }, s.name))));
  const k = hum ? 2 : 1;
  const series = d.sensors.map(s => ({ id: s.id, name: probeName(s), color: color[s.id], points: (d.series[s.id] || []).map(p => [p[0] + d.bucket / 2, p[k]]) }))
    .filter(s => s.points.some(p => p[1] != null));
  const x1 = d.now, x0 = d.since;
  // Nel riquadro: ogni stanza con temperatura e umidità di quel momento, qualunque grandezza si guardi.
  const both = (s, p) => {
    const row = (d.series[s.id] || []).find(q => q[0] + d.bucket / 2 === p[0]) || [];
    const parts = [row[1] != null ? `${fmt(row[1], 1)}°` : null, row[2] != null ? `${fmt(row[2], 0)}% umidità` : null].filter(Boolean);
    return el('span', null, (() => { const i = el('i', { class: 'cm-dot' }); i.style.background = s.color; return i; })(), `${s.name}: ${parts.join(' · ') || '—'}`);
  };
  const chart = lineChart(series, {
    x0, x1, unit: hum ? '%' : '°', digits: hum ? 0 : 1, gap: d.bucket * 2.5, label: hum ? 'Umidità' : 'Temperature', tipRow: both,
    ticks: timeTicks(x0, x1, d.span), tipLabel: t => `${d.span <= 24 ? '' : dm(t) + ' '}${hm(t)}`,
    empty: hum ? 'Nessuna umidità registrata: serve una sonda DHT22 (la DS18B20 misura solo la temperatura).' : 'Ancora nessun dato: il sito archivia ogni ora.',
    ...(hum ? { lo: 20, hi: 100, step: 20, band: [40, 60], line: high } : {}),
  });
  const head = el('div', { class: 'boxhead' }, segButtons('Grandezza', [['t', 'Temperatura'], ['h', 'Umidità']], climaVar, v => { climaVar = v; }),
    segButtons('Periodo', [['24h', '24 ore'], ['7d', '7 giorni'], ['30d', '30 giorni']], climaSpan, v => { climaSpan = v; }));
  const legendItems = series.map(s => ({ name: s.name, color: s.color }));
  // Giorno tipo: una riga per sonda, 24 caselle colorate dal valore medio di quell'ora.
  const rows = d.sensors.filter(s => d.profile[s.id]);
  const vals = rows.flatMap(s => d.profile[s.id][climaVar]).filter(v => v != null);
  const min = Math.min(...vals), max = Math.max(...vals);
  const shade = v => {
    if (v == null) return 'transparent';
    const f = max > min ? (v - min) / (max - min) : .5;
    return hum ? `rgba(90,200,250,${.15 + f * .75})` : `hsl(${220 - f * 200} 75% 55% / .85)`;
  };
  const heat = el('div', { class: 'cm-heat' }, el('span'), ...[...Array(24).keys()].map(h => el('span', { class: 'h' }, h % 3 ? '' : String(h))),
    ...rows.flatMap(s => [el('span', null, probeName(s)), ...d.profile[s.id][climaVar].map((v, h) => {
      const i = el('i', { title: `${probeName(s)}, ore ${h}: ${v == null ? 'nessun dato' : fmt(v, hum ? 0 : 1) + (hum ? '%' : '°')}` });
      i.style.background = shade(v); return i; })]));
  // Stanza della sonda: per una sonda che non sta dove sta il dispositivo (il DHT22 della luce Bambini in corridoio).
  const msg = el('p', { role: 'status', class: 'muted' });
  const probeRows = d.sensors.map(s => {
    const sel = el('select', { 'aria-label': `Stanza della sonda di ${s.name}` },
      el('option', { value: '' }, `Quella del dispositivo${s.deviceRoom != null ? ' (' + ((d.rooms.find(r => r.id === s.deviceRoom) || {}).name || '') + ')' : ''}`),
      ...d.rooms.map(r => el('option', r.id === s.probeRoom ? { value: String(r.id), selected: '' } : { value: String(r.id) }, r.name)));
    sel.addEventListener('change', async () => {
      try { await post('probe_room', { house: houseSelect.value, id: s.id, room: sel.value === '' ? null : Number(sel.value) }); render(); }
      catch (e) { msg.textContent = e.message; msg.className = 'error'; }
    });
    return [s.name, sel];
  });
  return [
    piMeteo(d.pi),
    el('div', { class: 'box' }, el('h2', null, `Clima · ${houseName()}`), pills, cards),
    el('div', { class: 'box' }, head, chart, legend(legendItems),
      hum ? el('p', { class: 'muted' }, `Fascia verde: 40–60%, l’umidità consigliata. Sopra ${high}% (linea tratteggiata) vengono condensa e muffa.`) : null),
    el('div', { class: 'box' }, el('h2', null, 'Giorno tipo'), el('p', { class: 'muted' }, `${hum ? 'Umidità' : 'Temperatura'} media per ora delle ultime 2 settimane.`),
      rows.length ? heat : el('p', { class: 'muted' }, 'Servono alcune ore di dati.')),
    el('div', { class: 'box' }, el('h2', null, 'Dove stanno le sonde'),
      el('p', { class: 'muted' }, 'Se la sonda di un dispositivo è in un’altra stanza, sceglila qui: Clima la mostra con quella stanza.'), table(['Dispositivo', 'Stanza della sonda'], probeRows), msg),
    d.bridge ? el('p', { class: 'muted' }, 'Il termostato della caldaia si regola dalla pagina del bridge (sezione Clima).') : null,
  ].filter(Boolean);
};

renders.energia = async () => {
  const d = await api('energia', { range: energiaSpan });
  const head = el('div', { class: 'boxhead' }, el('h2', null, `Energia · ${houseName()}`),
    segButtons('Periodo', [['24h', '24 ore'], ['7d', '7 giorni'], ['30d', '30 giorni'], ['1y', '1 anno']], energiaSpan, v => { energiaSpan = v; }));
  if (!d.lines) return [piPower(d.pi), el('div', { class: 'box' }, head, el('p', { class: 'muted' }, 'Nessuna linea misurata in questa casa: aggiungi un dispositivo che manda i consumi.')),
    piAppliances(d.pi), piPlans(d.pi)].filter(Boolean);
  const f = d.floor;
  const tiles = el('div', { class: 'tiles' },
    tile('Consumo', kwh(d.total.wh), 'kWh'),
    d.total.eur != null ? tile('Spesa stimata', euro(d.total.eur), '€') : null,
    tile('Media', fmt(d.total.w, 0), 'W'),
    f.w != null ? tile('Fondo notturno', fmt(f.w, 0), 'W', f.eurYear != null ? `${f.eurYear} € all’anno` : `${f.kwhYear} kWh all’anno`) : null);
  const MONTHS = ['Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu', 'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic'];
  const label = t => { const x = new Date(t * 1000); return d.step === 3600 ? (d.span <= 24 ? String(x.getHours()).padStart(2, '0') : `${x.getDate()}/${x.getMonth() + 1} ${x.getHours()}h`) : d.step === 86400 ? `${x.getDate()}/${x.getMonth() + 1}` : MONTHS[x.getMonth()]; };
  const chart = d.chart.length ? barChart(d.chart.map(p => label(p[0])), [{ name: 'Casa', color: '#5fc19d', values: d.chart.map(p => p[1] / 1000) }])
    : el('p', { class: 'muted' }, 'Nessun consumo nel periodo.');
  const tips = d.tips.length ? el('ul', { class: 'en-tips' }, ...d.tips.map(t => el('li', null, t.text, t.eur != null ? el('b', null, ` · circa ${t.eur} € all’anno`) : null)))
    : el('p', { class: 'muted' }, 'Niente da segnalare nel periodo.');
  const pct = v => v == null ? '–' : `${v}%`;
  // Tempo di ogni carico (come il bridge): barra chiara = presa accesa, piena = in funzione sopra lo stand-by.
  const hours = v => `${fmt(v, v < 10 ? 1 : 0)} h`;
  const useCell = r => {
    if (r.activeH == null || !r.measuredH) return null;
    const base = r.measuredH, bar = el('div', { class: 'tbar' });
    const part = (cls, h) => { const s = el('span', { class: cls }); s.style.width = `${Math.min(100, 100 * h / base)}%`; return s; };
    if (r.onH != null) bar.append(part('on', r.onH));
    bar.append(part('act', r.activeH));
    const of = r.onH != null && r.onH > 0 ? ` (${Math.round(100 * r.activeH / r.onH)}%)` : '';
    const text = r.onH != null ? `accesa ${hours(r.onH)} · in funzione ${hours(r.activeH)}${of}` : `in funzione ${hours(r.activeH)}`;
    const partial = base < d.span * 0.9 ? ` · su ${hours(base)} misurate` : '';
    return el('div', { class: 'en-time' }, bar, el('small', null, text + partial));
  };
  const loadName = r => el('div', null, r.name, r.standbyW ? el('small', { class: 'muted' }, ` · stand-by ${fmt(r.standbyW, 1)} W`) : null, useCell(r));
  const loads = table(['Carico', 'Stanza', 'kWh', ...(d.priced ? ['€'] : []), 'Quota'],
    [...d.ranking.map(r => [loadName(r), r.room || '–', kwh(r.wh), ...(d.priced ? [euro(r.eur)] : []), pct(r.share)]),
      ...(d.unmeasured != null ? [[el('i', null, 'Non misurato'), '–', kwh(d.unmeasured), ...(d.priced ? [''] : []), pct(d.total.wh ? Math.round(100 * d.unmeasured / d.total.wh) : null)]] : [])]);
  const rooms = table(['Stanza', 'kWh', ...(d.priced ? ['€'] : []), 'Quota'], d.rooms.map(r => [r.name, kwh(r.wh), ...(d.priced ? [euro(r.eur)] : []), pct(r.share)]));
  const typical = lineChart([{ name: 'Feriali', color: '#5ac8fa', points: d.typical.feriali.map((v, h) => [h + .5, v]) },
    { name: 'Festivi', color: '#ff9f0a', points: d.typical.festivi.map((v, h) => [h + .5, v]) }],
  { x0: 0, x1: 24, lo: 0, unit: ' W', digits: 0, gap: 2, label: 'Giorno tipo', ticks: [0, 6, 12, 18, 24].map(h => [h, `${h}:00`]), tipLabel: h => `ore ${Math.floor(h)}`,
    hi: Math.ceil(Math.max(1, ...d.typical.feriali.concat(d.typical.festivi).filter(v => v != null)) / 100) * 100 + 100,
    step: Math.max(100, Math.ceil(Math.max(1, ...d.typical.feriali.concat(d.typical.festivi).filter(v => v != null)) / 400) * 100) });
  const nights = f.nights.filter(n => n[1] != null);
  const nightChart = nights.length ? barChart(nights.map(n => n[0].slice(8) + '/' + n[0].slice(5, 7)), [{ name: 'Fondo', color: '#bf5af2', values: nights.map(n => n[1]) }], 'W') : null;
  const w = d.week, diff = w.before ? Math.round(100 * (w.wh / w.before - 1)) : null;
  const msg = el('p', { role: 'status', class: 'muted' });
  const limit = el('input', { type: 'number', min: '1000', max: '30000', step: '100', placeholder: 'es. 3300', 'aria-label': 'Potenza del contratto in W', value: d.limit == null ? '' : String(d.limit) });
  const alerts = el('input', { type: 'checkbox' }); alerts.checked = d.alerts;
  const save = el('button', { type: 'button', on: { click: async () => {
    try { await post('energia_opzioni', { house: houseSelect.value, limit: limit.value === '' ? null : Number(limit.value), alerts: alerts.checked }); msg.textContent = 'Salvato.'; msg.className = 'ok'; }
    catch (e) { msg.textContent = e.message; msg.className = 'error'; }
  } } }, 'Salva');
  return [
    piPower(d.pi),
    el('div', { class: 'box' }, head, tiles, chart,
      d.total.eur == null ? el('p', { class: 'muted' }, 'Inserisci il prezzo in Tariffa per vedere la spesa.') : null),
    piAppliances(d.pi), piPlans(d.pi),
    el('div', { class: 'box' }, el('h2', null, 'Consigli'), tips),
    el('div', { class: 'box' }, el('h2', null, 'Dove va l’energia'), loads, d.rooms.length > 1 ? el('h3', null, 'Per stanza') : null, d.rooms.length > 1 ? rooms : null),
    el('div', { class: 'box' }, el('h2', null, 'Fondo notturno'),
      el('p', { class: 'muted' }, f.w == null ? 'Servono alcune notti di dati.' : `Il minimo tra le 2 e le 5 di notte: di solito ${f.w} W${f.today != null ? `, stanotte ${f.today} W` : ''}. È quello che la casa consuma sempre, anche quando nessuno usa niente.`),
      nightChart),
    el('div', { class: 'box' }, el('h2', null, 'Giorno tipo'), el('p', { class: 'muted' }, 'Potenza media per ora delle ultime 4 settimane: feriali e festivi.'), typical,
      legend([{ name: 'Feriali', color: '#5ac8fa' }, { name: 'Festivi', color: '#ff9f0a' }])),
    el('div', { class: 'box' }, el('h2', null, 'Ultimi 7 giorni'),
      el('p', null, `${kwh(w.wh)} kWh`, w.before ? ` contro ${kwh(w.before)} kWh dei 7 giorni prima` : '', diff != null ? el('b', { class: diff > 10 ? 'error' : diff < -10 ? 'ok' : '' }, ` (${diff > 0 ? '+' : ''}${diff}%)`) : null)),
    el('div', { class: 'box' }, el('h2', null, 'Picchi e avvisi'),
      d.peaks.length ? table(['Quando', 'Picco'], d.peaks.map(p => [`${dm(p.t)} ${hm(p.t)}`, `${fmt(p.w, 0)} W`])) : el('p', { class: 'muted' }, 'Nessun picco nel periodo.'),
      d.near != null ? el('p', { class: 'muted' }, `Ore sopra il 90% del contratto negli ultimi 28 giorni: ${d.near}.`) : null,
      el('div', { class: 'dates' }, el('label', null, 'Potenza del contratto (W) ', limit), el('label', { class: 'check' }, alerts, 'Email se il fondo notturno sale o un carico raddoppia'), save),
      el('p', { class: 'muted' }, 'Il controllo parte una volta al giorno dopo le 8 con il controllo periodico del sito (Account › Avvisi): serve l’indirizzo email lì.'), msg),
  ].filter(Boolean);
};

// ---- Climatizzazione: i Wemos clima, comandati dal sito come dalla loro pagina ----
const CL_MODI = [[0, 'Auto'], [4, 'Caldo'], [1, 'Freddo'], [2, 'Deumidifica'], [3, 'Ventola']];
const CL_VENTOLE = [[3, 'Auto'], [2, 'Bassa'], [1, 'Media'], [0, 'Alta']];
const CL_COLORI = { 0: '#1D9E75', 4: '#EF9F27', 1: '#378ADD', 2: '#7F77DD', 3: '#888780' };
const climaTap = {}; // più tocchi di − e + di fila: un solo comando
// Carte della Climatizzazione richiudibili: quelle chiuse (e i riquadri aperti dentro) restano così in questo browser.
const climFold = (() => { try { return JSON.parse(localStorage.getItem('clim-carte') || '{}') || {}; } catch (e) { return {}; } })();
function climCarta(key, cls, aperta, testa, ...dentro) {
  const attrs = { class: cls, on: { toggle: e => {
    if (e.target !== box) return;
    if (box.open === aperta) delete climFold[key]; else climFold[key] = box.open ? 1 : 0;
    try { localStorage.setItem('clim-carte', JSON.stringify(climFold)); } catch (err) { /* Non ricordato: resta per questa visita. */ }
  } } };
  if (key in climFold ? climFold[key] : aperta) attrs.open = '';
  const box = el('details', attrs, el('summary', { class: 'cl-testa' }, ...testa), ...dentro);
  return box;
}
// Il comando in attesa si vede subito: il clima lo riceve al suo prossimo invio (entro 5 s col pannello aperto).
function climaOttimista(x) {
  const m = /^c(\d+):(\d+)$/.exec(x.pending || ''), c = { ...x.cl };
  if (!m) return c;
  const v = +m[2];
  ({ 0: () => { c.on = v; }, 1: () => { c.m = v; }, 2: () => { c.v = v; }, 3: () => { c.f = v; }, 4: () => { c.sw = v; }, 5: () => { c.de = v; if (v) c.on = 0; },
    6: () => { c.au = v; }, 7: () => { c.ds = v; }, 9: () => { c.g = v; }, 10: () => { c.cr = v ? -1 : 0; } }[m[1]] || (() => {}))();
  return c;
}
async function climaComando(x, campo, valore) {
  try {
    await post('clima_cmd', { id: x.id, campo, valore });
    fastUntil = Date.now() + 120000;
    render();
  } catch (e) { alert(e.message); }
}
function climaQuadrante(colore, attivo, frazione, grande, righe) {
  const svg = svgEl('svg', { viewBox: '0 0 240 180', class: 'cl-dial', role: 'img', 'aria-label': grande });
  svg.append(svgEl('path', { d: 'M40 160 A95 95 0 1 1 200 160', class: 'cl-pista' }));
  svg.append(svgEl('path', { d: 'M40 160 A95 95 0 1 1 200 160', class: 'cl-arco', stroke: colore, pathLength: 100,
    'stroke-dasharray': attivo ? `${Math.round(Math.min(1, Math.max(0, frazione)) * 100)} 100` : '0 100' }));
  const t = svgEl('text', { x: 120, y: 108, 'text-anchor': 'middle', class: 'cl-set' + (attivo ? '' : ' cl-off') }); t.textContent = grande; svg.append(t);
  righe.forEach((r, i) => { const s = svgEl('text', { x: 120, y: 134 + i * 20, 'text-anchor': 'middle', class: 'cl-riga' }); s.textContent = r; svg.append(s); });
  return svg;
}
function climaSeg(voci, attuale, colore, scegli) {
  return el('div', { class: 'cl-seg' }, ...voci.map(([v, t]) => {
    const b = el('button', { type: 'button', class: v === attuale ? 'on' : '', on: { click: () => { if (v !== attuale) scegli(v); } } }, t);
    if (v === attuale) b.style.setProperty('--cl', colore);
    return b;
  }));
}
function climaPiuMeno(x, campo, valore, passo, min, max, testo, invia = climaComando) {
  const k = x.id + campo;
  return d => {
    const h = climaTap[k] || (climaTap[k] = { v: valore });
    clearTimeout(h.timer);
    h.v = Math.min(max, Math.max(min, h.v + d * passo));
    const target = document.querySelector(`[data-cl="${k}"]`); if (target) target.textContent = testo(h.v);
    h.timer = setTimeout(() => { delete climaTap[k]; invia(x, campo, h.v); }, 900);
  };
}
function climaCard(x, now) {
  const c = climaOttimista(x), vecchio = now - x.t > OFFLINE_AFTER;
  const colore = c.on || c.ac ? CL_COLORI[c.m] : '#888780', auto = !!c.au;
  const set = auto ? c.v / 10 : c.g, setTxt = auto ? `${fmt(set, 1)}°` : `${set}°`;
  const badge = c.ac ? CL_MODI.find(m => m[0] === c.m)[1] + (c.on ? (auto ? ' · automatico' : '') : ' · deumidificatore') : (c.on ? (auto ? 'In attesa' : 'Acceso') : 'Spento');
  const righe = [x.temp !== null ? `stanza ${fmt(x.temp, 1)}°` : 'nessuna sonda'];
  if (x.hum !== null) righe.push(`umidità ${fmt(x.hum, 0)}%`);
  const kSet = x.id + (auto ? 2 : 9);
  const pm = auto ? climaPiuMeno(x, 2, c.v, 1, 100, 320, v => `${fmt(v / 10, 1)}°`) : climaPiuMeno(x, 9, c.g, 1, 16, 31, v => `${v}°`);
  const dial = climaQuadrante(colore, c.on, (set - 16) / 15, setTxt, righe);
  dial.querySelector('.cl-set').setAttribute('data-cl', kSet);
  const tondo = (t, l, f, cls = '') => el('button', { type: 'button', class: 'cl-tondo ' + cls, 'aria-label': l, on: { click: f } }, t);
  const deumColore = c.de ? '#7F77DD' : '#888780', kDs = x.id + 7;
  const dpm = climaPiuMeno(x, 7, c.ds, 1, 20, 90, v => `${v}%`);
  const deum = el('div', { class: 'cl-deum' },
    el('span', null, el('b', null, 'Deumidificatore '), el('span', { class: 'muted' }, c.de ? (c.on ? 'in pausa, il clima è acceso' : (c.ac && c.m === 2 ? 'sta deumidificando' : 'sotto la soglia')) : 'spento')),
    el('span', { class: 'cl-deum-c' }, tondo('−', 'Soglia meno', () => dpm(-1), 'cl-picc'), el('b', { 'data-cl': kDs }, `${c.ds}%`), tondo('+', 'Soglia più', () => dpm(1), 'cl-picc'),
      (() => { const b = tondo('⏻', 'Deumidificatore', () => {
        if (!c.de && !confirm(`Il deumidificatore usa il condizionatore in Deumidifica.${c.on ? ' Il clima ora acceso viene spento.' : ''} Sopra il ${c.ds + 3}% lo accende, sotto il ${c.ds - 3}% lo spegne. Accendo?`)) return;
        climaComando(x, 5, c.de ? 0 : 1); }, 'cl-picc cl-power'); b.style.setProperty('--cl', deumColore); if (!c.de) b.classList.add('off'); return b; })()));
  const box = climCarta(x.id, 'box cl-box fold' + (c.on ? '' : ' cl-spento'), true,
    [el('h2', null, x.name), el('span', { class: 'cl-badge' }, vecchio ? 'non risponde' : badge)],
    dial,
    el('div', { class: 'cl-tasti' }, tondo('−', 'Meno', () => pm(-1)), tondo('⏻', 'Accendi o spegni', () => climaComando(x, 0, c.on ? 0 : 1), 'cl-power'), tondo('+', 'Più', () => pm(1))),
    el('div', { class: 'cl-lbl' }, 'Modo'), climaSeg(CL_MODI, c.m, colore, v => climaComando(x, 1, v)),
    el('div', { class: 'cl-lbl' }, 'Ventola'), climaSeg(CL_VENTOLE, c.f, colore, v => climaComando(x, 3, v)),
    el('div', { class: 'cl-lbl' }, 'Opzioni'),
    el('div', { class: 'cl-seg' },
      el('button', { type: 'button', class: c.sw ? 'on' : '', on: { click: () => climaComando(x, 4, c.sw ? 0 : 1) } }, 'Swing'),
      el('button', { type: 'button', on: { click: () => climaComando(x, 8, 1) } }, 'Luna'),
      el('button', { type: 'button', class: auto ? 'on' : '', on: { click: () => {
        if (!auto && x.temp === null) { alert('La regolazione automatica ha bisogno di una sonda: sceglila nella pagina del clima (⚙).'); return; }
        climaComando(x, 6, auto ? 0 : 1); } } }, 'Automatico')),
    deum,
    climaCrono(x, c),
    el('p', { class: 'muted cl-nota' }, vecchio ? `Ultimo invio ${Math.round((now - x.t) / 60)} min fa.` : (x.pending ? 'Comando in arrivo al clima…' : `Aggiornato ${now - x.t} s fa.`),
      x.cmd ? '' : ' Comandi dal sito spenti: attivali nella pagina del clima, in Invio al sito Consumi.'));
  box.style.setProperty('--cl', colore);
  return box;
}
// Riga del cronotermostato (firmware 0.0.17 in poi): fascia attiva e pulsante Attiva/Sospendi.
function climaCrono(x, c) {
  if (c.cr === undefined) return '';
  const ora = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const fino = c.cf >= 0 ? ora(c.cf) : '', gr = c.ct ? `${fmt(c.ct / 10, 1)}°` : '';
  let t = c.cr === -1 ? 'attivazione…' : ['sospeso', `in fascia fino alle ${fino} · ${gr}`,
    (gr ? `fuori fascia, eco ${gr}` : 'fuori fascia, spento') + (fino ? ` fino alle ${fino}` : ' fino a domani'),
    'assenza' + (gr ? `, eco ${gr}` : ', spento'), `accensione anticipata per le ${fino} · ${gr}`][c.cr];
  if (c.cm && c.cr > 0) t += ' · cambiato a mano';
  const b = el('button', { type: 'button', class: 'cl-tondo cl-picc cl-power' + (c.cr ? '' : ' off'), 'aria-label': c.cr ? 'Sospendi il crono' : 'Attiva il crono',
    on: { click: () => climaComando(x, 10, c.cr ? 0 : 1) } }, '⏱');
  return el('div', { class: 'cl-deum' }, el('span', null, el('b', null, 'Crono '), el('span', { class: 'muted' }, t)), el('span', { class: 'cl-deum-c' }, b));
}
// ---- Caldaia: la scheda OpenTherm, con termostato e programma, comandata dal sito come dalla sua pagina ----
const CD_GIORNI = ['L', 'M', 'M', 'G', 'V', 'S', 'D'], CD_NOMI = ['lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato', 'domenica'];
let caldEdit = null; // programma aperto: { x, righe: [{ g, a, b, t }], ec }
const cdOra = m => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const cdMin = t => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ''); return m ? +m[1] * 60 + +m[2] : null; };
// "giorni,HH:MM,HH:MM,decimi;..." → [{ g (bit 0 lunedì), a, b (minuti), t (decimi) }]
function cdFasce(fz) {
  return (fz || '').split(';').filter(Boolean).map(f => { const [g, a, b, t] = f.split(','); return { g: +g, a: cdMin(a), b: cdMin(b), t: +t }; });
}
const cdTesto = righe => righe.map(r => `${r.g},${cdOra(r.a)},${r.b === 1440 ? '24:00' : cdOra(r.b)},${r.t}`).join(';');
const cdPrimo = g => { for (let i = 0; i < 7; i++) if (g & (1 << i)) return i; return 7; };
const cdOrdina = righe => righe.slice().sort((p, q) => cdPrimo(p.g) - cdPrimo(q.g) || p.a - q.a);
// Giorno (0 lunedì) e minuto adesso, a Roma come la scheda.
function cdAdesso() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return { g: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday), m: +p.hour * 60 + +p.minute };
}
// Prossimo inizio di fascia entro 7 giorni: { g, m, t } o null.
function cdProssima(fasce) {
  const n = cdAdesso();
  let best = null;
  fasce.forEach(f => { for (let d = 0; d < 8; d++) {
    const g = (n.g + d) % 7, delta = d * 1440 + f.a - n.m;
    if ((f.g & (1 << g)) && delta > 0 && (!best || delta < best.delta)) best = { delta, g, m: f.a, t: f.t };
  } });
  return best;
}
// Parole della scheda per tipo (cd.ti): 0 caldaia a gas, 1 biomassa, 2 pompa di calore aria-acqua.
const CD_TIPI = [
  { nome: 'caldaia', muta: 'caldaia muta', fi: 'fiamma accesa', attesa: 'fiamma in attesa', banda: 'fiamma', ac: 'Acqua calda' },
  { nome: 'caldaia', muta: 'caldaia muta', fi: 'combustione', attesa: 'combustione in attesa', banda: 'combustione', ac: 'Puffer' },
  { nome: 'pompa di calore', muta: 'pompa di calore muta', fi: 'compressore acceso', attesa: 'compressore in attesa', banda: 'compressore', ac: 'Acqua sanitaria' }];
const cdTipo = c => CD_TIPI[c.ti] || CD_TIPI[0];
// Biomassa (bm.fs) e pompa di calore (pc.md).
const BM_FASI = ['spenta', 'accensione', 'stabilizzazione', 'in lavoro', 'modulazione', 'spegnimento', 'pulizia braciere', 'in attesa', 'blocco'];
const PC_MODI = [[1, 'Caldo'], [2, 'Freddo'], [3, 'Solo acqua'], [4, 'Auto'], [0, 'Spenta']];
function caldOttimista(x) {
  const c = { ...x.cd }, m = /^k(\d+):(\d+)$/.exec(x.pending || '');
  c.bm = x.cx && x.cx.bm ? { ...x.cx.bm } : null;
  c.pc = x.cx && x.cx.pc ? { ...x.cx.pc } : null;
  if (m) {
    const v = +m[2];
    ({ 1: () => { c.ch = v; }, 2: () => { c.tg = v; c.mn = 1; }, 3: () => { c.mn = 0; }, 4: () => { c.to = v; }, 5: () => { c.ec = v; },
      6: () => { if (c.pc) c.pc.md = v; }, 8: () => { if (c.bm) c.bm.fs = 6; } }[m[1]] || (() => {}))();
  }
  if (x.pendingFasce !== null && x.pendingFasce !== undefined) { c.fz = x.pendingFasce; c.fa = null; }
  return c;
}
async function caldComando(x, campo, valore) {
  try {
    await post('cald_cmd', { id: x.id, campo, valore });
    fastUntil = Date.now() + 120000;
    render();
  } catch (e) { alert(e.message); }
}
// Una barra 0-24 per giorno con le fasce (quelle oltre mezzanotte continuano il giorno dopo) e l'ora di adesso.
function caldBarre(fasce, colore) {
  const n = cdAdesso();
  return el('div', { class: 'cd-barre' }, ...CD_GIORNI.map((g, i) => {
    const bar = el('div', { class: 'cd-bar' });
    const ieri = (i + 6) % 7;
    fasce.forEach(f => {
      const pezzi = f.b > f.a ? [[f.a, f.b, f.g & (1 << i)]] : [[f.a, 1440, f.g & (1 << i)], [0, f.b, f.g & (1 << ieri)]];
      pezzi.forEach(([a, b, vale]) => {
        if (!vale || b <= a) return;
        const seg = el('span', { class: 'cd-seg', title: `${cdOra(f.a)}–${cdOra(f.b)} · ${fmt(f.t / 10, 1)}°` });
        seg.style.left = `${a / 14.4}%`; seg.style.width = `${(b - a) / 14.4}%`; seg.style.background = colore;
        bar.append(seg);
      });
    });
    if (i === n.g) { const ora = el('span', { class: 'cd-ora' }); ora.style.left = `${n.m / 14.4}%`; bar.append(ora); }
    return el('div', { class: 'cd-riga' + (i === n.g ? ' oggi' : '') }, el('span', null, g), bar);
  }), el('div', { class: 'cd-riga' }, el('span'), el('div', { class: 'cd-ore' }, ...[0, 6, 12, 18, 24].map(h => el('span', null, String(h))))));
}
function caldStato(c, fasce) {
  const gr = v => `${fmt(v / 10, 1)}°`;
  if (c.fa === null) return 'programma nuovo in arrivo…';
  let t;
  if (!fasce.length) t = 'nessuna fascia: tiene ' + gr(c.tg);
  else if (c.fa >= 0 && fasce[c.fa]) t = `in fascia fino alle ${cdOra(fasce[c.fa].b)} · ${gr(c.tg)}`;
  else if (c.an) t = `accensione anticipata per le ${c.an} · ${gr(c.tg)}`;
  else {
    const p = cdProssima(fasce), n = cdAdesso();
    t = `fuori fascia, ${gr(c.ec)}` + (p ? ` fino ${p.g === n.g ? 'alle' : CD_NOMI[p.g] + ' alle'} ${cdOra(p.m)}` : '');
  }
  if (c.mn) t += ' · cambiato a mano';
  return t;
}
function caldCard(x, now) {
  const c = caldOttimista(x), vecchio = now - x.t > OFFLINE_AFTER, scheda = c.co === 1 || c.rp === 1;
  const w = cdTipo(c), bm = c.bm, pc = c.pc, freddo = pc && pc.md === 2;
  const fasce = cdFasce(c.fz), colore = c.ch ? (freddo ? '#378ADD' : '#EF9F27') : '#888780';
  const pot = c.po >= 0 ? ` ${c.po}%` : '';
  const badge = vecchio ? 'non risponde' : !c.ok ? w.muta : c.gu ? 'guasto' : bm && bm.fs === 8 ? 'blocco' : pc && pc.sb ? 'sbrinamento'
    : bm && bm.fs !== 3 && bm.fs !== 0 && bm.fs !== 7 ? BM_FASI[bm.fs] + (c.fi ? pot : '')
    : c.fi ? (c.aa ? 'acqua calda' : (bm ? 'in lavoro' : freddo ? 'raffresca' : w.fi) + pot)
    : c.ch && pc && pc.hz < 0 ? 'accesa' : c.ch ? `scalda, ${w.attesa}` : scheda && !c.to ? 'termostato spento' : 'in attesa';
  const righe = [c.st !== null ? `stanza ${fmt(c.st / 10, 1)}°` : 'nessuna sonda'];
  const sotto = [c.es !== null ? `fuori ${fmt(c.es / 10, 1)}°` : null, c.ma !== null ? `mandata ${fmt(c.ma / 10, 0)}°` : null].filter(Boolean).join(' · ');
  if (sotto) righe.push(sotto);
  const k = x.id + 'k2', pm = climaPiuMeno(x, 2, c.tg, 1, 50, 300, v => `${fmt(v / 10, 1)}°`, caldComando);
  const dial = climaQuadrante(colore, scheda ? !!c.to : !!c.ch, (c.tg / 10 - 5) / 25, `${fmt(c.tg / 10, 1)}°`, righe);
  dial.querySelector('.cl-set').setAttribute('data-cl', k);
  const tondo = (t, l, f, cls = '') => el('button', { type: 'button', class: 'cl-tondo ' + cls, 'aria-label': l, on: { click: f } }, t);
  const pillole = el('div', { class: 'cm-pills cd-pills' },
    ...(bm ? bmPillole(bm) : []), ...(pc ? pcPillole(pc) : []),
    c.ac !== null && !(bm && bm.pa !== null) ? el('span', { class: c.aa ? 'pi-on' : '' }, `${w.ac} ${fmt(c.ac / 10, 0)}°${c.aa ? ' · in uso' : ''}`) : null,
    c.ri !== null ? el('span', null, `Ritorno ${fmt(c.ri / 10, 0)}°`) : null,
    c.sn != null ? el('span', null, `Fuori sonda ${fmt(c.sn / 10, 1)}°`) : null,
    c.me != null ? el('span', null, `Fuori meteo ${fmt(c.me / 10, 1)}°`) : null,
    c.ch ? el('span', null, `Mandata chiesta ${c.mv}°`) : null,
    c.fn ? el('span', { class: 'pi-warn' }, `Finestra aperta: ${c.fn}`) : null,
    c.gu ? el('span', { class: 'pi-warn' }, 'Guasto: ' + cdGuasto(c.gf, c.gk)) : null);
  const prog = el('div', { class: 'cl-deum' },
    el('span', null, el('b', null, 'Programma '), el('span', { class: 'muted' }, caldStato(c, fasce))),
    el('span', { class: 'cl-deum-c' },
      c.mn ? el('button', { type: 'button', class: 'ghost', on: { click: () => caldComando(x, 3, 1) } }, 'Torna al programma') : null,
      el('button', { type: 'button', class: 'ghost', on: { click: () => { caldEdit = { x, righe: cdOrdina(fasce), ec: c.ec }; render(); } } }, 'Modifica')));
  const termo = el('div', { class: 'cl-deum' },
    el('span', null, el('b', null, 'Termostato '), el('span', { class: 'muted' }, c.to ? 'acceso' : `spento: la ${w.nome} non scalda i termosifoni`)),
    el('span', { class: 'cl-deum-c' }, (() => {
      const b = tondo('⏻', 'Termostato acceso o spento', () => {
        if (c.to && !confirm('Spengo il termostato? I termosifoni restano spenti finché non lo riaccendi (l\'acqua calda funziona).')) return;
        caldComando(x, 4, c.to ? 0 : 1);
      }, 'cl-picc cl-power');
      b.style.setProperty('--cl', '#EF9F27'); if (!c.to) b.classList.add('off'); return b;
    })()));
  // Biomassa e pompa di calore (ti 1-2) senza termostato della scheda: niente quadrante senza temperatura voluta (tg 0),
  // niente programma né riga del termostato senza fasce (fz "" e fa -2), niente − ⏻ + e note del bridge
  // se la scheda non accetta comandi o non c'è il quadrante.
  const nuovo = c.ti > 0, senzaQuadrante = nuovo && !c.tg, senzaProg = nuovo && c.fz === '' && c.fa === -2;
  const senzaTasti = nuovo && (!x.cmd || senzaQuadrante);
  const box = climCarta(x.id, 'box cl-box cd-box fold' + (c.ch ? '' : ' cl-spento'), true,
    [el('h2', null, x.name), el('span', { class: 'cl-badge' }, badge)], ...[
    senzaQuadrante ? null : dial,
    senzaTasti ? null : el('div', { class: 'cl-tasti' }, tondo('−', 'Meno', () => pm(-1)),
      tondo('⏻', c.ch ? 'Spegni i termosifoni' : 'Accendi i termosifoni', () => caldComando(x, 1, c.ch ? 0 : 1), 'cl-power'), tondo('+', 'Più', () => pm(1))),
    pillole,
    scheda || senzaTasti ? null : el('p', { class: 'muted cl-nota' }, 'Comanda il bridge: decide il suo termostato (qui sotto). Programma e − + della scheda valgono quando comanda la scheda o se il bridge non risponde.'),
    c.rp ? el('p', { class: 'muted cl-nota' }, 'Il bridge non risponde da 15 minuti: decide la scheda.') : null,
    bm ? bmFase(x, bm) : null,
    pc ? pcModo(x, pc) : null,
    senzaProg ? null : caldBarre(fasce, '#EF9F27'),
    senzaProg ? null : prog,
    scheda && !senzaProg ? termo : null,
    caldStoricoBox(x),
    el('p', { class: 'muted cl-nota' }, vecchio ? `Ultimo invio ${Math.round((now - x.t) / 60)} min fa.` : (x.pending || x.pendingFasce != null ? `Comando in arrivo alla ${w.nome}…` : `Aggiornato ${now - x.t} s fa.`),
      x.cmd || senzaTasti ? '' : ' Comandi dal sito spenti: attivali nella pagina della scheda, in Invio al sito Consumi.')].filter(Boolean));
  box.style.setProperty('--cl', colore);
  return box;
}
// Biomassa: puffer, fumi, combustibile (% o solo pieno/basso), ventilatore e pulizia; avvisi per blocco, combustibile basso e pulizia scaduta.
function bmPillole(b) {
  const gr = v => `${fmt(v / 10, 0)}°`;
  return [
    b.pa !== null ? el('span', null, `Puffer ${gr(b.pa)}${b.pb !== null ? ' / ' + gr(b.pb) : ''}`) : null,
    b.fu !== null ? el('span', null, `Fumi ${gr(b.fu)}`) : null,
    b.pl >= 0 ? el('span', { class: b.pl < 15 ? 'pi-warn' : '' }, `Combustibile ${b.pl}%`)
      : b.lb != null ? el('span', { class: b.lb ? 'pi-warn' : '' }, b.lb ? 'Combustibile basso' : 'Combustibile pieno') : null,
    b.vf >= 0 ? el('span', null, `Ventilatore ${b.vf}%`) : null,
    b.pu >= 0 ? el('span', { class: b.pu === 0 ? 'pi-warn' : '' }, b.pu === 0 ? 'Pulizia da fare' : `Pulizia fra ${b.pu} h`) : null,
    b.fs === 8 ? el('span', { class: 'pi-warn' }, 'Caldaia in blocco') : null];
}
// Riga della fase con le fasi del ciclo e il pulsante della pulizia del braciere (comando cld 8).
function bmFase(x, b) {
  const ciclo = [1, 2, 3, 4, 5, 6].map(f => el('span', { class: 'bm-f' + (f === b.fs ? ' on' : '') }, BM_FASI[f]));
  return el('div', { class: 'cl-deum' },
    el('span', null, el('b', null, 'Fase '), el('span', { class: 'muted' }, BM_FASI[b.fs] + (b.hl != null ? ` · ${b.hl} ore di lavoro` : ''))),
    el('span', { class: 'cl-deum-c' }, x.cmd ? el('button', { type: 'button', class: 'ghost', on: { click: () => {
      if (confirm('Avvio la pulizia del braciere adesso?')) caldComando(x, 8, 1);
    } } }, 'Pulizia braciere') : null),
    el('div', { class: 'bm-ciclo' }, ...ciclo));
}
// VMC (sola lettura): stato e velocità nel cartellino, temperature dei quattro flussi, recupero, ventilatori, batteria e consumo.
function vmcCard(x, now) {
  const v = x.vm, vecchio = now - x.t > OFFLINE_AFTER, acceso = v.st === 1 || v.st === 2;
  const gr = t => `${fmt(t / 10, 1)}°`;
  const badge = vecchio ? 'non risponde' : v.st === null ? 'stato non noto' : !acceso ? 'spenta'
    : (v.st === 2 ? 'boost' : 'accesa') + (v.ve ? ` · velocità ${v.ve}` : '');
  // Recupero di calore: quanto dell'aria esterna arriva alla temperatura della stanza (solo con salto di almeno 3°).
  const rec = acceso && v.im !== null && v.ex !== null && v.ri !== null && Math.abs(v.ri - v.ex) >= 30
    ? Math.round(100 * (v.im - v.ex) / (v.ri - v.ex)) : null;
  const pillole = el('div', { class: 'cm-pills cd-pills' },
    v.im !== null ? el('span', null, `Immissione ${gr(v.im)}`) : null,
    v.ri !== null ? el('span', null, `Ripresa ${gr(v.ri)}`) : null,
    v.ex !== null ? el('span', null, `Esterna ${gr(v.ex)}`) : null,
    v.es !== null ? el('span', null, `Espulsione ${gr(v.es)}`) : null,
    rec !== null && rec >= 0 && rec <= 100 ? el('span', null, `Recupero ${rec}%`) : null,
    v.v1 !== null || v.v2 !== null ? el('span', null, `Ventilatori ${v.v1 !== null ? v.v1 + '%' : '–'} / ${v.v2 !== null ? v.v2 + '%' : '–'}`) : null,
    v.bt !== null ? el('span', { class: v.bt ? 'pi-on' : '' }, (v.bt ? 'Batteria in funzione' : 'Batteria ferma') + (v.so !== null ? ` · soglia ${gr(v.so)}` : '')) : null,
    v.pd === 1 ? el('span', null, 'Pompa di calore accesa') : null,
    x.w !== null ? el('span', null, `${fmt(x.w, 0)} W`) : null);
  const box = climCarta(x.id, 'box cl-box cd-box fold' + (acceso && !vecchio ? '' : ' cl-spento'), true,
    [el('h2', null, x.name), el('span', { class: 'cl-badge' }, badge)], pillole,
    el('p', { class: 'muted cl-nota' }, vecchio ? `Ultimo invio ${Math.round((now - x.t) / 60)} min fa.` : `Aggiornato ${now - x.t} s fa.`));
  box.style.setProperty('--cl', acceso ? '#5DCAA5' : '#888780');
  return box;
}
// Pompa di calore aria-acqua: COP, aria, compressore, resa, resistenza e sbrinamento.
function pcPillole(p) {
  return [
    p.cp >= 0 ? el('span', null, `COP ${fmt(p.cp / 10, 1)}`) : null,
    p.ae !== null ? el('span', null, `Aria ${fmt(p.ae / 10, 1)}°`) : null,
    p.hz >= 0 ? el('span', null, `${p.hz} Hz`) : null,
    p.wt >= 0 ? el('span', null, `Resa ${fmt(p.wt / 1000, 1)} kW`) : null,
    p.rs ? el('span', { class: 'pi-on' }, 'Resistenza accesa') : null,
    p.sb ? el('span', { class: 'pi-warn' }, 'Sbrinamento') : null];
}
// Modo (comando cld 6) e acqua calda subito (cld 7).
function pcModo(x, p) {
  return el('div', { class: 'cl-deum' },
    el('span', null, el('b', null, 'Modo')),
    el('span', { class: 'cl-deum-c' }, x.cmd ? el('button', { type: 'button', class: 'ghost', on: { click: () => caldComando(x, 7, 1) } }, 'Acqua calda subito') : null),
    el('div', { class: 'cl-seg pc-modi' }, ...PC_MODI.map(([v, t]) => el('button', { type: 'button', class: v === p.md ? 'on' : '', ...(x.cmd ? {} : { disabled: '' }),
      on: { click: () => { if (v !== p.md) caldComando(x, 6, v); } } }, t))));
}
// Guasto OpenTherm (ID 5): segnalazioni standard (bit 0-5) e codice del display della caldaia.
const CD_GUASTI = ['serve assistenza', 'va sbloccata con il tasto reset', 'pressione dell\'acqua bassa', 'fiamma o gas', 'pressione dell\'aria', 'acqua troppo calda'];
function cdGuasto(gf, gk) {
  if (gf == null) return 'codice non letto';
  return [...CD_GUASTI.filter((_, i) => gf & (1 << i)), `codice ${gk} sul display`].join(', ');
}
// Storico (il sito lo tiene un anno) e guasti: letti solo col riquadro aperto, di nuovo ogni 5 minuti.
const cdStorico = {};
const CD_SPANS = [['48h', '48 ore'], ['7d', '7 giorni'], ['30d', '30 giorni'], ['1y', '1 anno']];
function caldStoricoBox(x) {
  const w = cdTipo(x.cd), cx = x.cx || {};
  const s = cdStorico[x.id] || (cdStorico[x.id] = { range: '48h' }), key = x.id + ':storico';
  const leggi = () => {
    if (s.loading || (s.data && s.data.span === s.range && Date.now() - s.t < 300000) || (s.err && Date.now() - s.t < 60000)) return;
    s.loading = true;
    api('cald_storico', { dev: x.id, range: s.range })
      .then(d => { s.data = d; s.err = null; }, e => { s.err = e.message; })
      .finally(() => { s.loading = false; s.t = Date.now(); render(); });
  };
  const aperto = key in climFold ? !!climFold[key] : false;
  if (aperto) leggi();
  const d = s.data && s.data.span === s.range ? s.data : null;
  const dentro = [el('div', { class: 'cl-seg' }, ...CD_SPANS.map(([k, t]) => el('button', { type: 'button', class: k === s.range ? 'on' : '',
    on: { click: () => { s.range = k; leggi(); render(); } } }, t)))];
  if (!d) dentro.push(el('p', { class: 'muted' }, s.err ? 'Errore: ' + s.err : 'Leggo…'));
  else {
    dentro.push(cdGrafico(d, [[1, '#1D9E75', 'stanza'], [2, '#888780', 'voluta', 1], [3, '#378ADD', 'esterna usata'], [4, '#64d2ff', 'sonda', 1], [5, '#bf5af2', 'meteo', 1]], null, 'Casa'),
      cdGrafico(d, [[6, '#EF9F27', 'mandata'], ...(cx.bm ? [[9, '#E24B4A', 'fumi'], [10, '#bf5af2', 'puffer alto']] : []),
        ...(cx.pc ? [[9, '#378ADD', 'aria esterna', 1]] : [])],
        [[7, '#1D9E7533', 'termosifoni accesi'], [8, '#EF9F2766', w.banda], ...(cx.pc ? [[11, '#64d2ff66', 'sbrinamento']] : [])],
        w.nome[0].toUpperCase() + w.nome.slice(1)));
    if (cx.pc) dentro.push(cdGrafico(d, [[10, '#1D9E75', 'COP']], null, 'Rendimento (COP)', ''));
    const g = d.guasti;
    dentro.push(el('h3', null, 'Guasti'), g.length ? el('div', { class: 'cd-guasti' }, ...g.map(([a, b, gf, gk]) => el('div', { class: 'cd-guasto' + (b ? '' : ' aperto') },
      el('span', null, cdGuasto(gf, gk)),
      el('span', { class: 'muted' }, `${cdQuando(a)} → ${b ? cdQuando(b) : 'adesso'} · ${cdDurata((b || d.now) - a)}`))))
      : el('p', { class: 'muted' }, 'Nessun guasto nell\'ultimo anno.'));
  }
  return climCarta(key, 'cd-sub fold', false, [el('h3', null, 'Storico e guasti'),
    el('span', { class: 'muted' }, d && d.guasti.some(r => !r[1]) ? 'guasto in corso' : '')], ...dentro);
}
const cdQuando = t => new Date(t * 1000).toLocaleString('it-IT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const cdDurata = s => { const m = Math.round(s / 60); return m < 60 ? `${m} min` : m < 2880 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.round(m / 1440)} giorni`; };
// Grafico SVG: righe (indice nel punto, colore, nome, tratteggio) e bande in % del passo (termosifoni, fiamma).
function cdGrafico(d, righe, bande, titolo, unita = '°') {
  const W = 600, H = 190, L = 34, R = 6, T = 8, B = 20, p = d.punti;
  const box = el('div', { class: 'cd-graf' }, el('div', { class: 'muted' }, titolo));
  if (!p.length) { box.append(el('p', { class: 'muted' }, 'Ancora nessun punto: il sito ne salva uno ogni 5 minuti.')); return box; }
  const t1 = d.now, t0 = t1 - { '48h': 172800, '7d': 604800, '30d': 2592000, '1y': 31622400 }[d.span];
  let lo = Infinity, hi = -Infinity;
  righe.forEach(([i]) => p.forEach(q => { if (q[i] != null) { lo = Math.min(lo, q[i] / 10); hi = Math.max(hi, q[i] / 10); } }));
  if (lo === Infinity) { lo = 0; hi = 1; }
  lo = Math.floor(lo - 1); hi = Math.ceil(hi + 1);
  const X = t => L + (t - t0) / (t1 - t0) * (W - L - R), Y = v => T + (hi - v) / (hi - lo) * (H - T - B);
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'cd-svg', role: 'img', 'aria-label': titolo });
  (bande || []).forEach(([i, col]) => p.forEach(q => { if (q[i] > 0) svg.append(svgEl('rect', { x: X(q[0]).toFixed(1), y: T,
    width: Math.max(1, X(q[0] + d.step) - X(q[0])).toFixed(1), height: H - T - B, fill: col, 'fill-opacity': Math.max(.25, q[i] / 100) })); }));
  const passo = Math.max(1, Math.round((hi - lo) / 5));
  for (let v = Math.ceil(lo); v <= hi; v += passo) {
    svg.append(svgEl('line', { x1: L, x2: W - R, y1: Y(v), y2: Y(v), class: 'cd-gr' }));
    const tx = svgEl('text', { x: L - 4, y: Y(v) + 4, 'text-anchor': 'end', class: 'cd-ax' }); tx.textContent = v + unita; svg.append(tx);
  }
  const tic = { '48h': 21600, '7d': 86400, '30d': 5 * 86400, '1y': 30 * 86400 }[d.span];
  for (let t = Math.ceil(t0 / tic) * tic; t < t1; t += tic) {
    const dd = new Date(t * 1000), tx = svgEl('text', { x: X(t), y: H - 5, 'text-anchor': 'middle', class: 'cd-ax' });
    tx.textContent = d.span === '48h' ? `${dd.getHours()}:00` : `${dd.getDate()}/${dd.getMonth() + 1}`; svg.append(tx);
  }
  righe.forEach(([i, col, , trat]) => {
    let path = '', su = false, prima = 0;
    p.forEach(q => { if (q[i] == null || q[0] - prima > 3 * d.step) su = false; if (q[i] == null) return;
      path += (su ? 'L' : 'M') + X(q[0]).toFixed(1) + ' ' + Y(q[i] / 10).toFixed(1); su = true; prima = q[0]; });
    if (path) svg.append(svgEl('path', { d: path, fill: 'none', stroke: col, 'stroke-width': 2, ...(trat ? { 'stroke-dasharray': '5 4' } : {}) }));
  });
  const voce = (col, n) => { const i = el('i'); i.style.background = col; return el('span', null, i, n); };   // stile dal codice: la pagina blocca style="…"
  box.append(svg, el('div', { class: 'cd-leg' }, ...righe.filter(([i]) => p.some(q => q[i] != null)).map(([, col, n]) => voce(col, n)),
    ...(bande || []).map(([, col, n]) => voce(col, n))));
  return box;
}
// Finestra del programma: fasce con i loro giorni e la temperatura fuori fascia; Salva manda tutto insieme alla scheda.
function caldProgramma() {
  const ed = caldEdit, x = ed.x, msg = el('p', { role: 'status', class: 'muted' }), lista = el('div', { class: 'cd-lista' });
  const close = () => { caldEdit = null; render(); };
  const disegna = () => {
    lista.replaceChildren(...ed.righe.map((r, n) => el('div', { class: 'cd-fascia' },
      el('div', { class: 'cd-gg' }, ...CD_GIORNI.map((g, i) => el('button', { type: 'button', class: r.g & (1 << i) ? 'on' : '', 'aria-label': CD_NOMI[i],
        on: { click: e => { r.g ^= 1 << i; e.currentTarget.classList.toggle('on'); } } }, g))),
      el('div', { class: 'cd-ore-in' },
        el('label', null, 'dalle ', el('input', { type: 'time', value: cdOra(r.a), on: { change: e => { r.a = cdMin(e.target.value); } } })),
        el('label', null, 'alle ', el('input', { type: 'time', value: r.b === 1440 ? '00:00' : cdOra(r.b), on: { change: e => { const m = cdMin(e.target.value); r.b = m === 0 ? 1440 : m; } } })),
        el('label', null, el('input', { type: 'number', min: 5, max: 30, step: 0.1, value: (r.t / 10).toFixed(1), 'aria-label': 'Gradi',
          on: { change: e => { r.t = Math.round(parseFloat(e.target.value) * 10); } } }), '°'),
        el('button', { type: 'button', class: 'ghost', 'aria-label': 'Togli la fascia', on: { click: () => { ed.righe.splice(n, 1); disegna(); } } }, '✕')))));
  };
  disegna();
  const eco = el('input', { type: 'number', min: 5, max: 30, step: 0.1, value: (ed.ec / 10).toFixed(1), 'aria-label': 'Gradi fuori dalle fasce' });
  const salva = async () => {
    const righe = cdOrdina(ed.righe);
    const male = righe.find(r => !r.g || r.a === null || r.b === null || r.a === r.b || !(r.t >= 50 && r.t <= 300));
    if (male) { msg.textContent = 'Ogni fascia vuole almeno un giorno, due orari diversi e gradi fra 5 e 30.'; msg.className = 'error'; return; }
    if (righe.length > 16) { msg.textContent = 'Al massimo 16 fasce.'; msg.className = 'error'; return; }
    const ec = Math.round(parseFloat(eco.value) * 10);
    if (!(ec >= 50 && ec <= 300)) { msg.textContent = 'Fuori dalle fasce: gradi fra 5 e 30.'; msg.className = 'error'; return; }
    try {
      await post('cald_prog', { id: x.id, fasce: cdTesto(righe) });
      if (ec !== ed.ec) await post('cald_cmd', { id: x.id, campo: 5, valore: ec });
      fastUntil = Date.now() + 120000;
      close();
    } catch (e) { msg.textContent = e.message; msg.className = 'error'; }
  };
  const panel = el('div', { class: 'mpanel cd-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Programma della caldaia', on: { click: e => e.stopPropagation() } },
    el('div', { class: 'mhead' }, el('div', { class: 'grow' }, el('div', { class: 'mtn' }, 'Programma'), el('div', { class: 'muted' }, x.name)),
      el('button', { class: 'mx', type: 'button', 'aria-label': 'Chiudi', on: { click: close } }, '✕')),
    el('p', { class: 'muted' }, 'Nelle fasce la caldaia tiene i gradi scritti, fuori dalle fasce la temperatura qui sotto. Una fascia che finisce prima di cominciare passa la mezzanotte.'),
    lista,
    el('div', { class: 'actions' }, el('button', { type: 'button', class: 'ghost', on: { click: () => {
      const u = ed.righe[ed.righe.length - 1];
      ed.righe.push(u ? { ...u } : { g: 31, a: 17 * 60, b: 22 * 60, t: 200 }); disegna();
    } } }, 'Aggiungi fascia')),
    el('div', { class: 'irow' }, el('span', null, 'Fuori dalle fasce'), el('label', null, eco, '°')),
    el('div', { class: 'actions' }, el('button', { type: 'button', on: { click: salva } }, 'Salva'), el('button', { type: 'button', class: 'ghost', on: { click: close } }, 'Annulla')),
    msg);
  return el('div', { class: 'msheet', on: { click: close } }, panel);
}
renders.clim = async () => {
  const d = await api('climatizzazione', {});
  const parti = [];
  if (d.clima.length) parti.push(el('div', { class: 'cl-griglia' }, ...d.clima.map(x => climaCard(x, d.now))));
  if (d.caldaia && d.caldaia.length) parti.push(el('div', { class: 'cl-griglia' }, ...d.caldaia.map(x => caldCard(x, d.now))));
  if (d.vmc && d.vmc.length) parti.push(el('div', { class: 'cl-griglia' }, ...d.vmc.map(x => vmcCard(x, d.now))));
  const bridge = piThermostat(d.pi);
  if (bridge) parti.push(bridge);
  if (caldEdit) parti.push(caldProgramma());
  if (!parti.length) {
    return [el('div', { class: 'box' }, el('h2', null, 'Climatizzazione'),
      el('p', { class: 'muted' }, 'Nessun clima, caldaia o VMC in questa casa. Aggiungi il Wemos clima, la scheda della caldaia o quella della VMC in Case e dispositivi (ID e codice dalla loro pagina, in Invio al sito Consumi) e attiva l\'invio.'))];
  }
  return parti;
};
