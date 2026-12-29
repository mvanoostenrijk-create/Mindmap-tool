'use strict';

/* ---------- Opslag. Fase 2 vervangt dit object door cloud-sync met dezelfde functies. ---------- */
// Mindmaps staan in IndexedDB (ruimte genoeg voor tientallen grote mindmaps); alleen kleine lijstjes staan in localStorage.
const idb = (() => {
  let dbp;
  const open = () => dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('mindmap', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('maps');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const tx = (mode, fn) => open().then(db => new Promise((res, rej) => {
    const t = db.transaction('maps', mode), q = fn(t.objectStore('maps'));
    t.oncomplete = () => res(q.result); t.onerror = t.onabort = () => rej(t.error);
  }));
  return { get: k => tx('readonly', s => s.get(k)), set: (k, v) => tx('readwrite', s => s.put(v, k)), del: k => tx('readwrite', s => s.delete(k)) };
})();
let storeFull = false;   // opslag van de browser zit vol of is geblokkeerd
const store = (() => {
  const K = 'mm:', mem = {};
  const get = k => { try { const v = localStorage.getItem(k); if (v !== null) return v; } catch {} return mem[k] ?? null; };
  const set = (k, v) => { mem[k] = v; try { localStorage.setItem(k, v); } catch { storeFull = true; } };
  const del = k => { delete mem[k]; try { localStorage.removeItem(k); } catch {} };
  const idx = () => JSON.parse(get(K + 'index') || '[]');
  return {
    async list() { return idx().sort((a, b) => b.updated - a.updated); },
    async load(id) {   // nieuwste van beide plekken: localStorage bevat alleen een noodkopie (zie keep) of data van vóór IndexedDB
      let a = null, b = null;
      try { a = await idb.get(id) || null; } catch {}
      try { const s = get(K + 'map:' + id); b = s ? JSON.parse(s) : null; } catch {}
      if (b) {   // noodkopie opruimen of alsnog naar IndexedDB verhuizen
        if (a && a.updated >= b.updated) del(K + 'map:' + id);
        else idb.set(id, b).then(() => del(K + 'map:' + id)).catch(() => {});
      }
      return a && b ? (b.updated > a.updated ? b : a) : a || b;
    },
    keep(m) { try { localStorage.setItem(K + 'map:' + m.id, JSON.stringify(m)); } catch {} },   // direct, voor als de app net wordt gesloten
    // quiet = afkomstig van de cloud: niet opnieuw terugsturen
    async save(m, quiet) {
      try { await idb.set(m.id, JSON.parse(JSON.stringify(m))); del(K + 'map:' + m.id); } catch { set(K + 'map:' + m.id, JSON.stringify(m)); }
      const l = idx().filter(x => x.id !== m.id);
      l.unshift({ id: m.id, title: m.title, updated: m.updated });
      set(K + 'index', JSON.stringify(l));
      if (!quiet) cloud.kick();
    },
    async remove(id, quiet) {
      try { await idb.del(id); } catch {}
      versions.wipe(id);
      del(K + 'map:' + id); set(K + 'index', JSON.stringify(idx().filter(x => x.id !== id)));
      if (!quiet) { const g = this.gone(); g[id] = Date.now(); this.setGone(g); cloud.kick(); }
    },
    gone() { return JSON.parse(get(K + 'gone') || '{}'); },   // lokaal verwijderd, nog door te geven aan de cloud
    setGone(g) { set(K + 'gone', JSON.stringify(g)); },
    title(id) { return idx().find(x => x.id === id)?.title; },   // synchroon, voor knoppen en export
    stamp(id) { return idx().find(x => x.id === id)?.updated; },
    getLast() { return get(K + 'last'); },
    setLast(id) { set(K + 'last', id); }
  };
})();

/* ---------- Toestand ---------- */
const $ = id => document.getElementById(id);
// Zwevende balken over het doek: links- en rechtsboven, en onderin (#dock). Hier opgebouwd, zodat een oudere pagina uit de cache niet stukgaat.
{
  const mk = (tag, id, cls) => Object.assign(document.createElement(tag), { id, className: cls || '' });
  const pane = mk('div', 'pane'), dock = mk('div', 'dock'), l = mk('div', 'topL', 'bar'), r = mk('div', 'topR', 'bar');
  const find = Object.assign(mk('button', 'bFind'), { textContent: '⌕', title: 'Zoeken in deze mindmap' }); find.setAttribute('aria-label', 'Zoeken in deze mindmap');
  $('canvas').before(pane); pane.append($('canvas'), $('top'), dock); dock.append($('peek'), $('tools'));
  l.append($('bHome'), $('bMenu'), $('title'), $('bSync'), find); r.append($('bUndo'), $('bRedo'), $('bOut'), $('bIn'), $('bFit')); $('top').append(l, r);
  for (const b of ['tFmt', 'tLink', 'tTask', 'tDel']) $(b).className = 'alt';   // staan in de balk bij de tak en achter Meer
}
// Toetsen terug naar de mindmap. Safari (iPad) laat de focus in een verborgen of ander veld staan en stuurt Enter en Tab daar dan heen; daarom zetten we hem bewust op het doek.
$('canvas').tabIndex = -1;
const keysBack = () => { if (!document.body.classList.contains('home')) $('canvas').focus({ preventScroll: true }); };
const KEY = /Mac|iP(ad|hone|od)/.test(navigator.platform) ? { mod: '⌘', alt: '⌥⇧' } : { mod: 'Ctrl+', alt: 'Alt+Shift+' };
const canvas = $('canvas'), world = $('world'), edges = $('edges'), ghost = $('ghost');
const PALETTES = {
  kleurrijk: { root: '#2563eb', c: ['#e5484d', '#f08c1a', '#2f9e6b', '#3b82f6', '#8b5cf6', '#d6409f', '#0ea5a4', '#b7791f'] },
  oceaan: { root: '#0f4c81', c: ['#0e7490', '#2563eb', '#0d9488', '#4f46e5', '#0284c7', '#1d4ed8', '#047857', '#6366f1'] },
  aarde: { root: '#7c2d12', c: ['#b45309', '#4d7c0f', '#9f1239', '#a16207', '#15803d', '#c2410c', '#78716c', '#92400e'] },
  grijs: { root: '#1f2937', c: ['#475569', '#64748b', '#334155', '#6b7280', '#52525b', '#57534e', '#3f3f46', '#71717a'] }
};
let COLORS = PALETTES.kleurrijk.c;
// Thema hoort bij de mindmap (synct mee): stijl van de takken, vorm van de lijnen, kleurenschema.
const theme = () => { const t = map?.theme || {}; return { style: t.style || 'omlijnd', edge: t.edge || 'boog', pal: PALETTES[t.palette] || PALETTES.kleurrijk }; };
// Prioriteit 1 (rood, dringend) t/m 9 (blauw): `node.prio`, getekend als gekleurd rondje met cijfer vóór de tekst (achtergrond van .txt)
const PRIO = [['#e03131', '#fff'], ['#f0592a', '#fff'], ['#f76707', '#fff'], ['#f59f00', '#1c2330'], ['#fcc419', '#1c2330'], ['#94d82d', '#1c2330'], ['#37b24d', '#fff'], ['#1098ad', '#fff'], ['#1c7ed6', '#fff']];
const PRIO_IMG = PRIO.map(([bg, fg], k) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 20 20'><circle cx='10' cy='10' r='10' fill='${bg}'/><text x='10' y='14.6' text-anchor='middle' font-family='Arial,Helvetica,sans-serif' font-size='13' font-weight='700' fill='${fg}'>${k + 1}</text></svg>`)}")`);
function prioChip(p, on, fn) {
  const b = document.createElement('button'); b.type = 'button'; b.className = 'pchip'; b.textContent = p; b.title = 'Prioriteit ' + p;
  b.style.background = PRIO[p - 1][0]; b.style.color = PRIO[p - 1][1]; b.classList.toggle('on', on); b.onclick = fn; return b;
}
const pre = n => (n.icon ? n.icon + ' ' : '') + (n.task ? (n.task.gone ? '⚠ ' : n.task.done ? '☑ ' : '☐ ') : '');
// Eigen opmaak van een tak (node.look): alleen geldige kleuren gebruiken, want een mindmap kan ook uit een bestand komen
const hex = c => /^#[0-9a-f]{6}$/i.test(c || '') ? c : '';
const FONTS = { schreef: 'Georgia, "Times New Roman", serif', machine: 'ui-monospace, Menlo, Consolas, "Courier New", monospace' };
const onColor = c => { const [r, g, b] = [1, 3, 5].map(k => parseInt(c.slice(k, k + 2), 16)); return r * .299 + g * .587 + b * .114 > 150 ? '#1c2330' : '#ffffff'; };   // leesbare tekst op een gekleurd vlak
const inkOf = l => hex(l.ink) || (hex(l.fill) && l.shape !== 'lijn' ? onColor(l.fill) : '');
const post = n => (n.note ? ' 🗒' : '') + (n.link ? ' 🔗' : '') + (n.map ? ' 🗺' : '') + (n.files?.length ? ' 📎' : '');
// Webadressen in de tekst van een tak werken als link: onderstreept in de tak, onderin beeld en in het contextmenu
const URL_RE = /(?:\bhttps?:\/\/|\bwww\.|(?<![@\w.\/-])(?=[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:nl|com|org|net|eu|be|de|io|ai|app|dev|gov|info)\b))[^\s<>"']+/gi;   // ook kale domeinen als rvo.nl, niet in e-mailadressen
const urlHits = s => [...(s || '').matchAll(URL_RE)].map(m => {   // [positie, getoonde tekst, adres]; leestekens aan het eind horen er niet bij
  let raw = m[0].replace(/[.,;:!?'"]+$/, '');
  while (raw.endsWith(')') && raw.split(')').length > raw.split('(').length) raw = raw.slice(0, -1).replace(/[.,;:!?'"]+$/, '');   // haakje van de zin, niet van het adres
  return [m.index, raw, /^https?:\/\//i.test(raw) ? raw : 'https://' + raw];
});
const linksOf = n => [...new Set([n.link, ...urlHits(n.text).map(h => h[2])].filter(Boolean))];
const shortUrl = u => u.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '').slice(0, 40);
function showText(t, s) {   // tekst van een tak, met webadressen als onderstreepte span
  const parts = []; let at = 0;
  for (const [i, raw, href] of urlHits(s)) {
    if (i > at) parts.push(s.slice(at, i));
    const u = Object.assign(document.createElement('span'), { className: 'url', textContent: raw, title: 'Tik om te openen' }); u.dataset.href = href;
    parts.push(u); at = i + raw.length;
  }
  if (at < s.length) parts.push(s.slice(at));
  t.replaceChildren(...parts); t.shown = s;
}
const setLook = v => { v && v !== 'auto' ? document.documentElement.dataset.theme = v : delete document.documentElement.dataset.theme; };
const getLook = () => { try { return localStorage.getItem('mm:look') || 'auto'; } catch { return 'auto'; } };
setLook(getLook());
const HG = 52, VG = 12;
let map = null, sel = null, editing = null, editOrig = '';
let view = { x: 0, y: 0, s: 1 };
let undo = [], redo = [], saveTimer = 0;
let selLink = null, linking = null;
let trail = [];   // [{id,title}] van mindmaps waar je via een doorklik vandaan komt (laatste = waar de terugknop heen gaat)
let picking = null;   // {node,target} terwijl je in het overzicht een mindmap kiest voor een tak
let hint = '', hintTimer = 0;   // korte melding onderin de editor
// Gekopieerde koppeling naar een mindmap (vanuit het overzicht), per apparaat; wordt na plakken gewist
const clip = (() => {
  let mem = null;
  return {
    get() { try { return JSON.parse(localStorage.getItem('mm:clip')); } catch { return mem; } },
    set(v) { mem = v; if (v) branch.set(null); try { v ? localStorage.setItem('mm:clip', JSON.stringify(v)) : localStorage.removeItem('mm:clip'); } catch {} }
  };
})();
// Gekopieerde of geknipte tak met alles eronder: {node, links, from (mindmap), cut, text, ok}; per apparaat, ook in een andere mindmap te plakken
const branch = (() => {
  let mem = null;
  return {
    get() { if (mem) return mem; try { return mem = JSON.parse(localStorage.getItem('mm:branch')); } catch { return null; } },
    reload() { mem = null; },
    set(v) { mem = v; try { v ? localStorage.setItem('mm:branch', JSON.stringify(v)) : localStorage.removeItem('mm:branch'); } catch { try { localStorage.removeItem('mm:branch'); } catch {} } }
  };
})();
addEventListener('storage', e => { if (e.key === 'mm:branch') branch.reload(); });   // ander tabblad
// Adres van een mindmap (…/#m=<id>) of van een tak daarin (…/#m=<id>&n=<tak-id>) in deze app → {id, spot}, anders null
const addrOf = (id, spot) => '#m=' + id + (spot ? '&n=' + spot : '');
const mapIdOf = s => {
  try {
    const u = new URL(String(s).trim()), here = new URL(location.href), path = x => x.pathname.replace(/index\.html$/, '');
    const q = new URLSearchParams(u.hash.slice(1)), id = u.origin === here.origin && path(u) === path(here) && q.get('m');
    return id ? { id, spot: q.get('n') || undefined } : null;
  } catch { return null; }
};
// Doel van een doorklik: `node.map` = mindmap, `node.spot` = tak (of whiteboard-element) daarin; zonder spot de hele mindmap
const setJump = (n, id, spot) => { if (id) n.map = id; else delete n.map; if (id && spot) n.spot = spot; else delete n.spot; };
const findIn = (m, id) => (function f(n) { return n.id === id ? n : n.children.reduce((a, k) => a || f(k), null); })(m.root) || (m.items || []).find(i => i.id === id) || null;
const short = (t, k = 30) => { t = (t || '').trim().replace(/\s+/g, ' ') || '(leeg)'; return t.length > k ? t.slice(0, k) + '…' : t; };
const spots = new Map();   // tekst van gekoppelde takken in andere mindmaps: 'map/tak' → {at, text}; text null = tak bestaat niet meer
function spotText(id, spot) {   // synchroon wat we weten (undefined = nog aan het laden); haalt bij een nieuwere mindmap de tekst opnieuw op
  const k = id + '/' + spot, at = store.stamp(id), c = spots.get(k);
  if (c?.at === at) return c.text;
  spots.set(k, { at, text: c?.text });
  store.load(id).then(m => {
    if (!m) return;
    const t = findIn(m, spot); spots.set(k, { at, text: t ? t.text : null });
    if (map && !isHome() && !editing && info.get(sel)?.node.spot === spot) ui();
  });
  return c?.text;
}
// Whiteboard: losse elementen op het doek, `map.items = [{id,kind,x,y,w,h,text,color?}]` met kind note/rect/oval/text.
let selItem = null, boardOpen = false, lay = 0, multiMode = false;
const more = new Set();   // bij meervoudige selectie: alle gekozen elementen (selItem is dan het laatst gekozene)
const picks = () => more.size ? [...more] : selItem ? [selItem] : [];
const iels = new Map(), lasso = document.createElement('div');
const ICOL = [{ f: '#fff3a3', e: '#c9a700' }, { f: '#ffd0d0', e: '#d9534f' }, { f: '#cfe9ff', e: '#3b82c4' }, { f: '#d5f5d0', e: '#3f9e56' }, { f: '#ead7ff', e: '#8b5cf6' }, { f: '#ffe0b8', e: '#e08a1e' }, { f: '#e5e7eb', e: '#6b7280' }];
const item = id => map?.items?.find(i => i.id === id);
const has = id => info.has(id) || !!item(id);   // tak of whiteboard-element   // geselecteerde verbinding; tak van waaruit een verbinding wordt getrokken
const els = new Map(), geo = new Map();
let info = new Map();
let uidN = 0;
const uid = () => Date.now().toString(36) + (uidN++).toString(36) + Math.random().toString(36).slice(2, 7);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/* ---------- Model ---------- */
function index() {
  info = new Map();
  (function walk(n, parent, depth, side, color, visible) {
    info.set(n.id, { node: n, parent, depth, side, color, visible });
    for (const c of n.children)
      walk(c, n, depth + 1, depth ? side : (c.side || 'right'), c.color ?? (depth ? color : 0), visible && (!n.collapsed || !depth));
  })(map.root, null, 0, null, 0, true);
  if (map.links) map.links = map.links.filter(l => has(l.a) && has(l.b));
}
function touch() {
  map.updated = Date.now();
  map.title = map.root.text.trim() || 'Naamloos';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 300);
}
function flush() { clearTimeout(saveTimer); saveTimer = 0; if (map) { store.keep(map); store.save(map); } }
const snapshot = () => JSON.stringify({ root: map.root, links: map.links || [], items: map.items || [], theme: map.theme || {} });
function snap() { versions.auto(); undo.push(snapshot()); if (undo.length > 100) undo.shift(); redo = []; }
function change(fn) { snap(); fn(); touch(); render(); }
function timeTravel(from, to) {
  if (!from.length) return;
  commitEdit();
  to.push(snapshot());
  Object.assign(map, JSON.parse(from.pop()));
  index();
  if (selItem && !item(selItem)) selItem = null;
  if (!selItem && !info.has(sel)) sel = map.root.id;
  touch(); render();
}
const nextColor = () => map.root.children.reduce((m, c) => Math.max(m, (c.color || 0) + 1), 0);
const isInside = (id, ancestorId) => { for (let i = info.get(id); i; i = i.parent && info.get(i.parent.id)) if (i.node.id === ancestorId) return true; return false; };

/* ---------- Tekenen ---------- */
function mkEl(id) {
  const el = document.createElement('div');
  el.dataset.id = id;
  el.innerHTML = '<span class="txt"></span><button class="tog" tabindex="-1"></button>';
  world.appendChild(el); els.set(id, el);
  return el;
}
const countAll = n => n.children.reduce((a, c) => a + 1 + countAll(c), 0);

function render() {
  index();
  if (selItem && !item(selItem)) selItem = null;
  for (const id of more) if (!item(id)) more.delete(id);
  if (!selItem || more.size < 2) more.clear();
  const th = theme(); COLORS = th.pal.c; world.dataset.style = th.style; world.style.setProperty('--rootc', th.pal.root);
  for (const [id, i] of info) {
    if (!i.visible) continue;
    const el = els.get(id) || mkEl(id), n = i.node;
    el.className = 'node ' + (i.depth ? i.side : 'root') + ' d' + Math.min(i.depth, 2) + (id === sel ? ' sel' : '')
      + (n.task ? ' task' + (n.task.gone ? ' gone' : n.task.done ? ' done' : '') : '');
    if (n.task?.due && !n.task.done && !n.task.gone) el.dataset.due = fmtDue(n.task.due); else delete el.dataset.due;
    if (i.depth) el.style.setProperty('--c', COLORS[i.color % COLORS.length]);
    const lk = n.look || {}, under = lk.shape === 'lijn', plain = th.style === 'minimaal' && i.depth > 1 && lk.shape && !under;   // gekozen vorm ook tonen als het thema geen randen heeft
    if (['rond', 'recht', 'pil', 'ovaal', 'lijn'].includes(lk.shape)) el.classList.add('s-' + lk.shape);
    Object.assign(el.style, {
      background: under ? '' : hex(lk.fill) || (plain ? 'var(--surface)' : ''), color: inkOf(lk),
      borderColor: lk.edge === 'geen' ? 'transparent' : hex(lk.edge) ? (under ? 'transparent transparent ' : '') + lk.edge : plain ? 'var(--c)' : '',
      fontWeight: lk.b === undefined ? '' : lk.b ? 700 : 400, fontStyle: lk.i ? 'italic' : '', fontFamily: FONTS[lk.font] || '',
      fontSize: lk.size === 'klein' ? (i.depth ? '12px' : '15px') : lk.size === 'groot' ? (i.depth ? '20px' : '25px') : ''
    });
    const txt = el.firstChild, tog = el.lastChild, a = pre(n), z = post(n);
    if (a) txt.dataset.pre = a; else delete txt.dataset.pre;
    txt.classList.toggle('prio', !!n.prio); txt.style.backgroundImage = n.prio ? PRIO_IMG[n.prio - 1] : '';
    if (z) txt.dataset.post = z; else delete txt.dataset.post;
    let im = el.querySelector('img');
    if (n.img) {
      if (!im) { im = document.createElement('img'); im.draggable = false; el.insertBefore(im, tog); }
      if (im.getAttribute('src') !== n.img.src) im.src = n.img.src;
      const k = Math.min(1, 140 / n.img.w); im.width = Math.round(n.img.w * k); im.height = Math.round(n.img.h * k);   // vaste maat: indeling klopt meteen
      im.title = n.img.by || '';
    } else if (im) im.remove();
    if (id !== editing && (txt.shown !== n.text || txt.textContent !== n.text)) showText(txt, n.text);
    tog.hidden = !i.depth || !n.children.length;
    tog.textContent = n.collapsed ? countAll(n) : '−';
    tog.title = n.collapsed ? 'Uitklappen' : 'Inklappen';
  }
  for (const [id, el] of els) if (!info.get(id)?.visible) { el.remove(); els.delete(id); }
  drawItems(); layout(); ui();
}
function drawItems() {
  const list = map.items || [];
  for (const it of list) {
    let el = iels.get(it.id);
    if (!el) { el = document.createElement('div'); el.dataset.id = it.id; el.innerHTML = '<span class="txt"></span><i class="grip"></i>'; world.appendChild(el); iels.set(it.id, el); }
    el.className = 'item ' + it.kind + (it.id === selItem || more.has(it.id) ? ' sel' : '') + (more.size ? ' many' : '');
    const c = ICOL[(it.color || 0) % ICOL.length];
    Object.assign(el.style, { left: it.x + 'px', top: it.y + 'px', width: it.w + 'px', minHeight: it.h + 'px' });
    el.style.setProperty('--c', c.f); el.style.setProperty('--e', c.e);
    if (it.id !== editing && el.firstChild.textContent !== it.text) el.firstChild.textContent = it.text;
  }
  for (const [id, el] of iels) if (!list.some(i => i.id === id)) { el.remove(); iels.delete(id); }
}
const layoutSoon = () => { lay ||= requestAnimationFrame(() => { lay = 0; if (map) layout(); }); };

// Boomindeling: midden op (0,0), takken links en rechts. size(node) geeft {w,h}; ook gebruikt voor de miniaturen in het overzicht.
function arrange(root, size, hg, vg) {
  const out = new Map(), sh = new Map(), kids = n => (n.collapsed && n !== root ? [] : n.children);
  const G = n => { let g = out.get(n.id); if (!g) out.set(n.id, g = { ...size(n) }); return g; };
  const H = n => { if (!sh.has(n.id)) sh.set(n.id, Math.max(G(n).h, stackH(kids(n))) + (n.frame && n !== root ? 2 * vg : 0)); return sh.get(n.id); };
  const stackH = l => l.reduce((a, c) => a + H(c), 0) + vg * Math.max(0, l.length - 1);
  const stack = (l, x, cy, dir) => { let y = cy - stackH(l) / 2; for (const c of l) { const h = H(c); place(c, x, y + h / 2, dir); y += h + vg; } };
  const place = (n, x, cy, dir) => {
    const g = G(n);
    g.x = dir > 0 ? x : x - g.w; g.y = cy - g.h / 2; g.dir = dir;
    stack(kids(n), dir > 0 ? x + g.w + hg : x - g.w - hg, cy, dir);
  };
  const g = G(root);
  g.x = -g.w / 2; g.y = -g.h / 2; g.dir = 0;
  stack(root.children.filter(c => c.side !== 'left'), g.w / 2 + hg, 0, 1);
  stack(root.children.filter(c => c.side === 'left'), -g.w / 2 - hg, 0, -1);
  return out;
}
// Kaders om takken met hun zichtbare subtakken: [{x,y,w,h,c}], buitenste eerst. Een kader in een kader past er altijd binnen.
function frames(root, at, pad) {
  const out = [];
  const box = n => {
    const g = at.get(n.id); if (!g) return null;
    const k = out.length, c = n !== root && hex(n.frame); if (c) out.push(null);
    let x = g.x, y = g.y, X = g.x + g.w, Y = g.y + g.h;
    if (n.collapsed && n.children.length && n !== root) { if (g.dir > 0) X += 30; else x -= 30; }   // het knopje met het aantal hoort erbij
    else for (const b of n.children.map(box)) if (b) { x = Math.min(x, b[0]); y = Math.min(y, b[1]); X = Math.max(X, b[2]); Y = Math.max(Y, b[3]); }
    if (c) { x -= pad; y -= pad; X += pad; Y += pad; out[k] = { x, y, w: X - x, h: Y - y, c }; }
    return [x, y, X, Y];
  };
  box(root); return out;
}
function edgePath(x1, y1, x2, y2, kind) {
  const mx = (x1 + x2) / 2;
  return kind === 'recht' ? `M${x1} ${y1}L${x2} ${y2}` : kind === 'haaks' ? `M${x1} ${y1}H${mx}V${y2}H${x2}` : `M${x1} ${y1}C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`;
}
const edgeEnds = (p, q) => [p.dir > 0 ? q.x + q.w : q.x, q.y + q.h / 2, p.dir > 0 ? p.x : p.x + p.w, p.y + p.h / 2];

// Verbinding tussen twee takken: gestippelde boog met pijlpunt. Geeft [lijn, pijlpunt] als SVG-paden (ook gebruikt in de export).
function linkShape(A, B) {
  const ax = A.x + A.w / 2, ay = A.y + A.h / 2, bx = B.x + B.w / 2, by = B.y + B.h / 2;
  const len = Math.hypot(bx - ax, by - ay) || 1, bend = Math.min(60, len * 0.2);
  const mx = (ax + bx) / 2 - (by - ay) / len * bend, my = (ay + by) / 2 + (bx - ax) / len * bend;
  const edge = (r, cx, cy) => { const dx = mx - cx, dy = my - cy, k = Math.min(Math.abs((r.w / 2 + 4) / (dx || 1e-6)), Math.abs((r.h / 2 + 4) / (dy || 1e-6)), 1); return [cx + dx * k, cy + dy * k]; };
  const [sx, sy] = edge(A, ax, ay), [ex, ey] = edge(B, bx, by), ang = Math.atan2(ey - my, ex - mx);
  const p = o => `${(ex - 10 * Math.cos(ang + o)).toFixed(1)} ${(ey - 10 * Math.sin(ang + o)).toFixed(1)}`;
  const f = v => v.toFixed(1);
  return [`M${f(sx)} ${f(sy)}Q${f(mx)} ${f(my)} ${f(ex)} ${f(ey)}`, `M${f(ex)} ${f(ey)}L${p(0.45)}L${p(-0.45)}Z`];
}
function layout() {
  geo.clear();
  for (const [k, v] of arrange(map.root, n => { const el = els.get(n.id); return { w: el.offsetWidth, h: el.offsetHeight }; }, HG, VG)) geo.set(k, v);
  for (const it of map.items || []) { const el = iels.get(it.id); if (el) geo.set(it.id, { x: it.x, y: it.y, w: el.offsetWidth, h: el.offsetHeight, dir: 0 }); }
  const kind = theme().edge, fr = frames(map.root, geo, VG);
  let d = fr.map(f => `<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="16" fill="${f.c}" fill-opacity=".12" stroke="${f.c}" stroke-width="1.5"/>`).join('');
  for (const [id, el] of els) {
    const p = geo.get(id), i = info.get(id);
    el.style.left = p.x + 'px'; el.style.top = p.y + 'px';
    if (i.parent) d += `<path d="${edgePath(...edgeEnds(p, geo.get(i.parent.id)), i.node.look?.kind || kind)}" stroke="${hex(i.node.look?.line) || COLORS[i.color % COLORS.length]}"/>`;
  }
  for (const l of map.links || []) {
    const A = geo.get(l.a), B = geo.get(l.b); if (!A || !B) continue;   // een eind zit in een ingeklapte tak
    const [line, head] = linkShape(A, B), on = l.id === selLink ? ' on' : '';
    d += `<path class="lk${on}" d="${line}"/><path class="lkh${on}" d="${head}"/><path class="lkhit" data-link="${l.id}" d="${line}"/>`;
  }
  edges.innerHTML = d;
  // De SVG krijgt de echte afmetingen van de mindmap; Safari laat anders sporen achter bij het schuiven.
  let a = 0, b = 0, c = 0, e = 0;
  for (const q of [...geo.values(), ...fr]) { a = Math.min(a, q.x); b = Math.min(b, q.y); c = Math.max(c, q.x + q.w); e = Math.max(e, q.y + q.h); }
  a -= 70; b -= 70; const w = c - a + 70, h = e - b + 70;
  edges.setAttribute('viewBox', `${a} ${b} ${w} ${h}`);
  Object.assign(edges.style, { left: a + 'px', top: b + 'px', width: w + 'px', height: h + 'px' });
  applyView();
}
function applyView() { world.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.s})`; mini.place(); }

function ui() {
  $('title').textContent = map.title;
  document.title = map.title + ' · Mindmap';
  const i = sel && info.get(sel);
  $('tChild').disabled = $('tEdit').disabled = $('tTask').disabled = !i;
  if (selItem) $('tEdit').disabled = false;
  const n = i && i.node;
  const cl = !linking && clip.get(), paste = cl && cl.id !== map.id && (cl.spot ? cl.text : store.title(cl.id) || cl.title);
  const urls = !linking && n ? linksOf(n) : [];
  $('peek').hidden = !(linking || paste || hint || urls.length || n && (n.note || n.map || n.files?.length));
  $('peekPaste').hidden = $('peekDrop').hidden = !paste; $('peekJoin').hidden = !paste || !n;
  if (paste) { $('peekJoin').textContent = '🗺 Koppel deze tak aan "' + short(paste) + '"'; $('peekPaste').textContent = n ? '+ Plak als nieuwe subtak' : '🗺 Plak koppeling naar "' + short(paste) + '"'; }
  const to = !linking && n?.map, toTitle = to && store.title(to), pm = $('peekMap');
  pm.hidden = !to; pm.disabled = !toTitle;
  const at = toTitle && n.spot ? spotText(to, n.spot) : undefined;
  if (to) pm.textContent = at === null ? '🗺 Open "' + short(toTitle) + '" (de gekoppelde tak bestaat niet meer)' : at !== undefined ? '🗺 Open "' + short(at) + '" in "' + short(toTitle) + '"' : toTitle ? '🗺 Open "' + toTitle.slice(0, 40) + '"' : '🗺 De gekoppelde mindmap staat niet op dit apparaat';
  const back = trail.at(-1)?.title;
  $('bBack').hidden = !back;
  if (back) { $('bBack').innerHTML = '←<span></span>'; $('bBack').lastChild.textContent = ' ' + back; $('bBack').title = 'Terug naar ' + back; }
  $('peekFiles').replaceChildren(...(linking || !n ? [] : n.files || []).map(f => {
    const b = document.createElement('button'); b.textContent = '📎 ' + f.name;
    b.onclick = async () => { if (!await files.open(f)) $('peekNote').textContent = 'Bijlage openen lukt niet. Ben je ingelogd en online?'; };
    return b;
  }));
  $('peekLink').hidden = !urls.length;
  $('peekNote').textContent = linking ? 'Tik op de tak of het element waarmee je wilt verbinden. Esc of een tik op de achtergrond annuleert.' : hint || n && n.note || '';
  if (urls.length) { $('peekLink').href = urls[0]; $('peekLink').textContent = '🔗 ' + shortUrl(urls[0]); }
  ($('peekUrls') || $('peekLink').after(Object.assign(document.createElement('span'), { id: 'peekUrls' })) || $('peekUrls'))
    .replaceChildren(...urls.slice(1, 4).map(u => Object.assign(document.createElement('a'), { href: u, target: '_blank', rel: 'noopener', textContent: '🔗 ' + shortUrl(u) })));
  $('tSib').disabled = $('tDel').disabled = !i || !i.parent;
  if (selLink || selItem) $('tDel').disabled = false;
  $('tDel').classList.toggle('alt', !selLink && !selItem);   // voor takken staat Verwijder achter Meer
  const si = item(selItem);
  $('board').hidden = !(boardOpen || si); $('tBoard').classList.toggle('on', boardOpen);
  $('wColors').hidden = !si || si.kind === 'text' && !more.size; $('wMulti').classList.toggle('on', multiMode);
  [...$('wColors').children].forEach((b, k) => b.classList.toggle('on', !!si && (si.color || 0) === k));
  $('tLink').disabled = !i && !si; $('tLink').textContent = linking ? 'Kies doel…' : 'Verbind';
  $('tFold').disabled = !i || !i.parent || !i.node.children.length;
  $('bUndo').disabled = !undo.length; $('bRedo').disabled = !redo.length;
  mini.draw();
}

/* ---------- Beeld ---------- */
function zoomAt(cx, cy, f) {
  const r = canvas.getBoundingClientRect(), px = cx - r.left, py = cy - r.top;
  const ns = clamp(view.s * f, 0.15, 3); f = ns / view.s;
  view.x = px - (px - view.x) * f; view.y = py - (py - view.y) * f; view.s = ns;
  applyView();
}
const inset = () => ({ t: $('top').offsetHeight + 8, b: $('dock').offsetHeight });   // ruimte die de zwevende balken innemen
function zoomCenter(f) { const r = canvas.getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, f); }
function fit() {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (const g of [...geo.values(), ...frames(map.root, geo, VG)]) { a = Math.min(a, g.x); b = Math.min(b, g.y); c = Math.max(c, g.x + g.w); d = Math.max(d, g.y + g.h); }
  const W = canvas.clientWidth, m = inset(), Hh = canvas.clientHeight - m.t - m.b;
  view.s = clamp(Math.min((W - 80) / (c - a), (Hh - 40) / (d - b)), 0.15, 1);
  view.x = W / 2 - (a + c) / 2 * view.s; view.y = m.t + Hh / 2 - (b + d) / 2 * view.s;
  applyView();
}
function ensureVisible(id) {
  const g = geo.get(id); if (!g) return;
  const W = canvas.clientWidth, Hh = canvas.clientHeight, m = 24, q = inset();
  const l = view.x + g.x * view.s, t = view.y + g.y * view.s, r = l + g.w * view.s, b = t + g.h * view.s;
  if (l < m) view.x += m - l; else if (r > W - m) view.x -= r - (W - m);
  if (t < q.t + m) view.y += q.t + m - t; else if (b > Hh - q.b - m) view.y -= b - (Hh - q.b - m);
  applyView();
}
function selectItem(id) { selLink = linking = sel = null; more.clear(); selItem = id; render(); }
function select(id) { if (sel === id && !selLink && !linking && !selItem) return; selLink = linking = selItem = null; sel = id; render(); if (id) ensureVisible(id); }

/* ---------- Bewerken ---------- */
function startEdit(id, all = true) {
  commitEdit();
  if (item(id)) { sel = null; more.clear(); selItem = id; } else { sel = id; selItem = null; }
  render(); ensureVisible(id);
  const t = (els.get(id) || iels.get(id)).firstChild;
  mini.hide();
  editing = id; editOrig = (info.get(id)?.node || item(id)).text;
  t.contentEditable = 'true';
  try { t.contentEditable = 'plaintext-only'; } catch {}
  t.focus();
  const r = document.createRange(); r.selectNodeContents(t); if (!all) r.collapse(false);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
}
function commitEdit(cancel) {
  if (!editing) return;
  const id = editing, t = (els.get(id) || iels.get(id))?.firstChild, n = info.get(id)?.node || item(id);
  editing = null;
  if (t && n) {
    const v = cancel ? editOrig : t.innerText.replace(/ /g, ' ').trim();
    t.contentEditable = 'false'; t.blur();
    if (v !== n.text) { snap(); n.text = v; touch(); }
    if (!n.text && n.kind === 'text') { map.items = map.items.filter(i => i !== n); touch(); }   // lege losse tekst is onzichtbaar: weg ermee
    if (info.has(id)) showText(t, n.text); else t.textContent = n.text;
  }
  render();
}
world.addEventListener('focusout', e => { if (editing && e.target.closest?.('.node,.item')?.dataset.id === editing) commitEdit(); });
world.addEventListener('input', () => { if (editing) layout(); });

function addChild(pid = sel || map.root.id) {
  commitEdit();
  const p = info.get(pid).node, c = { id: uid(), text: '', children: [] };
  if (p === map.root) {
    const left = p.children.filter(x => x.side === 'left').length;
    c.side = left < p.children.length - left ? 'left' : 'right'; c.color = nextColor();
  }
  change(() => { p.collapsed = false; p.children.push(c); });
  startEdit(c.id);
}
function addSibling() {
  commitEdit();
  const i = sel && info.get(sel);
  if (!i) return;
  if (!i.parent) return addChild(sel);
  const c = { id: uid(), text: '', children: [] }, arr = i.parent.children;
  if (i.parent === map.root) { c.side = i.node.side || 'right'; c.color = nextColor(); }
  change(() => arr.splice(arr.indexOf(i.node) + 1, 0, c));
  startEdit(c.id);
}
function removeSel() {
  commitEdit();
  if (selLink) { change(() => { map.links = map.links.filter(l => l.id !== selLink); selLink = null; }); return; }
  if (selItem) { const ids = picks(); change(() => { map.items = map.items.filter(i => !ids.includes(i.id)); selItem = null; }); return; }
  const i = sel && info.get(sel);
  if (!i?.parent) return;
  const arr = i.parent.children, k = arr.indexOf(i.node);
  change(() => { arr.splice(k, 1); sel = (arr[k] || arr[k - 1] || i.parent).id; });
}
function toggle(id = sel) {
  commitEdit();
  const i = id && info.get(id);
  if (!i?.parent || !i.node.children.length) return;
  change(() => { i.node.collapsed = !i.node.collapsed; if (sel && sel !== id && isInside(sel, id)) sel = id; });
}
function moveNode(id, targetId, mode, side) {
  const a = info.get(id), t = info.get(targetId);
  change(() => {
    a.parent.children.splice(a.parent.children.indexOf(a.node), 1);
    let home = t.node;
    if (mode === 'into') { home.children.push(a.node); home.collapsed = false; }
    else { home = t.parent; home.children.splice(home.children.indexOf(t.node) + (mode === 'after' ? 1 : 0), 0, a.node); side = t.node.side || 'right'; }
    if (home === map.root) { a.node.side = side; if (a.node.color == null) a.node.color = nextColor(); }
    sel = id;
  });
}

/* ---------- Muis, pen en touch ---------- */
const pts = new Map();
let g = null, lastTap = { id: null, t: 0 };

function tappedLink(e, nodeEl, n) {   // adres onder de vinger/muis, of n.link als je op de iconen achter de tekst tikt (🔗 staat in ::after)
  const u = e.target.closest('.url'); if (u) return u.dataset.href;
  const txt = e.target.closest('.txt'); if (!n?.link || !txt) return null;
  const r = document.createRange(); r.selectNodeContents(txt);
  const rects = [...r.getClientRects()].filter(q => q.width), last = rects.at(-1);
  if (!last) return n.link;   // geen tekst: alles is icoon
  return e.clientY > last.bottom + 2 || e.clientX > last.right + 2 && e.clientY >= last.top - 4 ? n.link : null;
}
canvas.addEventListener('pointerdown', e => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  const nodeEl = e.target.closest('.node'), itemEl = e.target.closest('.item');
  if (editing) { if ((nodeEl || itemEl)?.dataset.id === editing) return; commitEdit(); }
  keysBack();
  if (e.target.closest('.tog')) return;
  const hit = e.target.closest('[data-link]');
  if (hit) { linking = null; sel = selItem = null; selLink = hit.dataset.link; render(); return; }
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  canvas.setPointerCapture(e.pointerId);
  if (pts.size === 2) { endDrag(); world.classList.add('moving'); g = { type: 'pinch', ...pinchState() }; return; }
  if (pts.size > 2) return;
  const it = itemEl && item(itemEl.dataset.id), id = nodeEl?.dataset.id || it?.id;
  if (id && linking) {
    const a = linking; linking = null;
    if (a !== id && has(a) && !(map.links || []).some(l => l.a === a && l.b === id)) change(() => { (map.links ||= []).push({ id: uid(), a, b: id }); });
    else render();
    return;
  }
  const multi = e.shiftKey || e.ctrlKey || e.metaKey || multiMode;
  if (it) {
    let drop = false;   // tik op een al gekozen element in de meervoudige stand haalt het eruit (bij loslaten, als er niet gesleept is)
    if (multi) {
      if (!more.size && selItem) more.add(selItem);
      if (more.has(it.id)) drop = more.size > 1; else more.add(it.id);
      sel = selLink = linking = null; selItem = it.id; render();
    } else if (!more.has(it.id) && selItem !== it.id) selectItem(it.id);   // tik op een lid van de groep: groep blijft, zodat je hem kunt verslepen
    g = { type: e.target.closest('.grip') ? 'size' : 'item', it, x0: e.clientX, y0: e.clientY, w0: it.w, h0: it.h, moved: false, drop, multi,
      group: picks().map(item).map(o => ({ o, x: o.x, y: o.y })) };
  } else if (!id && multi) { g = { type: 'box', x0: e.clientX, y0: e.clientY, moved: false }; }
  else if (id) { select(id); g = { type: 'node', id, x0: e.clientX, y0: e.clientY, moved: false, url: tappedLink(e, nodeEl, info.get(id)?.node) }; }
  else g = { type: 'pan', x0: e.clientX, y0: e.clientY, vx: view.x, vy: view.y, moved: false };
  if (e.pointerType !== 'mouse' && (g.type === 'node' || g.type === 'item')) {   // vinger (of pen) stil vasthouden = contextmenu
    const h = g; h.timer = setTimeout(() => { if (g === h && !h.moved) { h.held = true; mini.hide(); ctx.open(h.x0, h.y0, true); } }, 500);
  }
});
// Rechtermuisklik (ook trackpad op de iPad; op Android ook lang drukken) op een tak of element. Lege achtergrond: gewone browsermenu.
canvas.addEventListener('contextmenu', e => {
  const nodeEl = e.target.closest('.node'), itemEl = e.target.closest('.item'), id = (nodeEl || itemEl)?.dataset.id;
  if (!id || editing === id) return;
  e.preventDefault(); commitEdit();
  if (itemEl) { if (!more.has(id) && selItem !== id) selectItem(id); } else select(id);
  if (g) g.held = true;
  mini.hide();
  ctx.open(e.clientX, e.clientY, !!g);
});

function pinchState() {
  const [a, b] = [...pts.values()];
  return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
}

canvas.addEventListener('pointermove', e => {
  if (!pts.has(e.pointerId) || !g) return;
  pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const dx = e.clientX - g.x0, dy = e.clientY - g.y0;
  if (g.held) {   // contextmenu kwam op onder de vinger: blijft staan, tenzij je doorschuift; dan dicht en gewoon slepen (zoals op iOS)
    const free = (g.type === 'node' && g.id !== map.root.id) || g.type === 'item' || g.type === 'size';
    if (!free || Math.hypot(dx, dy) < 12) return;
    ctx.close(); g.held = false;
  }
  if (g.type === 'pinch' && pts.size >= 2) {
    const p = pinchState();
    view.x += p.cx - g.cx; view.y += p.cy - g.cy;
    zoomAt(p.cx, p.cy, p.d / g.d);
    Object.assign(g, p);
  } else if (g.type === 'pan') {
    if (!g.moved && Math.hypot(dx, dy) < 5) return;
    if (!g.moved) world.classList.add('moving');
    g.moved = true; view.x = g.vx + dx; view.y = g.vy + dy; applyView();
  } else if (g.type === 'item' || g.type === 'size') {
    if (!g.moved) { if (Math.hypot(dx, dy) < 5) return; g.moved = true; snap(); }
    const it = g.it, s = view.s;
    if (g.type === 'item') for (const q of g.group) { q.o.x = Math.round(q.x + dx / s); q.o.y = Math.round(q.y + dy / s); }
    else { it.w = Math.max(60, Math.round(g.w0 + dx / s)); it.h = Math.max(24, Math.round(g.h0 + dy / s)); }
    drawItems(); layoutSoon();
  } else if (g.type === 'box') {
    g.moved = true;
    Object.assign(lasso.style, { left: Math.min(g.x0, e.clientX) + 'px', top: Math.min(g.y0, e.clientY) + 'px', width: Math.abs(dx) + 'px', height: Math.abs(dy) + 'px' });
    lasso.hidden = false;
  } else if (g.type === 'node') {
    if (!g.moved) {
      if (Math.hypot(dx, dy) < 8 || g.id === map.root.id) return;
      g.moved = true;
      els.get(g.id).classList.add('dragging');
      mini.place();
      ghost.textContent = info.get(g.id).node.text || '…'; ghost.hidden = false;
    }
    ghost.style.left = e.clientX + 14 + 'px'; ghost.style.top = e.clientY + 14 + 'px';
    setDrop(e.clientX, e.clientY);
  }
});

function setDrop(x, y) {
  g.dropEl?.classList.remove('drop-into', 'drop-before', 'drop-after');
  g.drop = g.dropEl = null;
  const el = document.elementFromPoint(x, y)?.closest('.node');
  if (!el || isInside(el.dataset.id, g.id)) return;
  const r = el.getBoundingClientRect(), id = el.dataset.id;
  let mode = 'into', side;
  if (id === map.root.id) side = x < r.left + r.width / 2 ? 'left' : 'right';
  else { const f = (y - r.top) / r.height; if (f < 0.3) mode = 'before'; else if (f > 0.7) mode = 'after'; side = info.get(id).side; }
  g.drop = { id, mode, side }; g.dropEl = el;
  el.classList.add('drop-' + mode);
}
function endDrag() {
  ghost.hidden = true;
  if (g?.type === 'node' && g.moved) { els.get(g.id)?.classList.remove('dragging'); g.dropEl?.classList.remove('drop-into', 'drop-before', 'drop-after'); }
}

function pointerEnd(e, cancelled) {
  if (!pts.delete(e.pointerId)) return;
  if (!pts.size) world.classList.remove('moving');
  const was = g;
  if (!was) return;
  if (was.type === 'pinch') { if (pts.size < 2) g = null; return; }
  endDrag(); g = null; clearTimeout(was.timer);
  if (was.moved) mini.place();
  if (was.held) return ctx.release();
  if (was.type === 'item' || was.type === 'size') {
    if (was.moved) { touch(); render(); return; }
    const now = Date.now(), id = was.it.id;
    if (was.drop) { more.delete(id); selItem = [...more].pop() || null; return render(); }
    if (more.size && !was.multi) selectItem(id);
    if (!cancelled && lastTap.id === id && now - lastTap.t < 400) { lastTap.id = null; startEdit(id, false); } else { lastTap = { id, t: now }; if (!was.multi && !cancelled) mini.tap(id); }
    return;
  }
  if (was.type === 'box') {   // alles wat het kader raakt komt bij de selectie
    const b = lasso.getBoundingClientRect(); lasso.hidden = true;
    if (cancelled || !was.moved) return select(null);
    if (!more.size && selItem) more.add(selItem);
    for (const [id, el] of iels) { const r = el.getBoundingClientRect(); if (r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top) more.add(id); }
    sel = selLink = linking = null; selItem = [...more].pop() || null;
    return render();
  }
  if (cancelled) return;
  if (was.type === 'pan') { if (!was.moved) select(null); return; }
  if (was.moved) { if (was.drop) moveNode(was.id, was.drop.id, was.drop.mode, was.drop.side); return; }
  if (was.url) { lastTap.id = null; window.open(was.url, '_blank', 'noopener'); return; }   // tik op een adres of op 🔗: meteen openen
  const now = Date.now();
  if (lastTap.id === was.id && now - lastTap.t < 400) { lastTap.id = null; startEdit(was.id, false); }
  else { lastTap = { id: was.id, t: now }; mini.tap(was.id); }
}
canvas.addEventListener('pointerup', e => pointerEnd(e, false));
canvas.addEventListener('pointercancel', e => pointerEnd(e, true));
canvas.addEventListener('wheel', e => { e.preventDefault(); zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))); }, { passive: false });
world.addEventListener('click', e => { const t = e.target.closest('.tog'); if (t) toggle(t.parentNode.dataset.id); });

/* ---------- Toetsenbord ---------- */
function nav(key) {
  const i = info.get(sel), n = i.node, root = map.root;
  const horiz = key === 'ArrowLeft' || key === 'ArrowRight';
  if (n === root) {
    if (!horiz) return;
    const c = root.children.find(c => (c.side === 'left') === (key === 'ArrowLeft'));
    return c && select(c.id);
  }
  if (horiz) {
    const outward = (i.side === 'left') === (key === 'ArrowLeft');
    if (!outward) return select(i.parent.id);
    if (!n.children.length) return;
    return n.collapsed ? toggle(sel) : select(n.children[0].id);
  }
  const sibs = i.parent === root ? root.children.filter(c => (c.side === 'left') === (i.side === 'left')) : i.parent.children;
  const s = sibs[sibs.indexOf(n) + (key === 'ArrowUp' ? -1 : 1)];
  if (s) select(s.id);
}

document.addEventListener('keydown', e => {
  if (['Enter', 'Tab'].includes(e.key) && !e.target.closest('#fmt')) format.closePart();   // los onderdeel nog open: Enter en Tab gaan gewoon over de tak
  if (!map || isHome() || versions.isOpen() || $('drawer').classList.contains('open') || !$('dlg').hidden || !$('fmt').hidden || e.target.matches('input,select,textarea') && e.target.offsetParent) { if (e.key === 'Escape') { closeDrawer(); todoist.close(); format.close(); versions.close(); if (picking) endPick(); } return; }
  if (editing) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitEdit(); keysBack(); }
    else if (e.key === 'Escape') { e.preventDefault(); commitEdit(true); keysBack(); }
    else if (e.key === 'Tab') { e.preventDefault(); const id = editing; commitEdit(); if (info.has(id)) addChild(id); }
    return;
  }
  const mod = e.ctrlKey || e.metaKey, k = e.key, low = k.toLowerCase();
  if (e.altKey && e.shiftKey && !mod && sel) {   // e.code: op een Mac geeft Option+Shift een ander teken in e.key
    const f = { KeyT: () => $('tTask').click(), KeyN: () => format.open('fNote'), KeyA: () => format.open('fFilePick'), KeyL: () => format.open('fLink'), KeyC: looks.copy, KeyV: looks.paste }[e.code];
    if (f) { e.preventDefault(); ctx.close(); mini.hide(); return f(); }
  }
  if (mod && !e.altKey && low === 'f') { e.preventDefault(); return finder.open(); }
  if (!mod && !e.altKey && k !== 'Shift') { mini.hide(); ctx.close(); }   // verder met het toetsenbord: balk uit de weg
  if (mod && !e.altKey && !e.shiftKey && (low === 'c' || low === 'x') && sel && getSelection().isCollapsed) { e.preventDefault(); return copyBranch(low === 'x'); }
  if (mod && !e.altKey && !e.shiftKey && (low === 'b' || low === 'i') && sel) { e.preventDefault(); return looks[low === 'b' ? 'bold' : 'italic'](info.get(sel).node); }
  if (mod && k.toLowerCase() === 'z') { e.preventDefault(); return e.shiftKey ? timeTravel(redo, undo) : timeTravel(undo, redo); }
  if (mod && k.toLowerCase() === 'y') { e.preventDefault(); return timeTravel(redo, undo); }
  if (mod && k.toLowerCase() === 'v' && clip.get()) { e.preventDefault(); return pasteMap(clip.get()); }
  if (mod && !e.altKey && low === 'v' && branch.get()) { clearTimeout(pasteTimer); pasteTimer = setTimeout(pasteBranch, 250); return; }   // normaal komt nu het paste-event; anders toch plakken
  if (mod && k === 'Enter' && sel) { e.preventDefault(); const n = info.get(sel)?.node; if (n?.map) follow(n.map, n.spot); return; }
  if (mod || e.altKey) return;
  if (k === 'Escape' && (linking || selLink)) { linking = selLink = null; render(); return; }
  if (selLink && (k === 'Delete' || k === 'Backspace')) { e.preventDefault(); return removeSel(); }
  if (selItem) {
    const d = e.shiftKey ? 1 : 10;
    if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); removeSel(); }
    else if (k === 'Escape') select(null);
    else if (k.startsWith('Arrow')) { e.preventDefault(); change(() => { for (const it of picks().map(item)) { it.x += ((k === 'ArrowRight') - (k === 'ArrowLeft')) * d; it.y += ((k === 'ArrowDown') - (k === 'ArrowUp')) * d; } }); }
    else if (more.size) { /* tekst bewerken kan alleen met één element */ }
    else if (k === 'F2' || k === 'Enter') { e.preventDefault(); startEdit(selItem, false); }
    else if (k.length === 1 && k !== ' ') startEdit(selItem, true);
    return;
  }
  if (!sel) { if (k.startsWith('Arrow') || k === 'Tab') { e.preventDefault(); select(map.root.id); } return; }
  if (k === 'Tab' || k === 'Insert') { e.preventDefault(); addChild(); }
  else if (k === 'Enter') { e.preventDefault(); addSibling(); }
  else if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); removeSel(); }
  else if (k === 'F2') { e.preventDefault(); startEdit(sel, false); }
  else if (k === ' ') { e.preventDefault(); toggle(); }
  else if (k.startsWith('Arrow')) { e.preventDefault(); nav(k); }
  else if (k.length === 1) startEdit(sel, true);
});

/* ---------- Knoppen ---------- */
$('tChild').onclick = () => addChild();
$('tSib').onclick = addSibling;
$('tEdit').onclick = () => (sel || selItem) && startEdit(sel || selItem, false);
$('tFold').onclick = () => toggle();
$('tDel').onclick = removeSel;
$('tLink').onclick = () => { commitEdit(); const from = sel || selItem; if (!from) return; linking = linking ? null : from; selLink = null; render(); };
/* ---------- Whiteboard: balk met elementen en kleuren (hier opgebouwd, zodat een oudere pagina uit de cache niet stukgaat) ---------- */
function addItem(kind) {
  commitEdit();
  const r = canvas.getBoundingClientRect(), [w, h] = { note: [150, 110], rect: [220, 140], oval: [180, 120], text: [180, 30] }[kind], k = (map.items || []).length % 5 * 16;
  const it = { id: uid(), kind, text: '', w, h, x: Math.round((r.width / 2 - view.x) / view.s - w / 2 + k), y: Math.round((r.height / 2 - view.y) / view.s - h / 2 + k) };
  change(() => { (map.items ||= []).push(it); });
  startEdit(it.id);
}
{
  const mk = (tag, id, text, title) => Object.assign(document.createElement(tag), { id, textContent: text || '', title: title || '' });
  const bar = mk('div', 'board'), tb = mk('button', 'tBoard', '▦ Whiteboard', 'Plaknotities, vormen en losse tekst vrij op het doek');
  bar.hidden = true; $('tools').before(bar); $('tLink').after(tb);
  tb.onclick = () => { boardOpen = !boardOpen; ui(); };
  for (const [kind, label] of [['note', '+ Plaknotitie'], ['rect', '+ Rechthoek'], ['oval', '+ Ellips'], ['text', '+ Tekst']]) { const b = mk('button', '', label); b.onclick = () => addItem(kind); bar.append(b); }
  const cols = mk('span', 'wColors'); cols.className = 'chips'; bar.append(cols);
  ICOL.forEach((c, k) => { const b = mk('button', '', '', 'Kleur'); b.style.background = c.f; b.onclick = () => { const l = picks().map(item); if (l.length) change(() => { for (const it of l) it.color = k; }); }; cols.append(b); });
  const mb = mk('button', 'wMulti', '☑ Meerdere', 'Meerdere elementen selecteren: tik ze aan of sleep een kader over de achtergrond (met muis ook: Shift ingedrukt houden)');
  mb.onclick = () => { multiMode = !multiMode; ui(); }; bar.append(mb);
  document.body.append(Object.assign(lasso, { id: 'lasso', hidden: true }));
}
$('bUndo').onclick = () => timeTravel(undo, redo);
$('bRedo').onclick = () => timeTravel(redo, undo);
$('bIn').onclick = () => zoomCenter(1.25);
$('bOut').onclick = () => zoomCenter(0.8);
$('bFit').onclick = fit;

/* ---------- Mindmaps beheren ---------- */
async function openMap(m, keepTrail) {
  commitEdit(); flush();
  if (!keepTrail) trail = [];
  map = m; undo = []; redo = []; sel = m.root.id;
  for (const el of [...els.values(), ...iels.values()]) el.remove();
  els.clear(); iels.clear();
  store.setLast(m.id); markOpened(m.id); versions.add(m);
  document.body.classList.remove('home');
  selLink = linking = selItem = null; mini.hide(); finder.close(); versions.close();
  if (location.hash !== '#m=' + m.id) history.pushState(null, '', '#m=' + m.id);
  render(); fit();
  todoist.refresh();
}
// Doorklikken: een tak kan naar een andere mindmap wijzen (`node.map`), of naar een tak daarin (`node.spot`). De terugknop volgt `trail`.
async function follow(id, spot) {
  commitEdit();
  const m = await store.load(id);
  if (!m || m.id === map?.id) return;   // niet gevonden: de knop onderin zegt dat al
  if (map) trail = [...trail, { id: map.id, title: map.title, spot: spot && sel }].slice(-50);
  openMap(m, true);
  if (spot && !showNode(spot)) say('De gekoppelde tak bestaat niet meer in deze mindmap.');
}
async function goBack() {   // na een doorklik naar een tak kom je weer bij de tak uit waar je vandaan kwam
  const t = trail.pop(), m = t && await store.load(t.id);
  if (!m) return ui();
  openMap(m, true); if (t.spot) showNode(t.spot);
}
{
  const back = Object.assign(document.createElement('button'), { id: 'bBack', hidden: true });
  back.onclick = goBack;
  $('bHome').after(back);
  const go = Object.assign(document.createElement('button'), { id: 'peekMap', hidden: true });
  go.onclick = () => { const n = sel && info.get(sel)?.node; if (n?.map) follow(n.map, n.spot); };
  $('peek').prepend(go);
}
function say(t) { hint = t; clearTimeout(hintTimer); hintTimer = setTimeout(() => { hint = ''; if (map && !isHome()) ui(); }, 6000); if (map && !isHome()) ui(); }
// Plakken: nieuwe subtak onder de geselecteerde tak (anders onder het midden) met de titel van de mindmap, al gekoppeld
async function pasteMap({ id, spot }) {
  commitEdit();
  if (id === map.id) return say('Een tak kan niet doorklikken naar de mindmap waar hij zelf in staat.');
  const m = await store.load(id);
  if (!m) return say('Die mindmap staat (nog) niet op dit apparaat.');
  const p = info.get(sel)?.node || map.root, t = spot && findIn(m, spot), c = { id: uid(), text: t ? t.text : m.title, children: [] };
  setJump(c, id, t && spot);
  if (p === map.root) {
    const left = p.children.filter(x => x.side === 'left').length;
    c.side = left < p.children.length - left ? 'left' : 'right'; c.color = nextColor();
  }
  if (clip.get()?.id === id) clip.set(null);
  hint = ''; selLink = linking = selItem = null;
  change(() => { p.collapsed = false; p.children.push(c); sel = c.id; });
  ensureVisible(c.id);
  if (spot && !t) say('Die tak bestaat niet meer; de koppeling gaat naar de hele mindmap.');
}
// De geselecteerde tak zelf koppelen aan wat gekopieerd is
async function joinClip() {
  commitEdit();
  const c = clip.get(), n = info.get(sel)?.node; if (!c || !n || c.id === map.id) return;
  const m = await store.load(c.id);
  if (!m) return say('Die mindmap staat (nog) niet op dit apparaat.');
  if (info.get(sel)?.node !== n) return;
  const ok = !c.spot || findIn(m, c.spot);
  clip.set(null); change(() => setJump(n, c.id, ok && c.spot));
  if (!ok) say('Die tak bestaat niet meer; de koppeling gaat naar de hele mindmap.');
}
// Koppeling naar de geselecteerde tak kopiëren, om in een andere mindmap te gebruiken (het midden = de hele mindmap)
function copySpot() {
  commitEdit();
  const n = info.get(sel)?.node; if (!n) return;
  const spot = n === map.root ? undefined : n.id;
  clip.set({ id: map.id, title: map.title, spot, text: spot && short(n.text, 60) });
  navigator.clipboard?.writeText(location.origin + location.pathname + addrOf(map.id, spot)).catch(() => {});
  say(`Koppeling naar "${short(n.text)}" gekopieerd. Open de andere mindmap, selecteer de tak en tik onderin op "Koppel deze tak".`);
}
/* ---------- Tak kopiëren, knippen en plakken; tak als nieuwe mindmap ---------- */
let pasteTimer = 0;
const eachNode = (n, fn) => { fn(n); n.children.forEach(k => eachNode(k, fn)); };
const copyOf = v => JSON.parse(JSON.stringify(v));
const asText = (n, d = 0) => '\t'.repeat(d) + (n.text || '').trim().replace(/\s+/g, ' ') + n.children.map(k => '\n' + asText(k, d + 1)).join('');
const freeSide = () => { const c = map.root.children, left = c.filter(x => x.side === 'left').length; return left < c.length - left ? 'left' : 'right'; };
function copyBranch(cut) {
  commitEdit();
  const i = sel && info.get(sel); if (!i) return;
  if (cut && !i.parent) return say('Het midden van de mindmap kun je niet knippen, wel kopiëren.');
  const ids = new Set(); eachNode(i.node, n => ids.add(n.id));
  const node = copyOf(i.node); delete node.collapsed;
  // Verbindingen: bij kopiëren alleen die binnen de tak, bij knippen ook die naar buiten (die komen terug als je in dezelfde mindmap plakt)
  const links = copyOf((map.links || []).filter(l => cut ? ids.has(l.a) || ids.has(l.b) : ids.has(l.a) && ids.has(l.b)));
  const b = { node, links, from: map.id, cut: !!cut, text: asText(i.node), ok: false };
  clip.set(null); branch.set(b);
  navigator.clipboard?.writeText(b.text).then(() => { if (branch.get() === b) { b.ok = true; branch.set(b); } }).catch(() => {});
  if (cut) removeSel();
  say(`"${short(node.text)}" ${cut ? 'geknipt' : 'gekopieerd'}. Selecteer de tak waar hij onder moet en kies Plak (${KEY.mod}V).`);
}
function pasteBranch() {
  clearTimeout(pasteTimer); commitEdit();
  const b = branch.get(); if (!b || !map || isHome()) return;
  const node = copyOf(b.node), p = info.get(sel)?.node || map.root;
  let taken = false; eachNode(node, n => { if (has(n.id)) taken = true; });
  const move = b.cut && !taken, ids = new Map();   // geknipt: zelfde ids, zodat doorklikken en verbindingen blijven kloppen
  eachNode(node, n => {
    const id = move ? n.id : uid(); ids.set(n.id, id); n.id = id;
    if (!move && n.task?.id) delete n.task;   // één Todoist-taak hoort bij één tak
    if (n.map === map.id) setJump(n);
  });
  if (p === map.root) { node.side = freeSide(); node.color ??= nextColor(); } else delete node.side;
  selLink = linking = selItem = null; hint = '';
  change(() => {
    p.collapsed = false; p.children.push(node); index();
    for (const l of b.links) { const a = ids.get(l.a) || l.a, z = ids.get(l.b) || l.b; if (has(a) && has(z)) (map.links ||= []).push({ ...l, id: uid(), a, b: z }); }
    sel = node.id;
  });
  if (b.cut) { b.cut = false; branch.set(b); }   // nog een keer plakken geeft een kopie
  ensureVisible(node.id);
}
// De subtakken verhuizen naar een nieuwe mindmap in dezelfde map; de tak zelf blijft staan en klikt erheen door
async function splitOff() {
  commitEdit();
  const i = sel && info.get(sel), n = i?.node; if (!i?.parent) return;
  if (n.map) return say('Deze tak klikt al door naar een andere mindmap. Haal die koppeling eerst weg via Doorklikken.');
  const text = n.text.trim() || FRESH, kids = copyOf(n.children), ids = new Set(); kids.forEach(k => eachNode(k, x => ids.add(x.id)));
  const m = { id: uid(), title: text, updated: Date.now(), root: { id: uid(), text, children: kids } };
  kids.forEach((k, x) => { k.side = x < Math.ceil(kids.length / 2) ? 'right' : 'left'; k.color ??= x; });
  const links = (map.links || []).filter(l => ids.has(l.a) && ids.has(l.b)); if (links.length) m.links = copyOf(links);
  if (map.folder) m.folder = map.folder;
  if (map.theme) m.theme = copyOf(map.theme);
  await store.save(m);
  if (!await store.load(m.id)) return say('De nieuwe mindmap kon niet worden bewaard. Er is niets gewijzigd.');
  if (info.get(n.id)?.node !== n) return;
  change(() => { n.children = []; delete n.collapsed; setJump(n, m.id); });
  say(`Nieuwe mindmap "${short(text)}" gemaakt${kids.length ? '; de subtakken zijn verhuisd' : ''}.`);
}
document.addEventListener('paste', () => clearTimeout(pasteTimer), true);
document.addEventListener('paste', e => {   // adres van een mindmap of een gekopieerde tak plakken (Ctrl+V) zonder dat je in een tekstveld staat
  if (!map || isHome() || editing || versions.isOpen() || !$('fmt').hidden || !$('dlg').hidden || e.target.closest?.('input,textarea,select,[contenteditable="true"],[contenteditable="plaintext-only"]')) return;
  const to = mapIdOf(e.clipboardData?.getData('text') || '');
  if (to) { e.preventDefault(); return pasteMap(to); }
  const b = branch.get(); if (!b) return;
  e.preventDefault();
  const t = (e.clipboardData?.getData('text') || '').replace(/\r/g, '').trim();
  if (b.ok && t && t !== b.text.trim()) return say('Op het klembord staat intussen iets anders. De eerder gekopieerde tak plak je via Meer → Plak.');
  pasteBranch();
});
// Kiezen uit het overzicht: het overzicht opent in een kiesstand; een tik op een kaart koppelt de tak en brengt je terug
async function pickFromPortal(nodeId) {
  const n = info.get(nodeId)?.node; if (!n) return;
  commitEdit(); flush();
  picking = { node: nodeId, target: n.map };
  $('pPickText').textContent = 'Kies de mindmap waar "' + (n.text.trim() || 'deze tak').replace(/\s+/g, ' ').slice(0, 40) + '" naar doorklikt. Naar één tak: zoek hem op en tik op de treffer.';
  await drawList();   // eerst de kaarten opbouwen, anders staan heel even de oude (zonder kiesstand) in beeld
  if (picking?.node !== nodeId) return;
  document.body.classList.add('home', 'picking'); document.title = 'Kies een mindmap';
}
function endPick(id, spot) {
  const p = picking; if (!p) return;
  picking = null; document.body.classList.remove('home', 'picking');
  const n = info.get(p.node)?.node;
  if (n && id && id !== map.id && (id !== n.map || spot !== n.spot)) change(() => setJump(n, id, spot));
  select(p.node); render();
}
{
  const mk = (id, text, title) => Object.assign(document.createElement('button'), { id, textContent: text, title: title || '', hidden: true });
  const put = mk('peekPaste', ''), drop = mk('peekDrop', '✕', 'Gekopieerde koppeling weggooien');
  const join = mk('peekJoin', ''); join.onclick = joinClip;
  put.onclick = () => { const c = clip.get(); if (c) pasteMap(c); };
  drop.onclick = () => { clip.set(null); ui(); };
  $('peekMap').after(join, put, drop);
  const bar = document.createElement('div'); bar.id = 'pPick';
  bar.innerHTML = '<span id="pPickText"></span><button type="button">Annuleren</button>';
  bar.lastChild.onclick = () => endPick();
  $('pGrid').before(bar);
}
const FRESH = 'Nieuwe mindmap';
const pristine = m => !m.root.children.length && m.root.text === FRESH;
function replaceMap(m) {   // nieuwere versie van de open mindmap kwam binnen vanaf een ander apparaat
  map = m; undo = []; redo = [];
  index(); if (!info.has(sel)) sel = null;
  render();
}
function newMap() {
  const text = FRESH;
  const m = { id: uid(), title: text, updated: Date.now(), root: { id: uid(), text, children: [] } };
  if (folder) m.folder = folder;
  store.save(m);
  return openMap(m);
}
/* ---------- Overzicht: alle mindmaps als kaarten ---------- */
const isHome = () => document.body.classList.contains('home');
const when = ts => new Date(ts).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
function miniSvg(m) {
  const pal = PALETTES[m.theme?.palette] || PALETTES.kleurrijk;
  const g = arrange(m.root, n => ({ w: clamp(n.text.length * 4 + 12, 20, 90), h: 12 }), 18, 5);
  let a = 0, b = 0, c = 0, d = 0, lines = '', boxes = '';
  for (const q of g.values()) { a = Math.min(a, q.x); b = Math.min(b, q.y); c = Math.max(c, q.x + q.w); d = Math.max(d, q.y + q.h); }
  (function walk(n, parent, color) {
    const p = g.get(n.id); if (!p) return;
    const col = parent ? pal.c[color % pal.c.length] : pal.root;
    if (parent) lines += `<path d="${edgePath(...edgeEnds(p, g.get(parent.id)))}" stroke="${col}"/>`;
    boxes += `<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="4" fill="${col}"${parent ? ' opacity=".75"' : ''}/>`;
    for (const k of n.children) walk(k, n, k.color ?? (parent ? color : 0));
  })(m.root, null, 0);
  return `<svg viewBox="${a - 4} ${b - 4} ${c - a + 8} ${d - b + 8}"><g fill="none" stroke-width="1.5">${lines}</g>${boxes}</svg>`;
}
// Mappen: het pad staat in de mindmap zelf (`map.folder`, bijv. "Werk/RVO", synct mee). Een map bestaat zolang er een mindmap in zit,
// ook als dat in een submap is. Een nieuwe, nog lege submap staat alleen in `fresh` (niet bewaard, verdwijnt bij sluiten van de app).
let folder = null;   // gekozen map in het overzicht: null = alles, '' = zonder map, anders het pad
const fresh = new Set();
const EMPTY = f => `Map "${leaf(f)}" is nog leeg. Maak hier een nieuwe mindmap, of zet er een in via 📁 op een kaart. Een lege map verdwijnt weer als je de app sluit.`;
const up = f => f.slice(0, Math.max(0, f.lastIndexOf('/')));   // bovenliggende map; '' = hoofdniveau
const leaf = f => f.slice(f.lastIndexOf('/') + 1);
const shown = f => f.split('/').join(' › ');
const within = (f, top) => f === top || f.startsWith(top + '/');
const byPath = (a, b) => { const x = a.split('/'), y = b.split('/'); for (let i = 0; i < x.length && i < y.length; i++) { const c = x[i].localeCompare(y[i], 'nl'); if (c) return c; } return x.length - y.length; };
const cleanPath = s => s.split('/').map(p => p.trim().slice(0, 40)).filter(Boolean).join('/');
const askFolder = (text, was) => { const s = prompt(text, was); return s === null ? null : cleanPath(s); };   // null = geannuleerd
async function setFolder(ids, to) {   // to: nieuw pad, of functie oud pad → nieuw pad
  for (const id of ids) {
    const m = map?.id === id ? map : await store.load(id); if (!m) continue;
    const name = typeof to === 'function' ? to(m.folder || '') : to;
    if (name === (m.folder || '')) continue;
    name ? m.folder = name : delete m.folder;
    m.updated = Date.now(); await store.save(m);
  }
  drawList();
}
// Volgorde en weergave van het overzicht: per apparaat onthouden (localStorage), synct niet mee
const SORTS = [['recent', 'Laatst gewijzigd'], ['geopend', 'Laatst geopend'], ['oud', 'Langst niet gewijzigd'], ['az', 'Naam A–Z'], ['za', 'Naam Z–A'], ['groot', 'Meeste takken'], ['deadline', 'Eerstvolgende deadline']];
const pref = (k, v) => { try { if (v === undefined) return localStorage.getItem('mm:' + k); localStorage.setItem('mm:' + k, v); } catch {} return null; };
let sortBy = SORTS.some(x => x[0] === pref('sort')) ? pref('sort') : 'recent', cardView = ['list', 'tasks'].includes(pref('view')) ? pref('view') : 'tiles';
const nextDue = n => {   // vroegste deadline van een open Todoist-taak in deze (deel)boom, of null
  let d = n.task?.due && !n.task.done && !n.task.gone ? n.task.due : null;
  for (const k of n.children) { const e = nextDue(k); if (e && (!d || e < d)) d = e; }
  return d;
};
const openTasks = n => (n.task && !n.task.done && !n.task.gone ? 1 : 0) + n.children.reduce((a, k) => a + openTasks(k), 0);
const opened = (() => { try { return JSON.parse(pref('opened')) || {}; } catch { return {}; } })();   // id → moment van openen op dit apparaat
const markOpened = id => { opened[id] = Date.now(); pref('opened', JSON.stringify(opened)); };
let onlyOpen = false;   // filter "met open taken"; bewust niet onthouden, zodat er na herstarten geen mindmaps 'verdwenen' lijken
// Zoeken: in titels én in de inhoud (tekst, notitie, link, bijlagen van takken; tekst van whiteboard-elementen).
// Hoofdletters en accenten tellen niet; meerdere woorden moeten allemaal in dezelfde tak staan.
const fold = s => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function marked(s, terms, around) {   // fragmenten met <mark>; around: knip lange tekst rond de eerste treffer
  let f = '', at = [];
  for (let i = 0; i < s.length; i++) for (const c of fold(s[i])) { f += c; at.push(i); }
  const hits = [];
  for (const t of terms) for (let i = f.indexOf(t); i >= 0; i = f.indexOf(t, i + 1)) hits.push([at[i], at[i + t.length - 1] + 1]);
  hits.sort((a, b) => a[0] - b[0]);
  let from = 0, to = s.length;
  if (around && s.length > around) { from = Math.max(0, (hits[0]?.[0] || 0) - 30); to = Math.min(s.length, from + around); }
  const out = from ? ['…'] : []; let pos = from;
  for (const [a, b] of hits) {
    if (b <= pos || a >= to) continue;
    if (a > pos) out.push(s.slice(pos, a));
    out.push(Object.assign(document.createElement('mark'), { textContent: s.slice(Math.max(a, pos), Math.min(b, to)) }));
    pos = Math.min(b, to);
  }
  if (pos < to) out.push(s.slice(pos, to));
  if (to < s.length) out.push('…');
  return out;
}
function searchMap(m, terms) {   // [{id, n, path, fields: [[label, tekst]], item?}] voor alle takken en elementen waar alle woorden in staan
  const out = [], has = s => terms.some(t => fold(s).includes(t));
  const test = (id, n, path, fields, item) => {
    const all = fold(fields.map(f => f[1]).join('\n'));
    if (terms.every(t => all.includes(t))) out.push({ id, n, path, fields: fields.filter(f => f[1] && has(f[1])), item });
  };
  (function walk(n, path) {
    const fields = [['', path.length ? n.text : ''], ['🗒', n.note], ['🔗', n.link], ...(n.files || []).map(f => ['📎', f.name])];   // tekst van het midden = titel, staat al bij de mindmaps
    test(n.id, n, path, fields.filter(f => f[1]));
    for (const k of n.children) walk(k, [...path, n.text]);
  })(m.root, []);
  for (const it of m.items || []) if (it.text) test(it.id, it, ['Whiteboard'], [['', it.text]], true);
  return out;
}
const hitsOpen = new Set();   // mindmaps waarvan alle treffers getoond worden
let drawRun = 0, lastQ = '';
async function goToHit(mapId, id) {   // mindmap openen, ingeklapte takken erboven uitklappen, tak selecteren en in beeld zetten
  commitEdit(); flush();
  const m = map?.id === mapId ? map : await store.load(mapId); if (!m) return;
  openMap(m); showNode(id);
}
function showNode(id) {   // tak of whiteboard-element in de open mindmap tonen; false als hij niet (meer) bestaat
  if (!findIn(map, id)) return false;
  selItem = selLink = linking = null; more.clear();
  if (map.items?.some(i => i.id === id)) { sel = null; selItem = id; }
  else {
    (function walk(n, up) {
      if (n.id === id) { for (const a of up) delete a.collapsed; return true; }   // uitklappen telt niet als wijziging; wordt pas bewaard bij de volgende echte wijziging
      return n.children.some(k => walk(k, [...up, n]));
    })(map.root, []);
    sel = id;
  }
  render();
  const g = geo.get(id); if (!g) return true;
  if (view.s < .8) view.s = 1;
  view.x = canvas.clientWidth / 2 - (g.x + g.w / 2) * view.s; view.y = Math.min(canvas.clientHeight, window.visualViewport?.height || 1e9) / 2 - (g.y + g.h / 2) * view.s;
  applyView();
  const el = els.get(id) || iels.get(id);
  if (el) { el.classList.remove('found'); void el.offsetWidth; el.classList.add('found'); setTimeout(() => el.classList.remove('found'), 2600); }
  return true;
}
// Takenoverzicht: alle taken (Todoist én alleen-in-mindmap) uit de mindmaps in de gekozen map, inclusief submappen
let taskMap = '', taskDone = false, taskWhen = '';   // taskWhen: '' alles, 'late', 'today', 'week'   // filter op één mindmap; afgeronde taken tonen. Bewust niet onthouden
const PRIO_T = { 4: ['P1', '#e03131'], 3: ['P2', '#f59f00'], 2: ['P3', '#1c7ed6'] };   // Todoist-schaal: 4 = P1 (hoogst)
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
async function setTaskDone(mapId, nodeId, done) {   // afvinken vanuit het overzicht, alleen voor taken die niet in Todoist staan
  const m = map?.id === mapId ? map : await store.load(mapId); if (!m) return;
  const n = (function find(x) { return x.id === nodeId ? x : x.children.reduce((a, k) => a || find(k), null); })(m.root);
  if (!n?.task || n.task.id) return;
  n.task.done = done; m.updated = Date.now(); await store.save(m);
  drawList();
}
function drawTasks(all, terms, raw) {
  const grid = $('pGrid'), today = todayStr(), rows = [];
  const inFolder = m => folder === null || (folder === '' ? !m.folder : !!m.folder && within(m.folder, folder));
  for (const m of all) if (inFolder(m)) (function walk(n, path) {
    if (n.task) rows.push({ m, n, t: n.task, path });
    for (const k of n.children) walk(k, [...path, n.text]);
  })(m.root, []);
  const maps = [...new Map(rows.map(r => [r.m.id, r.m])).values()].sort((a, b) => a.title.localeCompare(b.title, 'nl'));
  if (taskMap && !maps.some(m => m.id === taskMap)) taskMap = '';
  const pick = $('pTMap');
  if (pick) {
    pick.replaceChildren(new Option('Alle mindmaps', ''), ...maps.map(m => new Option((folder === null && m.folder ? shown(m.folder) + ' › ' : '') + m.title, m.id)));
    pick.value = taskMap;
  }
  $('pTDone')?.classList.toggle('on', taskDone);
  const open = t => !t.done && !t.gone;
  // Snelfilters op deadline, net als de tijdprojecten in Todoist: Vandaag en Deze week tellen verlopen taken mee; week = t/m zondag
  const d = new Date(); d.setDate(d.getDate() + (7 - d.getDay()) % 7);
  const sunday = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const WHEN = [['', 'Alles', () => true], ['late', 'Te laat', x => x < today], ['today', 'Vandaag', x => x <= today], ['week', 'Deze week', x => x <= sunday]];
  const when = k => { const f = WHEN.find(w => w[0] === k)[2]; return r => !k || !!r.t.due && open(r.t) && f(r.t.due.slice(0, 10)); };
  const base = rows.filter(r => (!taskMap || r.m.id === taskMap) && (taskDone || open(r.t))
    && terms.every(q => fold(r.n.text + ' ' + (r.n.note || '') + ' ' + r.m.title).includes(q)));
  const list = base.filter(when(taskWhen));
  const chips = document.createElement('div'); chips.className = 'tchips';
  for (const [k, label] of WHEN) {
    const b = document.createElement('button'), c = base.filter(when(k)).length;
    b.textContent = k ? `${label} (${c})` : label; b.classList.toggle('on', taskWhen === k);
    if (k === 'late' && c) b.classList.add('late');
    b.onclick = () => { taskWhen = k; drawList(); };
    chips.append(b);
  }
  if (todoist.on() && rows.some(r => r.t.id)) todoist.syncAll(all).then(ch => { if (ch && cardView === 'tasks' && isHome()) drawList(); });
  const key = r => [open(r.t) ? 0 : 1, r.t.due ? r.t.due.slice(0, 10) : '~', -(r.t.p || 1), r.n.prio || 10];
  list.sort((a, b) => { const x = key(a), y = key(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return a.n.text.localeCompare(b.n.text, 'nl'); });
  grid.classList.remove('list'); grid.classList.add('tasks');
  $('pView')?.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === 'tasks'));
  const out = list.map(({ m, n, t, path }) => {
    const row = document.createElement('article'), mine = !t.id;
    row.className = 'trow' + (open(t) ? '' : ' done'); row.tabIndex = 0;
    const box = document.createElement('button'); box.className = 'tbox';
    box.textContent = t.gone ? '⚠' : t.done ? '☑' : '☐';
    if (mine && !t.gone) { box.title = t.done ? 'Heropen' : 'Afvinken'; box.onclick = e => { e.stopPropagation(); setTaskDone(m.id, n.id, !t.done); }; }
    else { box.disabled = true; box.title = t.gone ? 'Bestaat niet meer in Todoist' : 'Afvinken in Todoist'; }
    const what = document.createElement('div'); what.className = 'twhat';
    what.append(Object.assign(document.createElement('b'), { textContent: n.text || '(leeg)' }));
    if (path.length > 1) what.append(Object.assign(document.createElement('small'), { textContent: path.slice(1).join(' › ') }));
    const where = document.createElement('div'); where.className = 'twhere';
    where.textContent = (m.folder ? '📁 ' + shown(m.folder) + ' › ' : '') + m.title;
    const due = document.createElement('span'); due.className = 'tdue';
    if (t.due) { due.textContent = '📅 ' + fmtDue(t.due); if (open(t) && t.due.slice(0, 10) < today) { due.classList.add('late'); due.title = 'Deadline verlopen'; } }
    const pr = document.createElement('span'); pr.className = 'tprio';
    if (PRIO_T[t.p]) pr.append(Object.assign(document.createElement('i'), { className: 'pt', textContent: PRIO_T[t.p][0], style: 'background:' + PRIO_T[t.p][1] }));
    if (n.prio) { const c = document.createElement('i'); c.className = 'pn'; c.textContent = n.prio; c.title = 'Prioriteit ' + n.prio; c.style.background = PRIO[n.prio - 1][0]; c.style.color = PRIO[n.prio - 1][1]; pr.append(c); }
    const src = document.createElement('span'); src.className = 'tsrc'; src.textContent = mine ? 'mindmap' : 'Todoist';
    row.append(box, what, where, due, pr, src);
    row.title = 'Open de tak in de mindmap';
    row.onclick = () => goToHit(m.id, n.id);
    row.onkeydown = e => { if (e.key === 'Enter' && e.target === row) goToHit(m.id, n.id); };
    return row;
  });
  if (!out.length) out.push(Object.assign(document.createElement('p'), { className: 'none', textContent: (rows.length ? 'Geen ' + (taskDone && !taskWhen ? '' : 'open ') + 'taken' + (taskWhen ? ` (${WHEN.find(w => w[0] === taskWhen)[1].toLowerCase()})` : '') + (terms.length ? ` met "${raw}"` : '') : 'Nog geen taken')
    + (taskMap ? ' in deze mindmap.' : folder ? ' in deze map.' : '.') + (rows.length ? '' : ' Maak er een met "✓ Taak" onderin een mindmap.') }));
  else { const n = list.filter(r => open(r.t)).length; out.unshift(Object.assign(document.createElement('p'), { className: 'none', textContent: `${n} open ${n === 1 ? 'taak' : 'taken'}` + (taskDone ? `, ${list.length - n} afgerond` : '') })); }
  out.unshift(chips);
  grid.replaceChildren(...out);
  if ($('pTitles')) $('pTitles').hidden = true;
  $('pHits')?.replaceChildren();
}
async function drawList() {
  const run = ++drawRun, grid = $('pGrid'), raw = $('pSearch').value.trim(), terms = fold(raw).split(/\s+/).filter(Boolean), q = terms.length > 0, cards = [], all = [];
  for (const it of await store.list()) { const m = await store.load(it.id); if (m) all.push(m); }
  if (run !== drawRun) return;   // intussen is er verder getypt: alleen de nieuwste tekenen
  if (raw !== lastQ) { hitsOpen.clear(); lastQ = raw; }
  const dirs = new Set(fresh);
  for (const m of all) for (let f = m.folder || ''; f; f = up(f)) dirs.add(f);
  const names = [...dirs].sort(byPath);
  while (folder && !dirs.has(folder)) folder = up(folder) || null;   // map is leeg geraakt: een niveau omhoog
  if (folder === '' && !names.length) folder = null;
  const count = f => all.filter(m => m.folder && within(m.folder, f)).length;
  if ($('pMsg').textContent.endsWith(' verdwijnt weer als je de app sluit.')) $('pMsg').textContent = folder && !count(folder) ? EMPTY(folder) : '';
  const bar = [], el = (tag, cls, text) => { const e = document.createElement(tag); e.className = cls; e.textContent = text; bar.push(e); return e; };
  const chip = (label, val, n, on) => { el('button', on ? 'on' : '', `${label} (${n})`).onclick = () => { folder = val; drawList(); }; };
  if (names.length) {
    chip('Alle', null, all.length, folder === null);
    for (const f of names) if (!f.includes('/')) chip('📁 ' + f, f, count(f), !!folder && within(folder, f));
    const loose = all.filter(m => !m.folder).length;
    if (loose) chip('Zonder map', '', loose, folder === '');
  }
  if (folder) {   // tweede regel: waar je bent, de submappen, en nieuwe submap / hernoemen
    el('i', 'br', '');
    const parts = folder.split('/');
    parts.forEach((p, i) => {
      if (i) el('span', 'sep', '›');
      if (i === parts.length - 1) return el('b', '', p);
      const path = parts.slice(0, i + 1).join('/');
      el('button', 'crumb', p).onclick = () => { folder = path; drawList(); };
    });
    for (const f of names) if (up(f) === folder) chip('📁 ' + leaf(f), f, count(f), false);
    if (!picking) {
      const add = el('button', '', '+ Submap');
      add.onclick = () => {
        const name = askFolder(`Naam van de nieuwe submap in "${leaf(folder)}"`, ''); if (!name) return;
        folder += '/' + name; fresh.add(folder);
        if (!count(folder)) $('pMsg').textContent = EMPTY(folder);
        drawList();
      };
      const ed = el('button', '', '✎'); ed.title = 'Map hernoemen, verplaatsen of opheffen';
      ed.onclick = () => {
        const was = folder, name = askFolder(`Naam van de map. Met / zet je hem in een andere map, bijvoorbeeld Werk/${leaf(was)}. Leeg = map opheffen: de inhoud gaat een niveau omhoog, er verdwijnt geen mindmap.`, was);
        if (name === null || name === was) return;
        const base = name || up(was), move = f => within(f, was) ? [base, f.slice(was.length + 1)].filter(Boolean).join('/') : f;
        for (const f of [...fresh]) if (within(f, was)) { fresh.delete(f); if (move(f)) fresh.add(move(f)); }
        folder = base || null;
        setFolder(all.filter(m => m.folder && within(m.folder, was)).map(m => m.id), move);
      };
    }
  }
  // de pagina zelf kan nog even een oudere versie uit de cache zijn dan dit script: dan de balk hier aanmaken
  ($('pFolders') || $('pMsg').before(Object.assign(document.createElement('nav'), { id: 'pFolders' })) || $('pFolders')).replaceChildren(...bar);
  const tv = cardView === 'tasks' && !picking;   // bij kiezen uit het overzicht (doorklikken) altijd kaarten
  for (const [id, on] of [['pSort', !tv], ['pOpen', !tv], ['pTMap', tv], ['pTDone', tv]]) if ($(id)) $(id).hidden = !on;
  if (tv) return drawTasks(all, terms, raw);
  const add = document.createElement('button');
  add.className = 'card new'; add.textContent = '+ Nieuwe mindmap' + (folder ? ` in "${leaf(folder)}"` : ''); add.onclick = newMap;
  if (!picking && !q) cards.push(add);   // tijdens zoeken alleen treffers
  const size = new Map(all.map(m => [m.id, countAll(m.root)])), due = new Map(all.map(m => [m.id, nextDue(m.root)])), tasks = new Map(all.map(m => [m.id, openTasks(m.root)]));
  const now = new Date(), today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const last = (a, b) => b.updated - a.updated, by = {
    recent: last, oud: (a, b) => a.updated - b.updated,
    geopend: (a, b) => (opened[b.id] || 0) - (opened[a.id] || 0),   // nooit geopend op dit apparaat: achteraan, op laatste wijziging
    az: (a, b) => a.title.localeCompare(b.title, 'nl'), za: (a, b) => b.title.localeCompare(a.title, 'nl'),
    groot: (a, b) => size.get(b.id) - size.get(a.id),
    deadline: (a, b) => { const x = due.get(a.id) || '~', y = due.get(b.id) || '~'; return x < y ? -1 : x > y ? 1 : 0; },   // zonder deadline achteraan
  };
  all.sort((a, b) => by[sortBy](a, b) || last(a, b));
  grid.classList.toggle('list', cardView !== 'tiles'); grid.classList.remove('tasks');
  $('pView')?.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === cardView));
  $('pOpen')?.classList.toggle('on', onlyOpen);
  for (const m of all) {
    const it = m;
    if (q ? !terms.every(t => fold(m.title).includes(t)) : folder !== null && (m.folder || '') !== folder) continue;   // zoeken gaat door alle mappen
    if (picking && m.id === map?.id) continue;   // naar zichzelf doorklikken kan niet
    const k = tasks.get(m.id); if (onlyOpen && !k) continue;
    const card = document.createElement('article'), n = size.get(m.id), d = due.get(m.id), late = !!d && d.slice(0, 10) < today;
    card.className = 'card'; card.tabIndex = 0;
    card.innerHTML = `<div class="thumb">${miniSvg(m)}</div><h3></h3><p></p><label class="fold" title="Verplaatsen naar map">📁<select aria-label="Verplaatsen naar map"></select></label><button class="cp" title="Kopieer koppeling, om in een andere mindmap te plakken">🔗</button><button class="del" title="Verwijderen">✕</button>`;
    if (picking?.target === m.id) card.classList.add('on');
    card.querySelector('h3').textContent = m.title; card.title = m.title;
    const meta = card.querySelector('p'), seen = sortBy === 'geopend' && opened[m.id];
    meta.textContent = (onlyOpen ? `${k} open ${k === 1 ? 'taak' : 'taken'} · ` : '') + (m.folder && (q || folder === null) ? `📁 ${shown(m.folder)} · ` : '')
      + `${n} ${n === 1 ? 'tak' : 'takken'} · ${seen ? 'geopend ' + when(seen) : when(m.updated)}`;
    if (d && (late || sortBy === 'deadline')) {   // verlopen deadline altijd tonen, in rood
      const dl = document.createElement('span'); dl.textContent = '📅 ' + fmtDue(d);
      if (late) { dl.className = 'late'; dl.title = 'Deadline verlopen'; }
      meta.prepend(dl, ' · ');
    }
    const pick = card.querySelector('select');
    pick.append(new Option('Geen map', ''), ...names.map(f => new Option(shown(f), f)), new Option('Nieuwe map…', '\n'));
    pick.value = m.folder || '';
    pick.onchange = () => {
      const name = pick.value === '\n' ? askFolder('Naam van de nieuwe map. Met / maak je een submap, bijvoorbeeld Werk/Project', folder ? folder + '/' : '') : pick.value;
      if (name === null || name === (m.folder || '')) return drawList();
      setFolder([m.id], name);
    };
    const go = async () => openMap(await store.load(it.id) || m), del = card.querySelector('.del');
    const choose = () => picking ? endPick(m.id) : go();
    card.onclick = e => { if (picking || !e.target.closest('.del,.fold,.cp')) choose(); };
    card.onkeydown = e => { if (e.key === 'Enter' && e.target === card) choose(); };
    card.querySelector('.cp').onclick = () => {
      clip.set({ id: m.id, title: m.title });
      $('pMsg').textContent = `Koppeling naar "${m.title}" gekopieerd. Open de andere mindmap, selecteer de tak en tik onderin op "Koppel deze tak" of "Plak als nieuwe subtak" (Ctrl+V).`;
      navigator.clipboard?.writeText(location.origin + location.pathname + '#m=' + m.id).catch(() => {});   // ook als adres, voor Ctrl+V of het linkveld
    };
    del.onclick = async () => {
      if (del.textContent === '✕') { del.textContent = 'Zeker?'; return; }
      await store.remove(it.id);
      if (map?.id === it.id) { clearTimeout(saveTimer); saveTimer = 0; map = null; }
      drawList();
    };
    cards.push(card);
  }
  if (onlyOpen && !cards.some(c => c.tagName === 'ARTICLE')) cards.push(Object.assign(document.createElement('p'), { className: 'none', textContent: 'Geen mindmaps met open taken' + (q ? ' die bij je zoekopdracht passen.' : folder ? ' in deze map.' : '.') }));
  grid.replaceChildren(...cards);
  // kopjes en inhoudelijke treffers onder de kaarten
  const head = $('pTitles') || grid.before(Object.assign(document.createElement('h2'), { id: 'pTitles', className: 'phead' })) || $('pTitles');
  const box = $('pHits') || grid.after(Object.assign(document.createElement('section'), { id: 'pHits' })) || $('pHits');
  const nTitles = cards.filter(c => c.tagName === 'ARTICLE').length;
  head.hidden = !q; head.textContent = nTitles ? `Mindmaps met "${raw}" in de titel (${nTitles})` : `Geen mindmap met "${raw}" in de titel`;
  if (!q || raw.length < 2) return box.replaceChildren();
  const groups = [];
  for (const m of all) {
    if (onlyOpen && !tasks.get(m.id) || picking && m.id === map?.id) continue;
    const hits = searchMap(m, terms); if (!hits.length) continue;
    const sec = document.createElement('section'), title = document.createElement('button');
    sec.className = 'hgroup'; title.className = 'htitle';
    title.append(Object.assign(document.createElement('b'), { textContent: m.title }), Object.assign(document.createElement('small'), {
      textContent: (m.folder ? `📁 ${shown(m.folder)} · ` : '') + `${hits.length} ${hits.length === 1 ? 'treffer' : 'treffers'}` }));
    title.onclick = () => picking ? endPick(m.id) : goToHit(m.id, m.root.id);
    sec.append(title);
    const showAll = hitsOpen.has(m.id) || hits.length <= 6;
    for (const h of showAll ? hits : hits.slice(0, 5)) {
      const b = document.createElement('button'), main = h.fields.find(f => !f[0]), text = h.item ? h.n.text : h.n.text || '(midden)';
      b.className = 'hit';
      const t = document.createElement('span'); t.className = 'ht';
      t.append(h.item ? '' : pre(h.n), ...(main ? marked(text, terms, 140) : [text.length > 140 ? text.slice(0, 140) + '…' : text]));
      b.append(t);
      if (h.path.length > 1 || h.item) b.append(Object.assign(document.createElement('span'), { className: 'hp', textContent: h.item ? 'Whiteboard' : h.path.slice(1).join(' › ') }));
      for (const [label, val] of h.fields.filter(f => f[0]).slice(0, 2)) {
        const x = document.createElement('span'); x.className = 'hx'; x.append(label + ' ', ...marked(val, terms, 120)); b.append(x);
      }
      b.onclick = () => picking ? endPick(m.id, h.id === m.root.id ? undefined : h.id) : goToHit(m.id, h.id);
      sec.append(b);
    }
    if (!showAll) {
      const more = document.createElement('button'); more.className = 'hmore'; more.textContent = `Nog ${hits.length - 5} ${hits.length - 5 === 1 ? 'treffer' : 'treffers'} in deze mindmap`;
      more.onclick = () => { hitsOpen.add(m.id); drawList(); }; sec.append(more);
    }
    groups.push([hits.length, sec]);
  }
  const total = groups.reduce((a, g) => a + g[0], 0);
  const h2 = Object.assign(document.createElement('h2'), { className: 'phead', textContent: total
    ? `In de inhoud: ${total} ${total === 1 ? 'treffer' : 'treffers'} in ${groups.length} ${groups.length === 1 ? 'mindmap' : 'mindmaps'}` : `Niets gevonden in de inhoud van de mindmaps` });
  box.replaceChildren(h2, ...groups.map(g => g[1]));
}
/* ---------- Importeren: MindMeister-export (FreeMind .mm, los of in een zip) of een eigen back-up (.json) ---------- */
const FM_ICONS = { button_ok: '✅', button_cancel: '⛔', stop: '⛔', bookmark: '⭐', help: '❓', idea: '💡', messagebox_warning: '❗', yes: '❗',
  calendar: '📅', attach: '📎', flag: '📌', group: '👥', male1: '👤', female1: '👤', launch: '🚀', info: '💬', pencil: '💬' };
function htmlToText(h) {
  const d = new DOMParser().parseFromString(h, 'text/html');
  d.querySelectorAll('br,p,div,li').forEach(e => e.append('\n'));
  return d.body.textContent.replace(/\n{3,}/g, '\n\n').trim();
}
function parseFreemind(xml) {
  // Notities bevatten HTML die geen geldige XML is: eerst apart zetten, dan de rest als XML lezen.
  const rich = [];
  xml = xml.replace(/<richcontent\b[^>]*TYPE="(\w+)"[^>]*>([\s\S]*?)<\/richcontent>/g, (_, type, body) => `<rc t="${type}" i="${rich.push(body) - 1}"/>`);
  const doc = new DOMParser().parseFromString(xml, 'text/xml'), top = doc.querySelector('map > node');
  if (!top || doc.querySelector('parsererror')) throw new Error('geen FreeMind-bestand');
  let count = 0, branch = 0;
  const idOf = new Map(), arrows = [], imgs = [], atts = [];
  const conv = (el, depth) => {
    count++;
    const n = { id: uid(), text: el.getAttribute('TEXT') || '', children: [] }, kids = [...el.children];
    const icon = kids.map(k => k.tagName === 'icon' && FM_ICONS[k.getAttribute('BUILTIN')]).find(Boolean), link = el.getAttribute('LINK') || '';
    idOf.set(el.getAttribute('ID'), n.id);
    if (icon) n.icon = icon;
    const pr = kids.map(k => k.tagName === 'icon' && /^full-([1-9])$/.exec(k.getAttribute('BUILTIN') || '')).find(Boolean);   // prioriteit uit MindMeister
    if (pr) n.prio = +pr[1];
    if (/^https?:\/\//i.test(link)) { if (!/mindmeister\.com\/assets/i.test(link)) n.link = link; } else if (link) atts.push([n, link]);
    for (const k of kids) {
      if (k.tagName === 'arrowlink') arrows.push([n.id, k.getAttribute('DESTINATION')]);
      if (k.tagName !== 'rc') continue;
      const raw = rich[k.getAttribute('i')], pic = /<img[^>]*\bsrc=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(raw);
      let t = htmlToText(raw);
      if (/<\w+[^>]*>/.test(t)) t = htmlToText(t);
      if (k.getAttribute('t') === 'NOTE') { if (t) n.note = t; } else { if (!n.text) n.text = t; if (pic) imgs.push([n, pic[1] || pic[2] || pic[3]]); }
    }
    if (el.getAttribute('FOLDED') === 'true') n.collapsed = true;
    if (depth === 1) { n.side = el.getAttribute('POSITION') === 'left' ? 'left' : 'right'; n.color = branch++; }
    n.children = kids.filter(k => k.tagName === 'node').map(k => conv(k, depth + 1));
    return n;
  };
  const root = conv(top, 0);
  // Grote mindmap: alles vanaf het derde niveau ingeklapt, anders is hij niet te overzien
  if (count > 150) (function fold(n, d) { for (const c of n.children) { if (d >= 1 && c.children.length) c.collapsed = true; fold(c, d + 1); } })(root, 0);
  return { root, imgs, atts, links: arrows.filter(([, to]) => idOf.has(to)).map(([a, to]) => ({ id: uid(), a, b: idOf.get(to) })) };
}
async function unzip(buf, want) {   // geeft [{name, bytes}] voor de bestanden waarvoor want(name) waar is
  const v = new DataView(buf), u8 = new Uint8Array(buf), out = [];
  let e = buf.byteLength - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('geen zip');
  let p = v.getUint32(e + 16, true);
  for (let i = v.getUint16(e + 10, true); i > 0; i--) {
    const method = v.getUint16(p + 10, true), nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true);
    let size = v.getUint32(p + 20, true), off = v.getUint32(p + 42, true);
    for (let q = p + 46 + nl; q < p + 46 + nl + xl; q += 4 + v.getUint16(q + 2, true)) if (v.getUint16(q, true) === 1) {   // zip64: echte groottes staan in een extra veld
      let r = q + 4; if (v.getUint32(p + 24, true) === 0xFFFFFFFF) r += 8;
      if (size === 0xFFFFFFFF) { size = Number(v.getBigUint64(r, true)); r += 8; }
      if (off === 0xFFFFFFFF) off = Number(v.getBigUint64(r, true));
    }
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
    if (want(name)) {
      const at = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true), raw = u8.subarray(at, at + size);
      out.push({ name, bytes: method === 0 ? raw : new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()) });
    }
    p += 46 + nl + xl + v.getUint16(p + 32, true);
  }
  return out;
}
// Afbeelding verkleinen tot een miniatuur die in de mindmap zelf wordt bewaard
function shrink(blob, max = 320) {
  return new Promise((res, rej) => {
    const im = new Image(), u = URL.createObjectURL(blob);
    im.onload = () => {
      const k = Math.min(1, max / Math.max(im.width, im.height)), w = Math.round(im.width * k), h = Math.round(im.height * k);
      const c = document.createElement('canvas'), x = c.getContext('2d');
      c.width = w; c.height = h; x.fillStyle = '#fff'; x.fillRect(0, 0, w, h); x.drawImage(im, 0, 0, w, h);
      URL.revokeObjectURL(u); res({ src: c.toDataURL('image/jpeg', 0.82), w, h });
    };
    im.onerror = () => { URL.revokeObjectURL(u); rej(new Error('geen afbeelding')); };
    im.src = u;
  });
}
async function importFiles(files) {
  let ok = 0, skipped = 0; const bad = [];
  $('pMsg').textContent = 'Importeren…';
  for (const f of files) {
    try {
      const buf = await f.arrayBuffer(), zipped = buf.byteLength > 4 && new DataView(buf).getUint32(0, true) === 0x04034b50;
      const docs = zipped ? await unzip(buf, n => /\.mm$/i.test(n)) : [{ bytes: buf }];
      if (!docs.length) throw new Error('geen mindmap in zip');
      for (const d of docs) {
        const text = new TextDecoder().decode(d.bytes), newId = uid(); let m;
        if (/^\s*\{/.test(text)) { m = JSON.parse(text); if (!m.root?.id || !Array.isArray(m.root.children)) throw new Error('geen back-up'); }
        else {
          const fm = parseFreemind(text); m = { root: fm.root, links: fm.links };
          if (zipped && fm.imgs.length) {
            const names = new Set(fm.imgs.map(x => x[1])), pics = new Map((await unzip(buf, n => names.has(n))).map(x => [x.name, x.bytes]));
            for (const [n, name] of fm.imgs) if (pics.has(name)) try { n.img = await shrink(new Blob([pics.get(name)])); } catch {}
          }
          if (zipped && fm.atts.length) {
            if (!files.ready()) skipped += fm.atts.length;
            else {
              const names = new Set(fm.atts.map(x => x[1])), got = new Map((await unzip(buf, n => names.has(n))).map(x => [x.name, x.bytes]));
              for (const [n, name] of fm.atts) {
                if (!got.has(name)) continue;
                $('pMsg').textContent = 'Bijlage uploaden: ' + name + '…';
                try { (n.files ||= []).push(await files.upload(new Blob([got.get(name)]), name, newId)); } catch { skipped++; }
              }
            }
          }
        }
        m.id = newId; m.title = m.root.text.trim() || 'Naamloos'; m.updated = Date.now();
        if (folder) m.folder = folder;
        await store.save(m); ok++;
      }
    } catch (e) { console.warn('import', f.name, e); bad.push(f.name); }
  }
  $('pMsg').textContent = `${ok} ${ok === 1 ? 'mindmap' : 'mindmaps'} geïmporteerd.` + (bad.length ? ' Niet gelukt: ' + bad.join(', ') + '.' : '')
    + (skipped ? ` ${skipped} ${skipped === 1 ? 'bijlage is' : 'bijlagen zijn'} overgeslagen` + (files.ready() ? '.' : ': log eerst in en importeer opnieuw om ze mee te nemen.') : '')
    + (storeFull ? ' Let op: de opslag van dit apparaat is vol; niet alles is bewaard.' : '');
  drawList();
}
$('pImp').onclick = () => $('pFile').click();
$('pFile').onchange = e => { const l = [...e.target.files]; e.target.value = ''; if (l.length) importFiles(l); };

function showPortal() {
  versions.close();
  commitEdit(); flush();
  document.body.classList.add('home'); document.title = 'Mijn mindmaps';
  if (location.hash) history.pushState(null, '', location.pathname + location.search);
  drawList();
}
async function route() {   // adres bepaalt wat je ziet: #m=<id> is een mindmap (met &n=<tak-id> meteen bij die tak), anders het overzicht
  const q = new URLSearchParams(location.hash.slice(1)), id = q.get('m'), spot = q.get('n');
  if (id && spot) history.replaceState(null, '', addrOf(id));
  if (picking) { picking = null; document.body.classList.remove('picking'); }
  if (!id) return showPortal();
  const lost = () => say('Die tak bestaat niet meer in deze mindmap.');
  if (map?.id === id && !isHome()) { if (spot) { commitEdit(); showNode(spot) || lost(); } return; }
  if (!spot && !isHome() && trail.at(-1)?.id === id) return goBack();   // browser-terug na een doorklik
  const m = await store.load(id);
  if (!m) return showPortal();
  openMap(m); if (spot) showNode(spot) || lost();
}
addEventListener('popstate', route);
$('bHome').onclick = showPortal;
$('pAcct').onclick = () => openDrawer();
$('pSearch').oninput = drawList;
(() => {   // volgorde en tegels/lijst; hier opgebouwd zodat een oudere index.html uit de cache ze ook krijgt
  const order = document.createElement('select'), seg = document.createElement('span');
  order.id = 'pSort'; order.title = 'Volgorde'; order.setAttribute('aria-label', 'Volgorde');
  order.append(...SORTS.map(([k, label]) => new Option(label, k))); order.value = sortBy;
  order.onchange = () => { sortBy = order.value; pref('sort', sortBy); drawList(); };
  seg.id = 'pView';
  for (const [k, icon, label] of [['tiles', '▦', 'Tegels'], ['list', '☰', 'Lijst'], ['tasks', '✓ Taken', 'Takenoverzicht']]) {
    const b = document.createElement('button');
    b.textContent = icon; b.title = label; b.setAttribute('aria-label', label); b.dataset.v = k;
    b.onclick = () => { cardView = k; pref('view', k); drawList(); };
    seg.append(b);
  }
  const only = document.createElement('button');
  only.id = 'pOpen'; only.textContent = '☑ Open taken'; only.title = 'Alleen mindmaps met open taken';
  only.onclick = () => { onlyOpen = !onlyOpen; drawList(); };
  const tmap = document.createElement('select'), tdone = document.createElement('button');
  tmap.id = 'pTMap'; tmap.title = 'Filter op mindmap'; tmap.setAttribute('aria-label', 'Filter op mindmap');
  tmap.onchange = () => { taskMap = tmap.value; drawList(); };
  tdone.id = 'pTDone'; tdone.textContent = 'Ook afgeronde'; tdone.onclick = () => { taskDone = !taskDone; drawList(); };
  $('pSearch').after(order, tmap, seg, only, tdone);
})();
$('lLook').value = getLook();
$('lLook').onchange = e => { try { localStorage.setItem('mm:look', e.target.value); } catch {} setLook(e.target.value); };

function openDrawer() { commitEdit(); flush(); $('drawer').classList.add('open'); $('shade').hidden = false; }
function closeDrawer() { $('drawer').classList.remove('open'); $('shade').hidden = true; }
$('bMenu').onclick = openDrawer;
$('shade').onclick = () => { closeDrawer(); todoist.close(); format.close(); versions.close(); };
$('dExport').onclick = () => deliver(new Blob([JSON.stringify(map, null, 1)], { type: 'application/json' }), fileBase() + '.mindmap.json');

/* ---------- Exporteren: afbeelding (PNG), PDF en tekst (Markdown). Altijd licht thema; ingeklapte takken blijven ingeklapt in beeld. ---------- */
const fileBase = () => map.title.replace(/[^\p{L}\p{N}\- ]+/gu, '').trim() || 'mindmap';
async function deliver(blob, name) {   // touch-apparaten: deelmenu (Bestanden, Mail…); anders gewoon downloaden
  const f = new File([blob], name, { type: blob.type });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [f] })) {
    try { await navigator.share({ files: [f] }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function textLines(el) {   // de regels zoals de browser ze heeft afgebroken; een webadres staat in een eigen span, dus alle tekstdelen langs
  const r = document.createRange(), out = [], walk = document.createTreeWalker(el.firstChild, NodeFilter.SHOW_TEXT); let cur = '', top = null;
  for (let t; t = walk.nextNode();) for (let i = 0; i < t.data.length; i++) {
    r.setStart(t, i); r.setEnd(t, i + 1);
    const b = r.getClientRects()[0], ch = t.data[i];
    if (ch === '\n') { out.push(cur); cur = ''; top = null; continue; }
    if (b && b.width && top !== null && b.top > top + 3) { out.push(cur.trimEnd()); cur = ''; }
    if (b && b.width) top = b.top;
    cur += ch;
  }
  out.push(cur);
  return out;
}
function drawCanvas() {
  commitEdit();
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  for (const g of [...geo.values(), ...frames(map.root, geo, VG)]) { a = Math.min(a, g.x); b = Math.min(b, g.y); c = Math.max(c, g.x + g.w); d = Math.max(d, g.y + g.h); }
  const M = 40, W = c - a + 2 * M, H = d - b + 2 * M, k = Math.min(2, Math.sqrt(12e6 / (W * H))), th = theme();
  const cv = document.createElement('canvas'); cv.width = Math.ceil(W * k); cv.height = Math.ceil(H * k);
  const x = cv.getContext('2d'), FONT = 'px system-ui, -apple-system, "Segoe UI", sans-serif';
  x.scale(k, k); x.fillStyle = '#fff'; x.fillRect(0, 0, W, H); x.translate(M - a, M - b);
  x.lineCap = x.lineJoin = 'round'; x.textBaseline = 'middle';
  const drawItem = it => {
    const g = geo.get(it.id), el = iels.get(it.id); if (!g || !el) return;
    const c = ICOL[(it.color || 0) % ICOL.length];
    x.beginPath();
    if (it.kind === 'oval') x.ellipse(g.x + g.w / 2, g.y + g.h / 2, g.w / 2 - 1, g.h / 2 - 1, 0, 0, 7); else x.roundRect(g.x + 1, g.y + 1, g.w - 2, g.h - 2, it.kind === 'note' ? 3 : 8);
    if (it.kind === 'note') { x.fillStyle = c.f; x.fill(); }
    else if (it.kind !== 'text') { x.fillStyle = '#fff'; x.fill(); x.globalAlpha = 0.45; x.fillStyle = c.f; x.fill(); x.globalAlpha = 1; x.lineWidth = 2; x.strokeStyle = c.e; x.stroke(); }
    const cs = getComputedStyle(el), fs = parseFloat(cs.fontSize), lh = fs * 1.35, t = el.firstChild;
    x.font = cs.fontWeight + ' ' + fs + FONT; x.fillStyle = '#1c2330'; x.textAlign = 'center';
    textLines(el).forEach((s, j) => x.fillText(s, g.x + el.clientLeft + t.offsetLeft + t.offsetWidth / 2, g.y + el.clientTop + t.offsetTop + (j + 0.5) * lh));
    x.textAlign = 'left';
  };
  const under = it => it.kind === 'rect' || it.kind === 'oval';   // vormen liggen achter de mindmap, notities en tekst erboven
  for (const it of map.items || []) if (under(it)) drawItem(it);
  for (const f of frames(map.root, geo, VG)) { x.beginPath(); x.roundRect(f.x, f.y, f.w, f.h, 16); x.fillStyle = x.strokeStyle = f.c; x.globalAlpha = 0.12; x.fill(); x.globalAlpha = 1; x.lineWidth = 1.5; x.stroke(); }
  for (const [id, p] of geo) {
    const i = info.get(id); if (!i?.parent) continue;
    x.lineWidth = 2; x.strokeStyle = hex(i.node.look?.line) || COLORS[i.color % COLORS.length];
    x.stroke(new Path2D(edgePath(...edgeEnds(p, geo.get(i.parent.id)), i.node.look?.kind || th.edge)));
  }
  for (const l of map.links || []) {
    const A = geo.get(l.a), B = geo.get(l.b); if (!A || !B) continue;
    const [line, head] = linkShape(A, B);
    x.lineWidth = 2; x.strokeStyle = x.fillStyle = '#667085';
    x.setLineDash([6, 5]); x.stroke(new Path2D(line)); x.setLineDash([]); x.fill(new Path2D(head));
  }
  for (const [id, el] of els) {
    const g = geo.get(id), i = info.get(id), n = i.node, t = n.task, cs = getComputedStyle(el), col = COLORS[i.color % COLORS.length];
    const bw = parseFloat(cs.borderTopWidth), fs = parseFloat(cs.fontSize), lh = fs * 1.35, done = t && t.done && !t.gone;
    let ink = '#1c2330';
    const lk = n.look || {}, fill = hex(lk.fill), edge = hex(lk.edge);
    x.beginPath();
    if (lk.shape === 'ovaal') x.ellipse(g.x + g.w / 2, g.y + g.h / 2, (g.w - bw) / 2, (g.h - bw) / 2, 0, 0, 7);
    else x.roundRect(g.x + bw / 2, g.y + bw / 2, g.w - bw, g.h - bw, Math.min(parseFloat(cs.borderTopLeftRadius), (g.w - bw) / 2, (g.h - bw) / 2));
    x.lineWidth = bw; let rim = '', dim = 1;
    if (lk.shape === 'lijn') { rim = edge || (i.depth ? col : th.pal.root); x.beginPath(); x.moveTo(g.x, g.y + g.h - bw / 2); x.lineTo(g.x + g.w, g.y + g.h - bw / 2); }
    else if (!i.depth) { x.fillStyle = fill || th.pal.root; x.fill(); rim = edge || th.pal.root; ink = '#fff'; }
    else {
      const bare = th.style === 'minimaal' && i.depth > 1;
      if (!bare || fill || lk.shape) { x.fillStyle = fill || '#fff'; x.fill(); }
      if (th.style === 'gevuld' && !fill) { x.fillStyle = col; x.globalAlpha = i.depth === 1 ? 1 : 0.18; x.fill(); x.globalAlpha = 1; if (i.depth === 1) ink = '#fff'; }
      rim = edge || (bare && !lk.shape ? '' : col); dim = !edge && i.depth > 1 && !bare ? 0.55 : 1;
    }
    if (rim && lk.edge !== 'geen') { x.strokeStyle = rim; x.globalAlpha = dim; x.stroke(); }
    ink = inkOf(lk) || ink;
    x.globalAlpha = done ? 0.6 : 1;
    x.font = `${cs.fontStyle} ${cs.fontWeight} ${fs}px ${cs.fontFamily}`; x.fillStyle = ink;
    const txt = el.firstChild, im = el.querySelector('img'), L = textLines(el), pl = parseFloat(getComputedStyle(txt).paddingLeft) || 0;
    const px = g.x + bw + txt.offsetLeft + pl, py = g.y + bw + txt.offsetTop;
    if (n.prio) {   // gekleurd rondje met cijfer, zoals op het scherm
      const r = fs * 0.575, cx = px - pl + r, cy = py + fs * 0.1 + r;
      x.save(); x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2); x.fillStyle = PRIO[n.prio - 1][0]; x.fill();
      x.font = '700 ' + (fs * 0.75) + FONT; x.fillStyle = PRIO[n.prio - 1][1]; x.textAlign = 'center'; x.fillText(n.prio, cx, cy + fs * 0.04); x.restore();
    }
    if (im && im.complete && im.naturalWidth) x.drawImage(im, g.x + bw + im.offsetLeft, g.y + bw + im.offsetTop, im.offsetWidth, im.offsetHeight);
    L[0] = pre(n) + L[0]; L[L.length - 1] += post(n);
    L.forEach((s, j) => { const y = py + (j + 0.5) * lh; x.fillText(s, px, y); if (done) x.fillRect(px, y, x.measureText(s).width, 1); });
    x.globalAlpha = 1;
    if (el.dataset.due) { x.font = '400 11' + FONT; x.fillStyle = '#667085'; x.fillText(el.dataset.due, px, py + L.length * lh + 7.5); }
  }
  for (const it of map.items || []) if (!under(it)) drawItem(it);
  return cv;
}
function canvasBytes(cv, type) {
  const bin = atob(cv.toDataURL(type, 0.92).split(',')[1]), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
function makePdf(cv) {   // één A4-pagina (liggend of staand) met de mindmap als afbeelding
  const jpeg = canvasBytes(cv, 'image/jpeg'), land = cv.width >= cv.height, PW = land ? 842 : 595, PH = land ? 595 : 842, m = 28;
  const f = Math.min((PW - 2 * m) / cv.width, (PH - 2 * m) / cv.height, 0.6), w = cv.width * f, h = cv.height * f;
  const enc = new TextEncoder(), parts = [], offs = []; let len = 0;
  const add = p => { const u = typeof p === 'string' ? enc.encode(p) : p; parts.push(u); len += u.length; };
  const obj = (n, body) => { offs[n] = len; add(`${n} 0 obj\n${body}\nendobj\n`); };
  add('%PDF-1.4\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`);
  offs[4] = len;
  add(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${cv.width} /Height ${cv.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
  add(jpeg); add('\nendstream\nendobj\n');
  const c = `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${((PW - w) / 2).toFixed(2)} ${((PH - h) / 2).toFixed(2)} cm /Im0 Do Q`;
  obj(5, `<< /Length ${c.length} >>\nstream\n${c}\nendstream`);
  const xref = len;
  add('xref\n0 6\n0000000000 65535 f \n' + [1, 2, 3, 4, 5].map(n => String(offs[n]).padStart(10, '0') + ' 00000 n \n').join(''));
  add(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
  return new Blob(parts, { type: 'application/pdf' });
}
function outline() {
  let s = '# ' + map.title + '\n\n';
  const flat = v => v.replace(/\s*\n\s*/g, ' ');
  const label = c => (c.prio ? String.fromCharCode(0x245F + c.prio) + ' ' : '') + (c.icon ? c.icon + ' ' : '') + (c.link ? '[' + flat(c.text) + '](' + c.link + ')' : flat(c.text));
  (function walk(n, depth) {
    for (const c of n.children) {
      const t = c.task && !c.task.gone ? c.task : null;
      s += '  '.repeat(depth) + '- ' + (t ? (t.done ? '[x] ' : '[ ] ') : '') + label(c)
        + (c.map ? (c.spot ? ' (→ tak in mindmap "' : ' (→ mindmap "') + (store.title(c.map) || '?') + '")' : '')
        + (t?.due && !t.done ? ' (deadline ' + fmtDue(t.due) + ')' : '') + '\n';
      if (c.note) s += '  '.repeat(depth + 1) + '> ' + flat(c.note) + '\n';
      for (const f of c.files || []) s += '  '.repeat(depth + 1) + '- 📎 ' + f.name + '\n';
      walk(c, depth + 1);
    }
  })(map.root, 0);
  const loose = (map.items || []).filter(i => i.text.trim());
  if (loose.length) s += '\n## Whiteboard\n\n' + loose.map(i => '- ' + flat(i.text) + '\n').join('');
  return s;
}
$('xPng').onclick = () => { closeDrawer(); deliver(new Blob([canvasBytes(drawCanvas(), 'image/png')], { type: 'image/png' }), fileBase() + '.png'); };
$('xPdf').onclick = () => { closeDrawer(); deliver(makePdf(drawCanvas()), fileBase() + '.pdf'); };
$('xMd').onclick = () => { closeDrawer(); deliver(new Blob([outline()], { type: 'text/markdown' }), fileBase() + '.md'); };
$('xCopy').onclick = async () => {
  let ok = true; try { await navigator.clipboard.writeText(outline()); } catch { ok = false; }
  $('xCopy').textContent = ok ? 'Gekopieerd' : 'Kopiëren lukt niet'; setTimeout(() => $('xCopy').textContent = 'Kopieer tekst', 2000);
};
$('dImport').onclick = () => $('dFile').click();
$('dFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const m = JSON.parse(await f.text());
    if (!m.root?.id || !Array.isArray(m.root.children)) throw 0;
    m.id = uid(); m.title = m.root.text || 'Naamloos'; m.updated = Date.now();
    await store.save(m); closeDrawer(); openMap(m);
  } catch { $('dImport').textContent = 'Geen geldige back-up'; setTimeout(() => $('dImport').textContent = 'Back-up terugzetten', 2500); }
};

/* ---------- Opmaak per tak: tekst, vorm, kader en iconen (gedeeld door het contextmenu en het opmaakvenster) ---------- */
// node.look = {b, i, size ('klein'|'groot'), font ('schreef'|'machine'), ink, shape, fill, edge (kleur of 'geen'), line, kind}; alles optioneel. node.frame = kaderkleur.
const looks = (() => {
  const mk = (tag, cls, kids = []) => { const d = document.createElement(tag); d.className = cls; d.append(...kids); return d; };
  const btn = (text, on, fn, title) => { const b = mk('button', on ? 'on' : '', [text]); b.type = 'button'; b.setAttribute('aria-pressed', !!on); if (title) { b.title = title; b.setAttribute('aria-label', title); } b.onclick = fn; return b; };
  const grp = (label, ...kids) => mk('div', 'grp', [label, ...kids]);
  const TINTS = [['#e5484d', 'Rood'], ['#f08c1a', 'Oranje'], ['#fcc419', 'Geel'], ['#2f9e6b', 'Groen'], ['#3b82f6', 'Blauw'], ['#8b5cf6', 'Paars'], ['#d6409f', 'Roze'], ['#667085', 'Grijs'], ['#1c2330', 'Zwart'], ['#ffffff', 'Wit']];
  const SOFT = [['#ffe3e3', 'Lichtrood'], ['#ffe8cc', 'Lichtoranje'], ['#fff3bf', 'Lichtgeel'], ['#d3f9d8', 'Lichtgroen'], ['#d0ebff', 'Lichtblauw'], ['#e5dbff', 'Lichtpaars'], ['#ffdeeb', 'Lichtroze'], ['#e9ecef', 'Lichtgrijs']];
  // Kleurkeuze: standaard, vaste kleuren en een vrije kleur
  function tints(cur, set, { none, soft } = {}) {
    const all = soft ? [...TINTS, ...SOFT] : TINTS, own = cur && cur !== 'geen' && !all.some(t => t[0] === cur);
    const pick = document.createElement('input'); pick.type = 'color'; pick.value = hex(cur) || '#3b82f6'; pick.setAttribute('aria-label', 'Eigen kleur');
    pick.onchange = () => set(pick.value);
    const free = mk('label', 'own' + (own ? ' on' : ''), [pick]); free.title = 'Eigen kleur'; if (own) free.style.background = cur;
    return mk('div', 'chips tints', [btn('standaard', !cur, () => set()), ...(none ? [btn('geen', cur === 'geen', () => set('geen'))] : []),
      ...all.map(([c, name]) => { const b = btn('', cur === c, () => set(c), name); b.style.background = c; return b; }), free]);
  }
  const put = (n, key, val) => change(() => { const l = { ...n.look }; if (val === undefined) delete l[key]; else l[key] = val; if (Object.keys(l).length) n.look = l; else delete n.look; });
  const seg = (list, cur, set) => mk('div', 'seg', list.map(([v, name]) => btn(name, cur === v, () => set(v))));
  const reset = (n, keys, redraw) => keys.some(k => n.look?.[k] !== undefined)
    ? [btn('Terug naar standaard', false, () => { change(() => { for (const k of keys) delete n.look[k]; if (!Object.keys(n.look).length) delete n.look; }); redraw(); })] : [];
  const fat = n => n.look?.b ?? info.get(n.id).depth < 2;
  const bold = n => put(n, 'b', !fat(n) === info.get(n.id).depth < 2 ? undefined : !fat(n));
  const italic = n => put(n, 'i', n.look?.i ? undefined : true);
  function text(n, redraw) {
    const l = n.look || {}, set = k => v => { put(n, k, v); redraw(); };
    const B = btn('B', fat(n), () => { bold(n); redraw(); }, 'Vet'), I = btn('I', !!l.i, () => { italic(n); redraw(); }, 'Cursief'); B.style.fontWeight = 800; I.style.fontStyle = 'italic';
    const fonts = seg([[undefined, 'Gewoon'], ['schreef', 'Schreef'], ['machine', 'Machine']], l.font, set('font')); [...fonts.children].forEach((b, k) => { b.style.fontFamily = ['', FONTS.schreef, FONTS.machine][k]; });
    return [mk('div', 'pair', [mk('div', 'seg bi', [B, I]), seg([['klein', 'Klein'], [undefined, 'Normaal'], ['groot', 'Groot']], l.size, set('size'))]), fonts,
      grp('Tekstkleur', tints(l.ink, set('ink'))), ...reset(n, ['b', 'i', 'size', 'font', 'ink'], redraw)];
  }
  const SHAPES = [['', 'Standaard', '<path d="M7 12h10" stroke-dasharray="2 3"/>'], ['rond', 'Afgerond', '<rect x="2" y="6" width="28" height="12" rx="4"/>'], ['recht', 'Recht', '<rect x="2" y="6" width="28" height="12"/>'],
    ['pil', 'Pil', '<rect x="2" y="6" width="28" height="12" rx="6"/>'], ['ovaal', 'Ovaal', '<ellipse cx="16" cy="12" rx="14" ry="7"/>'], ['lijn', 'Onderstreept', '<path d="M2 18h28"/><path d="M9 11h14" stroke-dasharray="2 3"/>']];
  let part = 'fill';   // waarop de kleurkeuze slaat: vlak, rand of lijn
  function shape(n, redraw) {
    const l = n.look || {}, root = n === map.root, set = k => v => { put(n, k, v || undefined); redraw(); };
    if (root && part === 'line') part = 'fill';
    const names = { fill: 'Vlak', edge: 'Rand', line: 'Lijn' };
    const forms = mk('div', 'chips shapes', SHAPES.map(([v, name, svg]) => { const b = btn('', (l.shape || '') === v, () => set('shape')(v), name); b.innerHTML = `<svg viewBox="0 0 32 24" aria-hidden="true">${svg}</svg>`; return b; }));
    const out = [grp('Vorm', forms), grp('Kleur van', seg(Object.entries(names).filter(([k]) => !root || k !== 'line'), part, v => { part = v; redraw(); }), tints(l[part], set(part), { none: part === 'edge', soft: part === 'fill' }))];
    if (part === 'line') out.push(grp('Lijn naar deze tak', seg([[undefined, 'Thema'], ['boog', 'Boog'], ['recht', 'Recht'], ['haaks', 'Haaks']], l.kind, set('kind'))));
    return [...out, ...reset(n, ['shape', 'fill', 'edge', 'line', 'kind'], redraw)];
  }
  function frame(n, redraw) {
    if (n === map.root) return [];
    const box = tints(n.frame, v => { change(() => { if (v) n.frame = v; else delete n.frame; }); redraw(); });
    box.firstChild.textContent = 'geen kader';
    return [grp('Kader om deze tak met subtakken', box)];
  }
  // Iconen met Nederlandse zoekwoorden. Een emoji die er niet bij staat kun je in het zoekveld typen of plakken.
  const SETS = [['Veelgebruikt', '⭐ ster favoriet belangrijk|❗ uitroepteken let op belangrijk dringend|❓ vraag vraagteken onduidelijk|💡 idee lamp inzicht|✅ klaar akkoord vinkje gedaan goed|⛔ stop verboden niet|🎯 doel roos resultaat|📅 agenda datum kalender planning|📌 punaise vastpinnen prikker|📎 paperclip bijlage|💬 gesprek bericht praten reactie|👤 persoon iemand medewerker|👥 team mensen groep collega|💶 geld euro budget kosten|📈 groei grafiek stijging trend|🚀 raket start lancering snel|❤️ hart liefde favoriet'],
    ['Status', '🔴 rood rondje|🟠 oranje rondje|🟡 geel rondje|🟢 groen rondje|🔵 blauw rondje|🟣 paars rondje|⚫ zwart rondje|⚪ wit rondje|⚠️ waarschuwing let op risico gevaar|🚨 alarm zwaailicht spoed|❌ kruis fout nee|✔️ vinkje goed|➕ plus erbij voordeel|➖ min eraf nadeel|🚧 in uitvoering werk afzetting|⏳ wachten zandloper bezig|⌛ tijd om zandloper|⏰ wekker tijd deadline|⏱️ stopwatch tijd|🔁 herhalen terugkerend|🔄 vernieuwen bijwerken wissel|⏸️ pauze|▶️ start afspelen|⏭️ volgende overslaan|🔥 vuur heet urgent|🏁 finish einde klaar vlag|🚩 vlag rood signaal|💯 honderd perfect|🆕 nieuw|🆗 oke akkoord|🔝 top boven|🔜 binnenkort straks|♻️ hergebruik recycle duurzaam|🔒 slot dicht vertrouwelijk privacy|🔓 slot open|🔑 sleutel toegang belangrijk|🚫 verboden niet'],
    ['Werk', '💼 koffer werk zaken|🏢 kantoor gebouw organisatie|🏛️ overheid bestuur ministerie rijk|📊 grafiek staafdiagram cijfers rapportage|📉 daling grafiek omlaag|📋 klembord lijst checklist|📝 notitie schrijven memo verslag|📄 document pagina|📑 documenten tabbladen|📁 map dossier|📂 map open dossier|🗂️ archief kaarten ordenen|🗃️ kaartenbak archief|🗄️ archiefkast|🗑️ prullenbak weg|📚 boeken kennis studie|📖 boek lezen|📓 notitieboek schrift|📰 krant nieuws|✏️ potlood schrijven|🖊️ pen schrijven tekenen|🖍️ krijt kleur|✂️ schaar knippen|📏 liniaal meten|📐 driehoek ontwerp|🔍 zoeken vergrootglas onderzoek|🔎 zoeken vergrootglas detail|🧮 telraam rekenen|⚖️ weegschaal recht wet afweging juridisch|📜 wet regeling rol|🤝 handdruk samenwerking afspraak partner|🗳️ stemmen besluit|🎓 opleiding diploma leren training|🏆 beker prijs winst succes|🥇 goud medaille eerste|🥈 zilver medaille tweede|🥉 brons medaille derde|🧭 kompas richting koers strategie|🗺️ kaart route roadmap|🧩 puzzel onderdeel samenhang|🔧 gereedschap sleutel instellen|🔨 hamer bouwen|🛠️ gereedschap bouwen onderhoud|⚙️ tandwiel instelling proces|🧱 steen bouwen fundament|🏗️ bouw kraan project|🧪 proef test experiment|🔬 microscoop onderzoek|💰 geld zak budget|💸 geld uitgaven|💳 pinpas betalen|🧾 bon factuur|🏦 bank|🛒 winkelwagen kopen inkoop|📦 pakket levering doos product|🏷️ label etiket prijs|🎁 cadeau'],
    ['Contact en techniek', '📞 telefoon bellen klantcontact|☎️ telefoon bellen|📱 mobiel telefoon smartphone|📧 mail email e-mail|✉️ brief envelop post|📨 bericht inkomend mail|📤 uitgaand verzenden postvak|📥 inkomend ontvangen postvak|📮 brievenbus post|📣 megafoon communicatie aankondiging|📢 luidspreker melding aankondiging|🔔 bel melding herinnering|🔕 stil geen melding|💭 gedachte denken|🗨️ tekstballon reactie|🎙️ microfoon podcast interview|🎧 koptelefoon helpdesk luisteren|💻 laptop computer|🖥️ computer scherm|⌨️ toetsenbord|🖨️ printer afdrukken|💾 opslaan diskette|🌐 internet website wereld|🔗 link koppeling ketting|☁️ cloud wolk|🔋 batterij energie|🔌 stekker stroom|🤖 robot ai automatisering|🧠 brein denken kennis|📷 camera foto|🎥 video film camera|🎬 film actie|📺 televisie scherm|🎨 kunst ontwerp verf|🎵 muziek noot|🛡️ schild veiligheid beveiliging|🧯 brandblusser incident'],
    ['Mensen', '🙂 blij glimlach tevreden|😀 lachen blij|😃 blij enthousiast|😂 lachen grappig|😍 verliefd geweldig|😎 cool zonnebril|🤔 nadenken twijfel|😐 neutraal|😕 verward twijfel|😟 bezorgd zorg|😢 verdrietig|😡 boos klacht|😱 schrik|😴 slapen moe|🥳 feest vieren|🤯 overweldigd|🙈 aap niet zien|👍 duim omhoog goed akkoord|👎 duim omlaag slecht niet|👏 applaus klappen compliment|🙌 juichen handen|🙏 dank bedankt alsjeblieft|💪 kracht sterk|👋 zwaaien hallo|👉 wijzen rechts|👀 ogen kijken bekijken|👂 oor luisteren|✋ hand stop|🤞 duimen hopen|🧑‍💼 manager kantoor|👨‍👩‍👧 gezin familie|👶 baby kind|🧑‍🏫 leraar trainer|🧑‍💻 programmeur computer|👷 bouwvakker werk|🕵️ onderzoek detective|🏃 rennen haast|🚶 lopen wandelen|🧘 rust yoga balans|💚 hart groen|💙 hart blauw|💛 hart geel|💔 hart gebroken'],
    ['Leven en natuur', '🏠 huis thuis wonen|🏡 huis tuin|🏥 ziekenhuis zorg|🏫 school|🏭 fabriek industrie|🏖️ strand vakantie|✈️ vliegtuig reis vakantie|🚗 auto|🚆 trein ov|🚲 fiets|🚌 bus ov|🚢 schip boot|🚚 vrachtwagen levering|⛽ tanken brandstof|🅿️ parkeren|🧳 koffer reis|🌍 wereld aarde internationaal|🌱 plant groei begin duurzaam|🌳 boom natuur|🌷 tulp bloem|🌻 zonnebloem|🍀 klaver geluk|🍂 herfst blad|🌾 landbouw graan boer|☀️ zon weer zomer|🌧️ regen weer|❄️ sneeuw winter koud|⚡ bliksem energie snel|🌈 regenboog|🌙 maan nacht|💧 water druppel|🌊 golf zee water|🐶 hond|🐱 kat|🐄 koe veehouderij|🐝 bij insect|🐟 vis visserij|🦋 vlinder verandering|🐘 olifant groot|🐢 schildpad langzaam|🦉 uil wijs|☕ koffie pauze|🍽️ eten restaurant diner|🍕 pizza eten|🍎 appel fruit gezond|🎂 taart verjaardag|🍾 fles vieren|🍷 wijn|🍺 bier|🎉 feest vieren confetti|🎈 ballon feest|🎄 kerst|⚽ voetbal sport|🎾 tennis sport|🏋️ sporten fitness|🎮 spel gamen|🎲 dobbelsteen kans|🎭 theater cultuur|🎟️ ticket kaartje|💊 medicijn pil gezondheid|🩺 arts dokter gezondheid|🧹 bezem opruimen schoonmaken|🛏️ bed slapen|🛁 bad|🔭 telescoop toekomst visie|⚓ anker|💎 diamant waarde|👑 kroon koning']
  ].map(([name, s]) => [name, s.split('|').map(x => { const k = x.indexOf(' '); return [x.slice(0, k), x.slice(k + 1)]; })]);
  const FIRST = SETS[0][1].map(x => x[0]);
  let recent = null;
  const lately = () => recent ||= (() => { try { return JSON.parse(pref('icons')).filter(x => typeof x === 'string').slice(0, 12); } catch { return []; } })();
  function setIcon(n, ic) {
    change(() => { if (ic) n.icon = ic; else delete n.icon; });
    if (ic) { recent = [ic, ...lately().filter(x => x !== ic)].slice(0, 12); pref('icons', JSON.stringify(recent)); }
  }
  const EMOJI = /\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier})?(?:\u200d\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier})?)*/u;
  function icons(n, redraw) {
    const q = document.createElement('input'), out = mk('div', 'icons');
    q.type = 'search'; q.className = 'iq'; q.placeholder = 'Zoek een icoon, bijv. geld'; q.autocomplete = 'off'; q.setAttribute('aria-label', 'Zoek een icoon');
    const chip = (ic, words) => btn(ic || 'geen', (n.icon || '') === ic, () => { setIcon(n, ic); keysBack(); redraw(); }, words || (ic ? '' : 'Geen icoon'));
    const show = () => {
      const t = fold(q.value).split(/\s+/).filter(Boolean), typed = EMOJI.exec(q.value)?.[0], secs = [];
      if (!t.length) {
        const last = lately(); secs.push(['', [chip(''), ...last.map(ic => chip(ic))]]);
        for (const [name, list] of SETS) secs.push([name, list.map(x => chip(...x))]);
      } else if (typed) secs.push(['', [chip(typed)]]);
      else {
        const hits = SETS.flatMap(([name, list]) => list.filter(([, w]) => { const ws = fold(w).split(' '); return t.every(x => ws.some(y => y.startsWith(x))); }));
        secs.push([hits.length ? '' : 'Niets gevonden. Je kunt hier ook zelf een emoji typen of plakken.', hits.map(x => chip(...x))]);
      }
      out.replaceChildren(...secs.map(([name, kids]) => grp(name, mk('div', 'chips', kids))));
    };
    q.oninput = show;
    q.onkeydown = e => { if (e.key !== 'Enter') return; e.preventDefault(); e.stopPropagation(); if (q.value.trim()) out.querySelector('button')?.click(); };
    show(); return [q, out];
  }
  // Stijl overnemen: opmaak en kleur, niet het icoon, de prioriteit of het kader
  const kept = () => { try { return JSON.parse(pref('style')); } catch { return null; } };
  function copy() {
    commitEdit(); const i = sel && info.get(sel); if (!i) return;
    pref('style', JSON.stringify({ look: i.node.look, color: i.depth ? i.color : undefined }));
    say(`Stijl van "${short(i.node.text)}" gekopieerd. Selecteer een andere tak en kies Plak stijl (${KEY.alt}V).`);
  }
  function paste() {
    commitEdit(); const i = sel && info.get(sel), s = kept(); if (!i) return;
    if (!s) return say(`Kopieer eerst de stijl van een tak (${KEY.alt}C).`);
    change(() => { if (s.look) i.node.look = copyOf(s.look); else delete i.node.look; if (i.depth && s.color !== undefined && s.color !== i.color) i.node.color = s.color; });
  }
  return { text, shape, frame, icons, setIcon, bold, italic, copy, paste, kept, FIRST };
})();

/* ---------- Opmaak per tak (kleur, icoon, notitie, link) en thema per mindmap ---------- */
const format = (() => {
  const fText = document.createElement('div'), fShape = document.createElement('div');   // tekst, vorm en kader; hier opgebouwd, net als in het menu bij de tak
  fText.className = fShape.className = 'grp'; $('fIcons').className = 'grp'; $('fIcons').parentElement.before(fText, fShape);
  let id = null;
  const node = () => id && info.get(id)?.node;
  const chip = (text, on, fn) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = text; b.classList.toggle('on', on); b.onclick = fn; return b; };
  function draw() {
    const n = node(); if (!n) return;
    const i = info.get(id), cur = i.color % COLORS.length;
    if (!i.depth) $('fColors').textContent = 'De kleur van het midden hoort bij het kleurenschema hieronder.';
    else $('fColors').replaceChildren(...COLORS.map((c, k) => {
      const b = chip('', k === cur, () => { change(() => { n.color = k; }); draw(); });
      b.style.background = c; b.title = 'Kleur ' + (k + 1); return b;
    }));
    $('fIcons').replaceChildren(...looks.icons(n, draw));
    fText.replaceChildren(...looks.text(n, draw)); fShape.replaceChildren(...looks.shape(n, draw), ...looks.frame(n, draw));
    $('fPrio').replaceChildren(chip('geen', !n.prio, () => { change(() => { delete n.prio; }); draw(); }),
      ...PRIO.map((_, k) => prioChip(k + 1, n.prio === k + 1, () => { change(() => { n.prio = k + 1; }); draw(); })));
    files.draw();
  }
  // Eén onderdeel (at = veld-id): alleen dat, als klein venster bij de tak. Zonder at: het hele opmaakvenster.
  let only = '', shutAt = 0, shutPart = '';
  const PART = { fLink: ['fLink', 'fLinkShot', 'fLinkMsg'], fStyle: ['fStyle', 'fEdge', 'fPal'] };
  function show(at) {
    const box = $('fmt'), kids = [...box.children]; only = at;
    box.classList.toggle('one', !!at); kids.forEach(k => k.classList.remove('cur'));
    for (const f of at ? PART[at] || [at] : []) kids.find(k => k.contains($(f))).classList.add('cur');
    if (at === 'fStyle') $('fStyle').closest('label').previousElementSibling.classList.add('cur');
    for (const k of kids) k.style.display = at && !k.matches('.cur, .row') ? 'none' : '';   // hier en niet in style.css: ook goed als de iPad nog een oude style.css gebruikt
    box.style.left = box.style.top = ''; box.hidden = false; $('shade').hidden = !!at; box.scrollTop = 0;
    if (!at) return;
    const r = els.get(id)?.getBoundingClientRect(), w = box.offsetWidth, h = box.offsetHeight; if (!r) return;
    const bar = $('mini').hidden ? r : $('mini').getBoundingClientRect(), top = Math.min(r.top, bar.top), bottom = Math.max(r.bottom, bar.bottom);
    const text = $(at).matches('input, textarea') && matchMedia('(pointer: coarse)').matches, end = text ? innerHeight * .5 : innerHeight - 8;   // tekstveld op touch: boven het schermtoetsenbord blijven
    const y = bottom + 10 + h <= end ? bottom + 10 : top - 10 - h >= 8 ? top - 10 - h : end - h;   // onder de tak, anders erboven; balk en tak blijven zichtbaar als dat past
    box.style.left = clamp(r.left + r.width / 2 - w / 2, 8, Math.max(8, innerWidth - w - 8)) + 'px'; box.style.top = Math.max(8, y) + 'px';
  }
  document.addEventListener('pointerdown', e => { if (only && !$('fmt').hidden && !$('fmt').contains(e.target)) { close(); shutAt = Date.now(); shutPart = only; } }, true);
  const justShut = at => shutPart === at && Date.now() - shutAt < 600;
  function open(at) {
    commitEdit();
    if (!sel || !info.get(sel)) { sel = map.root.id; render(); }
    id = sel; const n = node(), t = map.theme || {};
    $('fNote').value = n.note || ''; $('fLink').value = n.link || '';
    $('fStyle').value = t.style || 'omlijnd'; $('fEdge').value = t.edge || 'boog'; $('fPal').value = t.palette || 'kleurrijk';
    draw(); fillMaps(); media.reset(); files.reset(); show(typeof at === 'string' ? at : '');
    const el = typeof at === 'string' && $(at);
    if (el && el.matches('input, textarea')) el.focus();
  }
  // Doorklikken naar een andere mindmap: keuzelijst per map, plus een nieuwe mindmap met de tekst van deze tak als titel
  const pick = document.createElement('select'), grp = document.createElement('div'), pair = document.createElement('div'), browse = document.createElement('button');
  pick.id = 'fMap'; pick.setAttribute('aria-label', 'Doorklikken naar mindmap');
  browse.type = 'button'; browse.id = 'fMapBrowse'; browse.textContent = 'Kies uit overzicht…';
  browse.onclick = () => { const nid = id; close(); pickFromPortal(nid); };
  pair.className = 'pair'; pair.append(pick, browse); grp.className = 'grp'; grp.append('Doorklikken naar mindmap', pair);
  const spotSel = document.createElement('select');   // tweede lijst: welke tak in de gekozen mindmap
  spotSel.id = 'fSpot'; spotSel.hidden = true; spotSel.setAttribute('aria-label', 'Tak in die mindmap');
  spotSel.onchange = () => { const n = node(); if (n?.map) change(() => setJump(n, n.map, spotSel.value)); };
  grp.append(spotSel);
  function fillSpots(n, m) {
    spotSel.hidden = !m; if (!m) return;
    const opts = [new Option('Hele mindmap', '')];
    (function walk(x, depth) { for (const c of x.children) { opts.push(new Option('\u00a0\u00a0\u00a0'.repeat(depth) + short(c.text, 60), c.id)); walk(c, depth + 1); } })(m.root, 0);
    for (const i of m.items || []) if (i.text.trim() || i.id === n.spot) opts.push(new Option('▦ ' + short(i.text, 60), i.id));
    if (n.spot && !opts.some(o => o.value === n.spot)) opts.push(new Option('(tak bestaat niet meer)', n.spot));
    spotSel.replaceChildren(...opts); spotSel.value = n.spot || '';
  }
  $('fNote').closest('label').before(grp);
  async function fillMaps() {
    const n = node(); if (!n) return;
    const all = [];
    for (const it of await store.list()) if (it.id !== map.id) { const m = await store.load(it.id); if (m) all.push(m); }
    if (node() !== n) return;   // venster is intussen dicht of gaat over een andere tak
    all.sort((a, b) => a.title.localeCompare(b.title, 'nl'));
    const groups = new Map(), opts = [new Option('Geen', '')];
    for (const m of all) { const f = m.folder || ''; if (!groups.has(f)) groups.set(f, []); groups.get(f).push(new Option(m.title.slice(0, 60), m.id)); }
    const names = [...groups.keys()].sort((a, b) => !a - !b || byPath(a, b));   // "Zonder map" achteraan
    if (names.length === 1 && !names[0]) opts.push(...groups.get(''));
    else for (const f of names) { const og = document.createElement('optgroup'); og.label = f ? '📁 ' + shown(f) : 'Zonder map'; og.append(...groups.get(f)); opts.push(og); }
    if (n.map && !all.some(m => m.id === n.map)) opts.push(new Option('(staat niet op dit apparaat)', n.map));
    opts.push(new Option('+ Nieuwe mindmap "' + (n.text.trim() || FRESH).replace(/\s+/g, ' ').slice(0, 40) + '"', '\n'));
    pick.replaceChildren(...opts); pick.value = n.map || '';
    fillSpots(n, all.find(m => m.id === n.map));
  }
  pick.onchange = async () => {
    const n = node(); if (!n) return;
    let to = pick.value;
    if (to === '\n') {   // nieuwe, lege mindmap in dezelfde map als deze
      const text = n.text.trim() || FRESH, m = { id: uid(), title: text, updated: Date.now(), root: { id: uid(), text, children: [] } };
      if (map.folder) m.folder = map.folder;
      await store.save(m); to = m.id;
    }
    change(() => setJump(n, to));
    fillMaps();
  };
  function close() {
    if ($('fmt').hidden) return;
    const n = node(), note = $('fNote').value.trim(); let link = $('fLink').value.trim();
    const to = mapIdOf(link); if (to) link = '';   // adres van een mindmap in deze app wordt een doorklik, geen weblink
    if (link && !/^https?:\/\//i.test(link)) link = 'https://' + link;
    const relink = to && to.id !== map.id && (to.id !== n?.map || to.spot !== n?.spot);
    if (n && (note !== (n.note || '') || link !== (n.link || '') || relink))
      change(() => { if (note) n.note = note; else delete n.note; if (link) n.link = link; else delete n.link; if (relink) setJump(n, to.id, to.spot); });
    $('fmt').hidden = true; $('shade').hidden = true; id = null; keysBack();
  }
  const setTheme = () => { change(() => { map.theme = { style: $('fStyle').value, edge: $('fEdge').value, palette: $('fPal').value }; }); draw(); };
  $('fStyle').onchange = $('fEdge').onchange = $('fPal').onchange = setTheme;
  $('tFmt').onclick = open;
  $('fmt').onsubmit = e => { e.preventDefault(); close(); };
  const closePart = () => { if (only) close(); };
  return { close, closePart, node, draw, open, justShut };
})();

/* ---------- Contextmenu: rechtermuisklik, of op touch de vinger vasthouden op een tak of element ---------- */
const ctx = (() => {
  const box = document.createElement('div'); box.id = 'ctx'; box.hidden = true; box.setAttribute('role', 'menu'); document.body.append(box);
  const div = (cls, kids) => { const d = document.createElement('div'); d.className = cls; d.append(...kids); return d; };
  const btn = (text, fn, title) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = text; if (title) b.title = title; b.onclick = fn; return b; };
  const swatch = (bg, on, fn) => { const b = btn('', () => { fn(); draw(); }, 'Kleur'); b.style.background = bg; b.classList.toggle('on', on); return b; };
  const row = (t, key, fn, title) => { const b = btn(t, () => { close(); fn(); }, title || (key ? t + ' (' + key + ')' : '')); if (key) b.append(Object.assign(document.createElement('kbd'), { textContent: key })); return b; };
  const via = (id, text, key) => $(id).disabled ? null : row(text, key, () => $(id).click());   // zelfde actie als de knop onderin
  const list = rows => div('list', rows.filter(Boolean));
  const prio = n => div('chips', PRIO.map((_, k) => prioChip(k + 1, n.prio === k + 1, () => { change(() => { if (n.prio === k + 1) delete n.prio; else n.prio = k + 1; }); draw(); })));
  let part = 'all', shutAt = 0, shutPart = '', px = 0, py = 0;
  const sub = what => () => open(px, py, false, what);   // van Meer naar één onderdeel, op dezelfde plek
  // part: 'all' (rechtsklik, vasthouden), 'color' en 'icon' (knoppen in de balk bij de tak) of 'more' (alles behalve kleur en iconen)
  function draw() {
    const i = sel && info.get(sel), it = !i && selItem && item(selItem), parts = [], M = KEY.mod, A = KEY.alt;
    if (i) {
      const n = i.node, cur = i.color % COLORS.length, all = part === 'all';
      if (all || part === 'color') parts.push(i.depth ? div('chips', COLORS.map((c, k) => swatch(c, k === cur, () => change(() => { n.color = k; }))))
        : list([row('Kleurenschema…', '', () => format.open('fStyle'))]));
      if (part === 'icon') parts.push(...looks.icons(n, draw));
      if (all) parts.push(div('chips', [...['', ...looks.FIRST].map(ic => {
        const b = btn(ic || 'geen', () => { looks.setIcon(n, ic); draw(); });
        b.classList.toggle('on', (n.icon || '') === ic); return b;
      }), btn('🔍', sub('icon'), 'Meer iconen, met zoekveld')]));
      if (part === 'text' || part === 'shape' || part === 'frame') parts.push(...looks[part](n, draw));
      if (all || part === 'prio') parts.push(prio(n));
      if (all || part === 'more') {
        const urls = linksOf(n).slice(0, 4), c = clip.get(), b = branch.get();
        if (urls.length) parts.push(div('list urls', urls.map(u => btn('🔗 Open ' + shortUrl(u), () => { close(); window.open(u, '_blank', 'noopener'); }, u))));
        parts.push(list([via('tChild', 'Subtak', 'Tab'), via('tSib', 'Tak ernaast', 'Enter'), via('tEdit', 'Bewerk', 'F2'), via('tFold', n.collapsed ? 'Uitklappen' : 'Inklappen', 'Spatie')]));
        parts.push(list([via('tTask', 'Taak…', A + 'T'), row('Notitie…', A + 'N', () => format.open('fNote')), row('Bijlage…', A + 'A', () => format.open('fFilePick')), row('Link…', A + 'L', () => format.open('fLink')),
          row('Afbeelding…', '', () => format.open('fImgPick')), row('Doorklikken…', '', () => format.open('fMap')), via('tLink', 'Verbind', '')]));
        parts.push(list([row('Tekst…', '', sub('text'), 'Vet, cursief, grootte, lettertype en tekstkleur'), row('Vorm…', '', sub('shape'), 'Vorm, vlak, rand en lijn'), row('Icoon…', '', sub('icon')), i.parent && row('Kader…', '', sub('frame'), 'Kader om deze tak met subtakken'),
          row('Kopieer stijl', A + 'C', looks.copy, 'Opmaak en kleur van deze tak kopiëren'), looks.kept() && row('Plak stijl', A + 'V', looks.paste, 'De gekopieerde opmaak op deze tak zetten')]));
        parts.push(list([i.parent && row('Knip', M + 'X', () => copyBranch(true)), row('Kopieer', M + 'C', () => copyBranch()),
          b && row('Plak "' + short(b.node.text, 14) + '"', M + 'V', pasteBranch, 'Plak de gekopieerde tak onder deze tak'),
          i.parent && row('Als nieuwe mindmap', '', splitOff, 'De subtakken verhuizen naar een nieuwe mindmap; deze tak klikt erheen door'),
          row('Kopieer koppeling', '', copySpot, 'Kopieer een koppeling naar deze tak, om in een andere mindmap te gebruiken'),
          c && c.id !== map.id && row('Koppel aan "' + short(c.spot ? c.text : store.title(c.id) || c.title, 14) + '"', '', joinClip)]));
        parts.push(list([row('Alle opmaak…', '', () => format.open()), row('Thema…', '', () => format.open('fStyle')), via('tDel', 'Verwijder', 'Delete')]));
      }
    } else if (it) {
      parts.push(div('chips', ICOL.map((c, k) => swatch(c.f, k === (it.color || 0), () => { const l = picks().map(item).filter(Boolean); change(() => { for (const o of l) o.color = k; }); }))));
      if (part !== 'color') parts.push(list([via('tEdit', 'Bewerk', 'F2'), via('tLink', 'Verbind', ''), via('tDel', 'Verwijder', 'Delete')]));
    } else return false;
    box.classList.toggle('small', part !== 'all' && part !== 'more');
    box.replaceChildren(...parts);
    if (!box.hidden) box.style.top = Math.max(8, Math.min(parseFloat(box.style.top), innerHeight - 8 - box.offsetHeight)) + 'px';   // inhoud kan zijn gegroeid
    return true;
  }
  // held: de vinger ligt nog op het scherm; het menu reageert pas kort na loslaten, anders telt het loslaten als tik op een knop
  function open(x, y, held, what = 'all') {
    part = what; px = x; py = y; if (!draw()) return close();
    box.hidden = false; box.style.pointerEvents = held ? 'none' : '';
    const w = box.offsetWidth, h = box.offsetHeight, d = held ? 16 : 2, m = 8;
    box.style.left = Math.max(m, x + d + w > innerWidth - m ? x - d - w : x + d) + 'px';
    box.style.top = Math.max(m, Math.min(innerHeight - m - h, y + d + h > innerHeight - m ? y - d - h : y + d)) + 'px';
  }
  function close() { const typing = box.contains(document.activeElement); box.hidden = true; if (typing) keysBack(); }
  const justShut = what => shutPart === what && Date.now() - shutAt < 600;   // tik op dezelfde knop: het menu is net gesloten en blijft dicht
  const release = () => setTimeout(() => { box.style.pointerEvents = ''; }, 300);
  document.addEventListener('pointerdown', e => { if (!box.hidden && !box.contains(e.target)) { close(); shutAt = Date.now(); shutPart = part; } }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !box.hidden) { e.stopImmediatePropagation(); close(); } }, true);
  addEventListener('resize', () => { if (!box.contains(document.activeElement)) close(); }); canvas.addEventListener('wheel', close, { passive: true });
  return { open, close, release, justShut };
})();

