// Wettbewerber verwalten und ihre Backlinks über die Ahrefs API v3 abrufen.
//
// Umgebungsvariablen:
//   AHREFS_API_KEY     – Ahrefs API-Schlüssel (Ahrefs → Account settings → API keys). Ohne ihn geht nur der CSV-Import.
//   KV_REST_API_URL + KV_REST_API_TOKEN (oder UPSTASH_REDIS_REST_URL + _TOKEN, auch mit Präfix) – Upstash Redis zum gemeinsamen Speichern.
//   TRACKER_PIN        – optional; wenn gesetzt, braucht jede Änderung (und jeder Ahrefs-Abruf) diese PIN.
//   AHREFS_MAX_ROWS    – optional; Obergrenze verweisender Domains pro Abruf (Standard 20000).
//
// GET  /api/competitors            → Liste, Spam-Korrekturen, eigene Links, Fähigkeiten (ahrefs/pin/hints)
// GET  /api/competitors?test=ahrefs → prüft den Ahrefs-Schlüssel (keine PIN nötig, keine Units) → {ok, left} oder {ok:false, error}
// GET  /api/competitors?d=x.de     → alle gespeicherten Zeilen eines Wettbewerbers
// POST {action:"preview", domain}  → DR, Anzahl verweisender Domains, geschätzte Kosten, übrige API-Units
// POST {action:"pull", domain, traffic, limit, stores, exclude}  → zieht alle Backlinks (1 pro Domain) und speichert sie
//      stores: eigene Shops, deren vorhandene Links (neu) abgefragt werden sollen; exclude: Domains, die keine Chance sind
// POST {action:"import", meta, rows} → speichert Zeilen aus einem CSV-Import (oder stellt einen gelöschten Wettbewerber wieder her)
// POST {action:"remove", domain}   → in den Papierkorb (max. 5 Einträge, 30 Tage; Daten bleiben bis dahin erhalten)
// POST {action:"restore", domain}  → aus dem Papierkorb zurückholen; {action:"purge", domain} → endgültig löschen
// POST {action:"unhide", domain} / {action:"spam", domain, value}
//
// Zeilenformat (kompakt): [domain, dr, traffic(-1 = unbekannt), dofollow(1/0/-1), ahrefsSpam(1/0), url, neu(1/0)]
// Zeilen liegen in Blöcken unter tracker:bl:<domain>:<gen>:<i>; jeder Abruf/Import schreibt eine neue Generation und
// schaltet erst danach um – ein abgebrochener Abruf beschädigt die vorhandenen Daten nicht. (Ältere Einträge ohne gen: tracker:bl:<domain>:<i>.)
// Alle POSTs: nur Content-Type application/json, nicht von fremden Seiten; mit TRACKER_PIN zusätzlich X-Tracker-Pin.

const { kvEnv, makeRedis, PIN, pinIsEmptyVar, guardWrite, withLock, parseBody } = require("./_shared");
const KV = kvEnv();
const AHREFS_KEY = (process.env.AHREFS_API_KEY || "").trim();   // verträgt ein mitkopiertes Leerzeichen/Zeilenende
const MAX_ROWS = Math.min(Math.max(parseInt(process.env.AHREFS_MAX_ROWS, 10) || 20000, 100), 25000);
const MAX_COMPS = 15;
const MAX_STORES = 10;
const OWN_ROWS = 5000;
const CHUNK = 450000;                       // Zeichen pro Redis-Wert (bleibt unter allen Upstash-Größenlimits)
const COST_ROW = 5, COST_TRAFFIC = 10;      // API-Units pro Zeile laut Ahrefs (url_from, root_name_source, DR, dofollow, spam; traffic_domain = 10)

const K_LIST = "tracker:comps";
const K_HIDDEN = "tracker:comps:hidden";
const K_TRASH = "tracker:comps:trash";      // gelöschte Wettbewerber (Daten bleiben), zurückholbar ohne neuen Abruf
const TRASH_MAX = 5, TRASH_DAYS = 30;
const K_OVER = "tracker:spam";
const K_OWN = "tracker:own";
const K_DATA = d => `tracker:bl:${d}`;

const hasKV = () => !!(KV.url && KV.token);
const redis = hasKV() ? makeRedis(KV) : null;
async function getJSON(key, def) {
  try { const v = await redis(["GET", key]); return v ? JSON.parse(v) : def; } catch (e) { if (e instanceof SyntaxError) return def; throw e; }
}
const setJSON = (key, val) => redis(["SET", key, JSON.stringify(val)]);

