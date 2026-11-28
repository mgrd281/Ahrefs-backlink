# KARINEX Backlink-Tracker

Statische Seite (`index.html`) + zwei Vercel-Funktionen:

- `api/marks.js` – speichert die Haken (welcher Shop ist auf welcher Seite eingetragen).
- `api/competitors.js` – Wettbewerber hinzufügen und **alle** ihre Backlinks über die Ahrefs API abrufen.

## Deploy auf Vercel
1. Ordner in ein GitHub-Repo hochladen (oder `npx vercel` im Ordner ausführen).
2. Auf vercel.com: **Add New → Project →** Repo importieren → **Deploy** (keine Build-Einstellungen nötig).
3. Speichern aktivieren: im Projekt **Storage → Create Database → Upstash (Redis)** → mit dem Projekt verbinden. Vercel setzt die Variablen automatisch.
4. Wettbewerber automatisch abrufen: **Settings → Environment Variables →** `AHREFS_API_KEY` = API-Schlüssel aus Ahrefs (**Account settings → API keys**).
5. Empfohlen, sobald `AHREFS_API_KEY` gesetzt ist: `TRACKER_PIN` = eigene PIN. Dann kann nur speichern und Ahrefs-Units verbrauchen, wer die PIN kennt.
6. **Redeploy**, fertig.

Ohne Datenbank funktioniert die Seite auch, speichert Haken und Wettbewerber dann aber nur im jeweiligen Browser.
Sprache: `/#ar` (Arabisch) oder `/#de` (Deutsch).

## Wettbewerber hinzufügen
Oben bei „Wettbewerber“ auf **+ Wettbewerber** klicken (oder das Regler-Symbol für die Verwaltung).

1. Domain oder Shop-URL eingeben → **Prüfen**. Angezeigt werden DR, Anzahl verweisender Domains, Backlinks,
   die geschätzten Kosten in API-Units und die Units, die diesen Monat noch übrig sind.
2. Auswählen: alle Domains oder nur die stärksten (Top 500/1000/…), mit oder ohne Besucherzahlen
   (Besucherzahlen kosten bei Ahrefs 3× so viel: 15 statt 5 Units pro Domain).
3. **Abrufen**. Die Seite holt einen Link pro verweisender Domain (stärkste zuerst), sortiert Spam aus
   (Ahrefs-Spam-Kennzeichen + Muster wie Linkfarmen) und markiert, was der eigene Shop schon hat.
   Das Fenster darf währenddessen geschlossen werden.
4. Ergebnis: neue Chancen, starke Chancen (DR 30+), Überschneidungen mit anderen Wettbewerbern, Spam.
   **Chancen anzeigen** filtert die Liste auf diesen Wettbewerber.

Weitere Funktionen:
- **Aktualisieren** (↻) holt die Daten erneut; neu hinzugekommene Domains bekommen das Etikett „Neu“ und einen eigenen Filter.
- **Entfernen** lässt sich 8 Sekunden lang rückgängig machen; entfernte Stand-Wettbewerber lassen sich wiederherstellen.
- **Spam-Korrektur**: ⊘ an einer Zeile verschiebt sie in „Spam“, dort holt „Kein Spam“ sie zurück.
- Filter **Bei mehreren Wettbewerbern** und Sortierung **Mehrere Wettbewerber zuerst**: Seiten, die mehrere Wettbewerber verlinken, sind meist die besten Chancen.
- **Ohne API-Schlüssel**: in Ahrefs Site Explorer → Backlinks („One link per domain“) oder Referring domains als CSV exportieren
  und die Datei in das Fenster ziehen. UTF-16- und UTF-8-Exporte werden erkannt.

Optionale Variable: `AHREFS_MAX_ROWS` (Standard 20000, höchstens 25000) begrenzt die Domains pro Abruf.
Gespeichert wird in Upstash unter `tracker:comps`, `tracker:bl:<domain>:<n>`, `tracker:spam`, `tracker:own`.