/* ---------- Balk direct bij de aangeklikte tak (of het element): belangrijkste functies, de rest achter Meer ---------- */
const mini = (() => {
  const I = {   // lijniconen, 24x24
    claude: '<path d="M12 3l1.9 5.6L19.5 10.500l-5.600 1.900L12 18l-1.900-5.600L4.500 10.500l5.600-1.900z"/><path d="M19 16v4M17 18h4"/>',
    color: '<path d="M12 3a9 9 0 1 0 0 18c1.700 0 2-1.200 1.500-2.300-.6-1.300.2-2.700 1.700-2.700H18a3 3 0 0 0 3-3c0-5.500-4-10-9-10z"/><circle cx="7.500" cy="12" r="1"/><circle cx="10" cy="7.700" r="1"/><circle cx="15" cy="8" r="1"/>',
    icon: '<circle cx="12" cy="12" r="9"/><path d="M8.500 14.500c1.800 2.300 5.200 2.300 7 0M9 9.500v.1M15 9.500v.1"/>',
    text: '<path d="M5 19L11.500 5h1L19 19M7.500 14h9"/>',
    shape: '<rect x="3" y="4" width="12" height="9" rx="2"/><ellipse cx="15.500" cy="15.500" rx="5.500" ry="4.500"/>',
    prio: '<path d="M6 21V4M6 4.500h11l-2.500 4 2.500 4H6"/>',
    note: '<path d="M5 4h14v11l-5 5H5z"/><path d="M14 20v-5h5M8.500 9h7M8.500 12.500h4"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.700 0l3-3A4 4 0 0 0 13 5.300l-1 1M14 10a4 4 0 0 0-5.700 0l-3 3a4 4 0 0 0 5.700 5.700l1-1"/>',
    task: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M8.500 12.500l2.500 2.500 4.500-5.500"/>',
    img: '<rect x="3.500" y="5" width="17" height="14" rx="2.500"/><circle cx="9" cy="10" r="1.500"/><path d="M4 17l5-4 3.500 2.500L16 12l4 3.500"/>',
    file: '<path d="M19 11l-7.500 7.500a4.500 4.500 0 0 1-6.400-6.400L12.500 4.700a3 3 0 0 1 4.300 4.300l-7.300 7.200a1.500 1.500 0 0 1-2.100-2.100L14 7.500"/>',
    join: '<circle cx="6" cy="18" r="2.500"/><circle cx="18" cy="6" r="2.500"/><path d="M8 16L15 9M15 13V9h-4"/>',
    more: '<path d="M6 12h.01M12 12h.01M18 12h.01" stroke-width="3"/>'
  };
  const box = document.createElement('div'); box.id = 'mini'; box.hidden = true; box.setAttribute('role', 'toolbar'); box.setAttribute('aria-label', 'Functies voor deze tak');
  let on = null, w = 0, h = 0;
  const menu = what => b => { if (ctx.justShut(what)) return; const r = b.getBoundingClientRect(), q = box.getBoundingClientRect(); ctx.open(what === 'more' ? r.right : r.left, q.bottom + 4, false, what); };
  const part = at => () => { if (!format.justShut(at)) format.open(at); };
  const DEFS = [   // [icoon, naam, actie, klasse]: 'n' = alleen voor takken, 'w' = niet op een telefoon (staat dan achter Meer)
    ['claude', 'Claude denkt mee', () => { if ($('ai').hidden) $('tAi').click(); }, 'n'], ['color', 'Kleur', menu('color'), ''], ['text', 'Tekst', menu('text'), 'n w'], ['shape', 'Vorm, rand en lijn', menu('shape'), 'n w'], ['icon', 'Icoon', menu('icon'), 'n'], ['prio', 'Prioriteit', menu('prio'), 'n'],
    ['img', 'Afbeelding', part('fImgPick'), 'n w'], ['file', `Bijlage (${KEY.alt}A)`, part('fFilePick'), 'n w'], ['link', `Link (${KEY.alt}L)`, part('fLink'), 'n'],
    ['note', `Notitie (${KEY.alt}N)`, part('fNote'), 'n'], ['task', `Taak (${KEY.alt}T)`, () => $('tTask').click(), 'n'], ['join', 'Verbind met een andere tak', () => $('tLink').click(), 'w'], ['more', 'Meer', menu('more'), '']
  ];
  for (const [ic, name, fn, cls] of DEFS) {
    const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.title = name; b.setAttribute('aria-label', name); b.dataset.do = ic;
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + I[ic] + '</svg>'; b.onclick = () => fn(b); box.append(b);
  }
  $('pane').append(box);
  const cur = () => sel || selItem;
  function draw() {
    const show = !!on && on === cur() && !editing && !linking && !more.size;
    if (on && on !== cur()) on = null;
    box.hidden = !show; if (!show) return;
    box.classList.toggle('item', !!selItem); w = box.offsetWidth; h = box.offsetHeight; place();
  }
  function place() {
    if (!on || editing || linking) return;
    const q = geo.get(on), W = canvas.clientWidth, H = canvas.clientHeight; if (!q) { box.hidden = true; return; }
    const x = view.x + q.x * view.s, y = view.y + q.y * view.s, qw = q.w * view.s, qh = q.h * view.s, m = inset();
    box.hidden = (g?.type === 'node' && g.moved) || x + qw < 0 || x > W || y + qh < m.t || y > H - m.b;   // tijdens slepen of buiten beeld
    if (box.hidden) return;
    if (!w) { w = box.offsetWidth; h = box.offsetHeight; }
    let top = y - h - 12; if (top < m.t) top = Math.min(y + qh + 12, H - m.b - h - 4);
    const left = q.dir > 0 ? x + qw + 16 - w : q.dir < 0 ? x - 16 : x + qw / 2 - w / 2;   // van de subtakken af, zodat die zichtbaar blijven
    box.style.transform = `translate(${Math.round(clamp(left, 8, Math.max(8, W - w - 8)))}px,${Math.round(Math.max(m.t, top))}px)`;
  }
  const hide = () => { on = null; box.hidden = true; };
  const tap = id => { if (on === id) return hide(); on = id; draw(); };   // nog eens tikken op dezelfde tak haalt de balk weg
  return { draw, place, hide, tap };
})();

