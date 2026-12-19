// Karten-Editor: Server für Login, Speichern und Live-Abgleich.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const PASSWORT = process.env.EDITOR_PASSWORT || '';
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const DB = process.env.DATABASE_URL;
const MAX_BILD = 40 * 1024 * 1024;
const TYPEN = ['strasse', 'nummer', 'ort', 'gebaeude', 'wasser'];
const LINIEN = ['l_strasse', 'l_bund', 'l_bahn'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

if (!DB) { console.error('DATABASE_URL fehlt.'); process.exit(1); }
if (PASSWORT.length < 8) { console.error('EDITOR_PASSWORT fehlt oder ist kürzer als 8 Zeichen.'); process.exit(1); }

const pool = new Pool({
  connectionString: DB, max: 5,
  ssl: /\.render\.com/.test(DB) ? { rejectUnauthorized: false } : false,
});
pool.on('error', e => console.error('Datenbank:', e.message));

async function tabellenAnlegen() {
  await pool.query(`
    create table if not exists schilder (
      id uuid primary key,
      typ text not null,
      text text not null,
      x double precision not null,
      y double precision not null,
      drehung double precision not null default 0,
      groesse double precision not null default 10,
      von text not null default '',
      geaendert timestamptz not null default now()
    );
    alter table schilder add column if not exists linie jsonb;
    create table if not exists kartenbild (
      id int primary key check (id = 1),
      version bigint not null,
      mime text not null,
      daten bytea not null
    );`);
}

/* ---------- Login ---------- */
const hmac = s => crypto.createHmac('sha256', SECRET + PASSWORT).update(s).digest('base64url');
const gleich = (a, b) => crypto.timingSafeEqual(
  crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());
function ticket(name) {
  const p = Buffer.from(JSON.stringify({ name, bis: Date.now() + 30 * 864e5 })).toString('base64url');
  return p + '.' + hmac(p);
}
function wer(req) {
  const m = /(?:^|;\s*)sitzung=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [p, sig] = m[1].split('.');
  if (!p || !sig || !gleich(sig, hmac(p))) return null;
  try {
    const d = JSON.parse(Buffer.from(p, 'base64url'));
    return d.bis > Date.now() ? d.name : null;
  } catch { return null; }
}
let fehlversuche = new Map();
setInterval(() => { fehlversuche = new Map(); }, 10 * 60e3).unref();

/* ---------- Live-Verbindungen ---------- */
const live = new Map(); // res -> { name, client }
function senden(art, daten, ausser) {
  const msg = `event: ${art}\ndata: ${JSON.stringify(daten)}\n\n`;
  for (const [res, c] of live) if (!ausser || c.client !== ausser) res.write(msg);
}
const werIstDa = () => senden('online', [...new Set([...live.values()].map(c => c.name))]);
setInterval(() => { for (const res of live.keys()) res.write(': ping\n\n'); }, 25e3).unref();

/* ---------- Hilfen ---------- */
class Fehler extends Error { constructor(code, text) { super(text); this.code = code; } }
const json = (res, code, d, h = {}) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...h });
  res.end(JSON.stringify(d));
};
function koerper(req, max) {
  return new Promise((ok, nein) => {
    const t = []; let n = 0;
    req.on('data', c => {
      n += c.length;
      if (n > max) { nein(new Fehler(413, 'Die Datei ist zu groß.')); req.removeAllListeners('data'); req.resume(); }
      else t.push(c);
    });
    req.on('end', () => ok(Buffer.concat(t)));
    req.on('error', nein);
  });
}
async function jsonKoerper(req, max = 64 * 1024) {
  try { return JSON.parse((await koerper(req, max)).toString('utf8')) || {}; }
  catch (e) { if (e instanceof Fehler) throw e; throw new Fehler(400, 'Ungültige Daten.'); }
}
function pruefen(s, id) {
  const zahl = (v, a, b) => typeof v === 'number' && Number.isFinite(v) && v >= a && v <= b;
  const text = typeof s.text === 'string' ? s.text.trim() : '';
  const istLinie = LINIEN.includes(s.typ);
  if (istLinie) {
    const l = s.linie || {};
    if (!Array.isArray(l.punkte) || l.punkte.length < 2 || l.punkte.length > 500 ||
        !l.punkte.every(p => Array.isArray(p) && p.length === 2 && zahl(p[0], 0, 1) && zahl(p[1], 0, 1)) ||
        !zahl(l.abstand, 20, 1000) || !zahl(l.breite, 0, 30))
      throw new Fehler(400, 'Ungültige Linie.');
    s = { ...s, x: l.punkte[0][0], y: l.punkte[0][1], drehung: 0 };
  }
  if (!UUID.test(id || '') || !(istLinie || TYPEN.includes(s.typ)) || (!text && !istLinie) || text.length > 80 ||
      !zahl(s.x, 0, 1) || !zahl(s.y, 0, 1) || !zahl(s.drehung, -180, 180) || !zahl(s.groesse, 2, 80))
    throw new Fehler(400, 'Ungültige Beschriftung.');
  return { id, typ: s.typ, text, x: s.x, y: s.y, drehung: s.drehung, groesse: s.groesse,
    linie: istLinie ? { punkte: s.linie.punkte, abstand: s.linie.abstand, breite: s.linie.breite, glatt: s.linie.glatt !== false } : null };
}
const speichern = (db, s, von) => db.query(
  `insert into schilder (id, typ, text, x, y, drehung, groesse, von, linie) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
   on conflict (id) do update set typ=$2, text=$3, x=$4, y=$5, drehung=$6, groesse=$7, von=$8, linie=$9, geaendert=now()`,
  [s.id, s.typ, s.text, s.x, s.y, s.drehung, s.groesse, von, s.linie ? JSON.stringify(s.linie) : null]);
