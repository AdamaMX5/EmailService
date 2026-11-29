# EmailService

> Base URL: `https://email.freischule.info`

E-Mail-Versand (Queue-basiert) und IMAP-Empfang.

**Auth-Varianten:**
- **API-Key** — `X-API-Key` Header; nur für interne Microservice-zu-Microservice-Aufrufe. Ein eigener Key pro aufrufendem Service über Env-Variablen `INTERNAL_API_KEY_<SERVICENAME>` (z. B. `INTERNAL_API_KEY_GIT_SERVICE`), konstant-zeitiger Vergleich. Der alte geteilte `API_KEY` wird übergangsweise noch akzeptiert (Caller `legacy`) — deprecated.
- **JWT Admin** — gültiges RS256-JWT mit Rolle `ADMIN` (wie vom AuthService vergeben). Der Public Key wird beim Start aus dem Feld `public_key` von `GET /jwt/public-key` geladen (1 h Cache, Timeout 5 s); ist er nicht verfügbar → `503`.
- **Ausgehend an den ExceptionService** wird ein eigener Key `EXCEPTION_SERVICE_API_KEY` gesendet (nie der eigene eingehende Key); ohne diesen Key werden keine Reports gesendet.

---

## Public

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| `GET` | `/` | — | Hello World |
| `GET` | `/health` | — | Health check — `{ status, service, timestamp }` |

---

## Microservice API

| Method | Endpoint | Auth | Body | Response |
|--------|----------|------|------|----------|
| `POST` | `/emails` | API-Key | `to`*, `subject`*, `body`*, `cc`, `bcc`, `from`, `replyTo`, `isHtml`, `type`, `metadata`, `ignoreException` | `201 { id, priority, status }` |

---

## Admin — E-Mail-Verwaltung

> Alle `/admin`- und `GET/DELETE /emails`-Endpunkte erfordern ein JWT mit Rolle `ADMIN`.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/emails` | E-Mails auflisten — Query-Params: `status`, `type`, `page`, `limit` |
| `GET` | `/emails/:id` | Einzelne E-Mail nach ID |
| `DELETE` | `/emails/:id` | Pending E-Mail abbrechen (`409` wenn bereits gesendet/fehlgeschlagen) |
| `POST` | `/admin/emails` | E-Mail direkt als Admin einreihen (Queue) — gleicher Body wie Microservice-Endpunkt |
| `GET` | `/admin/emails/unsent` | Ungesendete E-Mails (`pending` + `failed`), Priorität → älteste zuerst — Query: `page`, `limit` (max 100) → `{ emails, total, page, limit }` |
| `POST` | `/admin/emails/:id/send` | Einzelne ungesendete E-Mail sofort senden → `200 { id, status, testMode, sent }` · `400` ungültige ID · `404` · `409` wenn nicht ungesendet (z. B. `sent`, `processing`) · `502 { error: "Bad Gateway", message, id, status, testMode }` bei SMTP-Fehler |
| `POST` | `/admin/emails/send-all` | Alle ungesendeten E-Mails sequentiell senden — Query/Body: `limit` (Default 100, max 500) → `{ testMode, total, sent, failed, skipped, results[] }` · `409` wenn bereits ein send-all läuft |
| `POST` | `/admin/emails/send` | E-Mail generieren (gleicher Body wie `POST /admin/emails`) und sofort senden → `201 { id, status, testMode, sent }` · `502` bei SMTP-Fehler (E-Mail bleibt `pending` in der Queue) |
| `PATCH` | `/admin/emails/:id/status` | Status manuell setzen — Body: `{ status: "pending" \| "sent" \| "failed" }` · `sent` setzt `sentAt`, `pending` setzt `attempts` auf 0 (Queue versucht erneut) · `409` wenn E-Mail gerade `processing` ist |

**Sende-Verhalten (Admin-Sendungen):**
- Die E-Mail wird atomar geclaimt (`pending`/`failed` → `processing`), dadurch kein Doppelversand mit dem Cron-Queue.
- Erfolg → Status `sent` + `sentAt` (außer im **Testmodus**, siehe unten).
- Fehler → vorheriger Status bleibt erhalten, `lastError` wird gesetzt (`attempts` wird bei Admin-Sendungen nicht erhöht).
- `POST /admin/emails/send` legt die E-Mail direkt als `processing` an (Cron kann sie nicht vorher greifen) und setzt sie danach auf `sent` bzw. `pending`.
- Alle Status-Updates nach dem Versand sind an `status: processing` gebunden — ein zwischenzeitlich anders gesetzter Status wird nie überschrieben.
- Validierung: `to`, `from`, `replyTo`, `subject` Strings (max 998 Zeichen), `cc`/`bcc` Arrays mit max. 50 Einträgen, `isHtml` Boolean, `type` `single`/`newsletter` → sonst `400`.

---

## Admin — SMTP-Einstellungen

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/admin/smtp-settings` | `{ envConfigured, env, override, effective: { source, testMode, config } }` — Passwörter immer maskiert (`********`) |
| `PUT` | `/admin/smtp-settings` | Admin-Override ersetzen — Body (mind. ein Feld): `host`, `port` (`25`, `465`, `587`, `2525`), `secure` (bool), `user`, `pass`, `fromName` → `{ override, effective: { source, testMode } }` |
| `DELETE` | `/admin/smtp-settings` | Override entfernen (`404` wenn keiner gesetzt) |

