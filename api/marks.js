// Speichert die Haken (welcher Shop ist auf welcher Seite eingetragen), Status/Notizen je Shop und die Liste der eigenen Shops in Upstash Redis.
// Benötigt die Umgebungsvariablen, die Vercel beim Verbinden einer Upstash-Redis-Datenbank setzt:
// KV_REST_API_URL + KV_REST_API_TOKEN  (oder UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN).
// Optional: TRACKER_PIN – wenn gesetzt, darf nur speichern, wer diese PIN eingibt.
//
// GET  → { configured, done: {domain: {shop: ISO}}, status: {domain: {shop: {st, n, at}}}, stores, storeList?, colors, pin }
//        storeList = vollständige, geordnete Shop-Liste (inkl. Standard-Shops); fehlt sie, gilt: Standard-Shops + stores.
//        colors = feste Farbnummer je Shop, damit sich Farben beim Löschen/Umsortieren nicht verschieben.
// POST { domain, store, at }          → einen Haken setzen (at = ISO) oder entfernen (at = null). Andere Shops bleiben unberührt.
// POST { domain, store, status }      → Status eines Shops: { st: "wait" | "no" | "", n: "Notiz" } oder null zum Löschen.
// POST { storeList: [...], colors?, base: [...] } → Änderung der Shop-Liste: was gegenüber base hinzugefügt, gelöscht oder verschoben wurde,
//                                       wird auf die aktuell gespeicherte Liste angewendet (Shops, die andere inzwischen angelegt haben, bleiben).
// POST { storeList: [...], colors? }  → alte Form ohne base: vollständige Shop-Liste ersetzen (1–20 Domains)
// POST { stores: [...] }              → alte Form: nur zusätzliche Shops (für ältere geöffnete Seiten)
// POST { domain, marks: {shop: ISO} } → alte Form: alle Haken einer Seite ersetzen (für ältere geöffnete Seiten)

const URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const PIN = process.env.TRACKER_PIN || "";
const HASH = "tracker:marks";
const STATUS = "tracker:status";
const STORES = "tracker:stores";
const STORES_V2 = "tracker:stores:v2";
const COLORS = "tracker:stores:colors";
const NOTE_MAX = 200;
const DEFAULT_STORES = ["karinex.de", "softwarekey.de"];   // die festen Shops der Seite (gilt, solange keine storeList gespeichert ist)

async function redis(cmd) {
  const r = await fetch(URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  if (!r.ok) { const e = new Error(`redis ${r.status}`); e.status = r.status; throw e; }
  return (await r.json()).result;
}

// Buchstaben aller Schriften, damit auch IDN-Domains wie geldeinfacherklärt.de gespeichert werden können
const isDomain = s => typeof s === "string" && /^[\p{L}\p{M}\p{N}.-]{3,120}$/u.test(s);
const isIso = s => typeof s === "string" && !isNaN(Date.parse(s));
const cleanList = arr => [...new Set(arr.filter(isDomain).map(s => s.toLowerCase()))].slice(0, 20);
const flatToObj = flat => {
  const out = {};
  for (let i = 0; i < (flat || []).length; i += 2) { try { out[flat[i]] = JSON.parse(flat[i + 1]); } catch (e) {} }
  return out;
};
const cleanNote = n => (typeof n === "string" ? n.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, NOTE_MAX) : "");
function cleanColors(c, list) {
  const out = {};
  if (!c || typeof c !== "object") return out;
  for (const s of list) { const v = c[s]; if (Number.isInteger(v) && v >= 0 && v < 12) out[s] = v; }
  return out;
}