const chunkKey = (d, gen, i) => gen ? `${K_DATA(d)}:${gen}:${i}` : `${K_DATA(d)}:${i}`;
const newGen = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
async function saveRows(d, rows, gen) {
  const s = JSON.stringify(rows);
  const parts = [];
  for (let i = 0; i < s.length; i += CHUNK) parts.push(s.slice(i, i + CHUNK));
  if (!parts.length) parts.push("[]");
  for (let i = 0; i < parts.length; i++) await redis(["SET", chunkKey(d, gen, i), parts[i]]);
  return parts.length;
}
async function loadRows(m) {   // m = gespeicherte Meta {d, ch, gen?}
  if (!m || !m.ch) return [];
  const keys = Array.from({ length: m.ch }, (_, i) => chunkKey(m.d, m.gen, i));
  const vals = await redis(["MGET", ...keys]);
  if (!Array.isArray(vals) || vals.some(v => typeof v !== "string")) return null;
  try { return JSON.parse(vals.join("")); } catch (e) { return null; }
}
async function dropRows(m) {
  const n = Math.max(m.ch || 0, 1) + (m.gen ? 0 : 2);
  await redis(["DEL", ...Array.from({ length: n }, (_, i) => chunkKey(m.d, m.gen, i))]);
}
const sameRows = (a, b) => a && b && a.d === b.d && (a.gen || "") === (b.gen || "");

/* ---------- Ahrefs ---------- */

class AhrefsError extends Error { constructor(status, msg) { super(msg || `ahrefs ${status}`); this.status = status; } }

async function ahrefs(path, params) {
  const u = new URL("https://api.ahrefs.com/v3/" + path);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  let r;
  try {
    r = await fetch(u, { headers: { Authorization: `Bearer ${AHREFS_KEY}`, Accept: "application/json" } });
  } catch (e) { throw new AhrefsError(0, "network"); }
  if (!r.ok) {
    let msg = "";
    try { const j = await r.json(); msg = j.error || j.message || ""; } catch (e) {}
    throw new AhrefsError(r.status, String(msg).slice(0, 300));
  }
  return r.json();
}

const today = () => new Date().toISOString().slice(0, 10);

async function limitsLeft() {   // wirft bei Fehlern (für den Schlüssel-Test)
  const j = await ahrefs("subscription-info/limits-and-usage", {});
  const u = j.limits_and_usage || {};
  const left = [];
  if (typeof u.units_limit_api_key === "number") left.push(u.units_limit_api_key - (u.units_usage_api_key || 0));
  if (typeof u.units_limit_workspace === "number") left.push(u.units_limit_workspace - (u.units_usage_workspace || 0));
  return left.length ? Math.max(0, Math.min(...left)) : null;
}
const unitsLeft = () => limitsLeft().catch(() => null);

/* Hinweise auf vertippte Variablennamen in Vercel – nur NAMEN, nie Werte, und nur wenn die richtige Variable fehlt.
   Ein Name zählt nur, wenn er dem gesuchten Namen am nächsten liegt (nicht z. B. AHREFS_MAX_ROW → AHREFS_MAX_ROWS). */
