# KARINEX Backlink-Tracker

Statische Seite (`index.html`) + zwei Vercel-Funktionen:

- `api/marks.js` – speichert die Haken (welcher Shop ist auf welcher Seite eingetragen), Status und Notizen je Shop sowie die Shop-Liste.
- `api/competitors.js` – Wettbewerber hinzufügen und **alle** ihre Backlinks über die Ahrefs API abrufen.

## Deploy auf Vercel
1. Ordner in ein GitHub-Repo hochladen (oder `npx vercel` im Ordner ausführen).
2. Auf vercel.com: **Add New → Project →** Repo importieren → **Deploy** (keine Build-Einstellungen nötig).
3. Speichern aktivieren: im Projekt **Storage → Create Database → Upstash (Redis)** → mit dem Projekt verbinden. Vercel setzt die Variablen automatisch.
4. Wettbewerber automatisch abrufen: **Settings → Environment Variables →** `AHREFS_API_KEY` = API-Schlüssel aus Ahrefs (**Account settings → API keys**).
5. Empfohlen, sobald `AHREFS_API_KEY` gesetzt ist: `TRACKER_PIN` = eigene PIN. Dann kann nur speichern und Ahrefs-Units verbrauchen, wer die PIN kennt.
6. **Redeploy**, fertig.

Ohne Datenbank funktioniert die Seite auch, speichert Haken und Wettbewerber dann aber nur im jeweiligen Browser.
Sprache: `/#ar` (Arabisch) oder `/#de` (Deutsch); die Wahl wird gemerkt.