Der Override wird in `Settings` unter dem Key `smtp` gespeichert. Über die generischen `/admin/settings`-Endpunkte wird das Passwort maskiert; `PUT/DELETE /admin/settings/smtp` → `400` (nur über `/admin/smtp-settings`).

**Welche Konfiguration gilt?**

| `.env` (`SMTP_HOST` gesetzt) | Admin-Override | Cron-Queue nutzt | Admin-Sendungen nutzen | `testMode` |
|---|---|---|---|---|
| ja | nein | `.env` | `.env` | `false` |
| ja | ja | `.env` | `.env` + Override (Override gewinnt pro Feld) | **`true`** |
| nein | ja | Override | Override | `false` |
| nein | nein | — (nicht konfiguriert) | — | `false` |

**Sicherheitsregeln für den Override:**
- `.env`-Zugangsdaten (`SMTP_USER`/`SMTP_PASS`) werden **nur** übernommen, wenn der Override keinen `host` setzt oder denselben Host wie `SMTP_HOST` nutzt. Bei fremdem Host müssen `user`/`pass` im Override stehen.
- Override-Transporte erzwingen TLS (`requireTLS`, wenn `secure: false`); Timeouts: Connect/Greeting 10 s, Socket 30 s.

**Testmodus:** Steht die SMTP-Konfiguration in der `.env`, dient der Admin-Override nur zum schnellen Testen von Admin-Sendungen. Eine erfolgreich versendete E-Mail bleibt in der DB **ungesendet** (vorheriger Status, i. d. R. `pending`) und wird später vom Cron-Queue regulär über die `.env`-Konfiguration verschickt. Das gilt auch für `POST /admin/emails/send` und `send-all`. ⚠️ Die Empfänger erhalten die E-Mail im Testmodus also **zweimal** (Test über Override + regulärer Versand durch den Cron) — zum Testen eigene Empfängeradressen verwenden oder den Status danach per `PATCH /admin/emails/:id/status` anpassen.

---

## Admin — Settings

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/admin/settings` | Alle Konfigurationseinstellungen auflisten (SMTP-Passwort maskiert) |
| `PUT` | `/admin/settings/:key` | Einstellung anlegen oder aktualisieren — Body: `{ value, description }` (nicht für Key `smtp`) |
| `DELETE` | `/admin/settings/:key` | Einstellung nach Key löschen (nicht für Key `smtp`) |
| `POST` | `/admin/refresh-key` | Gecachten JWT Public Key force-refreshen (nach Key-Rotation verwenden) |