const KNOWN = ["AHREFS_API_KEY", "AHREFS_MAX_ROWS", "TRACKER_PIN", "KV_REST_API_URL", "KV_REST_API_TOKEN", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"];
function lev(a, b) {
  const m = a.length, n = b.length, d = Array.from({ length: m + 1 }, (_, i) => [i]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}
function envHints() {
  const keys = Object.keys(process.env).filter(n => n.length < 40 && !KNOWN.includes(n));
  const nearest = n => KNOWN.map(k => [k, lev(n.toUpperCase(), k)]).sort((a, b) => a[1] - b[1])[0];
  // extra: nur zusammen mit „am nächsten am gesuchten Namen“; strong: eindeutig genug auch ohne (z. B. API_KEY_AHREFS)
  const near = (want, extra, strong) => keys.filter(n => { const [k, dist] = nearest(n); return strong.test(n) || (k === want && (dist <= 3 || extra.test(n))); }).slice(0, 3);
  return {
    ahrefs: AHREFS_KEY ? [] : near("AHREFS_API_KEY", /HREF/i, /HREF.*(KEY|TOKEN)|(KEY|TOKEN).*HREF/i),
    ahrefsEmpty: !AHREFS_KEY && Object.prototype.hasOwnProperty.call(process.env, "AHREFS_API_KEY"),
    pin: PIN ? [] : near("TRACKER_PIN", /^TRACKER(_?P|$)/i, /^TRACKER_?(PIN|PASS|PWD)/i),
    pinEmpty: pinIsEmptyVar(),
    kvPartial: !!KV.partial,
  };
}

async function domainRating(d) {
  const j = await ahrefs("site-explorer/domain-rating", { target: d, date: today() });
  const v = j.domain_rating && j.domain_rating.domain_rating;
  return typeof v === "number" ? Math.round(v * 10) / 10 : 0;
}

const num = v => (typeof v === "number" && isFinite(v) ? v : null);
const isRoot = s => typeof s === "string" && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) && s.length <= 120;
const rootOf = host => {
  const h = String(host || "").toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  const p = h.split(".");
  if (p.length <= 2) return h;
  return p.slice(/\.(co|com|net|org|gov|edu|ac|or|ne|go|gv)\.[a-z]{2}$/.test(h) ? -3 : -2).join(".");
};

// Ahrefs-Zeilen (aggregation=1_per_domain) → kompakte Zeilen, eine pro Root-Domain
function toRows(list, target, exclude, prev) {
  const best = new Map();
  const skip = new Set([rootOf(target), ...exclude.map(rootOf)]);
  for (const b of list || []) {
    let d = String(b.root_name_source || "").toLowerCase();
    if (!isRoot(d)) { try { d = rootOf(new URL(b.url_from).hostname); } catch (e) { continue; } }
    if (!isRoot(d) || skip.has(d)) continue;
    const row = [
      d,
      Math.round((num(b.domain_rating_source) || 0) * 10) / 10,
      num(b.traffic_domain) === null ? -1 : Math.round(b.traffic_domain),
      b.is_dofollow === true ? 1 : b.is_dofollow === false ? 0 : -1,
      b.is_spam ? 1 : 0,
      typeof b.url_from === "string" && /^https?:\/\//i.test(b.url_from) ? b.url_from.slice(0, 600) : "",
      0,
    ];
    const old = best.get(d);
    // bevorzugt: dofollow, dann mehr Traffic, dann höheres DR
    if (!old || row[3] > old[3] || (row[3] === old[3] && (row[2] > old[2] || (row[2] === old[2] && row[1] > old[1])))) {
      if (old) { row[4] = row[4] || old[4]; }
      best.set(d, row);
    } else if (row[4]) old[4] = 1;
  }
  const rows = [...best.values()];
  if (prev && prev.size) for (const r of rows) r[6] = prev.has(r[0]) ? 0 : 1;
  rows.sort((a, b) => b[1] - a[1] || b[2] - a[2]);
  return rows;
}

async function ownLinks(store) {
  const j = await ahrefs("site-explorer/all-backlinks", {
    target: store, mode: "subdomains", history: "live", aggregation: "1_per_domain",
    select: "root_name_source", limit: OWN_ROWS, timeout: 40,
  });
  const set = new Set();
  for (const b of j.backlinks || []) { const d = String(b.root_name_source || "").toLowerCase(); if (isRoot(d) && rootOf(d) !== rootOf(store)) set.add(d); }
  return [...set];
}

/* ---------- Validierung ---------- */

function normDomain(raw) {
  let s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = "http://" + s;
  try {
    const h = new URL(s).hostname.replace(/^www\./, "").replace(/\.$/, "");
    return isRoot(h) && h.length <= 100 ? h : "";
  } catch (e) { return ""; }
}
const isIso = s => typeof s === "string" && !isNaN(Date.parse(s));

function cleanRow(r) {
  if (!Array.isArray(r) || !isRoot(r[0])) return null;
  const dr = Number(r[1]), tr = Number(r[2]);
  return [
    r[0],
    isFinite(dr) ? Math.min(100, Math.max(0, Math.round(dr * 10) / 10)) : 0,
    isFinite(tr) && tr >= 0 ? Math.round(tr) : -1,
    r[3] === 1 || r[3] === 0 ? r[3] : -1,
    r[4] === 1 ? 1 : 0,
    typeof r[5] === "string" && /^https?:\/\//i.test(r[5]) ? r[5].slice(0, 600) : "",
    r[6] === 1 ? 1 : 0,
  ];
}

function cleanMeta(m, d, n) {
  return {
    d,
    dr: Math.min(100, Math.max(0, Number(m && m.dr) || 0)),
    at: m && isIso(m.at) ? m.at : new Date().toISOString(),
    n,
    src: m && m.src === "api" ? "api" : "csv",
    tr: !!(m && m.tr),
  };
}

/* ---------- Speicher-Helfer ---------- */

// Papierkorb kürzen: höchstens TRASH_MAX Einträge, höchstens TRASH_DAYS alt; Daten herausgefallener Einträge löschen
async function saveTrash(trash, list) {
  const cut = Date.now() - TRASH_DAYS * 864e5;
  const kept = [], gone = [];
  for (const x of trash) (kept.length < TRASH_MAX && Date.parse(x.rm || 0) >= cut ? kept : gone).push(x);
  for (const x of gone) if (!list.some(m => sameRows(m, x))) await dropRows(x);
  await setJSON(K_TRASH, kept);
  return kept;
}

// Neue Zeilen zuerst unter einer neuen Generation speichern, dann umschalten, dann alte Daten löschen
async function putCompetitor(meta, rows) {
  const gen = newGen();
  const pre = await getJSON(K_LIST, []);
  if (!pre.some(x => x.d === meta.d) && pre.length >= MAX_COMPS) { const e = new Error("limit"); e.code = "limit"; throw e; }
  const ch = await saveRows(meta.d, rows, gen);
  const full = Object.assign({}, meta, { ch, gen });
  const stale = [];
  let switched = false;   // ab hier zeigt die Liste auf die neuen Zeilen: die dürfen dann nicht mehr gelöscht werden
  try {
    await withLock(redis, "comps", async () => {
      const list = await getJSON(K_LIST, []);
      const old = list.find(x => x.d === meta.d);
      if (!old && list.length >= MAX_COMPS) { const e = new Error("limit"); e.code = "limit"; throw e; }
      const trash = await getJSON(K_TRASH, []);
      const binned = trash.find(x => x.d === meta.d);
      const hidden = await getJSON(K_HIDDEN, []);
      if (binned) stale.push(binned);
      if (old) stale.push(old);
      await setJSON(K_LIST, old ? list.map(x => (x.d === meta.d ? full : x)) : list.concat(full));
      switched = true;
      if (binned) await setJSON(K_TRASH, trash.filter(x => x.d !== meta.d));
      if (hidden.includes(meta.d)) await setJSON(K_HIDDEN, hidden.filter(x => x !== meta.d));
    });
  } catch (e) {
    if (!switched) { await dropRows(full).catch(() => {}); throw e; }
    // die Liste zeigt schon auf die neuen Zeilen: nichts löschen (alte Daten bleiben höchstens als Reste liegen)
    return full;
  }
  for (const m of stale) if (!sameRows(m, full)) await dropRows(m).catch(() => {});
  return full;
}

const publicMeta = m => ({ d: m.d, dr: m.dr, at: m.at, n: m.n, src: m.src, tr: !!m.tr });

async function readOwn() {
  const flat = (await redis(["HGETALL", K_OWN])) || [];
  const own = {};
  for (let i = 0; i < flat.length; i += 2) { try { own[flat[i]] = JSON.parse(flat[i + 1]); } catch (e) {} }
  return own;
}

function sendErr(res, e) {
  if (e instanceof AhrefsError) {
    const code = e.status === 401 || e.status === 403 ? "ahrefs_auth" : e.status === 429 ? "ahrefs_rate" : e.status === 402 ? "ahrefs_units" : e.status === 0 ? "ahrefs_down" : "ahrefs";
    return res.status(502).json({ error: code, status: e.status, detail: e.message });
  }
  if (e && e.code === "limit") return res.status(409).json({ error: "limit", max: MAX_COMPS });
  res.setHeader("Retry-After", "5");
  return res.status(503).json({ error: "storage", retry: true });
}

/* ---------- Handler ---------- */

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const caps = { ahrefs: !!AHREFS_KEY, pin: !!PIN, maxRows: MAX_ROWS, cost: { row: COST_ROW, traffic: COST_TRAFFIC }, hints: envHints() };

  try {
    if (req.method === "GET") {
      const q = req.query || {};
      if (q.test === "ahrefs") {   // Schlüssel-Test: ohne PIN, kostet keine Units, verrät nur die übrigen Units
        if (!AHREFS_KEY) return res.status(200).json({ ok: false, error: "nokey", hints: caps.hints });
        try { return res.status(200).json({ ok: true, left: await limitsLeft() }); }
        catch (e) {
          const s = e instanceof AhrefsError ? e.status : 0;
          return res.status(200).json({ ok: false, status: s, error: s === 401 || s === 403 ? "ahrefs_auth" : s === 402 ? "ahrefs_units" : s === 429 ? "ahrefs_rate" : s === 0 ? "ahrefs_down" : "ahrefs" });
        }
      }
      if (q.d) {
        if (!hasKV()) return res.status(404).json({ error: "nodb" });
        const d = normDomain(q.d);
        const meta = (await getJSON(K_LIST, [])).find(x => x.d === d);
        if (!meta) return res.status(404).json({ error: "unknown" });
        const rows = await loadRows(meta);
        if (!rows) { res.setHeader("Retry-After", "5"); return res.status(503).json({ error: "storage", retry: true }); }
        if (q.v && q.v === meta.at) res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
        return res.status(200).json({ d, at: meta.at, rows });
      }
      if (!hasKV()) return res.status(200).json(Object.assign({ configured: false }, caps));
      const [list, hidden, overFlat, own, trash] = await Promise.all([getJSON(K_LIST, []), getJSON(K_HIDDEN, []), redis(["HGETALL", K_OVER]), readOwn(), getJSON(K_TRASH, [])]);
      const over = {};
      for (let i = 0; i < (overFlat || []).length; i += 2) over[overFlat[i]] = overFlat[i + 1] === "1" ? 1 : 0;
      return res.status(200).json(Object.assign({ configured: true, list: list.map(publicMeta), hidden, over, own, trash: trash.map(x => Object.assign(publicMeta(x), { rm: x.rm })) }, caps));
    }

    if (req.method !== "POST") { res.setHeader("Allow", "GET, POST"); return res.status(405).json({ error: "method" }); }
    if (await guardWrite(req, res, redis)) return;
    const body = parseBody(req);
    const action = body.action;

    if (action === "preview" || action === "pull") {
      if (!AHREFS_KEY) return res.status(400).json({ error: "nokey" });
      const d = normDomain(body.domain);
      if (!d) return res.status(400).json({ error: "domain" });

      if (action === "preview") {
        const [dr, stats, left] = await Promise.all([
          domainRating(d),
          ahrefs("site-explorer/backlinks-stats", { target: d, date: today(), mode: "subdomains" }),
          unitsLeft(),
        ]);
        const m = stats.metrics || {};
        return res.status(200).json({ d, dr, rd: m.live_refdomains || 0, bl: m.live || 0, left, ...caps });
      }

      // pull
      const traffic = body.traffic !== false;
      const limit = Math.min(Math.max(parseInt(body.limit, 10) || MAX_ROWS, 1), MAX_ROWS);
      const stores = (Array.isArray(body.stores) ? body.stores : []).map(normDomain).filter(Boolean).slice(0, MAX_STORES);
      const exclude = (Array.isArray(body.exclude) ? body.exclude : []).map(normDomain).filter(Boolean).slice(0, 40);

      let prev = null, list = [];
      if (hasKV()) {
        list = await getJSON(K_LIST, []);
        const old = list.find(x => x.d === d);
        if (!old && list.length >= MAX_COMPS) return res.status(409).json({ error: "limit", max: MAX_COMPS });
        if (old) { const r = await loadRows(old); if (r) prev = new Set(r.map(x => x[0])); }
      }

      const select = ["url_from", "root_name_source", "domain_rating_source", "is_dofollow", "is_spam"];
      if (traffic) select.push("traffic_domain");
      const [bl, dr, ...ownRes] = await Promise.all([
        ahrefs("site-explorer/all-backlinks", {
          target: d, mode: "subdomains", history: "live", aggregation: "1_per_domain",
          select: select.join(","), order_by: "domain_rating_source:desc", limit, timeout: 40,
        }),
        domainRating(d).catch(() => 0),
        ...stores.map(s => ownLinks(s).then(list => ({ s, list })).catch(() => null)),
      ]);
      const raw = bl.backlinks || [];
      const rows = toRows(raw, d, stores.concat(exclude), prev);
      const meta = { d, dr, at: new Date().toISOString(), n: rows.length, src: "api", tr: traffic };
      const own = {};
      for (const o of ownRes) if (o) own[o.s] = { at: meta.at, list: o.list };

      const leftP = unitsLeft();   // parallel zum Speichern, damit die 60 s Laufzeit reichen
      let saved = false;
      if (hasKV()) {
        await putCompetitor(meta, rows);
        for (const [s, v] of Object.entries(own)) await redis(["HSET", K_OWN, s, JSON.stringify(v)]);
        saved = true;
      }
      const left = await leftP;
      return res.status(200).json({ meta, rows, own, saved, left, more: raw.length >= limit && limit >= MAX_ROWS });
    }

    if (!hasKV()) return res.status(400).json({ error: "nodb" });

    if (action === "import") {
      const d = normDomain(body.meta && body.meta.d);
      if (!d) return res.status(400).json({ error: "domain" });
      const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, MAX_ROWS).map(cleanRow).filter(Boolean);
      const meta = await putCompetitor(cleanMeta(body.meta, d, rows.length), rows);
      return res.status(200).json({ meta: publicMeta(meta) });
    }

    if (action === "remove") {
      const d = normDomain(body.domain);
      if (!d) return res.status(400).json({ error: "domain" });
      return await withLock(redis, "comps", async () => {
        const list = await getJSON(K_LIST, []);
        const old = list.find(x => x.d === d);
        if (old) {
          const rest = list.filter(x => x.d !== d);
          await setJSON(K_LIST, rest);
          const trash = await getJSON(K_TRASH, []);
          await saveTrash([Object.assign({}, old, { rm: new Date().toISOString() })].concat(trash.filter(x => x.d !== d)), rest);
        }
        // vorgegebener Wettbewerber aus dem Stand (auch wenn er aktualisiert war: snap): ausblenden, sonst käme der alte Stand zurück
        if (!old || body.snap === true) {
          const hidden = await getJSON(K_HIDDEN, []);
          if (!hidden.includes(d)) await setJSON(K_HIDDEN, hidden.concat(d).slice(-200));
        }
        return res.status(200).json({ ok: true });
      });
    }

    if (action === "restore") return await withLock(redis, "comps", async () => {   // aus dem Papierkorb zurückholen – ohne neuen Ahrefs-Abruf
      const d = normDomain(body.domain);
      const trash = await getJSON(K_TRASH, []);
      const e = trash.find(x => x.d === d);
      if (!e) return res.status(404).json({ error: "unknown" });
      const list = await getJSON(K_LIST, []);
      if (!list.some(x => x.d === d)) {
        if (list.length >= MAX_COMPS) return res.status(409).json({ error: "limit", max: MAX_COMPS });
        const meta = Object.assign({}, e); delete meta.rm;
        await setJSON(K_LIST, list.concat(meta));
      }
      await setJSON(K_TRASH, trash.filter(x => x.d !== d));
      const hidden = await getJSON(K_HIDDEN, []);
      if (hidden.includes(d)) await setJSON(K_HIDDEN, hidden.filter(x => x !== d));
      return res.status(200).json({ meta: publicMeta(e) });
    });

    if (action === "purge") return await withLock(redis, "comps", async () => {     // endgültig löschen
      const d = normDomain(body.domain);
      const trash = await getJSON(K_TRASH, []);
      const e = trash.find(x => x.d === d);
      if (e) { await setJSON(K_TRASH, trash.filter(x => x.d !== d)); if (!(await getJSON(K_LIST, [])).some(m => sameRows(m, e))) await dropRows(e); }
      return res.status(200).json({ ok: true });
    });

    if (action === "unhide") return await withLock(redis, "comps", async () => {
      const d = normDomain(body.domain);
      await setJSON(K_HIDDEN, (await getJSON(K_HIDDEN, [])).filter(x => x !== d));
      return res.status(200).json({ ok: true });
    });

    if (action === "spam") {
      const d = String(body.domain || "").toLowerCase();
      if (!isRoot(d)) return res.status(400).json({ error: "domain" });
      if (body.value === 1 || body.value === 0) await redis(["HSET", K_OVER, d, String(body.value)]);
      else await redis(["HDEL", K_OVER, d]);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: "bad request" });
  } catch (e) {
    return sendErr(res, e);
  }
};