// Ändert genau einen Schlüssel eines JSON-Objekts in einem Hash-Feld, atomar in Redis (Lua): setzen zwei Personen
// gleichzeitig Haken für verschiedene Shops auf derselben Seite, bleiben beide erhalten. ARGV[3] = JSON-Wert, "" = löschen.
const PATCH_LUA = `-- tracker:patchField v1
local raw = redis.call('HGET', KEYS[1], ARGV[1])
local cur = {}
if raw then
  local ok, v = pcall(cjson.decode, raw)
  if ok and type(v) == 'table' and (next(v) == nil or v[1] == nil) then cur = v end
end
if ARGV[3] == '' then cur[ARGV[2]] = nil else cur[ARGV[2]] = cjson.decode(ARGV[3]) end
if next(cur) == nil then
  redis.call('HDEL', KEYS[1], ARGV[1])
  return '{}'
end
local out = cjson.encode(cur)
redis.call('HSET', KEYS[1], ARGV[1], out)
return out`;

async function patchField(hash, field, key, value) {
  let res;
  try { res = await redis(["EVAL", PATCH_LUA, "1", hash, field, key, value === null ? "" : JSON.stringify(value)]); }
  catch (e) { if (!e.status || e.status >= 500) throw e; }   // Skripte abgelehnt (Redis ohne EVAL): ohne Atomarität weiter
  if (typeof res === "string") {
    let cur = {};
    try { cur = JSON.parse(res); } catch (e) {}
    return cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {};
  }
  let cur = {};
  try { const raw = await redis(["HGET", hash, field]); if (raw) cur = JSON.parse(raw) || {}; } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
  if (typeof cur !== "object" || Array.isArray(cur)) cur = {};
  if (value === null) delete cur[key]; else cur[key] = value;
  if (Object.keys(cur).length) await redis(["HSET", hash, field, JSON.stringify(cur)]);
  else await redis(["HDEL", hash, field]);
  return cur;
}