/* ---------- Zoeken binnen de geopende mindmap (Ctrl+F of het vergrootglas) ---------- */
const finder = (() => {
  const box = document.createElement('form'); box.id = 'find'; box.hidden = true; box.setAttribute('role', 'search');
  box.innerHTML = '<input type="search" id="findQ" placeholder="Zoek in deze mindmap" aria-label="Zoek in deze mindmap" autocomplete="off"><span id="findN" role="status"></span><button type="button" title="Vorige (Shift+Enter)" aria-label="Vorige">↑</button><button title="Volgende (Enter)" aria-label="Volgende">↓</button><button type="button" title="Sluiten (Esc)" aria-label="Sluiten">✕</button>';
  $('pane').append(box);
  const [q, n, prev, , shut] = box.children;
  let hits = [], at = 0;
  const say = () => { n.textContent = !q.value.trim() ? '' : hits.length ? `${at + 1} van ${hits.length}` : 'Niets'; };
  const look = () => { const t = fold(q.value).split(/\s+/).filter(Boolean); return t.length ? searchMap(map, t).map(x => x.id) : []; };
  const go = d => { const was = hits[at]; hits = look(); const k = hits.indexOf(was); at = hits.length ? ((k < 0 ? 0 : k + d) + hits.length) % hits.length : 0; if (hits.length) showNode(hits[at]); say(); };
  q.oninput = () => { hits = look(); at = 0; if (hits.length) showNode(hits[0]); say(); };
  q.onkeydown = e => {
    if (e.key === 'Escape') { e.preventDefault(); close(); } else if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); go(-1); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); q.select(); }
  };
  box.onsubmit = e => { e.preventDefault(); go(1); };
  prev.onclick = () => go(-1); shut.onclick = close;
  function open() { commitEdit(); ctx.close(); mini.hide(); box.hidden = false; q.focus(); q.select(); }
  function close() { if (box.hidden) return; box.hidden = true; keysBack(); }
  $('bFind').onclick = () => box.hidden ? open() : close();
  return { open, close };
})();

