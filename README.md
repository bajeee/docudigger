# Docudigger Private Mail

**Version:** 2.0.7-private-mail.1 — separater Fork von [Disane87/docudigger](https://github.com/Disane87/docudigger), Basis-Commit `b747c86d48cd93354f950f8bda5a38a1c44e0d30`. Die ursprüngliche MIT-Lizenz und Urheberangabe bleiben erhalten. Dieses Projekt ist nicht mit Amazon verbunden.

Das Programm läuft in einem Docker-Container, prüft die normale Amazon-Bestellhistorie und speichert echte Rechnungs-PDFs. Optional verschickt es jede neue, noch nicht zugestellte PDF-Datei direkt per SMTP. Es benötigt keine Datenbank, Weboberfläche oder weiteren Mail-Container.

## Was geändert wurde

- Aktuelle und ältere Amazon-Bestellübersicht: `timeFilter` / `orderFilter`, moderne und alte Order Cards.
- Seitennavigation beginnt auf Index **0**; fehlende oder stornierte Bestellungen werden übersprungen.
- Rechnungsmenüs werden anhand sichtbarer Popovers statt ihrer positionsabhängigen IDs ausgewertet. Bestellübersichten und fremde URLs werden nicht als Rechnungen versendet. Der generische Dokumentenendpunkt erfordert ein entsprechendes Rechnungs- oder Gutschrift-Label.
- Rechnungen werden aus der authentifizierten Browsersitzung geladen, auf PDF-Kopf und Endmarke geprüft und atomar gespeichert. Die Prüfung ist keine vollständige PDF-Parser-Validierung.
- Dateinamen enthalten Bestelldatum, Bestellnummer und SHA-256 des Inhalts. Identische Dateien werden nicht nochmals angelegt. Bekannte Download-URLs werden mit Hash und Prüfdatum gespeichert, nicht als URL im Protokoll.
- Kein vorzeitiger Stopp an einer bekannten Bestellnummer. Das überlappende Zeitfenster entdeckt auch später erstellte Rechnungen zu bereits bekannten Bestellungen.
- Browserprofil, letztes Laufergebnis, Download- und Mailjournal bleiben über Neustarts erhalten. Einzelne fehlerhafte Bestellungen werden beim nächsten Lauf erneut geprüft.
- Korrigierter Cron-Scheduler, keine überlappenden Läufe im selben Prozess, Dateisperre im Docker-Entrypoint gegen eine zweite Instanz mit demselben Zustandsordner.
- SMTP mit TLS, PDF-Anhang, persistente Deduplizierung, Wiederholungsversuch beim nächsten Lauf nach Fehlern. Keine E-Mail wird vor bestätigter SMTP-Annahme als versandt markiert.
- Bei angefordertem OTP wird ein einmalig manuell bereitgestellter Code verarbeitet. CAPTCHAs werden **nicht** automatisch gelöst; Änderungen an der Amazon-Anmeldeseite können Anpassungen erfordern.
- Der Docker-Build kompiliert den veränderten Quellcode, statt eine alte veröffentlichte npm-Version von Docudigger zu installieren. Upstream-Release-Workflow wurde durch einen Test-Workflow ersetzt.

## Installation (erst beim späteren Deployment)

Voraussetzungen: Docker Engine mit Compose, ein eigener Amazon-Account, SMTP-Zugang beim gewünschten Mailanbieter. Es wird kein Port geöffnet.

```bash
cp .env.example .env
chmod 600 .env
# .env mit einem Editor ausfüllen (Passwörter leer lassen)
docker compose build
docker compose run --rm docudigger node bin/run setup smtp-password
docker compose run --rm -p 127.0.0.1:6080:6080 docudigger node bin/run setup amazon
# Erst nach erfolgreicher Einrichtung den geplanten Abruf starten:
docker compose up -d
docker compose logs -f docudigger
```

Der Container verwendet das benannte Volume `docudigger-data`. Dieses enthält:

| Pfad im Container | Inhalt |
|---|---|
| `/data/invoices/amazon/` | Rechnungs-PDFs |
| `/data/state/browser/` | Persistente Amazon-Browsersitzung |
| `/data/state/secrets/` | Lokal eingerichtetes SMTP-Passwort und Amazon-Loginname (Dateirechte 0600, nicht verschlüsselt) |
| `/data/state/account.json` | Hash des zugeordneten Amazon-Kontos |
| `/data/state/invoice-sources.json` | Hashes der bekannten Quellen mit Prüfdatum und lokalem Dateipfad |
| `/data/state/process.json` | Ergebnis des letzten Prüflaufs |
| `/data/state/mail-journal.json` | Mail-/Baseline-Hashes, keine Mailpasswörter |
| `/data/logs/` | Betriebsprotokolle |

Falls du einen Hostordner verwenden willst, ersetze im Compose-File `docudigger-data:/data` durch einen absoluten Hostpfad. Verzeichnisrechte an UID/GID 1000 anpassen. Nicht mit einem bereits verwendeten Browserprofil oder einem anderen Konto vermischen. Der Container läuft als Nicht-root-Benutzer und Chromium benötigt im Container `--no-sandbox`; daher keinen privilegierten Modus oder zusätzlichen Hostzugriff gewähren.

### Amazon-Konfiguration

```dotenv
AMAZON_USERNAME=
AMAZON_PASSWORD=
AMAZON_TLD=de
AMAZON_LOOKBACK_DAYS=90
AMAZON_RECHECK_KNOWN_DAYS=7
ONLY_NEW=true
RECURRING=true
RECURRING_PATTERN=0 8,20 * * *
TZ=Europe/Berlin
```

**Interaktiver Login (empfohlen):** Stoppe einen eventuell laufenden Docudigger-Container, damit das Profil nicht gleichzeitig geöffnet wird. Starte dann `docker compose run --rm -p 127.0.0.1:6080:6080 docudigger node bin/run setup amazon`. Gib den zum gewählten Amazon-Konto gehörenden Login-Namen ein. Der Befehl zeigt einen Browser-Link (Port 6080 auf `127.0.0.1`) und ein zufälliges einmaliges VNC-Zugangspasswort an. Öffne den Link nur auf dem Rechner, auf dem Docker läuft. Dort erscheint der Browser aus **demselben** Docker-Volume; melde dich direkt bei Amazon an, inklusive erforderlicher 2FA oder CAPTCHA. Speichere das Amazon-Passwort nicht im Browser. Falls Amazon auf die Startseite umleitet, öffne in diesem Browser die Bestellübersicht. Sobald die Bestellübersicht erkannt wird, schließt sich der Setup-Browser und der Login-Name wird lokal gespeichert. Das Programm kann die tatsächliche Konto-E-Mail auf der Bestellseite nicht zuverlässig verifizieren: Verwende deshalb das angegebene Konto und ein separates Volume pro Konto. Der Setup-Befehl lädt keine Rechnungen herunter und versendet keine E-Mails.

Das temporäre noVNC-Fenster ist ausschließlich für den lokalen Rechner bestimmt (HTTP/WebSocket über Loopback, mit einmaligem VNC-Passwort). **Niemals** auf allen Host-Netzwerkinterfaces oder im Internet freigeben. Der normale Dienst veröffentlicht keinen Port. Eine normale Anmeldung im persönlichen Browser außerhalb des Containers würde nicht das Container-Profil einrichten. Bei abgelaufener Sitzung Setup erneut ausführen. Für native lokale Entwicklung außerhalb von Docker: `node --env-file=.env bin/run setup amazon` öffnet Chromium direkt im Desktop und benutzt das lokale Profil unter `data/state/browser`; native Profile sind nicht zuverlässig zwischen Betriebssystemen bzw. Containern übertragbar.

Standardmäßig wird beim Start und danach zweimal täglich geprüft. Für eine stündliche Prüfung ist `RECURRING_PATTERN=0 * * * *` möglich. Ein größerer Rückblick erhöht die Anzahl aufgerufener Seiten. Das bisherige `ONLY_NEW=true` bedeutet hier, dass der gesamte Rückblick erneut geprüft und der gespeicherte Dokumentinhalt dedupliziert wird; neue PDFs älterer Bestellungen innerhalb dieses Fensters werden so nicht übersprungen. Neue Dokumente zu noch älteren Bestellungen erfordern einen größeren Rückblick oder einen Backfill.

Für einen Test kann `AMAZON_PAGE_FILTER=1` (erste Seite) gesetzt werden; für einen vollständigen Lauf wieder entfernen. `AMAZON_YEAR_FILTER=2026` scannt das ganze gewählte Jahr unabhängig vom Rückblick. `ONLY_NEW=false` scannt alle in Amazon angebotenen Jahre. Für einen einmaligen Lauf den Dienst stoppen, dann:

```bash
docker compose stop docudigger
docker compose run --rm --name docudigger-backfill -e RECURRING=false -e AMAZON_YEAR_FILTER=2026 docudigger
docker compose up -d
```

Nicht gleichzeitig zwei Instanzen für dasselbe Volume laufen lassen. Die Dateisperre verhindert dies beim normalen Einstieg.

### Automatischer Mailversand direkt im Container

SMTP ist in der Vorlage bewusst deaktiviert. Trage die SMTP-Daten deines Providers in `.env` ein; für Port 587 ist STARTTLS vorgeschrieben, für 465 implizites TLS. Zertifikatsprüfung ist aktiv. Ein Mailanbieter kann ein App-Passwort verlangen.

```dotenv
SMTP_ENABLED=true
SMTP_HOST=smtp.dein-anbieter.example
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=deine-absenderadresse
SMTP_PASSWORD=
SMTP_FROM=deine-absenderadresse@example.com
SMTP_TO=deine-empfangsadresse@example.com
SMTP_SEND_EXISTING=false
SMTP_MAX_PER_RUN=50
```

Passwort lokal setzen oder ändern (zweimal verdeckt eingeben; beide Eingaben müssen übereinstimmen):

```bash
docker compose stop docudigger
docker compose run --rm docudigger node bin/run setup smtp-password
```

Das Passwort steht danach weder in der `.env` noch in der Kommandozeile, sondern als lokal lesbare Datei mit Modus 0600 im privaten Datenvolume. Der Befehl kontaktiert keinen Mailserver und versendet keine Mail. Falls `SMTP_PASSWORD` oder `SMTP_PASSWORD_FILE` explizit gesetzt sind, haben diese Vorrang; entferne sie für den interaktiven Setup-Befehl. In einer nativen Entwicklungsumgebung: `node --env-file=.env bin/run setup smtp-password`.

- **`SMTP_SEND_EXISTING=false` (Standard):** Der erste erfolgreiche Lauf nach Aktivierung erstellt einen Ausgangsbestand, ohne alle bisherigen Rechnungen zu schicken. Alle danach gefundenen neuen PDFs werden automatisch versendet.
- **`SMTP_SEND_EXISTING=true`:** Wenn noch kein Mailjournal existiert, werden auch ältere gespeicherte Rechnungen versendet, maximal 50 Versuche pro Lauf. Eine Änderung nach Erstellung des Journals hebt die bereits gesetzten Baseline-Marken nicht auf. Das schützt vor versehentlicher Massenmail.
- Der Versand läuft nach jedem Scrape, auch wenn ein späterer Scrape fehlschlägt. PDFs bleiben immer gespeichert. Nicht angenommene E-Mails werden später erneut versucht.
- SMTP-Annahme ist keine Garantie für Zustellung in den Posteingang. Falls der Prozess genau zwischen SMTP-Annahme und Schreiben des Mailjournals ausfällt, ist eine Wiederholung möglich. Inhaltlich geänderte/regenerierte PDFs haben einen neuen Hash.
- Für einen anderen Empfänger oder ein anderes Amazon-Konto ein separates Datenvolume verwenden. Das Journal nicht leichtfertig löschen.
- PDFs über 25 MiB werden nicht gespeichert; der Mailanbieter kann ein niedrigeres Limit haben.

Optionale geheim gehaltene Dateien: `AMAZON_USERNAME_FILE`, `AMAZON_PASSWORD_FILE`, `SMTP_USER_FILE`, `SMTP_PASSWORD_FILE`. Die jeweilige Datei (z. B. als Compose Secret gemountet) muss für den Containerbenutzer lesbar sein. Entweder Umgebungsvariable oder Dateivariable, nicht beides. Die `.env`-Datei liegt nur lokal und gehört nicht ins Repository. Das Browserprofil, die PDFs, OTP-Dateien und Logs sind private Daten. Volume-Zugriff beschränken und Backups geschützt halten.

### Zwei-Faktor-Authentifizierung

Wenn Amazon nach einem SMS-, E-Mail- oder Authenticator-Code fragt, erscheint eine Meldung im Log. Der Container wartet standardmäßig 180 Sekunden, während der du den frischen Code eingeben kannst. Der Code wird nach der Verwendung aus der Datei entfernt; alte Codes werden nicht wiederverwendet.

Für den laufenden Compose-Dienst (Bash, Eingabe wird nicht angezeigt):

```bash
read -rsp 'Amazon OTP: ' otp; echo
printf '%s\n' "$otp" | docker compose exec -T docudigger sh -c 'umask 077; cat > "$AMAZON_OTP_FILE.tmp"; mv "$AMAZON_OTP_FILE.tmp" "$AMAZON_OTP_FILE"'
unset otp
```

Beim einmaligen Backfill mit dem oben angegebenen Namen `docker compose exec -T docudigger` durch `docker exec -i docudigger-backfill` ersetzen. Die bestehende 2FA nicht abschalten. Amazon kann jederzeit erneut eine Sicherheitsabfrage verlangen. Nicht alle Formen der Accountauswahl, Passkey- oder CAPTCHA-Verifikation sind unterstützt. Vollständig unbeaufsichtigter Betrieb ist deshalb nicht garantiert.

## Lokale Entwicklung und Tests

```bash
PUPPETEER_SKIP_DOWNLOAD=true npm ci --ignore-scripts
npm test
# Auch echte Chromium-Tests mit vollständig abgefangenen, simulierten Amazon-Seiten:
TEST_CHROMIUM_PATH=/pfad/zu/chromium npm test
```

Die Browser-Tests werden ohne `TEST_CHROMIUM_PATH` übersprungen; der TLS-SMTP-Test nutzt ausschließlich einen lokalen Testserver mit temporärem Zertifikat und benötigt OpenSSL. `TEST_DOCKER_LOGIN_UI=true` testet zusätzlich Xvfb/noVNC und den interaktiven Container-Browser. Keine echten Zugangsdaten, keine externen Test-E-Mails.

## Status und Grenzen

Die GitHub-Actions-CI baut das Docker-Image und prüft die Anwendung innerhalb des fertigen Containers mit simulierten Amazon-Seiten, lokalem SMTP-Testserver und Setup-Tests. Der Status des jeweiligen Commits ist in GitHub Actions ersichtlich. Grundlage für die Amazon-Anpassungen sind der Quellcode des Vorgängers, [Issue #1583](https://github.com/Disane87/docudigger/issues/1583), [Issue #123](https://github.com/Disane87/docudigger/issues/123) und der moderne [Scrape-Dojo-Amazon-Workflow](https://github.com/Disane87/scrape-dojo/blob/main/config/sites/amazon.jsonc). Es gibt keinen automatisierten praktischen Login-Test mit einem echten Amazon-Konto. Kein vollständiger Sicherheits-Audit und keine Garantie, dass Amazon nach zukünftigen Website-Änderungen weiter funktioniert.

Dieses Programm ist ausschließlich für den Abruf deiner eigenen berechtigten Rechnungen gedacht. Beachte die geltenden Bedingungen des Anbieters.

## Lizenz

MIT, siehe [LICENSE.md](LICENSE.md). Ursprünglicher Entwickler: Marco Franke / Disane87.
