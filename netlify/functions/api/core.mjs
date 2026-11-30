// Wer zahlt noch? – Logik der API, unabhängig von Netlify (store wird übergeben)
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const MAX_ORDERS = 150;   // Einträge pro Liste
const KEEP_DAYS = 90;     // Listen ohne Änderung werden danach gelöscht

export class ApiError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }
const fail = (msg, status) => { throw new ApiError(msg, status); };

const h = s => createHash('sha256').update(String(s)).digest('hex');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const rid = n => { const a = 'abcdefghijkmnpqrstuvwxyz23456789'; let s = ''; for (let i = 0; i < n; i++) s += a[randomInt(32)]; return s; };
const str = (v, max) => Array.from(String(v ?? '').replace(/\s+/g, ' ').trim()).slice(0, max).join('');
const now = () => Math.floor(Date.now() / 1000);
function money(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Math.round(Number(v) * 100) / 100;
  if (!Number.isFinite(n) || n < 0 || n > 10000) fail('Ungültiger Betrag');
  return n;
}
function token(t) { if (!/^[a-f0-9]{32}$/.test(String(t ?? ''))) fail('Ungültige Geräte-ID'); return t; }
function lidOf(v) { const l = String(v ?? ''); if (!/^[a-z0-9]{10}$/.test(l)) fail('Liste nicht gefunden', 404); return l; }
function pp(v) { const s = str(v, 80); if (s && !/^[A-Za-z0-9]{1,40}$/.test(s) && !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(s)) fail('Bitte eine gültige E-Mail-Adresse oder einen PayPal.me-Namen eingeben'); return s; }

const listKey = l => `list/${l}`;
const shopKey = id => `shop/${id}`;
const touchKey = l => `touch/${l}`;
const normItem = s => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

function menuItems(arr) {
  if (!Array.isArray(arr)) fail('Ungültige Speisekarte');
  const out = [], seen = new Set();
  for (const it of arr.slice(0, 150)) {
    const name = str(it && it.name, 60); if (!name) continue;
    const price = money(it.price); if (price === null) fail(`Preis fehlt bei „${name}“`);
    const k = normItem(name); if (seen.has(k)) continue; seen.add(k);
    out.push({ id: /^[a-z0-9]{6}$/.test(String(it.id)) ? it.id : rid(6), name, price, cat: str(it.cat, 40) });
  }
  if (!out.length) fail('Bitte mindestens ein Gericht mit Preis eintragen');
  return out;
}
async function listShops(store, tok) {
  const { blobs } = await store.list({ prefix: 'shop/' });
  const all = (await Promise.all(blobs.map(b => store.get(b.key, { type: 'json' })))).filter(Boolean);
  const th = h(tok);
  return all.sort((a, b) => a.name.localeCompare(b.name, 'de'))
    .map(s => ({ id: s.id, name: s.name, items: s.items, updated: s.updated, mine: same(s.tok, th) }));
}
const orderKey = (l, o) => `order/${l}/${o}`;

async function getList(store, lid) {
  const L = await store.get(listKey(lid), { type: 'json' });
  if (!L) fail('Liste nicht gefunden', 404);
  return L;
}
async function getOrders(store, lid) {
  const { blobs } = await store.list({ prefix: `order/${lid}/` });
  const all = await Promise.all(blobs.map(b => store.get(b.key, { type: 'json' })));
  return all.filter(Boolean).sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
}
const isAdmin = (L, key) => typeof key === 'string' && key !== '' && same(L.adminHash, h(key));
const touch = (store, lid) => store.setJSON(touchKey(lid), { t: now() });

async function view(store, lid, L, tok, admin) {
  const th = h(tok), orders = await getOrders(store, lid);
  return {
    list: { title: L.title, kind: L.kind, total: L.total, paypal: L.paypal, host: L.host, closed: L.closed, created: L.created, shop: L.shop || null },
    isHost: admin,
    orders: orders.map(o => ({ id: o.id, name: o.name, item: o.item, note: o.note, price: o.price, qty: o.qty,
      reported: o.reported, paid: o.paid, byHost: o.byHost, mine: same(o.tok, th), created: o.created })),
  };
}

async function cleanup(store) {
  const { blobs } = await store.list({ prefix: 'list/' });
  const limit = now() - KEEP_DAYS * 86400;
  for (const b of blobs) {
    const L = await store.get(b.key, { type: 'json' });
    const lid = b.key.slice(5);
    const T = L ? await store.get(touchKey(lid), { type: 'json' }) : null;
    if (L && Math.max(L.updated || 0, (T && T.t) || 0) < limit) {
      await store.delete(touchKey(lid));
      const { blobs: os } = await store.list({ prefix: `order/${lid}/` });
      await Promise.all(os.map(o => store.delete(o.key)));
      await store.delete(b.key);
    }
  }
}

