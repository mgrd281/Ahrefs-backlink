// Speichert die Haken (welcher Shop ist auf welcher Seite eingetragen) und die Liste der eigenen Shops in Upstash Redis.
// Benötigt die Umgebungsvariablen, die Vercel beim Verbinden einer Upstash-Redis-Datenbank setzt:
// KV_REST_API_URL + KV_REST_API_TOKEN  (oder UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN).
// Optional: TRACKER_PIN – wenn gesetzt, darf nur speichern, wer diese PIN eingibt.
//
// GET  → { configured, done: {domain: {shop: ISO}}, stores: [...], storeList?, removedStores, storesAt, pin }
//        storeList = vollständige, geordnete Shop-Liste (inkl. Standard-Shops); fehlt sie, gilt: Standard-Shops + stores.
//        configured:false liefert zusätzlich kvPartial (nur eine der beiden Upstash-Variablen gesetzt).
// POST { storeOp: "add"|"remove"|"restore", domain, seed?, index? } → eine Shop-Änderung (bevorzugt; mehrere Geräte überschreiben sich nicht)
// POST { storeList: [...] }          → vollständige Shop-Liste speichern (gelöschte Shops werden als „zuletzt gelöscht“ vermerkt)
// POST { stores: [...] }             → alte Form aus älteren geöffneten Seiten: darf Shops hinzufügen, holt gelöschte nie zurück
// POST { batch: {domain: {shop: ISO}} } → Haken zusammenführen (einmalig beim Umzug vom Browser in die Datenbank; nur hinzufügen)
// POST { domain, store, at: ISO|null } → einen Haken setzen/entfernen (bevorzugt; Haken anderer Shops bleiben unberührt)
// POST { domain, marks: {shop: ISO} } → alle Haken einer Seite speichern (alte Form)
// Alle POSTs: nur Content-Type application/json, nicht von fremden Seiten; mit TRACKER_PIN zusätzlich X-Tracker-Pin.
//
// tracker:stores:v2 = {"v":2,"list":[...],"removed":[{d,at,i}],"at":ISO}  (ein reines Array aus der Vorversion wird weiter gelesen)
// Shop-Änderungen berühren tracker:marks nie: Haken eines gelöschten Shops bleiben erhalten und erscheinen wieder, wenn er zurückkommt.

const { kvEnv, makeRedis, PIN, guardWrite, withLock, parseBody } = require("./_shared");
const KV = kvEnv();
const URL = KV.url, TOKEN = KV.token;
const HASH = "tracker:marks";
const STORES = "tracker:stores";
const STORES_V2 = "tracker:stores:v2";
const MAX_SHOPS = 20;

const redis = URL && TOKEN ? makeRedis(KV) : null;

const isDomain = s => typeof s === "string" && /^[a-z0-9.-]{3,120}$/i.test(s);
const isIso = s => typeof s === "string" && !isNaN(Date.parse(s));
const cleanList = arr => [...new Set(arr.filter(isDomain).map(s => s.toLowerCase()))].slice(0, MAX_SHOPS);