/* ---------- Sleutels voor koppelingen (per apparaat, in localStorage) ---------- */
const keys = (() => {
  const get = k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
  const put = (k, v) => { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch {} };
  const DEFS = [
    ['mm:pexels', 'Pexels-sleutel', 'Stockfoto\'s: zonder sleutel zoekt de app in Openverse (rechtenvrij). Met een gratis sleutel van pexels.com/api zoekt hij in Pexels.', 'Pexels is gekoppeld op dit apparaat.'],
    ['mm:claude', 'Claude API-sleutel', 'Claude: sleutel via console.anthropic.com. Gebruik kost apart geld en bij elke vraag gaat de inhoud van de mindmap naar Anthropic.', 'Claude is gekoppeld op dit apparaat.']
  ];
  for (const [k, label, off, on] of DEFS) {
    const box = document.createElement('div'); box.className = 'key';
    box.innerHTML = '<p></p><form><input type="password" autocomplete="off" required><button>Bewaar</button></form><button type="button">Sleutel verwijderen</button>';
    const [p, form, del] = box.children, input = form.firstChild;
    input.placeholder = label; input.setAttribute('aria-label', label);
    del.textContent = label.split(/[ -]/)[0] + ' ontkoppelen';
    const draw = () => { const has = !!get(k); p.textContent = has ? on : off; form.hidden = has; del.hidden = !has; };
    form.onsubmit = e => { e.preventDefault(); put(k, input.value.trim()); input.value = ''; draw(); };
    del.onclick = () => { put(k, ''); draw(); };
    draw(); $('keys').append(box);
  }
  return { get };
})();

