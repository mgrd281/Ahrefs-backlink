# KARINEX Backlink-Tracker

Statische Seite (`index.html`) + zwei Vercel-Funktionen:

- `api/marks.js` – speichert die Haken (welcher Shop ist auf welcher Seite eingetragen) und die Liste der eigenen Shops.
- `api/competitors.js` – Wettbewerber hinzufügen und **alle** ihre Backlinks über die Ahrefs API abrufen.

## Deploy auf Vercel
1. Ordner in ein GitHub-Repo hochladen (oder `npx vercel` im Ordner ausführen).
2. Auf vercel.com: **Add New → Project →** Repo importieren → **Deploy** (keine Build-Einstellungen nötig).
3. Die App funktioniert jetzt schon (Haken werden dann nur im jeweiligen Browser gespeichert).
   Alles Weitere zeigt die App selbst unter **„Einrichtung“** (oben rechts, z. B. „Einrichtung 1/3“) – mit Schritt-für-Schritt-Anleitung,
   Kopier-Knöpfen für die Variablennamen und einem Test-Knopf:
   - **Wettbewerber automatisch laden:** *Settings → Environment Variables →* `AHREFS_API_KEY` = API-Schlüssel aus Ahrefs
     (*Account settings → API keys*, https://app.ahrefs.com/account/api-keys). Ein vertippter Name (z. B. `AHREFS_PI_KEY`) wird erkannt und angezeigt.
   - **Abgleich zwischen Geräten:** *Storage → Create Database → Upstash (Redis)* → mit dem Projekt verbinden. Haken, Shops und Wettbewerber,
     die vorher nur im Browser lagen, werden beim ersten Laden automatisch übernommen.
   - **Passwort (empfohlen, sobald der Ahrefs-Schlüssel gesetzt ist):** `TRACKER_PIN` = eigenes Passwort. Dann kann nur ändern
     und Ahrefs-Guthaben verbrauchen, wer es kennt.
4. Nach jeder Änderung an den Variablen: *Deployments → ⋯ → Redeploy*.

Sprache: `/#ar` (Arabisch) oder `/#de` (Deutsch). Beim ersten Öffnen erklärt „So funktioniert’s“ die drei Begriffe.

## Bedienung
- **Meine Shops** (grüne Karte): oben auswählen, für welchen Shop gerade eingetragen wird. „Bearbeiten“ öffnet
  **„Meine Shops & Wettbewerber“** – ein Fenster mit zwei Reitern:
  - Shops hinzufügen, **löschen** (mit Bestätigung, 10 Sekunden rückgängig, danach unter „Zuletzt gelöscht“ zurückholbar –
    die Haken eines gelöschten Shops bleiben gespeichert) und **zu den Wettbewerbern verschieben**.
  - Wettbewerber hinzufügen, aktualisieren, **löschen** (Papierkorb „Gelöscht“: die letzten 5, 30 Tage, ohne neuen Abruf zurückholbar)
    und **zu den eigenen Shops verschieben**.
  - Wird eine Domain in die falsche Liste getippt, zeigt die App das sofort an und bietet das Verschieben mit einem Klick an.
- **Wettbewerber hinzufügen:** Domain eingeben → **Prüfen** → Anzahl der Seiten, Anteil am restlichen Ahrefs-Guthaben →
  **Laden**. Ohne API-Schlüssel: Bericht in Ahrefs öffnen (Link in der App), als CSV exportieren und ins Fenster ziehen.
- **Liste:** Offen / Erledigt ✓ / Alle, Suche, „Filtern & sortieren“ (Stärke, neue Seiten, mehrere Wettbewerber,
  „schon gelistet“, „Ausgeblendet (Spam)“). Ein Klick auf eine Zeile zeigt Details (Stärke, Besucher, Link-Art,
  Seiten der Wettbewerber, Link kopieren, als Spam ausblenden). Abgehakte Zeilen bleiben bis zum nächsten Filterwechsel sichtbar.
- Rückgängig: Knopf in der Meldung unten oder ⌘Z / Strg+Z (Meldung pausiert, solange die Maus darauf liegt).

## Technik
Optionale Variable: `AHREFS_MAX_ROWS` (Standard 20000, höchstens 25000) begrenzt die Seiten pro Abruf.

Redis-Schlüssel:
- `tracker:marks` (Hash: Domain → `{Shop: ISO-Datum}`) – wird von Shop-Änderungen nie berührt.
- `tracker:stores:v2` = `{"v":2,"list":[…],"removed":[{"d","at","i"}],"at":ISO}` – vollständige Shop-Liste (ein reines Array der Vorversion wird weiter gelesen);
  `tracker:stores` spiegelt die Liste für ältere geöffnete Seiten.
- `tracker:comps`, `tracker:bl:<domain>:<n>` (Zeilen in Blöcken), `tracker:comps:hidden`, `tracker:comps:trash`, `tracker:spam`, `tracker:own`.

API:
- `POST /api/marks` `{storeOp:"add"|"remove"|"restore", domain, seed?, index?}` – einzelne Shop-Änderung (Geräte überschreiben sich nicht);
  `{storeList}` – ganze Liste; `{stores}` – alte Form (fügt hinzu, holt Gelöschtes nie zurück); `{batch}` – Haken zusammenführen (nur ergänzen);
  `{domain, marks}` – Haken einer Seite.
- `POST /api/marks` `{domain, store, at|null}` – ein einzelner Haken; der Server führt ihn mit den Haken der anderen Shops zusammen.
- `GET /api/competitors?test=ahrefs` – prüft den Schlüssel (ohne PIN, ohne Units) und meldet die übrigen Units.
- Alle POSTs: nur `Content-Type: application/json`, keine Anfragen fremder Seiten; mit `TRACKER_PIN` zusätzlich der Header
  `X-Tracker-Pin` (arabische Ziffern und Leerzeichen am Rand werden angeglichen, nach 10 Fehlversuchen 15 Minuten Sperre).
- Wettbewerber-Zeilen werden je Abruf unter einer neuen Generation gespeichert (`tracker:bl:<domain>:<gen>:<n>`);
  ein abgebrochener Abruf beschädigt die vorhandenen Daten nicht.
- Fällt der Server aus, nachdem der Abgleich schon lief, zeigt die Seite den letzten abgeglichenen Stand von Haken, Shops und Wettbewerbern
  (nur lesen, im Browser zwischengespeichert) und versucht es weiter. Meldet der Server dagegen „keine Datenbank“, gilt wieder der Browser-Stand.
- Wird ein Shop zu den Wettbewerbern verschoben, merkt sich die Seite das: Wird sie während des Abrufs geschlossen, wird das Verschieben beim nächsten Öffnen abgeschlossen.
- `POST /api/competitors` `{action: "preview" | "pull" | "import" | "remove" | "restore" | "purge" | "unhide" | "spam", …}`.
  `remove` mit `snap: true` (vorgegebener Wettbewerber) blendet ihn zusätzlich aus, damit nach dem Löschen eines aktualisierten Stands nicht der alte Stand zurückkommt.