## Mit der Liste arbeiten
- Oben **„Eintragen für“** den Shop wählen (auch in der mitlaufenden Leiste über das Shop-Feld). Jeder Shop hat eine feste Farbe.
- **Öffnen** ruft die Seite auf. Danach fragt die Zeile direkt: **Erledigt / Wartet auf Freigabe / Nicht möglich / Später**.
- ✓ markiert eine Seite als eingetragen. Die Zeile bleibt an ihrem Platz, bis Filter, Suche, Sortierung, Shop oder Wettbewerber gewechselt werden – so springt beim schnellen Abhaken nichts weg.
- **⋯** an jeder Zeile: Wartet auf Freigabe, Nicht möglich, Notiz (für das Team sichtbar, max. 200 Zeichen), Link kopieren, als Spam markieren.
- Haken für die anderen Shops lassen sich direkt in der Zeile setzen („+ softwarekey“).
- Filter: **Offen / Wartet / Erledigt / Alle**, dazu **Stark (DR 30+)**, **Mehrere Wettbewerber**, **Neu**, **Bei anderem Shop erledigt** und die Ansichten **Schon gelistet**, **Nicht möglich**, **Spam**. Die Auswahl bleibt gespeichert.
- Die Suche versteht auch ganze URLs; findet sie nichts in der aktuellen Ansicht, zeigt sie, wo der Treffer liegt.
- Jede Änderung lässt sich rückgängig machen (Meldung unten oder **Strg/⌘ + Z**, auch mehrfach).
- Tastenkürzel in der Liste: **J/K** bzw. **↓/↑** wechseln die Zeile, **X** abhaken, **O** öffnen, **W** wartet, **N** Notiz, **/** Suche. Abschaltbar unter **So geht's**.

## Shops verwalten
Über **Shops** (Stift-Symbol neben den Shops): hinzufügen, Reihenfolge ändern, entfernen. Beim Entfernen werden die Haken nur ausgeblendet,
nicht gelöscht – wird der Shop wieder hinzugefügt, sind sie wieder da.

## Speichern, offline, PIN
- Änderungen gehen in eine Warteschlange, die auch ein Neuladen übersteht. Ist der Server kurz nicht erreichbar, zeigt die Statusanzeige
  „Offline“ bzw. die Anzahl wartender Änderungen; gesendet wird automatisch, sobald die Verbindung zurück ist (oder per Klick auf die Statusanzeige).
- Mehrere Personen können gleichzeitig arbeiten: es wird nur der geänderte Haken übertragen, nicht der ganze Datensatz,
  und der Server ändert ihn in einem Schritt (Lua-Skript), sodass gleichzeitige Haken für verschiedene Shops nicht verloren gehen.
- Shop-Änderungen (hinzufügen, entfernen, verschieben) werden als Änderung übertragen, nicht als ganze Liste: Shops, die
  Kollegen inzwischen angelegt haben, bleiben erhalten, auch wenn die Änderung offline gemacht wurde.
- Wartende Änderungen gehören dem Gerät, nicht dem Tab: mehrere offene Tabs teilen sich eine Warteschlange, und nur ein Tab sendet.
- Startet die Seite ohne Verbindung und ohne gespeicherten Stand, lassen sich Haken setzen, Status und Notizen aber erst nach der
  ersten Verbindung ändern (sonst könnten unbekannte Notizen von Kollegen überschrieben werden).
- Ist `TRACKER_PIN` gesetzt, fragt die Seite beim ersten Speichern nach der PIN, prüft sie und sendet danach die wartenden Änderungen.

## Wettbewerber hinzufügen
Oben bei „Wettbewerber“ auf **+ Wettbewerber** klicken (oder das Regler-Symbol für die Verwaltung).

1. Domain oder Shop-URL eingeben → **Prüfen**. Angezeigt werden DR, Anzahl verweisender Domains, Backlinks,
   die geschätzten Kosten in API-Units und welcher Anteil der diesen Monat noch übrigen Units das ist.
2. Auswählen: alle Domains oder nur die stärksten (Top 500/1000/…), mit oder ohne Besucherzahlen
   (Besucherzahlen kosten bei Ahrefs 3× so viel: 15 statt 5 Units pro Domain). Vorausgewählt ist die größte Menge,
   die höchstens ein Viertel der übrigen Units kostet; beim Aktualisieren die Auswahl vom letzten Mal.
3. **Abrufen**. Die Seite holt einen Link pro verweisender Domain (stärkste zuerst), sortiert Spam aus
   (Ahrefs-Spam-Kennzeichen + Muster wie Linkfarmen) und markiert, was der eigene Shop schon hat.
   Das Fenster darf währenddessen geschlossen werden.
4. Ergebnis: neue Chancen, starke Chancen (DR 30+), Überschneidungen mit anderen Wettbewerbern, Spam.
   **Chancen anzeigen** filtert die Liste auf diesen Wettbewerber.

Weitere Funktionen:
- **Aktualisieren** (↻) holt die Daten erneut; neu hinzugekommene Domains bekommen das Etikett „Neu“ und einen eigenen Filter
  („Neue anzeigen“ springt direkt dorthin). Bereits vorhandene Seiten behalten ihre Haken.
- **Entfernen** legt den Wettbewerber in den Papierkorb: die abgerufenen Daten bleiben 30 Tage gespeichert und lassen sich unter
  „Kürzlich entfernt“ ohne neuen Ahrefs-Abruf wiederherstellen (sofort auch über „Rückgängig“).
- **Spam-Korrektur**: ⋯ → „Als Spam markieren“ verschiebt eine Zeile in „Spam“, dort holt „Kein Spam“ sie zurück.
- Filter **Bei mehreren Wettbewerbern** und Sortierung **Mehrere Wettbewerber zuerst**: Seiten, die mehrere Wettbewerber verlinken, sind meist die besten Chancen.
- **Ohne API-Schlüssel**: in Ahrefs Site Explorer → Backlinks („One link per domain“) oder Referring domains als CSV exportieren
  und die Datei in das Fenster ziehen. UTF-16- und UTF-8-Exporte werden erkannt. Ein Import ersetzt die bisherigen Daten
  dieses Wettbewerbers (das Fenster warnt vorher); Haken bleiben erhalten. Sehr große Dateien werden auf die stärksten Domains gekürzt.
- Wer die Domain eines Wettbewerbers aus dem Papierkorb erneut eingibt, kann ihn kostenlos wiederherstellen statt neu abzurufen.

Optionale Variable: `AHREFS_MAX_ROWS` (Standard 20000, höchstens 25000) begrenzt die Domains pro Abruf.
Gespeichert wird in Upstash unter `tracker:marks`, `tracker:status`, `tracker:stores`, `tracker:stores:v2`, `tracker:stores:colors`,
`tracker:comps`, `tracker:comps:trash`, `tracker:comps:hidden`, `tracker:comps:lock` (kurzlebige Sperre), `tracker:bl:<domain>:<n>`,
`tracker:spam`, `tracker:own`.