/* ---------- Afbeelding in een tak: eigen bestand of stockfoto van Pexels (onderdeel van het opmaak-venster) ---------- */
const media = (() => {
  const msg = t => { $('fImgMsg').textContent = t || ''; };
  const set = img => { const n = format.node(); if (!n) return; change(() => { if (img) n.img = img; else delete n.img; }); format.draw(); };
  function reset() { msg(''); linkMsg.textContent = ''; $('fStock').hidden = true; $('fStockOut').textContent = ''; }
  $('fImgPick').onclick = () => $('fImgFile').click();
  $('fImgFile').onchange = async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try { set(await shrink(f)); msg(''); } catch { msg('Dit bestand is geen afbeelding die ik kan lezen.'); }
  };
  $('fImgDel').onclick = () => { set(null); msg(''); };
  $('fImgStock').onclick = () => { $('fStock').hidden = false; $('fStockQ').value ||= (format.node()?.text || '').slice(0, 40); $('fStockQ').focus(); };
  // Twee bronnen: Pexels als er een sleutel is, anders Openverse (geen account nodig; alleen rechtenvrij: CC0 en publiek domein)
  async function find(q) {
    const key = keys.get('mm:pexels'), get = async (url, headers) => { const r = await fetch(url, { headers }); if (!r.ok) throw Object.assign(new Error(), { status: r.status }); return r.json(); };
    if (key) return ((await get('https://api.pexels.com/v1/search?per_page=12&locale=nl-NL&query=' + encodeURIComponent(q), { Authorization: key })).photos || [])
      .map(p => ({ thumb: p.src.tiny, full: [p.src.medium], by: 'Foto: ' + p.photographer + ' (Pexels)', alt: p.alt }));
    return ((await get('https://api.openverse.org/v1/images/?page_size=12&license=cc0,pdm&q=' + encodeURIComponent(q))).results || [])
      .map(p => ({ thumb: p.thumbnail || p.url, full: [p.thumbnail, p.url].filter(Boolean), by: 'Foto: ' + (p.creator || 'onbekend') + ' (via Openverse, rechtenvrij)', alt: p.title }));
  }
  async function search() {
    const q = $('fStockQ').value.trim(); if (!q) return;
    const src = keys.get('mm:pexels') ? 'Pexels' : 'Openverse';
    msg('Zoeken in ' + src + '…'); $('fStockOut').textContent = '';
    try {
      const photos = await find(q);
      msg(photos.length ? 'Tik op een foto om hem te gebruiken.' : 'Niets gevonden. Probeer een ander zoekwoord, eventueel in het Engels.');
      $('fStockOut').replaceChildren(...photos.map(ph => {
        const b = document.createElement('button'), im = document.createElement('img');
        b.type = 'button'; b.title = ph.by; im.src = ph.thumb; im.alt = ph.alt || q; im.loading = 'lazy'; b.append(im);
        b.onclick = async () => {
          msg('Foto ophalen…');
          for (const url of ph.full) try { const img = await shrink(await (await fetch(url)).blob()); img.by = ph.by; set(img); return reset(); } catch {}
          msg('Deze foto kon niet worden opgehaald. Kies een andere.');
        };
        return b;
      }));
    } catch (e) { msg(e.status === 401 || e.status === 403 ? src + ' weigert de aanvraag' + (src === 'Pexels' ? '. Controleer de sleutel onder ☰.' : '.') : e.status === 429 ? 'De limiet van ' + src + ' is bereikt. Probeer het later opnieuw.' : src + ' is niet bereikbaar.'); }
  }
  // Voorbeeld van een website: schermafbeelding via de externe dienst Microlink; alleen het webadres gaat daarheen
  const linkMsg = Object.assign(document.createElement('p'), { id: 'fLinkMsg' }); $('fLinkShot').after(linkMsg);
  $('fLinkShot').onclick = async () => {
    const lmsg = t => { linkMsg.textContent = t || ''; };
    let link = $('fLink').value.trim();
    if (!link) return lmsg('Vul eerst een link in.');
    if (!/^https?:\/\//i.test(link)) link = 'https://' + link;
    const api = 'https://api.microlink.io/?screenshot=true&meta=false&url=' + encodeURIComponent(link);
    lmsg('Voorbeeld maken… dit kan tot een halve minuut duren.');
    try {
      const r = await fetch(api);
      if (!r.ok) throw Object.assign(new Error(), { status: r.status });
      const shot = (await r.json()).data?.screenshot?.url;
      for (const url of [shot, api + '&embed=screenshot.url'].filter(Boolean))
        try { const img = await shrink(await (await fetch(url)).blob()); img.by = 'Voorbeeld van ' + new URL(link).hostname; set(img); return lmsg(''); } catch {}
      lmsg('Het voorbeeld is gemaakt, maar kon niet worden opgehaald.');
    } catch (e) { lmsg(e.status === 429 ? 'De daglimiet van de voorbeelddienst is bereikt. Probeer het morgen opnieuw.' : e.status ? 'De voorbeelddienst kan deze pagina niet openen. Controleer de link.' : 'De voorbeelddienst is niet bereikbaar.'); }
  };
  $('fStockGo').onclick = search;
  $('fStockQ').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); search(); } };
  return { reset };
})();