// Gespeicherte Shop-Liste wie beim GET: storeList, sonst Standard-Shops + alte Zusatzliste.
function currentList(rawV2, rawStores) {
  try { const v = JSON.parse(rawV2 || "null"); if (Array.isArray(v) && v.length) { const l = cleanList(v); if (l.length) return l; } } catch (e) {}
  let extra = [];
  try { const v = JSON.parse(rawStores || "[]"); if (Array.isArray(v)) extra = v; } catch (e) {}
  return cleanList(DEFAULT_STORES.concat(extra));
}
// Wendet die Änderung base → want (hinzugefügt, gelöscht, verschoben) auf list an. Shops, die base nicht kennt, bleiben an ihrem Platz.
// (Gleiche Regel wie rebaseStores() in der Seite.)
function rebaseStores(base, want, list) {
  if (!want.length) return list.slice();
  let out = list.filter(s => !base.includes(s) || want.includes(s));
  for (const s of want) if (!base.includes(s) && !out.includes(s)) {   // neu: vor den nächsten bekannten Nachbarn, sonst ans Ende
    const next = want.slice(want.indexOf(s) + 1).find(x => out.includes(x));
    if (next) out.splice(out.indexOf(next), 0, s); else out.push(s);
  }
  if (base.filter(s => want.includes(s)).join() !== want.filter(s => base.includes(s)).join()) {
    const known = want.filter(s => out.includes(s));
    let k = 0;
    out = out.map(s => (want.includes(s) ? known[k++] : s));
  }
  return out.length ? out : list.slice();
}
// Gespeicherte Farben behalten; neue Shops bekommen die Farbe der Seite, wenn sie noch frei ist.
function mergeColors(stored, mine, list) {
  const out = {}, used = new Set();
  for (const s of list) { const v = stored && stored[s]; if (Number.isInteger(v) && v >= 0 && v < 12 && !used.has(v)) { out[s] = v; used.add(v); } }
  for (const s of list) if (out[s] === undefined && Number.isInteger(mine[s]) && !used.has(mine[s])) { out[s] = mine[s]; used.add(mine[s]); }
  return out;
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!URL || !TOKEN) return res.status(200).json({ configured: false, pin: !!PIN });

  try {
    if (req.method === "GET") {
      const [flat, statusFlat, rawStores, rawV2, rawColors] = await Promise.all([
        redis(["HGETALL", HASH]), redis(["HGETALL", STATUS]), redis(["GET", STORES]), redis(["GET", STORES_V2]), redis(["GET", COLORS]),
      ]);
      let stores = [], storeList, colors = {};
      try { stores = JSON.parse(rawStores || "[]"); } catch (e) {}
      try { const v = JSON.parse(rawV2 || "null"); if (Array.isArray(v) && v.length) storeList = cleanList(v); } catch (e) {}
      try { colors = JSON.parse(rawColors || "{}") || {}; } catch (e) {}
      return res.status(200).json({ configured: true, done: flatToObj(flat), status: flatToObj(statusFlat), stores, storeList, colors, pin: !!PIN });
    }

    if (req.method === "POST") {
      if (PIN && req.headers["x-tracker-pin"] !== PIN) return res.status(401).json({ error: "pin" });
      let body = req.body || {};
      if (typeof body === "string") { try { body = JSON.parse(body || "{}"); } catch (e) { body = {}; } }

      if (body.pinCheck) return res.status(200).json({ ok: true });

      if (Array.isArray(body.storeList)) {
        let list = cleanList(body.storeList);
        if (!list.length) return res.status(400).json({ error: "empty" });
        let colors = cleanColors(body.colors, list);
        if (Array.isArray(body.base)) {
          const [rawV2, rawStores, rawColors] = await Promise.all([redis(["GET", STORES_V2]), redis(["GET", STORES]), redis(["GET", COLORS])]);
          let stored = {};
          try { stored = JSON.parse(rawColors || "{}") || {}; } catch (e) {}
          list = rebaseStores(cleanList(body.base), list, currentList(rawV2, rawStores)).slice(0, 20);
          colors = mergeColors(stored, colors, list);
        }
        await redis(["SET", STORES_V2, JSON.stringify(list)]);
        await redis(["SET", STORES, JSON.stringify(list)]);   // ältere geöffnete Seiten lesen weiter diese Liste
        if (Object.keys(colors).length) await redis(["SET", COLORS, JSON.stringify(colors)]);
        return res.status(200).json({ ok: true, storeList: list, colors });
      }
      if (Array.isArray(body.stores)) {
        const list = cleanList(body.stores);
        await redis(["SET", STORES, JSON.stringify(list)]);
        return res.status(200).json({ ok: true });
      }
      if (isDomain(body.domain) && isDomain(body.store) && "at" in body) {
        if (body.at !== null && !isIso(body.at)) return res.status(400).json({ error: "at" });
        const marks = await patchField(HASH, body.domain.toLowerCase(), body.store.toLowerCase(), body.at);
        return res.status(200).json({ ok: true, marks });
      }
      if (isDomain(body.domain) && isDomain(body.store) && "status" in body) {
        let v = null;
        if (body.status && typeof body.status === "object") {
          const st = body.status.st === "wait" || body.status.st === "no" ? body.status.st : "";
          const n = cleanNote(body.status.n);
          if (st || n) v = { st, n, at: isIso(body.status.at) ? body.status.at : new Date().toISOString() };
        }
        const status = await patchField(STATUS, body.domain.toLowerCase(), body.store.toLowerCase(), v);
        return res.status(200).json({ ok: true, status });
      }
      if (isDomain(body.domain) && body.marks && typeof body.marks === "object") {
        const marks = {};
        for (const [s, at] of Object.entries(body.marks)) if (isDomain(s) && isIso(at)) marks[s] = at;
        if (Object.keys(marks).length) await redis(["HSET", HASH, body.domain, JSON.stringify(marks)]);
        else await redis(["HDEL", HASH, body.domain]);
        return res.status(200).json({ ok: true });
      }
      return res.status(400).json({ error: "bad request" });
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "method" });
  } catch (e) {
    return res.status(500).json({ error: "storage" });
  }
};