function summarize(L, orders) {
  const cook = L.kind === 'cook';
  const final = !cook || (L.closed && typeof L.total === 'number' && L.total > 0);
  const q = orders.reduce((a, o) => a + Math.max(1, parseInt(o.qty, 10) || 1), 0);
  const price = o => !cook ? (+o.price || 0) : (final && q ? Math.round(L.total * Math.max(1, parseInt(o.qty, 10) || 1) / q * 100) / 100 : 0);
  const unpaid = orders.filter(o => !o.paid);
  return { title: L.title, kind: L.kind, closed: L.closed, final, count: orders.length, unpaid: unpaid.length,
    open: Math.round(unpaid.reduce((a, o) => a + price(o), 0) * 100) / 100 };
}

export async function handle(input, store) {
  if (!input || typeof input !== 'object') fail('Ungültige Anfrage');
  const act = String(input.action ?? '');
  const tok = token(input.token);

  if (act === 'create') {
    const title = str(input.title, 60); if (!title) fail('Bitte einen Titel eingeben');
    const host = str(input.host, 40); if (!host) fail('Bitte deinen Namen eingeben');
    const kind = input.kind === 'cook' ? 'cook' : 'order';
    if (Math.random() < 0.05) { try { await cleanup(store); } catch (e) { /* egal */ } }
    let lid; do { lid = rid(10); } while (await store.get(listKey(lid)));
    const admin = randomBytes(12).toString('hex');
    let shop = null;
    if (kind === 'order' && /^[a-z0-9]{8}$/.test(String(input.shopId || ''))) {
      const S = await store.get(shopKey(input.shopId), { type: 'json' });
      if (S) shop = { id: S.id, name: S.name, items: S.items };
    }
    await store.setJSON(listKey(lid), { title, kind, total: kind === 'cook' ? money(input.total) : null, paypal: pp(input.paypal),
      host, closed: false, created: now(), updated: now(), adminHash: h(admin), shop });
    return { lid, admin };
  }

  if (act === 'shops') return { shops: await listShops(store, tok) };

  if (act === 'saveShop') {
    const name = str(input.name, 60); if (!name) fail('Bitte den Namen des Ladens eingeben');
    const items = menuItems(input.items);
    let id = String(input.id || ''), prev = null;
    if (id) { if (!/^[a-z0-9]{8}$/.test(id)) fail('Laden nicht gefunden', 404); prev = await store.get(shopKey(id), { type: 'json' }); if (!prev) fail('Laden nicht gefunden', 404); }
    else { const { blobs } = await store.list({ prefix: 'shop/' }); if (blobs.length >= 100) fail('Zu viele Läden gespeichert'); id = rid(8); }
    await store.setJSON(shopKey(id), { id, name, items, tok: prev ? prev.tok : h(tok), created: prev ? prev.created : now(), updated: now() });
    return { id, shops: await listShops(store, tok) };
  }

  if (act === 'deleteShop') {
    const id = String(input.id || ''); if (!/^[a-z0-9]{8}$/.test(id)) fail('Laden nicht gefunden', 404);
    const S = await store.get(shopKey(id), { type: 'json' }); if (!S) fail('Laden nicht gefunden', 404);
    await store.delete(shopKey(id));
    return { shops: await listShops(store, tok) };
  }

  if (act === 'summary') {
    const items = (Array.isArray(input.lists) ? input.lists : []).slice(0, 20);
    const lists = await Promise.all(items.map(async it => {
      const lid = String(it && it.lid || '');
      if (!/^[a-z0-9]{10}$/.test(lid)) return null;
      const L = await store.get(listKey(lid), { type: 'json' });
      if (!L) return { lid, missing: true };
      if (!isAdmin(L, it.admin)) return null;
      return { lid, ...summarize(L, await getOrders(store, lid)) };
    }));
    return { lists: lists.filter(Boolean) };
  }

  const lid = lidOf(input.lid);
  const L = await getList(store, lid);
  const admin = isAdmin(L, input.admin);

  if (act === 'get') return view(store, lid, L, tok, admin);

  if (act === 'renameItem') {
    if (!admin) fail('Nur die auslegende Person darf das', 403);
    const from = normItem(input.from), to = str(input.to, 60);
    if (!from || !to) fail('Bitte einen Namen eingeben');
    const os = await getOrders(store, lid);
    for (const o of os) if (normItem(o.item) === from) await store.setJSON(orderKey(lid, o.id), { ...o, item: to });
    await touch(store, lid);
    return view(store, lid, L, tok, admin);
  }

  if (act === 'deleteList') {
    if (!admin) fail('Nur die auslegende Person darf das', 403);
    const { blobs } = await store.list({ prefix: `order/${lid}/` });
    await Promise.all(blobs.map(b => store.delete(b.key)));
    await store.delete(listKey(lid));
    await store.delete(touchKey(lid));
    return { ok: true };
  }

  if (act === 'add') {
    if (L.closed) fail('Die Liste ist geschlossen');
    const { blobs } = await store.list({ prefix: `order/${lid}/` });
    if (blobs.length >= MAX_ORDERS) fail('Die Liste ist voll');
    const name = str(input.name, 40); if (!name) fail('Bitte einen Namen eingeben');
    let qty = 1, item, price;
    if (L.kind === 'cook') { qty = Math.max(1, Math.min(10, parseInt(input.qty, 10) || 1)); item = qty === 1 ? '1 Portion' : `${qty} Portionen`; price = 0; }
    else { item = str(input.item, 60); if (!item) fail('Was möchtest du bestellen?'); price = money(input.price); if (price === null) fail('Bitte einen Preis eingeben'); }
    const byHost = admin && !!input.self;
    const id = rid(8);
    await store.setJSON(orderKey(lid, id), { id, tok: h(tok), name, item, note: str(input.note, 60), price, qty,
      reported: false, paid: byHost, byHost, created: Date.now() });
    await touch(store, lid);
    return view(store, lid, L, tok, admin);
  }

  if (act === 'addMany') {
    if (!admin) fail('Nur die auslegende Person darf das', 403);
    if (L.kind !== 'cook') fail('Nur bei Koch-Listen möglich');
    if (L.closed) fail('Die Liste ist geschlossen');
    const names = (Array.isArray(input.names) ? input.names : []).map(n => str(n, 40)).filter(Boolean).slice(0, 50);
    if (!names.length) fail('Bitte Namen eingeben');
    const { blobs } = await store.list({ prefix: `order/${lid}/` });
    if (blobs.length + names.length > MAX_ORDERS) fail('Die Liste ist voll');
    const t = Date.now();
    for (let i = 0; i < names.length; i++) {
      const id = rid(8);
      await store.setJSON(orderKey(lid, id), { id, tok: h(tok), name: names[i], item: '1 Portion', note: '', price: 0, qty: 1,
        reported: false, paid: false, byHost: false, created: t + i });
    }
    await touch(store, lid);
    return view(store, lid, L, tok, admin);
  }

  if (act === 'report' || act === 'del' || act === 'paid' || act === 'rename') {
    const oid = String(input.oid ?? ''); if (!/^[a-z0-9]{8}$/.test(oid)) fail('Eintrag nicht gefunden', 404);
    const o = await store.get(orderKey(lid, oid), { type: 'json' });
    if (!o) fail('Eintrag nicht gefunden', 404);
    const mine = same(o.tok, h(tok));
    if (act === 'paid') { if (!admin) fail('Nur die auslegende Person darf das', 403); await store.setJSON(orderKey(lid, oid), { ...o, paid: !!input.val }); }
    if (act === 'rename') {
      if (!admin && !mine) fail('Nur die auslegende Person oder wer den Eintrag angelegt hat, darf umbenennen', 403);
      const name = str(input.name, 40); if (!name) fail('Bitte einen Namen eingeben');
      await store.setJSON(orderKey(lid, oid), { ...o, name });
    }
    if (act === 'report') { if (o.paid) fail('Schon bezahlt'); await store.setJSON(orderKey(lid, oid), { ...o, reported: true }); }
    if (act === 'del') {
      if (!admin && !(mine && !o.paid)) fail('Löschen nicht erlaubt', 403);
      if (!admin && L.closed) fail('Die Liste ist geschlossen');
      await store.delete(orderKey(lid, oid));
    }
    await touch(store, lid);
    return view(store, lid, L, tok, admin);
  }

  if (act === 'update') {
    if (!admin) fail('Nur die auslegende Person darf das', 403);
    const N = { ...L };
    if ('closed' in input) N.closed = !!input.closed;
    if ('total' in input && L.kind === 'cook') N.total = money(input.total);
    if ('paypal' in input) N.paypal = pp(input.paypal);
    if ('shopId' in input && L.kind === 'order') {
      const sid = String(input.shopId || '');
      if (!sid) N.shop = null;
      else {
        if (!/^[a-z0-9]{8}$/.test(sid)) fail('Laden nicht gefunden', 404);
        const S = await store.get(shopKey(sid), { type: 'json' }); if (!S) fail('Laden nicht gefunden', 404);
        N.shop = { id: S.id, name: S.name, items: S.items };
      }
    }
    await store.setJSON(listKey(lid), { ...N, updated: now() });
    return view(store, lid, N, tok, true);
  }

  fail('Unbekannte Aktion');
}