/* ---------- Versiegeschiedenis: eerdere standen per mindmap, alleen op dit apparaat (IndexedDB: 'v:<id>' = lijst, 'v:<id>:<tijdstip>' = de mindmap zelf) ---------- */
const versions = (() => {
  const EVERY = 10 * 60e3, last = {};   // tijdens het werken hooguit één versie per 10 minuten
  let queue = Promise.resolve(), box = null, picked = null, run = 0;
  const day = t => new Date(t).toDateString();
  // De nieuwste 20 blijven allemaal; van oudere standen alleen de laatste van elke dag, samen maximaal 60
  function thin(l) {
    const seen = new Set(), keep = l.filter((v, k) => { const d = day(v.updated), first = !seen.has(d); seen.add(d); return k < 20 || first; }).slice(0, 60);
    return [keep, l.filter(v => !keep.includes(v))];
  }
  function add(m, why = '') {   // m wordt meteen gekopieerd; opslaan gebeurt na elkaar op de achtergrond
    if (!m?.root || pristine(m)) return queue;
    const data = copyOf(m), id = m.id; last[id] = Date.now();
    return queue = queue.then(async () => {
      const l = await idb.get('v:' + id) || [];
      if (l.some(v => v.updated === data.updated)) return;   // deze stand is al bewaard
      const at = Math.max(Date.now(), ...l.map(v => v.at + 1)); await idb.set('v:' + id + ':' + at, data);
      l.push({ at, updated: data.updated, why, n: countAll(data.root) }); l.sort((a, b) => b.updated - a.updated);
      const [keep, drop] = thin(l); await idb.set('v:' + id, keep);
      for (const v of drop) await idb.del('v:' + id + ':' + v.at);
    }).catch(e => console.warn('versie', e));
  }
  const auto = () => { if (map && Date.now() - (last[map.id] || 0) > EVERY) add(map); };   // vlak vóór een wijziging: de stand tot nu toe
  const wipe = id => queue = queue.then(async () => { for (const v of await idb.get('v:' + id) || []) await idb.del('v:' + id + ':' + v.at); await idb.del('v:' + id); }).catch(() => {});
  const mk = (tag, cls, text) => { const d = document.createElement(tag); if (cls) d.className = cls; if (text) d.textContent = text; if (tag === 'button') d.type = 'button'; return d; };
  const texts = m => { const o = new Map(); eachNode(m.root, n => o.set(n.id, n.text)); return o; };
  const some = l => l.slice(0, 5).map(t => '"' + short(t) + '"').join(', ') + (l.length > 5 ? ` en nog ${l.length - 5}` : '');
  function diff(old) {   // wat verandert er als je deze stand terugzet?
    const a = texts(old), b = texts(map), back = [], away = [], other = [];
    for (const [id, t] of a) if (!b.has(id)) back.push(t); else if (b.get(id) !== t) other.push(t);
    for (const [id, t] of b) if (!a.has(id)) away.push(t);
    return [back.length && 'Komt terug: ' + some(back), away.length && 'Verdwijnt: ' + some(away), other.length && 'Andere tekst: ' + some(other)].filter(Boolean);
  }
  function restore(old) {
    add(map, 'vóór terugzetten'); close();
    change(() => { Object.assign(map, copyOf({ root: old.root, links: old.links || [], items: old.items || [], theme: old.theme || {} })); index(); selItem = selLink = linking = null; sel = map.root.id; });
    fit(); todoist.refresh(); say('Eerdere versie teruggezet. Met ↶ maak je dat ongedaan.');
  }
  async function pick(v, id, btn) {
    const now = ++run, old = await idb.get('v:' + id + ':' + v.at).catch(() => null); if (now !== run || map?.id !== id) return;
    box.querySelectorAll('.vlist button').forEach(b => b.classList.toggle('on', b === btn));
    picked = old; const view = box.querySelector('.vview'); view.hidden = false; box.querySelector('.primary').hidden = !old;
    if (!old) return view.replaceChildren(mk('p', '', 'Deze versie kon niet worden gelezen.'));
    const pic = mk('div', 'thumb'), what = diff(old); pic.innerHTML = miniSvg(old);
    view.replaceChildren(pic, ...(what.length ? what : ['Dezelfde takken en teksten; alleen opmaak, volgorde of notities kunnen anders zijn.']).map(t => mk('p', '', t)));
  }
  async function open() {
    commitEdit(); flush(); closeDrawer(); if (!map) return;
    const id = map.id; await queue; const l = await idb.get('v:' + id).catch(() => null) || []; if (map?.id !== id) return;
    if (!box) { box = mk('div', 'dlg'); box.id = 'vers'; box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', 'Eerdere versies'); document.body.append(box); }
    picked = null; run++;
    const list = mk('div', 'vlist'), view = mk('div', 'vview'), row = mk('div', 'row'), shut = mk('button', '', 'Sluiten'), go = mk('button', 'primary', 'Zet terug'); view.hidden = go.hidden = true;
    let d = '';
    for (const v of l.filter(v => v.updated !== map.updated)) {
      const t = new Date(v.updated), name = t.toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long' });
      if (name !== d) list.append(mk('b', '', d = name));
      const b = mk('button', '', t.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })); b.append(mk('small', '', `${v.n} takken${v.why ? ' · ' + v.why : ''}`)); b.onclick = () => pick(v, id, b); list.append(b);
    }
    if (!list.children.length) list.append(mk('p', '', 'Er zijn nog geen eerdere versies. De app bewaart er vanzelf een als je de mindmap opent en terwijl je eraan werkt.'));
    shut.onclick = close; go.onclick = () => picked && restore(picked); row.append(shut, go);
    box.replaceChildren(mk('h2', '', 'Eerdere versies'), mk('p', '', 'Bewaard op dit apparaat. Tik op een versie om te zien wat er verandert.'), list, view, row);
    box.hidden = false; $('shade').hidden = false; shut.focus();
  }
  function close() { if (!isOpen()) return; box.hidden = true; $('shade').hidden = true; picked = null; run++; keysBack(); }
  const isOpen = () => !!box && !box.hidden;
  const b = mk('button', '', 'Eerdere versies'); b.id = 'dVers'; b.onclick = open; $('xPng').parentElement.append(b);
  return { add, auto, wipe, open, close, isOpen };
})();