function readV2(raw) {
  let v;
  try { v = JSON.parse(raw || "null"); } catch (e) { return null; }
  if (Array.isArray(v)) v = { list: v, removed: [] };
  if (!v || !Array.isArray(v.list)) return null;
  const list = cleanList(v.list);
  if (!list.length) return null;
  const removed = (Array.isArray(v.removed) ? v.removed : [])
    .filter(r => r && isDomain(r.d) && !list.includes(String(r.d).toLowerCase()))
    .map(r => ({ d: String(r.d).toLowerCase(), at: isIso(r.at) ? r.at : "", i: Number.isInteger(r.i) ? r.i : null }))
    .slice(0, 30);
  return { list, removed, at: typeof v.at === "string" ? v.at : "" };
}
async function writeV2(s) {
  s.at = new Date().toISOString();
  await redis(["SET", STORES_V2, JSON.stringify({ v: 2, list: s.list, removed: s.removed, at: s.at })]);
  await redis(["SET", STORES, JSON.stringify(s.list)]);   // ältere geöffnete Seiten lesen weiter diese Liste
  return { ok: true, storeList: s.list, removedStores: s.removed, storesAt: s.at };
}
const tomb = (d, i) => ({ d, at: new Date().toISOString(), i });

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!redis) return res.status(200).json({ configured: false, pin: !!PIN, kvPartial: !!KV.partial });

  try {
    if (req.method === "GET") {
      const [flat, rawStores, rawV2] = await Promise.all([redis(["HGETALL", HASH]), redis(["GET", STORES]), redis(["GET", STORES_V2])]);
      const done = {};
      for (let i = 0; i < (flat || []).length; i += 2) {
        try { done[flat[i]] = JSON.parse(flat[i + 1]); } catch (e) {}
      }
      let stores = [];
      try { stores = JSON.parse(rawStores || "[]"); } catch (e) {}
      const v2 = readV2(rawV2);
      return res.status(200).json({
        configured: true, done, stores,
        storeList: v2 ? v2.list : undefined, removedStores: v2 ? v2.removed : [], storesAt: v2 ? v2.at : "",
        pin: !!PIN,
      });
    }

    if (req.method === "POST") {
      if (await guardWrite(req, res, redis)) return;
      const body = parseBody(req);

      // 1) einzelne Shop-Änderung (neue Seiten)
      if (typeof body.storeOp === "string") {
        const d = String(body.domain || "").toLowerCase();
        if (!isDomain(d)) return res.status(400).json({ error: "domain" });
        return await withLock(redis, "shops", async () => {
        let s = readV2(await redis(["GET", STORES_V2]));
        if (!s) {   // allererste Änderung: Ausgangsliste = aktuelle Liste der Seite (Standard-Shops + alte Zusatz-Shops)
          let legacy = [];
          try { legacy = JSON.parse((await redis(["GET", STORES])) || "[]"); } catch (e) {}
          const seed = cleanList(Array.isArray(body.seed) ? body.seed : []);
          s = { list: seed.length ? seed : cleanList(Array.isArray(legacy) ? legacy : []), removed: [] };
        }
        const at = s.list.indexOf(d);
        if (body.storeOp === "add" || body.storeOp === "restore") {
          if (at < 0) {
            if (s.list.length >= MAX_SHOPS) return res.status(409).json({ error: "max", max: MAX_SHOPS });
            const gone = s.removed.find(r => r.d === d);
            const want = Number.isInteger(body.index) ? body.index : gone && Number.isInteger(gone.i) ? gone.i : s.list.length;
            s.list.splice(Math.max(0, Math.min(want, s.list.length)), 0, d);
          }
          s.removed = s.removed.filter(r => r.d !== d);
        } else if (body.storeOp === "remove") {
          if (at >= 0) {
            if (s.list.length === 1) return res.status(409).json({ error: "last" });
            s.list.splice(at, 1);
            s.removed = [tomb(d, at)].concat(s.removed.filter(r => r.d !== d)).slice(0, 30);
          }
        } else return res.status(400).json({ error: "op" });
        if (!s.list.length) return res.status(400).json({ error: "seed" });
        return res.status(200).json(await writeV2(s));
        });
      }

      // 2) vollständige Liste (Vorversion / Umzug)
      if (Array.isArray(body.storeList)) {
        const list = cleanList(body.storeList);
        if (!list.length) return res.status(400).json({ error: "empty" });
        return await withLock(redis, "shops", async () => {
          const prev = readV2(await redis(["GET", STORES_V2])) || { list: [], removed: [] };
          let removed = prev.removed.filter(r => !list.includes(r.d));
          prev.list.forEach((d, i) => { if (!list.includes(d)) removed = [tomb(d, i)].concat(removed.filter(r => r.d !== d)); });
          return res.status(200).json(await writeV2({ list, removed: removed.slice(0, 30) }));
        });
      }

      // 3) alte Form {stores} aus älteren geöffneten Seiten: darf hinzufügen, holt gelöschte Shops nie zurück
      if (Array.isArray(body.stores)) return await withLock(redis, "shops", async () => {
        const s = readV2(await redis(["GET", STORES_V2]));
        if (!s) {
          await redis(["SET", STORES, JSON.stringify(cleanList(body.stores))]);
          return res.status(200).json({ ok: true });
        }
        const add = cleanList(body.stores).filter(d => !s.list.includes(d) && !s.removed.some(r => r.d === d));
        if (add.length) { s.list = cleanList(s.list.concat(add)); return res.status(200).json(await writeV2(s)); }
        return res.status(200).json({ ok: true, storeList: s.list, removedStores: s.removed, storesAt: s.at });
      });

      // 4) Haken zusammenführen (Umzug aus dem Browser). Vorhandene Haken bleiben; es wird nur ergänzt.
      if (body.batch && typeof body.batch === "object" && !Array.isArray(body.batch)) {
        const flat = (await redis(["HGETALL", HASH])) || [];
        const have = {};
        for (let i = 0; i < flat.length; i += 2) { try { have[flat[i]] = JSON.parse(flat[i + 1]) || {}; } catch (e) {} }
        const args = [];
        for (const d of Object.keys(body.batch).filter(isDomain).slice(0, 3000)) {
          const cur = have[d] || {}, merged = Object.assign({}, cur);
          for (const [s, at] of Object.entries(body.batch[d] || {})) if (isDomain(s) && isIso(at) && !merged[s]) merged[s] = at;
          if (Object.keys(merged).length > Object.keys(cur).length) args.push(d, JSON.stringify(merged));
        }
        if (args.length) await redis(["HSET", HASH, ...args]);
        return res.status(200).json({ ok: true, n: args.length / 2 });
      }

      // 5) ein Haken (eine Seite, ein Shop) – zusammengeführt mit den Haken anderer Shops
      if (isDomain(body.domain) && typeof body.store === "string" && "at" in body) {
        const d = body.domain.toLowerCase(), st = body.store.toLowerCase();
        if (!isDomain(st) || (body.at !== null && !isIso(body.at))) return res.status(400).json({ error: "bad request" });
        return await withLock(redis, "mark:" + d, async () => {
          let cur = {};
          try { cur = JSON.parse((await redis(["HGET", HASH, d])) || "{}") || {}; } catch (e) {}
          if (body.at) cur[st] = body.at; else delete cur[st];
          if (Object.keys(cur).length) await redis(["HSET", HASH, d, JSON.stringify(cur)]);
          else await redis(["HDEL", HASH, d]);
          return res.status(200).json({ ok: true, marks: cur });
        });
      }

      // 6) alle Haken einer Seite (alte Form)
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
    res.setHeader("Retry-After", "5");
    return res.status(503).json({ error: "storage", retry: true });
  }
};
