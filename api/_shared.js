// Gemeinsame Helfer für api/marks.js und api/competitors.js.
// Dateien mit „_“ am Anfang werden von Vercel nicht als eigene Funktion veröffentlicht.

const crypto = require("crypto");

// Upstash-Variablen finden – auch mit Präfix (z. B. STORAGE_KV_REST_API_URL, wenn bei der Verbindung ein Präfix gewählt wurde)
function kvEnv() {
  const env = process.env;
  if (env.KV_REST_API_URL && env.KV_REST_API_TOKEN) return { url: env.KV_REST_API_URL, token: env.KV_REST_API_TOKEN };
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) return { url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN };
  for (const k of Object.keys(env)) {
    const m = k.match(/^(.+_)KV_REST_API_URL$/) || k.match(/^(.+_)UPSTASH_REDIS_REST_URL$/);
    if (!m) continue;
    const tk = k.replace(/URL$/, "TOKEN");
    if (env[k] && env[tk]) return { url: env[k], token: env[tk] };
  }
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL, token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  return { url, token, partial: !!url !== !!token };
}

function makeRedis({ url, token }) {
  return async function redis(cmd) {
    const r = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(cmd),
    });
    if (!r.ok) throw new Error(`redis ${r.status}`);
    return (await r.json()).result;
  };
}

// PIN: gleiche Schreibweise auf beiden Seiten (arabisch-indische Ziffern → 0–9, Leerzeichen/Zeilenende weg)
const normPin = s => String(s || "").normalize("NFKC")
  .replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x660))
  .replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 0x6F0))
  .trim();
const PIN = normPin(process.env.TRACKER_PIN);
const pinIsEmptyVar = () => Object.prototype.hasOwnProperty.call(process.env, "TRACKER_PIN") && !PIN;
const sha = s => crypto.createHash("sha256").update(s).digest();
function headerPin(req) {
  let v = String(req.headers["x-tracker-pin"] || "");
  try { v = decodeURIComponent(v); } catch (e) {}
  return normPin(v);
}
const clientIp = req => String(req.headers["x-forwarded-for"] || req.socket && req.socket.remoteAddress || "?").split(",")[0].trim().slice(0, 64);

// Schreibzugriffe prüfen: nur JSON, nicht von fremden Seiten, PIN (mit Sperre nach 10 Fehlversuchen für 15 Minuten).
// Gibt true zurück, wenn die Antwort schon gesendet wurde.
async function guardWrite(req, res, redis) {
  const ct = String(req.headers["content-type"] || "");
  if (!/^application\/json/i.test(ct)) { res.status(415).json({ error: "type" }); return true; }
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") { res.status(403).json({ error: "origin" }); return true; }
  if (!PIN) return false;
  const key = `tracker:pinfail:${clientIp(req)}`;
  let fails = 0;
  if (redis) { try { fails = parseInt(await redis(["GET", key]), 10) || 0; } catch (e) {} }
  if (fails >= 10) { res.status(429).json({ error: "pinlock" }); return true; }
  const ok = crypto.timingSafeEqual(sha(headerPin(req)), sha(PIN));
  if (!ok) {
    if (redis) { try { await redis(["INCR", key]); await redis(["EXPIRE", key, 900]); } catch (e) {} }
    res.status(401).json({ error: "pin" });
    return true;
  }
  return false;
}

// Einfache Sperre, damit sich gleichzeitige Änderungen derselben Liste nicht überschreiben
async function withLock(redis, name, fn) {
  const key = `tracker:lock:${name}`, token = crypto.randomBytes(8).toString("hex");
  let got = false;
  for (let i = 0; i < 40 && !got; i++) {
    got = (await redis(["SET", key, token, "NX", "PX", 8000])) === "OK";
    if (!got) await new Promise(r => setTimeout(r, 150));
  }
  try { return await fn(); }
  finally { if (got) { try { if ((await redis(["GET", key])) === token) await redis(["DEL", key]); } catch (e) {} } }
}

function parseBody(req) {
  const b = req.body;
  return b && typeof b === "object" && !Array.isArray(b) ? b : {};
}

module.exports = { kvEnv, makeRedis, normPin, PIN, pinIsEmptyVar, guardWrite, withLock, parseBody };