/* ---------- Claude denkt mee. Rechtstreeks vanuit de browser naar de Claude API met de eigen sleutel van de gebruiker. ---------- */
const claude = (() => {
  const turns = [];   // {q, a} van dit gesprek; elke aanvraag is één losstaand bericht met de actuele mindmap erin
  let busy = false;
  const SCHEMA = {
    type: 'object', additionalProperties: false, required: ['reply', 'actions'],
    properties: {
      reply: { type: 'string' },
      actions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['op', 'id', 'parent', 'text'],
        properties: { op: { type: 'string', enum: ['add', 'rename', 'move', 'delete', 'note', 'color', 'style', 'frame', 'icon', 'theme'] }, id: { type: 'string' }, parent: { type: 'string' }, text: { type: 'string' } } } }
    }
  };
  const SYSTEM = `Je denkt mee met iemand die een mindmap opbouwt in een eigen mindmap-app, en je kunt de mindmap ook aanpassen. Je krijgt de mindmap als ingesprongen lijst; elke tak begint met een id tussen blokhaken, zoals [n12]. [n0] is het midden.

De gebruiker leest je antwoord in een smal zijpaneel naast de mindmap. Houd "reply" daarom kort: een paar zinnen in gewoon Nederlands, zonder Markdown-opmaak. Leg daarin uit wat je voorstelt en waarom.

Wijzigingen zet je in "actions". De gebruiker ziet ze als lijst met vinkjes en voert ze met één klik uit, in de volgorde waarin jij ze geeft. Elke actie heeft vier velden; vul velden die niet van toepassing zijn met een lege tekst:
- add: nieuwe tak. "id" is een nieuw id dat je zelf kiest (s1, s2, ...), "parent" het id van de tak waar hij onder komt (een bestaande tak, of een eerder door jou toegevoegde), "text" de tekst.
- rename: "id" van een bestaande tak, "text" de nieuwe tekst.
- move: "id" van een bestaande tak, "parent" het id van de nieuwe bovenliggende tak. Subtakken verhuizen mee.
- delete: "id" van een bestaande tak. Subtakken verdwijnen mee, dus verplaats eerst wat bewaard moet blijven.
- note: "id" van een tak, "text" de notitie (een lege tekst haalt de notitie weg).
- color: "id" van een tak (niet het midden), "text" een nummer van 1 tot en met 8 uit het kleurenschema dat bovenaan staat. De subtakken zonder eigen kleur nemen die kleur over.
- style: "id" van een tak, "text" een of meer kenmerken als naam=waarde, gescheiden door puntkomma's, bijvoorbeeld "vlak=#fff3bf; vorm=pil; vet=ja". Geldt alleen voor die ene tak. Kenmerken: vlak, rand, lijn en tekst (een kleur als #rrggbb; rand mag ook geen zijn), vorm (rond, recht, pil, ovaal, lijn), vet en cursief (ja, nee), grootte (klein, groot). De waarde standaard haalt een kenmerk weg.
- frame: "id" van een tak (niet het midden), "text" een kleur als #rrggbb voor een kader om die tak met al zijn subtakken; een lege tekst haalt het kader weg.
- icon: "id" van een tak, "text" één emoji; een lege tekst haalt het icoon weg.
- theme: voor de hele mindmap, "id" leeg, "text" zoals "stijl=gevuld; lijnen=boog; kleuren=oceaan". Stijl: omlijnd, gevuld, minimaal. Lijnen: boog, recht, haaks. Kleuren: kleurrijk, oceaan, aarde, grijs.

Opmaak pas je alleen aan als de gebruiker om kleur, opmaak, iconen of uiterlijk vraagt. Geef kleur dan betekenis: takken die bij elkaar horen krijgen dezelfde kleur, en alleen wat aandacht verdient krijgt een afwijkend vlak, een kader of een icoon. Kies voor de hoofdtakken "color" en doe het met zo min mogelijk acties. Zorg dat tekst leesbaar blijft op het vlak. Zeg in "reply" wat de kleuren betekenen.

Schrijf takteksten in de stijl van de bestaande takken: kort, meestal een paar woorden. Stel niets voor wat er al staat, en verwijder alleen als de gebruiker daarom vraagt of als het duidelijk dubbel is. Het midden kun je hernoemen maar niet verplaatsen of verwijderen. Vraagt de gebruiker alleen om uitleg of advies, laat "actions" dan leeg.`;

  function outline() {
    const ids = new Map(); let text = '', k = 0, picked = '';
    (function walk(n, depth) {
      const id = 'n' + k++; ids.set(id, n.id);
      text += '  '.repeat(depth) + `- [${id}] ${n.text.replace(/\s*\n\s*/g, ' ')}` + (n.prio ? ` (prioriteit ${n.prio})` : '') + (n.note ? ` (notitie: ${n.note.replace(/\s*\n\s*/g, ' ')})` : '') + dress(n, depth) + '\n';
      if (n.id === sel) picked = `[${id}] ${n.text}`;
      n.children.forEach(c => walk(c, depth + 1));
    })(map.root, 0);
    const t = theme(), name = Object.keys(PALETTES).find(k => PALETTES[k] === t.pal);
    text = `Thema: stijl=${t.style}; lijnen=${t.edge}; kleuren=${name}. Kleurenschema: ${t.pal.c.map((c, k) => k + 1 + ' ' + c).join(', ')}.\n` + text;
    return { ids, text, picked };
  }
  // Opmaak heen en terug als leesbare tekst: 'vlak=#fff3bf; vorm=pil; vet=ja'
  const WORD = { vlak: 'fill', rand: 'edge', lijn: 'line', tekst: 'ink', vorm: 'shape', vet: 'b', cursief: 'i', grootte: 'size' };
  const pairs = s => (s || '').split(';').map(p => p.split('=').map(x => x.trim().toLowerCase())).filter(p => p.length === 2 && p[1]);
  function dress(n, depth) {
    const l = n.look || {}, out = Object.entries(WORD).filter(([, k]) => l[k] !== undefined).map(([w, k]) => w + '=' + (l[k] === true ? 'ja' : l[k] === false ? 'nee' : l[k]));
    if (depth && n.color !== undefined) out.unshift('kleur ' + (n.color % COLORS.length + 1));
    if (n.icon) out.push('icoon ' + n.icon); if (n.frame) out.push('kader ' + n.frame);
    return out.length ? ` (opmaak: ${out.join('; ')})` : '';
  }
  function styleOf(s) {   // alleen geldige kenmerken; undefined = kenmerk weghalen
    const out = {};
    for (const [w, v] of pairs(s)) {
      const k = WORD[w]; if (!k) continue;
      if (v === 'standaard') out[k] = undefined;
      else if (['fill', 'edge', 'line', 'ink'].includes(k)) { if (hex(v) || k === 'edge' && v === 'geen') out[k] = v; }
      else if (k === 'shape') { if (['rond', 'recht', 'pil', 'ovaal', 'lijn'].includes(v)) out[k] = v; }
      else if (k === 'size') { if (['klein', 'groot'].includes(v)) out[k] = v; }
      else if (v === 'ja' || v === 'nee') out[k] = v === 'ja' || (k === 'i' ? undefined : false);
    }
    return Object.keys(out).length ? out : null;
  }
  function themeOf(s) {
    const o = Object.fromEntries(pairs(s)), out = {};
    if (['omlijnd', 'gevuld', 'minimaal'].includes(o.stijl)) out.style = o.stijl;
    if (['boog', 'recht', 'haaks'].includes(o.lijnen)) out.edge = o.lijnen;
    if (Object.hasOwn(PALETTES, o.kleuren || '')) out.palette = o.kleuren;
    return Object.keys(out).length ? out : null;
  }
  async function call(content) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json', 'x-api-key': keys.get('mm:claude'), 'anthropic-version': '2026-10-21',
        'anthropic-beta': 'server-side-fallback-2026-07-01', 'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model: 'claude-opus-5-5', max_tokens: 16000, system: SYSTEM, fallbacks: 'default',
        output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
        messages: [{ role: 'user', content }]
      })
    });
    const d = await r.json().catch(() => null);
    if (!r.ok) throw Object.assign(new Error(d?.error?.message || ''), { status: r.status });
    if (d.stop_reason === 'refusal') throw new Error('Claude heeft deze vraag niet beantwoord.');
    if (d.stop_reason === 'max_tokens') throw new Error('Het antwoord werd te lang. Stel een gerichtere vraag.');
    return JSON.parse(d.content.find(b => b.type === 'text').text);
  }
  const explain = e => e.status === 401 ? 'De Claude-sleutel klopt niet. Controleer hem onder ☰.'
    : e.status === 429 || e.status === 529 ? 'Claude is nu te druk. Probeer het zo opnieuw.'
    : e.status ? 'Claude gaf een fout (' + e.status + ')' + (e.message ? ': ' + e.message : '.')
    : e.message && !(e instanceof TypeError) && !(e instanceof SyntaxError) ? e.message : 'Claude is niet bereikbaar. Controleer je internetverbinding.';

  const el = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text) x.textContent = text; return x; };
  // Voert de aangevinkte acties uit als één stap (één keer Ctrl+Z maakt alles ongedaan). Ongeldige acties worden overgeslagen.
  function apply(list, ids) {
    versions.add(map, 'vóór Claude');
    const made = new Map(); let n = 0;
    const find = id => made.get(id) || info.get(ids.get(id))?.node;
    const adopt = (p, c) => {
      if (p === map.root) { const left = p.children.filter(x => x.side === 'left').length; c.side = left < p.children.length - left ? 'left' : 'right'; if (c.color == null) c.color = nextColor(); }
      p.children.push(c); p.collapsed = false;
    };
    change(() => {
      for (const a of list) {
        index();
        if (a.op === 'theme') { const x = themeOf(a.text); if (x) { map.theme = { ...map.theme, ...x }; n++; } continue; }
        const p = find(a.parent), t = a.op === 'add' ? null : find(a.id), up = t && info.get(t.id)?.parent;
        if (a.op === 'add') { if (!p || !a.text) continue; const c = { id: uid(), text: a.text, children: [] }; adopt(p, c); made.set(a.id, c); }
        else if (!t) continue;
        else if (a.op === 'rename') { if (!a.text) continue; t.text = a.text; }
        else if (a.op === 'note') { if (a.text) t.note = a.text; else delete t.note; }
        else if (a.op === 'color') { const k = +a.text; if (!up || !Number.isInteger(k) || k < 1 || k > 8) continue; t.color = k - 1; }
        else if (a.op === 'style') { const x = styleOf(a.text); if (!x) continue; const l = Object.fromEntries(Object.entries({ ...t.look, ...x }).filter(e => e[1] !== undefined)); if (Object.keys(l).length) t.look = l; else delete t.look; }
        else if (a.op === 'frame') { if (!up || a.text && !hex(a.text)) continue; if (a.text) t.frame = a.text; else delete t.frame; }
        else if (a.op === 'icon') { if (a.text && !(/\p{Extended_Pictographic}/u.test(a.text) && a.text.length < 16)) continue; if (a.text) t.icon = a.text; else delete t.icon; }
        else if (a.op === 'delete') { if (!up) continue; up.children.splice(up.children.indexOf(t), 1); }
        else if (a.op === 'move') { if (!up || !p || p === t || isInside(p.id, t.id)) continue; up.children.splice(up.children.indexOf(t), 1); adopt(p, t); }
        else continue;
        n++;
      }
      index(); if (!info.has(sel)) sel = null;
    });
    return n;
  }
  async function ask(q) {
    q = q.trim();
    if (!q || busy || !map) return;
    if (!keys.get('mm:claude')) { $('aiLog').append(el('p', 'err', 'Vul eerst je Claude API-sleutel in onder ☰ (instellingen).')); return; }
    busy = true; $('aiQ').value = '';
    const o = outline(), log = $('aiLog'), wait = el('p', 'wait', 'Claude denkt na…');
    log.append(el('p', 'q', q), wait); log.scrollTop = log.scrollHeight;
    const earlier = turns.slice(-4).map(t => `Vraag: ${t.q}\nAntwoord: ${t.a}`).join('\n\n');
    try {
      const out = await call(`Mindmap:\n${o.text}\n` + (o.picked ? `Geselecteerde tak: ${o.picked}\n\n` : '\n') + (earlier ? `Eerder in dit gesprek:\n${earlier}\n\n` : '') + `Vraag: ${q}`);
      const acts = (out.actions || []).map((a, k) => ({ ...a, k: String(k) }));
      turns.push({ q, a: out.reply + (acts.length ? ` (${acts.length} wijzigingen voorgesteld)` : '') });
      wait.replaceWith(el('p', 'a', out.reply));
      if (acts.length) {
        const box = el('div', 'sug'), fresh = new Map(acts.filter(a => a.op === 'add').map(a => [a.id, a.text]));
        const name = id => fresh.get(id) || info.get(o.ids.get(id))?.node.text || '?';
        const kids = id => { const n = info.get(o.ids.get(id))?.node; return n ? countAll(n) : 0; };
        const say = a => a.op === 'add' ? ['Nieuw: ' + a.text, 'onder: ' + name(a.parent)]
          : a.op === 'rename' ? ['Hernoem: ' + name(a.id), 'wordt: ' + a.text]
          : a.op === 'move' ? ['Verplaats: ' + name(a.id), 'naar: ' + name(a.parent)]
          : a.op === 'delete' ? ['Verwijder: ' + name(a.id), kids(a.id) ? 'inclusief ' + kids(a.id) + ' subtakken' : 'geen subtakken']
          : a.op === 'color' ? ['Kleur: ' + name(a.id), 'kleur ' + a.text + ', ook voor de subtakken']
          : a.op === 'style' ? ['Opmaak: ' + name(a.id), a.text]
          : a.op === 'frame' ? ['Kader: ' + name(a.id), a.text ? 'om de tak met subtakken' : '(kader weghalen)']
          : a.op === 'icon' ? ['Icoon: ' + name(a.id), a.text || '(icoon weghalen)']
          : a.op === 'theme' ? ['Thema van de hele mindmap', a.text]
          : ['Notitie bij: ' + name(a.id), a.text || '(notitie weghalen)'];
        for (const a of acts) {
          const l = el('label', a.op === 'delete' ? 'del' : ''), c = el('input'), [main, sub] = say(a);
          c.type = 'checkbox'; c.checked = true; c.value = a.k; l.append(c, el('span', '', main), el('small', '', sub)); box.append(l);
          const tint = a.op === 'color' ? COLORS[a.text - 1] : a.op === 'frame' ? hex(a.text) : a.op === 'style' ? hex(styleOf(a.text)?.fill) : '';
          if (tint) { const dot = el('i', 'dot'); dot.style.background = tint; l.children[1].prepend(dot); }
        }
        const b = el('button', 'primary', 'Voer geselecteerde uit'); b.type = 'button';
        b.onclick = () => {
          const on = new Set([...box.querySelectorAll('input:checked')].map(c => c.value)), n = apply(acts.filter(a => on.has(a.k)), o.ids);
          box.replaceWith(el('p', 'wait', n + (n === 1 ? ' wijziging uitgevoerd.' : ' wijzigingen uitgevoerd.') + ' Met ↶ maak je het ongedaan.'));
        };
        box.append(b); log.append(box);
      }
    } catch (e) { console.warn('claude', e); wait.replaceWith(el('p', 'err', explain(e))); }
    busy = false; log.scrollTop = log.scrollHeight;
  }
  $('tAi').onclick = () => { commitEdit(); $('ai').hidden = !$('ai').hidden; if (!$('ai').hidden) $('aiQ').focus(); else keysBack(); };
  $('aiClose').onclick = () => { $('ai').hidden = true; keysBack(); };
  $('aiForm').onsubmit = e => { e.preventDefault(); ask($('aiQ').value); };
  $('aiQ').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask($('aiQ').value); } };
  $('aiKids').onclick = () => ask('Voeg subtakken toe bij de geselecteerde tak. Als er geen tak geselecteerd is, voeg dan hoofdtakken toe.');
  $('aiGaps').onclick = () => ask('Wat ontbreekt er nog in deze mindmap? Voeg de belangrijkste aanvullingen toe.');
  const paint = el('button', '', 'Kleur en opmaak'); paint.type = 'button'; paint.id = 'aiPaint'; $('aiTidy').after(paint);
  paint.onclick = () => ask('Maak deze mindmap overzichtelijker met kleur en opmaak. Verander de tekst en de structuur niet.');
  $('aiTidy').onclick = () => ask('Verbeter de structuur van deze mindmap: verplaats, hernoem of voeg samen waar dat de opbouw duidelijker maakt, en licht kort toe waarom.');
  return {};
})();