const SPALTEN = 'id, typ, text, x, y, drehung, groesse, von, linie';

/* ---------- Dateien ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.webp': 'image/webp', '.woff2': 'font/woff2' };
const OEFFENTLICH = path.join(__dirname, 'public');
function datei(res, url) {
  const name = url === '/' ? 'index.html' : path.basename(url);
  // Das Kartenbild gibt es nur nach dem Login (über /api/bild).
  const typ = MIME[path.extname(name)];
  if (!typ || name === 'karte.webp') return json(res, 404, { fehler: 'Nicht gefunden.' });
  fs.readFile(path.join(OEFFENTLICH, name), (e, d) => {
    if (e) return json(res, 404, { fehler: 'Nicht gefunden.' });
    res.writeHead(200, {
      'content-type': typ, 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
      'cache-control': name.endsWith('.html') ? 'no-cache' : 'public, max-age=604800',
    });
    res.end(d);
  });
}

/* ---------- Anfragen ---------- */
async function bearbeiten(req, res) {
  const u = new URL(req.url, 'http://x');
  const weg = req.method + ' ' + u.pathname;
  if (weg === 'GET /health') return json(res, 200, { ok: true });
  if (!u.pathname.startsWith('/api/')) {
    if (req.method !== 'GET') throw new Fehler(405, 'Nicht erlaubt.');
    return datei(res, u.pathname);
  }
  const sicher = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  const keks = (w, s) => ({ 'set-cookie': `sitzung=${w}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${s}${sicher}` });

  if (weg === 'POST /api/login') {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0];
    const n = fehlversuche.get(ip) || 0, alle = fehlversuche.get('*') || 0;
    if (n >= 10 || alle >= 300) throw new Fehler(429, 'Zu viele Versuche. Warte 10 Minuten.');
    const d = await jsonKoerper(req);
    const name = String(d.name || '').trim().slice(0, 24);
    if (!name) throw new Fehler(400, 'Bitte gib deinen Namen ein.');
    if (!gleich(String(d.passwort || ''), PASSWORT)) {
      fehlversuche.set(ip, n + 1); fehlversuche.set('*', alle + 1);
      throw new Fehler(401, 'Das Passwort stimmt nicht.');
    }
    return json(res, 200, { name }, keks(ticket(name), 30 * 86400));
  }
  const ich = wer(req);
  if (!ich) throw new Fehler(401, 'Bitte melde dich an.');
  const client = req.headers['x-client'];

  if (weg === 'GET /api/alles') {
    const [s, b] = await Promise.all([
      pool.query(`select ${SPALTEN} from schilder`),
      pool.query('select version from kartenbild where id = 1')]);
    return json(res, 200, { ich, schilder: s.rows, bild: b.rows[0] ? b.rows[0].version : '0' });
  }
  if (weg === 'GET /api/live') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
    res.write('retry: 3000\n\n');
    live.set(res, { name: ich, client: u.searchParams.get('client') });
    req.on('close', () => { live.delete(res); werIstDa(); });
    return werIstDa();
  }
  if (weg === 'POST /api/logout') return json(res, 200, {}, keks('', 0));

  if (weg === 'GET /api/bild') {
    const b = (await pool.query('select mime, daten from kartenbild where id = 1')).rows[0];
    const d = b ? b.daten : fs.readFileSync(path.join(OEFFENTLICH, 'karte.webp'));
    res.writeHead(200, {
      'content-type': b ? b.mime : 'image/webp', 'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=31536000, immutable', // ?v= ändert sich mit jedem neuen Bild
    });
    return res.end(d);
  }
  if (weg === 'POST /api/bild') {
    const mime = req.headers['content-type'];
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) throw new Fehler(415, 'Bitte ein PNG, JPG oder WebP wählen.');
    const d = await koerper(req, MAX_BILD);
    if (!d.length) throw new Fehler(400, 'Das Bild ist leer.');
    const version = String(Date.now());
    await pool.query(`insert into kartenbild (id, version, mime, daten) values (1,$1,$2,$3)
      on conflict (id) do update set version=$1, mime=$2, daten=$3`, [version, mime, d]);
    senden('bild', { version, von: ich }, client);
    return json(res, 200, { version });
  }
  if (weg === 'POST /api/import') {
    const d = await jsonKoerper(req, 5 * 1024 * 1024);
    if (!Array.isArray(d.schilder) || d.schilder.length > 5000) throw new Fehler(400, 'Das ist keine Sicherung aus diesem Editor.');
    const liste = d.schilder.map(s => pruefen(s || {}, s && s.id));
    const db = await pool.connect();
    try {
      await db.query('begin');
      for (const s of liste) await speichern(db, s, ich);
      await db.query('commit');
    } catch (e) { await db.query('rollback').catch(() => {}); throw e; } finally { db.release(); }
    senden('neuladen', {});
    return json(res, 200, { anzahl: liste.length });
  }
  const m = /^\/api\/schild\/([0-9a-f-]{36})$/.exec(u.pathname);
  if (m && req.method === 'PUT') {
    const s = pruefen(await jsonKoerper(req), m[1]);
    await speichern(pool, s, ich);
    senden('schild', { ...s, von: ich }, client);
    return json(res, 200, {});
  }
  if (m && req.method === 'DELETE') {
    if (!UUID.test(m[1])) throw new Fehler(400, 'Ungültige Beschriftung.');
    await pool.query('delete from schilder where id = $1', [m[1]]);
    senden('weg', { id: m[1] }, client);
    return json(res, 200, {});
  }
  throw new Fehler(404, 'Nicht gefunden.');
}

const server = http.createServer((req, res) => {
  bearbeiten(req, res).catch(e => {
    if (!(e instanceof Fehler)) console.error(e);
    if (res.headersSent) return res.end();
    json(res, e instanceof Fehler ? e.code : 500, { fehler: e instanceof Fehler ? e.message : 'Serverfehler. Versuch es gleich nochmal.' });
  });
});

(async () => {
  for (let i = 1; ; i++) {
    try { await tabellenAnlegen(); break; }
    catch (e) {
      console.error(`Datenbank nicht erreichbar (${i}):`, e.message);
      if (i === 20) process.exit(1);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
  server.listen(PORT, '0.0.0.0', () => console.log('Karten-Editor läuft auf Port ' + PORT));
})();