/* ---------- Bijlagen: bestanden in Supabase Storage (bucket 'bijlagen'), per gebruiker afgeschermd. In de mindmap staat alleen een verwijzing. ---------- */
const MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', txt: 'text/plain', csv: 'text/csv',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
const files = (() => {
  const BUCKET = 'bijlagen', MAX = 50 * 1024 * 1024;
  const box = () => cloud.sb.storage.from(BUCKET);
  const ready = () => !!(cloud.sb && cloud.user());
  const size = b => b >= 1048576 ? (b / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(b / 1024)) + ' kB';
  const msg = t => { $('fFileMsg').textContent = t || ''; };
  async function upload(file, name, mapId) {
    if (!ready()) throw new Error('Log eerst in via het wolkje: bijlagen staan in je online opslag.');
    if (file.size > MAX) throw new Error(name + ' is groter dan 50 MB en past niet.');
    const id = uid(), path = `${cloud.user().id}/${mapId}/${id}`;   // geen bestandsnaam in het pad: die kan tekens bevatten die de opslag weigert
    const type = file.type || MIME[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
    const { error } = await box().upload(path, file, { contentType: type });
    if (error) throw new Error(/bucket|not found/i.test(error.message || '') ? 'De opslag voor bijlagen is nog niet ingesteld in Supabase.' : 'Uploaden van ' + name + ' is mislukt.');
    return { id, path, name, size: file.size, type };
  }
  async function open(f) {
    if (!ready()) return false;
    const w = window.open('', '_blank');   // meteen openen, anders blokkeert de browser het venster na het wachten
    const inline = /^(image\/|text\/plain|application\/pdf)/.test(f.type);
    const { data, error } = await box().createSignedUrl(f.path, 600, inline ? undefined : { download: f.name });
    if (error || !data?.signedUrl) { w?.close(); return false; }
    if (w) w.location = data.signedUrl; else location.href = data.signedUrl;
    return true;
  }
  async function shared(path) {   // hangt hetzelfde bestand ook aan een gekopieerde tak, hier of in een andere mindmap?
    let n = 0; const count = m => { const c = x => { n += (x.files || []).filter(f => f.path === path).length; x.children.forEach(c); }; c(m.root); };
    count(map);
    for (const it of await store.list()) if (it.id !== map.id && n < 2) { const m = await store.load(it.id); if (m) count(m); }
    return n > 1;
  }
  function draw() {
    const n = format.node(); if (!n) return;
    $('fFiles').replaceChildren(...(n.files || []).map(f => {
      const row = document.createElement('div'), o = document.createElement('button'), d = document.createElement('button');
      row.className = 'pair'; o.type = d.type = 'button'; o.textContent = `📎 ${f.name} (${size(f.size)})`; o.className = 'grow'; d.textContent = '✕'; d.title = 'Bijlage verwijderen';
      o.onclick = async () => { msg('Openen…'); msg(await open(f) ? '' : 'Openen lukt niet. Ben je ingelogd en online?'); };
      d.onclick = async () => {
        if (d.textContent === '✕') { d.textContent = 'Zeker?'; return; }
        if (ready() && !await shared(f.path)) await box().remove([f.path]);
        change(() => { n.files = n.files.filter(x => x.id !== f.id); if (!n.files.length) delete n.files; }); draw();
      };
      row.append(o, d); return row;
    }));
  }
  $('fFilePick').onclick = () => $('fFileIn').click();
  $('fFileIn').onchange = async e => {
    const list = [...e.target.files], n = format.node(); e.target.value = '';
    if (!n || !list.length) return;
    for (const f of list) {
      msg('Uploaden: ' + f.name + '…');
      try { const meta = await upload(f, f.name, map.id); change(() => { (n.files ||= []).push(meta); }); draw(); msg(''); }
      catch (err) { msg(err.message); break; }
    }
  };
  return { upload, open, draw, ready, reset: () => msg('') };
})();

/* ---------- Todoist. De koppeling (node.task) zit in de mindmap en synct mee; het token staat alleen op dit apparaat. ---------- */
const fmtDue = d => new Date(d.length === 10 ? d + 'T00:00' : d).toLocaleDateString('nl-NL', { day: 'numeric', month: 'short' });
const todoist = (() => {
  const API = 'https://api.todoist.com/api/v1/', KEY = 'mm:todoist', PKEY = 'mm:todoist-project', WKEY = 'mm:task-where';
  const ls = (k, v) => { try { if (v === undefined) return localStorage.getItem(k) || ''; v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch {} return ''; };
  let projects = null, nodeId = null, busy = false, checking = false;
  const tok = () => ls(KEY);
  async function call(path, body, token = tok()) {
    const r = await fetch(API + path, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': 'application/json' }) }
    });
    if (r.status === 404) return null;
    if (!r.ok) throw Object.assign(new Error('Todoist ' + r.status), { status: r.status });
    return r.json();
  }
  const explain = e => e.status === 401 || e.status === 403 ? 'Todoist weigert het token. Controleer of je het volledig hebt geplakt.'
    : e.status === 400 ? 'Todoist begreep de invoer niet. Controleer de deadline.'
    : e.status ? 'Todoist gaf een fout (' + e.status + '). Probeer het later opnieuw.'
    : 'Todoist is niet bereikbaar. Controleer je internetverbinding.';
  async function loadProjects(token) {
    const out = []; let cursor = '';
    do {
      const d = await call('projects?limit=200' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), null, token);
      out.push(...(Array.isArray(d) ? d : d?.results || []));
      cursor = Array.isArray(d) ? '' : d?.next_cursor || '';
    } while (cursor);
    return out.sort((a, b) => (b.inbox_project ? 1 : 0) - (a.inbox_project ? 1 : 0));
  }
  function drawAcct(msg) {
    const on = !!tok();
    $('tdStatus').textContent = msg || (on ? 'Todoist is gekoppeld op dit apparaat.'
      : 'Koppel Todoist om van een tak een taak te maken. Je API-token staat in Todoist onder Instellingen → Integraties → Ontwikkelaar.');
    $('tdForm').hidden = on; $('tdOff').hidden = !on;
  }
  function fillProjects() {
    const s = $('kProj'); s.textContent = '';
    for (const p of projects || []) s.add(new Option(p.inbox_project ? 'Inbox' : p.name, p.id));
    if ([...s.options].some(o => o.value === ls(PKEY))) s.value = ls(PKEY);
  }
  // Een taak kan in Todoist staan (task.id) of alleen in de mindmap (geen id): dan houdt de app zelf afgerond/deadline/prioriteit bij
  let local = false;
  function where() {   // keuzerij Todoist / alleen in de mindmap; hier opgebouwd zodat een oudere index.html uit de cache hem ook krijgt
    if ($('kWhere')) return;
    const row = document.createElement('div'); row.id = 'kWhere'; row.className = 'seg';
    for (const [v, label] of [['todoist', 'In Todoist'], ['local', 'Alleen in mindmap']]) {
      const b = document.createElement('button'); b.type = 'button'; b.dataset.v = v; b.textContent = label;
      b.onclick = () => { if (v === 'todoist' && !tok()) { $('kMsg').textContent = 'Koppel eerst Todoist onder Instellingen (☰).'; return; } ls(WKEY, v); mode(v === 'local'); };
      row.append(b);
    }
    const date = Object.assign(document.createElement('input'), { id: 'kDate', type: 'date' }), lab = document.createElement('label');
    lab.id = 'kDateL'; lab.append('Deadline', date);
    $('kNew').prepend(row); $('kDue').closest('label').after(lab);
    const done = Object.assign(document.createElement('button'), { type: 'button', id: 'kDone' });
    done.onclick = () => { const n = nodeId && info.get(nodeId)?.node; if (n?.task) change(() => { n.task.done = !n.task.done; }); close(); };
    $('kCancel').before(done);
  }
  function mode(loc) {
    local = loc; $('kMsg').textContent = '';
    for (const b of $('kWhere').children) b.classList.toggle('on', (b.dataset.v === 'local') === loc);
    $('kText').closest('label').hidden = $('kProj').closest('label').hidden = $('kDue').closest('label').hidden = loc;
    $('kText').required = !loc; $('kDateL').hidden = !loc;
    if (!loc && !projects) loadP();
  }
  async function loadP() {
    try { $('kMsg').textContent = 'Projecten laden…'; projects = await loadProjects(); fillProjects(); $('kMsg').textContent = ''; } catch (e) { $('kMsg').textContent = explain(e); }
  }
  function drawInfo() {
    const t = nodeId && info.get(nodeId)?.node.task; if (!t) return;
    $('kInfo').textContent = t.gone ? 'Deze taak bestaat niet meer in Todoist.' : t.done ? 'Afgerond in Todoist.' : 'Nog open' + (t.due ? ', deadline ' + fmtDue(t.due) : '') + '.';
    $('kOpen').href = 'https://app.todoist.com/app/task/' + t.id;
  }
  async function open() {
    commitEdit();
    const i = sel && info.get(sel); if (!i) return;
    where();
    nodeId = sel; const t = i.node.task, mine = !!t && !t.id;   // mine: taak die alleen in de mindmap bestaat
    $('kNew').hidden = !!t && !mine; $('kHave').hidden = !t || mine; $('kMake').hidden = !!t && !mine;
    $('kUnlink').hidden = !t; $('kUnlink').textContent = mine ? 'Verwijder' : 'Ontkoppel';
    $('kDone').hidden = !mine; $('kDone').textContent = t?.done ? 'Heropen' : 'Afgerond';
    $('kMake').textContent = mine ? 'Bewaar' : 'Maak taak';
    $('kWhere').hidden = mine; $('dlg').querySelector('h2').textContent = mine ? 'Taak in deze mindmap' : t ? 'Taak in Todoist' : 'Taak maken';
    $('kMsg').textContent = '';
    $('dlg').hidden = false; $('shade').hidden = false;
    if (t && !mine) { drawInfo(); await refresh(); return drawInfo(); }
    $('kText').value = i.node.text; $('kDue').value = ''; $('kDate').value = (t?.due || '').slice(0, 10); $('kPrio').value = String(t?.p || 1);
    fillProjects();
    mode(mine || !tok() || ls(WKEY) === 'local');
    if (!tok() && !mine) $('kMsg').textContent = 'Todoist is niet gekoppeld op dit apparaat; de taak blijft in de mindmap.';
  }
  function close() { if ($('dlg').hidden) return; $('dlg').hidden = true; $('shade').hidden = true; nodeId = null; keysBack(); }
  async function make() {
    const content = $('kText').value.trim(), id = nodeId;
    if (busy || !id) return;
    if (local) {
      const n = info.get(id)?.node, p = +$('kPrio').value, due = $('kDate').value || null;
      if (n) change(() => { n.task = { ...(n.task && !n.task.id ? n.task : { done: false }), due }; p > 1 ? n.task.p = p : delete n.task.p; });
      return close();
    }
    if (!content) return;
    busy = true; $('kMsg').textContent = 'Taak wordt aangemaakt…';
    try {
      const body = { content, description: 'Uit mindmap: ' + map.title, priority: +$('kPrio').value };
      if ($('kProj').value) { body.project_id = $('kProj').value; ls(PKEY, body.project_id); }
      if ($('kDue').value.trim()) { body.due_string = $('kDue').value.trim(); body.due_lang = 'nl'; }
      const t = await call('tasks', body), n = info.get(id)?.node;
      if (n) change(() => { n.task = { id: t.id, done: false, due: t.due?.date || null }; if (t.priority > 1) n.task.p = t.priority; });
      close();
    } catch (e) { $('kMsg').textContent = explain(e); }
    busy = false;
  }
  // Status ophalen van alle gekoppelde taken in de open mindmap
  async function refresh() {
    if (!tok() || !map || checking) return;
    checking = true;
    const mapId = map.id, todo = [], got = new Map();
    for (const [id, i] of info) if (i.node.task?.id && !i.node.task.gone && todo.length < 40) todo.push([id, i.node.task.id]);
    try { for (const [, tid] of todo) got.set(tid, await call('tasks/' + encodeURIComponent(tid))); } catch {}
    checking = false;
    if (!map || map.id !== mapId) return;
    let changed = false;
    for (const [id, tid] of todo) {
      const t = info.get(id)?.node.task; if (!t || t.id !== tid || !got.has(tid)) continue;
      const r = got.get(tid), next = !r || r.is_deleted ? { gone: true } : { done: !!r.checked, due: r.due?.date || null, p: r.priority > 1 ? r.priority : null };
      for (const k in next) if ((t[k] ?? null) !== (next[k] ?? null)) { next[k] === null ? delete t[k] : t[k] = next[k]; changed = true; }
    }
    if (changed) { touch(); render(); }
  }
  // Alle gekoppelde taken in alle mindmaps bijwerken (voor het takenoverzicht). Eén lijst van open taken; wat daar niet in staat is
  // afgerond of verwijderd, en alleen die worden los opgevraagd (die waren nog open, dus dat zijn er weinig).
  let lastAll = 0;
  async function syncAll(maps) {
    if (!tok() || checking || Date.now() - lastAll < 60000) return false;
    const want = [];
    for (const m of maps) (function walk(n) { if (n.task?.id && !n.task.gone) want.push([m, n]); n.children.forEach(walk); })(m.root);
    if (!want.length) return false;
    checking = true; lastAll = Date.now();
    const active = new Map(), got = new Map();
    try {
      const ids = [...new Set(want.map(w => w[1].task.id))];
      const page = async q => {   // alle pagina's van een lijst open taken
        let cursor = '';
        do {
          const d = await call('tasks?limit=200' + q + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
          for (const t of Array.isArray(d) ? d : d?.results || []) active.set(String(t.id), t);
          cursor = Array.isArray(d) ? '' : d?.next_cursor || '';
        } while (cursor);
      };
      try { for (let i = 0; i < ids.length; i += 100) await page('&ids=' + encodeURIComponent(ids.slice(i, i + 100).join(','))); }
      catch (e) { if (e.status !== 400) throw e; active.clear(); await page(''); }   // filter op ids niet geaccepteerd: alle open taken
      let n = 0;
      for (const [, node] of want) {
        const id = String(node.task.id);
        if (active.has(id) || node.task.done || got.has(id) || n >= 40) continue;
        got.set(id, await call('tasks/' + encodeURIComponent(id))); n++;
      }
    } catch { checking = false; return false; }   // niet bereikbaar: over een minuut opnieuw
    checking = false;
    const dirty = new Set();
    for (const [m, node] of want) {
      const t = node.task, id = String(t.id), r = active.get(id) || got.get(id);
      if (!active.has(id) && !got.has(id)) continue;   // al afgerond en niet heropend, of niet opgevraagd
      const next = !r || r.is_deleted ? { gone: true } : { done: !!r.checked, due: r.due?.date || null, p: r.priority > 1 ? r.priority : null };
      for (const k in next) if ((t[k] ?? null) !== (next[k] ?? null)) { next[k] === null ? delete t[k] : t[k] = next[k]; dirty.add(m); }
    }
    for (const m of dirty) {
      if (map?.id === m.id && map !== m) continue;   // open mindmap is een ander object: die werkt refresh() zelf bij
      m.updated = Date.now(); await store.save(m);
    }
    return dirty.size > 0;
  }
  $('tTask').onclick = open;
  $('kCancel').onclick = close;
  $('dlg').onsubmit = e => { e.preventDefault(); make(); };
  $('kUnlink').onclick = () => { const n = nodeId && info.get(nodeId)?.node; if (n) change(() => { delete n.task; }); close(); };
  $('tdForm').onsubmit = async e => {
    e.preventDefault(); const t = $('tdTok').value.trim(); drawAcct('Controleren…');
    try { projects = await loadProjects(t); ls(KEY, t); $('tdTok').value = ''; drawAcct(); refresh(); } catch (err) { drawAcct(explain(err)); }
  };
  $('tdOff').onclick = () => { ls(KEY, null); projects = null; drawAcct(); };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refresh(); }, 300000);
  drawAcct();
  return { refresh, close, syncAll, on: () => !!tok() };
})();

/* ---------- Cloud-sync (Supabase). Lokaal blijft leidend voor snelheid en offline; per mindmap wint de laatste wijziging. ---------- */
const cloud = (() => {
  const cfg = window.MM_CONFIG || {};
  const sb = cfg.url && cfg.key && window.supabase ? window.supabase.createClient(cfg.url, cfg.key) : null;
  const LABEL = {
    geen: 'Synchronisatie is nog niet ingesteld.', uit: 'Niet ingelogd: mindmaps staan alleen op dit apparaat.',
    bezig: 'Synchroniseren…', ok: 'Gesynchroniseerd', offline: 'Offline: wijzigingen worden later verstuurd.',
    fout: 'Synchroniseren is mislukt, ik probeer het opnieuw.'
  };
  let user = null, busy = false, again = false, timer = 0;
  function set(s, msg) {
    $('bSync').dataset.s = $('pAcct').dataset.s = s; $('bSync').title = LABEL[s];
    $('aStatus').textContent = msg || (user ? user.email + ' · ' : '') + LABEL[s];
    $('aForm').hidden = !sb || !!user; $('aOut').hidden = !user;
  }
  const ok = r => { if (r.error) throw r.error; return r.data; };
  const table = () => sb.from('maps');

  async function push(id) {
    const m = await store.load(id);
    if (m) ok(await table().upsert({ id, title: m.title, data: m, updated: m.updated, deleted: false }));
  }
  async function pull(id) {
    const m = ok(await table().select('data').eq('id', id).single()).data;
    if (!m?.root) return;
    if (map?.id !== id) { const was = await store.load(id); if (was) await versions.add(was, 'vóór synchronisatie'); return store.save(m, true); }
    if (editing || saveTimer) return;            // hier wordt net gewerkt: volgende ronde opnieuw bekijken
    versions.add(map, 'vóór synchronisatie');
    await store.save(m, true); replaceMap(m);
  }
  async function dropLocal(id) {
    await store.remove(id, true);
    if (map?.id !== id) return;
    clearTimeout(saveTimer); saveTimer = 0; map = null;
    showPortal();
  }
  async function sync() {
    if (!sb || !user) return;
    if (busy) { again = true; return; }
    busy = true; set('bezig');
    try {
      const rows = ok(await table().select('id,updated,deleted'));
      const local = new Map((await store.list()).map(m => [m.id, m])), gone = store.gone(), seen = new Set();
      for (const r of rows) {
        seen.add(r.id);
        const l = local.get(r.id), g = gone[r.id];
        if (l && l.updated > r.updated) await push(r.id);
        else if (r.deleted) { if (l) await dropLocal(r.id); }
        else if (g && g >= r.updated) ok(await table().update({ deleted: true, data: null, updated: g }).eq('id', r.id));
        else if (!l || r.updated > l.updated) await pull(r.id);
        delete gone[r.id];
      }
      for (const [id, l] of local) if (!seen.has(id)) { const m = await store.load(id); if (m && !pristine(m)) await push(id); }
      for (const id in gone) if (!seen.has(id)) delete gone[id];
      store.setGone(gone);
      set('ok');
      if (isHome()) drawList();
    } catch (e) { console.warn('sync', e); set(navigator.onLine ? 'fout' : 'offline'); }
    busy = false;
    if (again) { again = false; kick(); }
  }
  function kick() { if (!sb || !user) return; clearTimeout(timer); timer = setTimeout(sync, 1500); }

  if (sb) {
    sb.auth.onAuthStateChange((_e, session) => {
      user = session?.user || null;
      set(user ? 'bezig' : 'uit');
      if (user) setTimeout(sync, 0);
    });
    $('aForm').onsubmit = async e => {
      e.preventDefault(); set('bezig', 'Inloggen…');
      const { error } = await sb.auth.signInWithPassword({ email: $('aMail').value.trim(), password: $('aPass').value });
      if (error) set('uit', 'Inloggen is niet gelukt. Controleer e-mailadres en wachtwoord.'); else $('aPass').value = '';
    };
    $('aOut').onclick = () => sb.auth.signOut();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) kick(); });
    addEventListener('online', kick);
    setInterval(() => { if (!document.hidden) sync(); }, 60000);
  }
  set(sb ? 'uit' : 'geen');
  return { kick, sb, user: () => user };
})();
$('bSync').onclick = openDrawer;
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');

addEventListener('pagehide', flush);
document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
addEventListener('resize', () => map && applyView());

// iOS schuift de pagina omhoog als het toetsenbord verschijnt en zet hem niet altijd terug; dan is de bovenbalk weg.
const unscroll = () => { if (scrollY || scrollX) scrollTo(0, 0); };
document.addEventListener('focusout', () => setTimeout(unscroll, 150));
window.visualViewport?.addEventListener('resize', () => { if (!editing && !document.activeElement?.matches?.('input,textarea,select')) unscroll(); });

route();
