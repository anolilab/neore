import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "verantwortlicher", title: "Verantwortlicher" },
    { id: "uebersicht", title: "Übersicht der Verarbeitungen" },
    { id: "rechtsgrundlagen", title: "Maßgebliche Rechtsgrundlagen" },
    { id: "sicherheit", title: "Sicherheitsmaßnahmen" },
    { id: "hosting", title: "Bereitstellung des Onlineangebotes und Webhosting" },
    { id: "registrierung", title: "Registrierung, Anmeldung und Nutzerkonto" },
    { id: "vertraege", title: "Bezahlte Tarife, Kündigung und Widerruf" },
    { id: "kontakt", title: "Kontaktaufnahme" },
    { id: "webanalyse", title: "Webanalyse und Optimierung" },
    { id: "ki", title: "Einsatz von KI-Modellen" },
    { id: "auftragsverarbeiter", title: "Empfänger" },
    { id: "drittland", title: "Internationale Datentransfers" },
    { id: "cookies", title: "Cookies und Speichertechnologien" },
    { id: "rechte", title: "Rechte der betroffenen Personen" },
    { id: "loeschung", title: "Löschung von Daten" },
    { id: "aenderungen", title: "Änderung dieser Datenschutzerklärung" },
];

const DatenschutzDe: FC = () => (
    <LegalPage contents={CONTENTS} language="de" path="/datenschutz" stand="Stand: 2. Januar 2027" title={<>Datenschutz&shy;erklärung</>}>
        <section id="verantwortlicher">
            <h2>1. Verantwortlicher</h2>
            <p>
                Daniel Bannert
                <br />
                Bäckergasse 37
                <br />
                93059 Regensburg
            </p>
            <p>
                E-Mail für Fragen zum Datenschutz: security@neore.ai
                <br />
                Telefon: +49 (0) 152 28644614
            </p>
            <p>
                Einen Datenschutzbeauftragten haben wir nicht benannt. Weitere Angaben stehen im <Link to="/impressum">Impressum</Link>.
            </p>
            <p>
                Verarbeiten wir Inhalte im Auftrag eines Unternehmens oder einer anderen Stelle, ist diese verantwortlich. Dann gilt der{" "}
                <Link to="/auftragsverarbeitung">Vertrag über die Auftragsverarbeitung</Link>.
            </p>
        </section>
        <section id="uebersicht">
            <h2>2. Übersicht der Verarbeitungen</h2>
            <p>
                Die nachfolgende Übersicht fasst die Arten der verarbeiteten Daten und die Zwecke ihrer Verarbeitung zusammen und verweist auf die betroffenen
                Personen.
            </p>
            <h3>Arten der verarbeiteten Daten</h3>
            <ul>
                <li>Bestandsdaten (z.B. Namen, E-Mail-Adressen)</li>
                <li>Nutzungsdaten (z.B. besuchte Seiten, Zugriffszeiten)</li>
                <li>Inhaltsdaten (z.B. Texteingaben, Chat-Nachrichten, hochgeladene Dokumente)</li>
                <li>Kontaktdaten (z.B. E-Mail-Adressen)</li>
                <li>Meta-/Kommunikationsdaten (z.B. IP-Adressen, Geräte-Informationen)</li>
                <li>Vertragsdaten (z.B. Vertragsgegenstand, Laufzeit)</li>
                <li>Zahlungsdaten (z.B. bei kostenpflichtigen Abonnements)</li>
            </ul>
            <h3>Kategorien betroffener Personen</h3>
            <ul>
                <li>Nutzer (z.B. Webseitenbesucher, Nutzer von Onlinediensten)</li>
                <li>Geschäftspartner</li>
                <li>Interessenten</li>
            </ul>
            <h3>Zwecke der Verarbeitung</h3>
            <ul>
                <li>Erbringung vertraglicher Leistungen und Kundenservice</li>
                <li>Bereitstellung des Onlineangebotes und Nutzerfreundlichkeit</li>
                <li>Sicherheitsmaßnahmen</li>
                <li>Reichweitenmessung und Webanalyse</li>
                <li>Kontaktanfragen und Kommunikation</li>
                <li>Verwaltung und Beantwortung von Anfragen</li>
            </ul>
        </section>
        <section id="rechtsgrundlagen">
            <h2>3. Maßgebliche Rechtsgrundlagen</h2>
            <p>Im Folgenden erhalten Sie eine Übersicht der Rechtsgrundlagen der DSGVO, auf deren Basis wir personenbezogene Daten verarbeiten:</p>
            <ul>
                <li>
                    <strong>Einwilligung (Art. 6 Abs. 1 S. 1 lit. a) DSGVO)</strong> – Die betroffene Person hat ihre Einwilligung in die Verarbeitung der sie
                    betreffenden personenbezogenen Daten für einen spezifischen Zweck gegeben.
                </li>
                <li>
                    <strong>Vertragserfüllung (Art. 6 Abs. 1 S. 1 lit. b) DSGVO)</strong> – Die Verarbeitung ist für die Erfüllung eines Vertrags, dessen
                    Vertragspartei die betroffene Person ist, oder zur Durchführung vorvertraglicher Maßnahmen erforderlich.
                </li>
                <li>
                    <strong>Rechtliche Verpflichtung (Art. 6 Abs. 1 S. 1 lit. c) DSGVO)</strong> – Die Verarbeitung ist zur Erfüllung einer gesetzlichen Pflicht
                    erforderlich, etwa einer Aufbewahrungspflicht.
                </li>
                <li>
                    <strong>Berechtigte Interessen (Art. 6 Abs. 1 S. 1 lit. f) DSGVO)</strong> – Die Verarbeitung ist zur Wahrung der berechtigten Interessen
                    des Verantwortlichen oder eines Dritten erforderlich, sofern nicht die Interessen oder Grundrechte der betroffenen Person überwiegen.
                </li>
            </ul>
        </section>
        <section id="sicherheit">
            <h2>4. Sicherheitsmaßnahmen</h2>
            <p>
                Wir treffen nach Maßgabe der gesetzlichen Vorgaben unter Berücksichtigung des Stands der Technik, der Implementierungskosten und der Art, des
                Umfangs, der Umstände und der Zwecke der Verarbeitung sowie der unterschiedlichen Eintrittswahrscheinlichkeit und Schwere des Risikos für die
                Rechte und Freiheiten natürlicher Personen geeignete technische und organisatorische Maßnahmen, um ein dem Risiko angemessenes Schutzniveau zu
                gewährleisten.
            </p>
            <p>
                Zu den Maßnahmen gehören insbesondere die Sicherung der Vertraulichkeit, Integrität und Verfügbarkeit von Daten durch Kontrolle des physischen
                und elektronischen Zugangs zu den Daten als auch des sie betreffenden Zugriffs, der Eingabe, der Weitergabe, der Sicherung der Verfügbarkeit und
                ihrer Trennung. Ferner haben wir Verfahren eingerichtet, die eine Wahrnehmung von Betroffenenrechten, die Löschung von Daten und Reaktionen auf
                die Gefährdung der Daten gewährleisten.
            </p>
            <p>
                <strong>TLS/SSL-Verschlüsselung (https):</strong> Um Ihre Daten, die über unser Onlineangebot übermittelt werden, zu schützen, nutzen wir eine
                TLS/SSL-Verschlüsselung.
            </p>
        </section>
        <section id="hosting">
            <h2>5. Bereitstellung des Onlineangebotes und Webhosting</h2>
            <p>
                Wir verarbeiten die Daten der Nutzer, um ihnen unsere Online-Dienste zur Verfügung stellen zu können. Zu diesem Zweck verarbeiten wir die
                IP-Adresse des Nutzers, die notwendig ist, um die Inhalte und Funktionen unserer Online-Dienste an den Browser oder das Endgerät der Nutzer zu
                übermitteln.
            </p>
            <ul>
                <li>
                    <strong>Verarbeitete Datenarten:</strong> Nutzungsdaten, Meta-/Kommunikationsdaten, Protokolldaten
                </li>
                <li>
                    <strong>Betroffene Personen:</strong> Nutzer
                </li>
                <li>
                    <strong>Zwecke:</strong> Bereitstellung unseres Onlineangebotes und Nutzerfreundlichkeit, Informationstechnische Infrastruktur
                </li>
                <li>
                    <strong>Rechtsgrundlage:</strong> Berechtigte Interessen (Art. 6 Abs. 1 S. 1 lit. f) DSGVO)
                </li>
            </ul>
            <h3>Cloudflare</h3>
            <p>
                Wir nutzen das Content Delivery Network (CDN) und die Sicherheitsdienste von Cloudflare. Anbieter: Cloudflare, Inc., 101 Townsend St, San
                Francisco, CA 94107, USA.
            </p>
            <p>
                Cloudflare bietet ein weltweit verteiltes Content Delivery Network mit DNS. Dabei wird technisch der Informationstransfer zwischen Ihrem Browser
                und unserer Webseite über das Netzwerk von Cloudflare geleitet. Für einen Teil der Anfragen zeichnet Cloudflare Protokolle und Ablaufberichte
                auf. Sie können die aufgerufene Adresse, technische Kopfzeilen, die IP-Adresse, den Status und die Dauer enthalten und dienen der Fehlersuche
                und der Abwehr von Angriffen. Sie sind nicht auf die EU beschränkt.
            </p>
            <p>
                Weitere Informationen:{" "}
                <a href="https://www.cloudflare.com/privacypolicy/" rel="noopener noreferrer" target="_blank">
                    Datenschutzerklärung von Cloudflare
                </a>
            </p>
        </section>
        <section id="registrierung">
            <h2>6. Registrierung, Anmeldung und Nutzerkonto</h2>
            <p>
                Nutzer können ein Nutzerkonto anlegen. Im Rahmen der Registrierung werden die erforderlichen Pflichtangaben den Nutzern mitgeteilt und zu
                Zwecken der Bereitstellung des Nutzerkontos auf Grundlage vertraglicher Pflichterfüllung verarbeitet. Zu den verarbeiteten Daten gehören
                insbesondere die Login-Informationen (E-Mail-Adresse und Passwort).
            </p>
            <p>
                Im Rahmen der Inanspruchnahme unserer Registrierungs- und Anmeldefunktionen sowie der Nutzung des Nutzerkontos speichern wir die IP-Adresse und
                den Zeitpunkt der jeweiligen Nutzerhandlung. Die Speicherung erfolgt auf Grundlage unserer berechtigten Interessen als auch jener der Nutzer an
                einem Schutz vor Missbrauch und sonstiger unbefugter Nutzung.
            </p>
            <p>
                Passwörter speichern wir nur als Hashwert. Bei einer Zwei-Faktor-Anmeldung oder einem Passkey speichern wir die dafür nötigen Schlüssel, nicht
                Ihren Fingerabdruck oder Ihr Gesicht.
            </p>
            <p>
                Melden Sie sich über Google, GitHub, Microsoft oder die Anmeldung Ihrer Organisation an, erhalten wir von dort Ihren Namen, Ihre E-Mail-Adresse,
                eine Kennung und gegebenenfalls Ihr Profilbild. Der Anbieter erfährt, dass Sie sich bei Neore anmelden, und verarbeitet das in eigener
                Verantwortung. Verwaltet Ihre Organisation Konten automatisch (SCIM), übermittelt sie uns Ihre Angaben aus ihrem Verzeichnis.
            </p>
            <p>
                E-Mail-Adresse und Name brauchen wir, um ein Konto anzulegen; ohne sie ist das nicht möglich. Neore richtet sich nicht an Personen unter 18
                Jahren. Erfahren wir, dass ein Kind oder Jugendlicher ein Konto angelegt hat, löschen wir es. Probieren Sie Neore als Gast aus, legen wir ein
                Konto ohne E-Mail-Adresse an. Melden Sie sich danach an, übernehmen wir die Inhalte in Ihr Konto.
            </p>
            <h3>Sicherheitsabfrage (Cloudflare Turnstile)</h3>
            <p>
                Bei Registrierung, Anmeldung und beim Zurücksetzen des Passworts kann Cloudflare Turnstile prüfen, ob die Anfrage von einem Menschen kommt.
                Cloudflare erhält dabei Ihre IP-Adresse, technische Merkmale der Verbindung und die Browserkennung und kann dafür Informationen auf Ihrem Gerät
                speichern. Rechtsgrundlage ist unser berechtigtes Interesse am Schutz vor automatisierten Anfragen (Art. 6 Abs. 1 S. 1 lit. f) DSGVO); der
                Zugriff auf Ihr Gerät ist dafür unbedingt erforderlich (§ 25 Abs. 2 Nr. 2 TDDDG).
            </p>
            <ul>
                <li>
                    <strong>Verarbeitete Datenarten:</strong> Bestandsdaten, Kontaktdaten, Inhaltsdaten, Meta-/Kommunikationsdaten
                </li>
                <li>
                    <strong>Rechtsgrundlage:</strong> Vertragserfüllung (Art. 6 Abs. 1 S. 1 lit. b) DSGVO)
                </li>
            </ul>
        </section>
        <section id="vertraege">
            <h2>7. Bezahlte Tarife, Kündigung und Widerruf</h2>
            <p>
                Die bezahlten Tarife verkauft die Creem OÜ (bis 18. Dezember 2026: Armitage Labs OÜ), Rotermanni 14, 10111 Tallinn, Estland. Creem verarbeitet
                Ihre Bestell-, Zahlungs- und Rechnungsdaten in eigener Verantwortung; es gelten die{" "}
                <a href="https://www.creem.io/privacy" rel="noopener noreferrer" target="_blank">
                    Datenschutzhinweise von Creem
                </a>
                . Kartendaten erhalten wir nicht.
            </p>
            <p>
                Für die Bestellung übermitteln wir Creem Ihre E-Mail-Adresse, die Kennung Ihres Kontos oder Ihrer Organisation und die Zahl der Plätze. Von
                Creem erhalten wir Kennungen, Status und Zeiträume Ihres Abonnements, um den Tarif freizuschalten.
            </p>
            <p>
                Kündigen oder widerrufen Sie über unsere Formulare, speichern wir Ihren Namen, Ihre E-Mail-Adresse, die Bezeichnung des Vertrags, Art, Zeitpunkt
                und gegebenenfalls Grund der Erklärung sowie das gewünschte Ende. Sie erhalten eine Bestätigung per E-Mail, und wir geben die Angaben an Creem
                weiter, soweit das zur Ausführung nötig ist. Ihre Angaben müssen wir auch ohne Konto prüfen können; deshalb fragen wir danach.
            </p>
            <ul>
                <li>
                    <strong>Rechtsgrundlage:</strong> Vertragserfüllung (Art. 6 Abs. 1 S. 1 lit. b) DSGVO) und gesetzliche Pflichten (Art. 6 Abs. 1 S. 1 lit. c)
                    DSGVO in Verbindung mit §§ 312k, 356a BGB und § 147 AO)
                </li>
            </ul>
        </section>
        <section id="kontakt">
            <h2>8. Kontaktaufnahme</h2>
            <p>
                Bei der Kontaktaufnahme mit uns (z.B. per E-Mail) werden die Angaben des Anfragenden verarbeitet, soweit dies zur Beantwortung der
                Kontaktanfragen und etwaiger angefragter Maßnahmen erforderlich ist.
            </p>
            <ul>
                <li>
                    <strong>Verarbeitete Datenarten:</strong> Kontaktdaten, Inhaltsdaten, Nutzungsdaten, Meta-/Kommunikationsdaten
                </li>
                <li>
                    <strong>Rechtsgrundlage:</strong> Berechtigte Interessen (Art. 6 Abs. 1 S. 1 lit. f) DSGVO), Vertragserfüllung (Art. 6 Abs. 1 S. 1 lit. b)
                    DSGVO)
                </li>
            </ul>
        </section>
        <section id="webanalyse">
            <h2>9. Webanalyse und Optimierung</h2>
            <p>
                Wir setzen Webanalyse-Dienste ein, um die Nutzung unseres Onlineangebotes auswerten und verbessern zu können. Die gewonnenen Statistiken dienen
                dazu, unser Angebot zu verbessern und für Nutzer interessanter auszugestalten.
            </p>
            <h3>PostHog</h3>
            <p>Wir nutzen die Analyseplattform PostHog. Anbieter: PostHog, Inc., 2261 Market Street #4008, San Francisco, CA 94114, USA.</p>
            <p>
                PostHog ermöglicht uns die Analyse des Nutzerverhaltens auf unserer Webseite, einschließlich Seitenaufrufe, Klicks und Interaktionen. Wir setzen
                PostHog ein, um unser Angebot zu verbessern und an die Bedürfnisse unserer Nutzer anzupassen.
            </p>
            <p>
                Haben Sie als angemeldeter Nutzer in die Analyse eingewilligt, erfasst unser Server auch die Läufe des Assistenten, im Chat wie ohne geöffneten
                Browser (z.B. Aufgaben, Auslöser, Workflows, Messenger-Antworten): Art des Laufs, Modell, Denkaufwand, Ergebnis und Tokenanzahl. Inhalte, Titel
                und Dateinamen werden nicht übermittelt; statt Ihrer Konto-ID wird ein Hashwert verwendet. Nach einem Widerruf werden diese Läufe nicht mehr
                übermittelt; die Einwilligung gilt höchstens ein Jahr.
            </p>
            <p>
                Lehnen Sie die Analyse ab, setzt PostHog keine Cookies und speichert nichts auf Ihrem Gerät. In diesem Fall können Seitenaufrufe und
                Interaktionen ohne Cookies gezählt werden. PostHog bildet dazu auf seinen Servern aus technischen Angaben wie IP-Adresse und Browserkennung
                einen Prüfwert, der Sie nicht über längere Zeit wiedererkennbar macht. Rechtsgrundlage ist unser berechtigtes Interesse an einer Zählung der
                Nutzung (Art. 6 Abs. 1 S. 1 lit. f) DSGVO). Sie können dem jederzeit unter security@neore.ai widersprechen.
            </p>
            <p>
                Unabhängig von dieser Einwilligung übermittelt unser Server bei einem Serverfehler einen Fehlerbericht an PostHog, damit wir den Fehler beheben
                können: Art, Ort und Text des Fehlers sowie den Hashwert statt Ihrer Konto-ID (berechtigtes Interesse, Art. 6 Abs. 1 S. 1 lit. f) DSGVO). Mit
                der Löschung Ihres Kontos werden auch diese Berichte gelöscht.
            </p>
            <ul>
                <li>
                    <strong>Verarbeitete Datenarten:</strong> Nutzungsdaten, Meta-/Kommunikationsdaten (IP-Adresse, Gerätetyp, Browser)
                </li>
                <li>
                    <strong>Rechtsgrundlage:</strong> Einwilligung (Art. 6 Abs. 1 S. 1 lit. a) DSGVO), soweit oben nichts anderes steht
                </li>
            </ul>
            <p>
                Weitere Informationen:{" "}
                <a href="https://posthog.com/privacy" rel="noopener noreferrer" target="_blank">
                    Datenschutzerklärung von PostHog
                </a>
            </p>
        </section>
        <section id="ki">
            <h2>10. Einsatz von KI-Modellen</h2>
            <p>
                Neore Chat ermöglicht die Nutzung verschiedener KI-Modelle (z.B. von OpenAI, Google, Anthropic und weiteren Anbietern). Bei der Nutzung dieser
                Modelle werden die von Ihnen eingegebenen Texte, hochgeladenen Dokumente und sonstige Inhaltsdaten an den jeweiligen KI-Anbieter übermittelt, um
                die gewünschte Antwort zu generieren.
            </p>
            <ul>
                <li>
                    <strong>Verarbeitete Datenarten:</strong> Inhaltsdaten (Texteingaben, Dokumente, Bilder)
                </li>
                <li>
                    <strong>Zweck:</strong> Erbringung der vertraglichen Leistung (KI-gestützte Chat-Funktionalität)
                </li>
                <li>
                    <strong>Rechtsgrundlage:</strong> Vertragserfüllung (Art. 6 Abs. 1 S. 1 lit. b) DSGVO)
                </li>
                <li>
                    <strong>Hinweis:</strong> Bitte geben Sie keine sensiblen personenbezogenen Daten (z.B. Gesundheitsdaten, Finanzdaten) in die Chat-Eingabe
                    ein, da diese an Drittanbieter übermittelt werden.
                </li>
            </ul>
            <h3>Training</h3>
            <p>
                Wir trainieren mit Ihren Inhalten keine KI-Modelle. Ob ein Modellanbieter Eingaben speichert oder auswertet, richtet sich nach seinen
                Bedingungen. Anbieter können Eingaben und Antworten für begrenzte Zeit aufbewahren, um Missbrauch zu erkennen. In den Einstellungen können Sie
                mit „Nie mit meinen Daten trainieren“ Anbieter ausschließen, die Daten zum Training verwenden können.
            </p>
            <h3>Automatische Prüfung von Bildern</h3>
            <p>
                Hochgeladene Bilder prüft ein KI-Modell auf der Infrastruktur von Cloudflare auf sexuelle Inhalte. Das Ergebnis speichern wir zur Datei; ein
                Treffer kann dazu führen, dass die Datei gesperrt wird. Sie können eine Prüfung durch einen Menschen verlangen: security@neore.ai.
                Rechtsgrundlage ist unser berechtigtes Interesse daran, Missbrauch und rechtswidrige Inhalte zu verhindern (Art. 6 Abs. 1 S. 1 lit. f) DSGVO).
            </p>
            <h3>Automatisch erstellte Gedächtniseinträge</h3>
            <p>
                Nur wenn Sie diese Funktion ausdrücklich aktivieren, wertet ein KI-Modell Ihre Unterhaltungen im Hintergrund aus und leitet daraus einzelne
                Aussagen über Sie ab (etwa Vorlieben, wiederkehrende Arbeitsweisen oder genannte Rahmenbedingungen). Diese Einträge werden mit einer Kategorie
                sowie einer Einschätzung zu Verlässlichkeit und Wichtigkeit gespeichert, bei widersprüchlichen Angaben aktualisiert oder ersetzt und in späteren
                Unterhaltungen automatisch herangezogen, um Antworten auf Sie abzustimmen.
            </p>
            <p>
                Es handelt sich um eine automatisierte Auswertung von Inhaltsdaten, nicht um eine automatisierte Entscheidung mit rechtlicher Wirkung im Sinne
                des Art. 22 DSGVO. Die Funktion ist standardmäßig ausgeschaltet; sie wirkt erst, wenn Sie sie in den Einstellungen unter „Personalisierung“
                aktivieren. Dort können Sie sie jederzeit wieder abschalten und einzelne oder alle Einträge einsehen und löschen.
            </p>
            <h3>Vektorindizes (Embeddings)</h3>
            <p>
                Um Ihre Unterhaltungen, hochgeladenen Dokumente und Gedächtniseinträge durchsuchbar zu machen, werden diese Inhalte in numerische
                Repräsentationen (Embeddings) umgewandelt und in einem Vektorindex gespeichert. Aus solchen Repräsentationen lässt sich der ursprüngliche Inhalt
                nicht wörtlich wiederherstellen, sie bleiben aber Ihrem Konto zugeordnet und werden mit dessen Löschung entfernt.
            </p>
            <h3>Weitere Datenquellen</h3>
            <ul>
                <li>
                    <strong>Import bestehender Chatverläufe:</strong> Laden Sie einen Export eines anderen Dienstes (z.B. ChatGPT, Claude, Gemini) hoch,
                    verarbeiten wir dessen Inhalte wie eigene Unterhaltungen. Enthält der Export Angaben über Dritte, sind Sie für deren Rechtmäßigkeit
                    verantwortlich.
                </li>
                <li>
                    <strong>Messenger-Anbindungen:</strong> Verbinden Sie einen Messenger (Telegram, Slack, Discord, WhatsApp, LINE, Feishu/Lark, Microsoft
                    Teams oder WeChat), werden die dort an den Bot gerichteten Nachrichten an uns übermittelt und wie Chat-Inhalte verarbeitet. Die dafür
                    nötigen Zugangsdaten speichern wir verschlüsselt. Zur Verwendung von Werkzeugen in Antworten auf solche Nachrichten siehe unten.
                </li>
                <li>
                    <strong>Abruf von Webinhalten:</strong> Fordern Sie eine Recherche oder das Öffnen einer Adresse an, ruft unser System die betreffende Seite
                    ab. Die Betreiber der aufgerufenen Seite erhalten dabei die technischen Verbindungsdaten unseres Dienstes, nicht Ihre IP-Adresse.
                </li>
                <li>
                    <strong>Eigene API-Schlüssel:</strong> Hinterlegen Sie eigene Zugangsschlüssel für Modellanbieter oder Werkzeuge, werden diese verschlüsselt
                    gespeichert und ausschließlich für Ihre eigenen Anfragen verwendet.
                </li>
            </ul>
            <ul>
                <li>
                    <strong>Verbundene Konten:</strong> Verbinden Sie Dienste wie Google Drive, Gmail, Notion, Slack, GitHub, GitLab oder Azure DevOps,
                    speichern wir die Zugangsschlüssel verschlüsselt und rufen die Inhalte ab, die für Ihre Anfragen und Automatisierungen nötig sind. Mit dem
                    Trennen der Verbindung werden die Schlüssel gelöscht.
                </li>
                <li>
                    <strong>Gespeicherte Website-Logins:</strong> Hinterlegen Sie im Tresor ein Login, damit ein Agent sich anmelden kann, speichern wir das
                    Passwort verschlüsselt. Es wird weder angezeigt noch an ein KI-Modell übermittelt.
                </li>
            </ul>
            <h3>Freigaben, Organisationen und Mitteilungen</h3>
            <ul>
                <li>
                    <strong>Freigaben:</strong> Teilen Sie eine Unterhaltung, eine Seite oder ein Projekt, sehen die Empfänger die Inhalte und Ihren Namen.
                    Öffentliche Links kann jeder öffnen, der sie kennt. Die öffentliche Kopie einer Unterhaltung läuft nach 1, 7 oder 30 Tagen ab, andere
                    Freigaben gelten, bis Sie sie beenden.
                </li>
                <li>
                    <strong>Organisationen:</strong> Inhaber und Administratoren sehen Mitglieder, Rollen und Auswertungen der Nutzung und können ein Protokoll
                    sicherheitsrelevanter Vorgänge einsehen.
                </li>
                <li>
                    <strong>Mitteilungen:</strong> Schalten Sie Mitteilungen auf einem Gerät ein, speichern wir eine Kennung des Geräts. Die Mitteilung läuft
                    über den Dienst Ihres Browsers oder Betriebssystems (Google, Apple, Mozilla, Microsoft), in der mobilen App zusätzlich über Expo.
                </li>
                <li>
                    <strong>Rückmeldungen:</strong> Senden Sie uns eine Rückmeldung aus der App, verarbeiten wir Ihren Text, angehängte Bilder und, wenn Sie
                    zustimmen, die Seite, von der Sie schreiben.
                </li>
            </ul>
            <ul>
                <li>
                    <strong>Rechtsgrundlage:</strong> Vertragserfüllung (Art. 6 Abs. 1 S. 1 lit. b) DSGVO); für Protokolle der Organisation und Rückmeldungen
                    berechtigte Interessen an Sicherheit und Verbesserung (Art. 6 Abs. 1 S. 1 lit. f) DSGVO)
                </li>
            </ul>
            <h3>Werkzeuge in Messenger-Antworten</h3>
            <p>
                Standardmäßig beantworten wir Nachrichten aus einer Messenger-Anbindung nur mit Text. Erst wenn Sie als Inhaber der Anbindung Werkzeuge für
                diese Anbindung ausdrücklich freigeben, darf die Antwort die von Ihnen ausgewählten Werkzeuggruppen nutzen: Websuche, Abruf von Webseiten,
                Bilderzeugung, Ausführung von Programmcode, Suche in Ihrer Wissensdatenbank, Datum und Uhrzeit sowie Ihre verbundenen Konnektoren und
                MCP-Server. Welche Werkzeuge zur Verfügung stehen, ergibt sich allein aus Ihren Einstellungen, nicht aus dem Inhalt der eingehenden Nachricht.
            </p>
            <p>
                Wird ein Werkzeug aufgerufen, gelangen Inhalte aus den Messenger-Nachrichten – etwa eine daraus abgeleitete Suchanfrage, eine Adresse oder eine
                Bildbeschreibung – an den jeweiligen Werkzeug- oder Modellanbieter (siehe Abschnitt „Empfänger“) bzw. an den Dienst hinter einem von Ihnen
                verbundenen Konnektor. Antworten mit Werkzeugen werden mit dem Modell Gemini 2.5 Flash (Google) erzeugt. Die Werkzeuge laufen unter Ihrem Konto,
                mit Ihrem Kontingent und Ihren hinterlegten Schlüsseln; erzeugte Bilder und Dateien werden an den Absender zurückgesendet. Geben Sie die
                Wissensdatenbank oder Konnektoren frei, können Inhalte daraus in Antworten an die Absender der Nachrichten gelangen – prüfen Sie daher, wem Sie
                den Bot zugänglich machen.
            </p>
            <ul>
                <li>
                    <strong>Betroffene Personen:</strong> Sie als Inhaber der Anbindung sowie die Absender der Messenger-Nachrichten
                </li>
                <li>
                    <strong>Rechtsgrundlage:</strong> Vertragserfüllung (Art. 6 Abs. 1 S. 1 lit. b) DSGVO) Ihnen gegenüber; hinsichtlich der Daten der Absender
                    berechtigte Interessen (Art. 6 Abs. 1 S. 1 lit. f) DSGVO) an der Beantwortung der an den Bot gerichteten Nachrichten
                </li>
            </ul>
            <h3>Sprachmodus und Sprachausgabe</h3>
            <p>
                Im freihändigen Sprachmodus werden Antworten vorgelesen. Bei angemeldeten Nutzern mit Konto übermitteln wir dazu den Text der Antwort –
                abschnittsweise, jeweils höchstens 1.000 Zeichen – sowie die gewählte Stimme über unser LLM-Gateway an FAL.ai, wo das Sprachmodell MiniMax
                Speech die Audiodaten erzeugt. Das Audio wird ausschließlich zur Wiedergabe an Ihren Browser zurückgegeben und weder in der Unterhaltung noch
                als Datei gespeichert. Gespeichert werden lediglich Nutzungsangaben ohne den Text (Anzahl der Zeichen, Modell, Kosten), um die Kosten mit Ihrem
                Guthaben zu verrechnen, sowie die Zeichenzahl für das tägliche Kontingent. Hinterlegen Sie einen eigenen FAL-Schlüssel, erfolgt die Übermittlung
                unter Ihrem eigenen Vertragsverhältnis mit fal.ai.
            </p>
            <p>
                Bei Gastkonten, nach Ausschöpfen des täglichen Kontingents, bei einem Fehler sowie für die Funktionen „Vorlesen“ und „Antworten automatisch
                vorlesen“ nutzen wir stattdessen die Sprachausgabe Ihres Browsers. Wie Ihr Browser oder Betriebssystem diese erzeugt (auf dem Gerät oder über
                einen Dienst des Herstellers), liegt außerhalb unseres Einflusses.
            </p>
            <p>
                Für die Spracheingabe in diesem Modus und beim Diktieren im Eingabefeld überträgt Ihr Browser bei angemeldeten Nutzern das Mikrofonsignal direkt
                an den Transkriptionsdienst ElevenLabs (Scribe); ElevenLabs erhält dabei auch Ihre IP-Adresse. Ist dieser Dienst nicht verfügbar, verwendet der
                Browser seine eigene Spracherkennung. Sprachaufnahmen aus der mobilen App leiten wir zur Umschrift an OpenAI weiter; die Aufnahme speichern wir
                dabei nicht.
            </p>
            <ul>
                <li>
                    <strong>Verarbeitete Datenarten:</strong> Inhaltsdaten (Antworttext, Spracheingabe), Nutzungsdaten, Meta-/Kommunikationsdaten
                </li>
                <li>
                    <strong>Rechtsgrundlage:</strong> Vertragserfüllung (Art. 6 Abs. 1 S. 1 lit. b) DSGVO)
                </li>
            </ul>
            <h3>Ausführung auf Ihren eigenen Geräten (Desktop-App)</h3>
            <p>
                Mit der Neore-Desktop-App können Sie Ihren Computer als Gerät mit Ihrem Konto koppeln. Erst nach dieser Kopplung, die Sie auf dem Computer
                selbst bestätigen, darf der KI-Assistent dort Dateien in von Ihnen freigegebenen Ordnern auflisten, lesen und schreiben, Befehle in einer
                Kommandozeile ausführen (unter macOS und Linux in einer Sandbox des Betriebssystems) und von Ihnen lokal eingerichtete MCP-Server nutzen. Jede
                einzelne Aktion wird auf dem Computer angezeigt und läuft erst, wenn Sie sie dort erlauben oder für das betreffende Werkzeug eine Dauerfreigabe
                erteilt haben. Freigegebene Ordner, lokale MCP-Server und Dauerfreigaben werden nur auf Ihrem Computer gespeichert. Diese Werkzeuge stehen nur
                in Ihren eigenen, nicht geteilten Unterhaltungen zur Verfügung.
            </p>
            <p>Dabei verarbeiten wir auf unseren Servern:</p>
            <ul>
                <li>
                    <strong>Gerätedaten:</strong> Name und Betriebssystem des Geräts, Zeitpunkt der Kopplung und der letzten Aktivität, die Liste der
                    angebotenen Werkzeuge sowie einen verschlüsselt gespeicherten Schlüssel, mit dem Anfragen und Ergebnisse signiert werden.
                </li>
                <li>
                    <strong>Aktivitätsprotokoll:</strong> für jede Aktion das Werkzeug, die Eingabe (z.B. Dateipfad oder Befehl), Ihre Entscheidung, den Status
                    und das Ergebnis bzw. die Ausgabe (höchstens 64 KB), jeweils mit Bezug zur Unterhaltung. Es dient der Anzeige unter „Geräteaktivität“.
                </li>
                <li>
                    <strong>Inhalte in der Unterhaltung:</strong> Das Ergebnis einer Aktion – etwa der Inhalt einer gelesenen Datei oder die Ausgabe eines
                    Befehls – wird Teil der Unterhaltung, mit ihr gespeichert und wie andere Chat-Inhalte an den gewählten KI-Modellanbieter übermittelt.
                </li>
            </ul>
            <p>
                Entfernen Sie ein Gerät, werden seine Gerätedaten gelöscht; das Aktivitätsprotokoll bleibt bis zum Ablauf seiner Speicherdauer (Abschnitt
                „Löschung von Daten“) erhalten. Geräte und Aktivitätsprotokoll sind in Datenexport und Kontolöschung enthalten.
            </p>
            <ul>
                <li>
                    <strong>Verarbeitete Datenarten:</strong> Inhaltsdaten, Nutzungsdaten, Meta-/Kommunikationsdaten (Geräteinformationen)
                </li>
                <li>
                    <strong>Rechtsgrundlage:</strong> Vertragserfüllung (Art. 6 Abs. 1 S. 1 lit. b) DSGVO)
                </li>
            </ul>
            <h3>Coding-Agenten</h3>
            <p>
                Lassen Sie einen Coding-Agenten auf Ihrem gekoppelten Computer arbeiten, werden seine Nachrichten, Werkzeugaufrufe, Rückfragen und Ausgaben an
                uns übertragen und in der Unterhaltung gespeichert. Ihre Anmeldung beim Anbieter des Agenten lesen und speichern wir nicht. Läuft der Agent in
                der Cloud, arbeitet er in einer abgetrennten Umgebung von E2B. Nur wenn Sie es einschalten, überträgt die Desktop-App je Tag und Modell
                Zählwerte zur Nutzung Ihrer Coding-Agenten, ohne Eingaben, Pfade oder Inhalte.
            </p>
            <ul>
                <li>
                    <strong>Rechtsgrundlage:</strong> Vertragserfüllung (Art. 6 Abs. 1 S. 1 lit. b) DSGVO); für die Zählwerte Ihre Einwilligung (Art. 6 Abs. 1
                    S. 1 lit. a) DSGVO)
                </li>
            </ul>
        </section>
        <section id="auftragsverarbeiter">
            {/* TODO(legal): the recipients below follow from what the code calls, not from signed paperwork. Before publishing, confirm for EACH one: the legal entity and address, that an Art. 28 GDPR contract is in place, and whether it is EU-U.S. DPF certified or relies on SCCs. Then align the section on transfers with the answer. */}
            <h2>11. Empfänger</h2>
            <p>
                Die folgenden Dienstleister können Daten für uns verarbeiten. Soweit sie das in unserem Auftrag tun, geschieht es auf Grundlage eines Vertrags
                nach Art. 28 DSGVO. Eine Übersicht steht auf der Seite <Link to="/unterauftragnehmer">Unterauftragnehmer</Link>.
            </p>
            <h3>Cloudflare, Inc.</h3>
            <p>101 Townsend St, San Francisco, CA 94107, USA</p>
            <p>
                <strong>Zweck:</strong> Content Delivery Network (CDN), DDoS-Schutz, DNS und Webhosting (Workers) sowie der Betrieb unseres Backends: Datenbank
                (D1), Objektspeicher für hochgeladene Dateien (R2), Durable Objects, Vektorindex für die Wissensdatenbank (Vectorize), Warteschlangen,
                E-Mail-Zustellung und Browser-Rendering. Konto-, Chat- und Dokumentdaten werden damit bei Cloudflare gespeichert.
            </p>
            <h3>KI-Modellanbieter</h3>
            <p>OpenRouter, Groq, xAI, Google, OpenAI, Requesty, FAL.ai, Black Forest Labs, Replicate</p>
            <p>
                <strong>Zweck:</strong> Erzeugung von Antworten, Bildern, Video und Audio. Diesen Anbietern werden die Inhalte Ihrer Eingaben (Prompts),
                beigefügte Dateien sowie der für die Antwort benötigte Gesprächsverlauf übermittelt. Welcher Anbieter eine einzelne Anfrage verarbeitet, hängt
                vom gewählten Modell ab. Hinterlegen Sie einen eigenen API-Schlüssel („Bring Your Own Key“), erfolgt die Übermittlung an den betreffenden
                Anbieter auf Grundlage Ihres eigenen Vertragsverhältnisses mit diesem.
            </p>
            <p>
                FAL.ai erzeugt zudem die Sprachausgabe im Sprachmodus (Modell MiniMax Speech); dafür erhält FAL.ai den vorzulesenden Antworttext und die
                gewählte Stimme.
            </p>
            <h3>ElevenLabs</h3>
            <p>
                <strong>Zweck:</strong> Spracherkennung (Transkription) beim Diktieren und im Sprachmodus. Ihr Browser überträgt das Mikrofonsignal mit einem
                kurzlebigen, einmal verwendbaren Zugangstoken direkt an ElevenLabs.
            </p>
            <h3>Werkzeug- und Datenanbieter</h3>
            <p>
                Exa, Tavily, Firecrawl, Parallel, Valyu (Websuche und Recherche), E2B (Ausführung von Programmcode), GitHub, Google Maps, OpenWeather, Spotify,
                TMDB, CoinGecko, Amadeus, Supadata, Wolfram Alpha, Yahoo Finance, ExchangeRate-API, Stack Exchange
            </p>
            <p>
                <strong>Zweck:</strong> Ausführung der von Ihnen im Chat angeforderten Werkzeuge sowie der Werkzeuge, die Sie für Messenger-Antworten
                freigegeben haben. Eine Übermittlung findet nur statt, wenn das jeweilige Werkzeug im Verlauf einer Unterhaltung tatsächlich aufgerufen wird,
                und beschränkt sich auf die dafür erforderliche Eingabe (etwa eine Suchanfrage, eine URL oder ein Codeausschnitt).
            </p>
            <h3>PostHog, Inc.</h3>
            <p>2261 Market Street #4008, San Francisco, CA 94114, USA</p>
            <p>
                <strong>Zweck:</strong> Webanalyse, Produktanalyse, Feature-Flags
            </p>
        </section>
        <section id="drittland">
            <h2>12. Internationale Datentransfers</h2>
            <p>
                Im Rahmen unserer Datenverarbeitung werden personenbezogene Daten an Drittländer außerhalb der Europäischen Union bzw. des Europäischen
                Wirtschaftsraums übermittelt, insbesondere in die USA.
            </p>
            <h3>Rechtsgrundlage der Übermittlung</h3>
            <p>
                Die Datenübermittlung in die USA erfolgt auf Grundlage des Angemessenheitsbeschlusses der Europäischen Kommission gemäß Art. 45 DSGVO zum
                EU-U.S. Data Privacy Framework (DPF). Sofern Empfänger nicht unter dem DPF zertifiziert sind, stützen wir die Übermittlung auf
                Standardvertragsklauseln der EU-Kommission gemäß Art. 46 Abs. 2 lit. c) DSGVO, ergänzt durch geeignete technische und organisatorische
                Maßnahmen.
            </p>
            <p>
                Maßgeblich ist, ob der Empfänger im{" "}
                <a href="https://www.dataprivacyframework.gov" rel="noopener noreferrer" target="_blank">
                    Verzeichnis des Data Privacy Framework
                </a>{" "}
                als aktiv eingetragen ist.
            </p>
            <h3>Betroffene Dienste</h3>
            <ul>
                <li>
                    <strong>Cloudflare, Inc.</strong> – unter dem EU-U.S. DPF zertifiziert; Datenbanken und Dateispeicher liegen in der EU-Jurisdiktion
                </li>
                <li>
                    <strong>KI-Modellanbieter</strong> (OpenRouter, Groq, xAI, Google, OpenAI, Requesty, FAL.ai, Black Forest Labs, Replicate) –
                    Standardvertragsklauseln (SCCs), soweit nicht unter dem EU-U.S. DPF zertifiziert
                </li>
                <li>
                    <strong>ElevenLabs</strong> – Standardvertragsklauseln (SCCs), soweit nicht unter dem EU-U.S. DPF zertifiziert
                </li>
                <li>
                    <strong>Werkzeug- und Datenanbieter</strong> – Standardvertragsklauseln (SCCs), soweit eine Übermittlung durch Aufruf des jeweiligen
                    Werkzeugs ausgelöst wird
                </li>
                <li>
                    <strong>PostHog, Inc.</strong> – unter dem EU-U.S. DPF zertifiziert
                </li>
            </ul>
            <p>
                Sie können eine Kopie der Standardvertragsklauseln bei uns anfordern. Kontaktdaten finden Sie im ersten Abschnitt dieser Datenschutzerklärung.
            </p>
        </section>
        <section id="cookies">
            <h2>13. Cookies und Speichertechnologien</h2>
            <p>
                Wir setzen Cookies und vergleichbare Speichertechnologien (z.B. Local Storage) ein, um unser Onlineangebot sicher und nutzerfreundlich
                bereitzustellen. Gemäß § 25 Abs. 1 TDDDG ist das Speichern von und der Zugriff auf Informationen in der Endeinrichtung des Endnutzers nur mit
                dessen Einwilligung zulässig, es sei denn, dies ist technisch unbedingt erforderlich (§ 25 Abs. 2 TDDDG).
            </p>
            <h3>Notwendige Cookies</h3>
            <p>
                Bestimmte Cookies sind technisch erforderlich, damit die Webseite funktioniert (z.B. Session-Cookies für die Authentifizierung). Diese sind
                gemäß § 25 Abs. 2 TDDDG von der Einwilligungspflicht ausgenommen. Die Verarbeitung der damit verbundenen personenbezogenen Daten erfolgt auf
                Grundlage unserer berechtigten Interessen gemäß Art. 6 Abs. 1 S. 1 lit. f) DSGVO.
            </p>
            <p>Dazu gehören:</p>
            <ul>
                <li>das Sitzungs-Cookie der Anmeldung,</li>
                <li>das Cookie „locale“ mit Ihrer Sprache (30 Tage),</li>
                <li>das Cookie und der Eintrag „c15t“ mit Ihrer Auswahl im Cookie-Banner,</li>
                <li>Einträge im Speicher des Browsers für Einstellungen der Ansicht, Entwürfe und die Nutzung ohne Verbindung,</li>
                <li>die Einträge von Cloudflare Turnstile bei der Sicherheitsabfrage.</li>
            </ul>
            <h3>Analyse-Cookies</h3>
            <p>
                Cookies für Analysezwecke (z.B. PostHog) werden nur mit Ihrer Einwilligung gemäß § 25 Abs. 1 TDDDG i.V.m. Art. 6 Abs. 1 S. 1 lit. a) DSGVO
                gesetzt. Sie können Ihre Einwilligung jederzeit über die Cookie-Einstellungen widerrufen.
            </p>
        </section>
        <section id="rechte">
            <h2>14. Rechte der betroffenen Personen</h2>
            <p>Ihnen stehen als Betroffene nach der DSGVO verschiedene Rechte zu, die sich insbesondere aus Art. 15 bis 21 DSGVO ergeben:</p>
            <ul>
                <li>
                    <strong>Widerspruchsrecht (Art. 21 DSGVO):</strong> Sie haben das Recht, aus Gründen, die sich aus Ihrer besonderen Situation ergeben,
                    jederzeit gegen die Verarbeitung Sie betreffender personenbezogener Daten, die auf Grundlage von Art. 6 Abs. 1 S. 1 lit. f) DSGVO erfolgt,
                    Widerspruch einzulegen.
                </li>
                <li>
                    <strong>Widerrufsrecht bei Einwilligungen:</strong> Sie haben das Recht, erteilte Einwilligungen jederzeit zu widerrufen.
                </li>
                <li>
                    <strong>Auskunftsrecht (Art. 15 DSGVO):</strong> Sie haben das Recht, eine Bestätigung darüber zu verlangen, ob betreffende Daten
                    verarbeitet werden, und auf Auskunft über diese Daten.
                </li>
                <li>
                    <strong>Berichtigungsrecht (Art. 16 DSGVO):</strong> Sie haben das Recht, die Berichtigung unrichtiger oder die Vervollständigung Sie
                    betreffender Daten zu verlangen.
                </li>
                <li>
                    <strong>Löschungsrecht (Art. 17 DSGVO):</strong> Sie haben das Recht, zu verlangen, dass betreffende Daten unverzüglich gelöscht werden.
                </li>
                <li>
                    <strong>Recht auf Einschränkung der Verarbeitung (Art. 18 DSGVO):</strong> Sie haben das Recht, die Einschränkung der Verarbeitung zu
                    verlangen.
                </li>
                <li>
                    <strong>Recht auf Datenübertragbarkeit (Art. 20 DSGVO):</strong> Sie haben das Recht, die Sie betreffenden Daten in einem strukturierten,
                    gängigen und maschinenlesbaren Format zu erhalten.
                </li>
                <li>
                    <strong>Keine automatisierte Entscheidung:</strong> Entscheidungen, die allein auf automatisierter Verarbeitung beruhen und Ihnen gegenüber
                    rechtliche oder ähnlich erhebliche Wirkung haben (Art. 22 DSGVO), treffen wir nicht.
                </li>
                <li>
                    <strong>Beschwerderecht bei einer Aufsichtsbehörde:</strong> Sie haben das Recht, sich bei einer Aufsichtsbehörde zu beschweren, wenn Sie
                    der Ansicht sind, dass die Verarbeitung der Sie betreffenden personenbezogenen Daten gegen die DSGVO verstößt.
                </li>
            </ul>
            <p>
                Schreiben Sie uns dazu an security@neore.ai. Auskunft, Export und Löschung können Sie auch selbst in den Einstellungen unter „Datenschutz &
                Daten“ auslösen. Zuständig für uns ist das Bayerische Landesamt für Datenschutzaufsicht, Promenade 18, 91522 Ansbach,{" "}
                <a href="https://www.lda.bayern.de" rel="noopener noreferrer" target="_blank">
                    www.lda.bayern.de
                </a>
                .
            </p>
        </section>
        <section id="loeschung">
            <h2>15. Löschung von Daten</h2>
            <p>
                Die von uns verarbeiteten Daten werden nach Maßgabe der gesetzlichen Vorgaben gelöscht, sobald deren zur Verarbeitung erlaubte Einwilligungen
                widerrufen werden oder sonstige Erlaubnisse entfallen (z.B. wenn der Zweck der Verarbeitung dieser Daten entfallen ist oder sie für den Zweck
                nicht erforderlich sind).
            </p>
            <p>
                Sofern die Daten nicht gelöscht werden, weil sie für andere und gesetzlich zulässige Zwecke erforderlich sind, wird deren Verarbeitung auf diese
                Zwecke beschränkt. D.h., die Daten werden gesperrt und nicht für andere Zwecke verarbeitet. Das gilt z.B. für Daten, die aus handels- oder
                steuerrechtlichen Gründen aufbewahrt werden müssen.
            </p>
            <p>Nutzer können ihr Konto und die damit verbundenen Daten jederzeit in den Kontoeinstellungen löschen.</p>
            <h3>Konkrete Speicherdauern</h3>
            <p>Soweit keine längere gesetzliche Aufbewahrungspflicht besteht, gelten die folgenden Fristen:</p>
            <ul>
                <li>
                    <strong>Konto-, Chat- und Dokumentdaten:</strong> bis zur Löschung durch Sie. Mit der Kontolöschung werden auch Unterhaltungen, Dateien,
                    Gedächtniseinträge und Vektorindizes entfernt.
                </li>
                <li>
                    <strong>Verlaufsdaten der KI-Verarbeitung:</strong> 90 Tage.
                </li>
                <li>
                    <strong>Nutzungsstatistik</strong> (je Tag und Skill: Anzahl der Antworten, verbrauchte Token und Kosten, Grundlage der Nutzungsübersicht):
                    400 Tage. Die Kennungen, mit denen einzelne Antworten nur einmal gezählt werden, werden nach zwei Tagen gelöscht, sobald die einmalige
                    Nacherfassung älterer Antworten für Ihr Konto abgeschlossen ist.
                </li>
                <li>
                    <strong>Aktivitätsprotokoll gekoppelter Geräte:</strong> 30 Tage ab der jeweiligen Aktion; die Bereinigung läuft regelmäßig, bei länger
                    inaktiven Konten spätestens bei der nächsten Nutzung.
                </li>
                <li>
                    <strong>Freigabeverlauf von Unterhaltungen</strong> (wer eine Unterhaltung geteilt, eine Einladung erstellt oder angenommen, eine Freigabe
                    beendet oder einen Zugriff geändert oder entzogen hat; dazu die Unterhaltung, deren Inhaber, die betroffene Person, gegebenenfalls die
                    Organisation, die Zugriffsstufe und der Zeitpunkt; nur Kennungen und feste Angaben, keine Namen, Titel, E-Mail-Adressen oder Inhalte; zur
                    Klärung von Streitfällen und zur Prüfung geänderter Zugriffe auf Grundlage unserer berechtigten Interessen, Art. 6 Abs. 1 S. 1 lit. f)
                    DSGVO): 12 Monate ab dem jeweiligen Ereignis. Bei der Kontolöschung wird Ihre Kennung durch einen Platzhalter ersetzt. Sind weitere Personen
                    beteiligt, bleibt der Eintrag bis zum Ablauf der 12 Monate bestehen und kann über die übrigen Angaben (z. B. Unterhaltung und Zeitpunkt)
                    weiterhin Rückschlüsse auf Sie zulassen; ein Eintrag ohne weitere beteiligte Person wird gelöscht.
                </li>
                <li>
                    <strong>Erklärungen zu Kündigung und Widerruf:</strong> sechs Jahre ab dem Ende des Jahres, in dem sie eingegangen sind (Aufbewahrung von
                    Geschäftsbriefen, § 147 AO).
                </li>
                <li>
                    <strong>Protokoll einer Organisation über Verwaltung und Sicherheit:</strong> 12 Monate.
                </li>
                <li>
                    <strong>Mitteilungen in der App:</strong> 30 Tage.
                </li>
                <li>
                    <strong>Gespeicherte Anweisungen ausgeführter Routinen:</strong> 28 Tage nach dem Ende des Laufs.
                </li>
                <li>
                    <strong>Ereignisse der Schnittstelle (API) und ihre Zustellung:</strong> sieben Tage.
                </li>
                <li>
                    <strong>Abgelaufene oder nicht mehr gebrauchte Anmeldecodes und Zähler zur Abwehr von Missbrauch:</strong> regelmäßige, in der Regel
                    stündliche Löschung nach ihrem Ablauf.
                </li>
                <li>
                    <strong>Nachrichten in Unterhaltungen anderer Personen:</strong> bleiben nach der Löschung Ihres Kontos bestehen und zeigen statt Ihres
                    Namens „Gelöschter Benutzer“.
                </li>
                <li>
                    <strong>Audiodaten der Sprachausgabe:</strong> keine Speicherung.
                </li>
                <li>
                    <strong>Temporäre Unterhaltungen:</strong> bis zum Ablauf der von Ihnen gewählten Frist; die Löschung läuft stündlich.
                </li>
                <li>
                    <strong>Hochgeladene Dateien ohne Bezug zu einer Unterhaltung:</strong> stündliche Löschung.
                </li>
                <li>
                    <strong>Bereitgestellte Datenexporte:</strong> Löschung nach Ablauf des Download-Zeitraums, Prüfung alle sechs Stunden.
                </li>
                <li>
                    <strong>Anträge nach Art. 15 ff. DSGVO:</strong> Bearbeitung innerhalb der Frist des Art. 12 Abs. 3 DSGVO; offene Anträge laufen nach 30
                    Tagen ab.
                </li>
            </ul>
        </section>
        <section id="aenderungen">
            <h2>16. Änderung dieser Datenschutzerklärung</h2>
            <p>
                Wir behalten uns vor, diese Datenschutzerklärung anzupassen, damit sie stets den aktuellen rechtlichen Anforderungen entspricht oder um
                Änderungen unserer Leistungen in der Datenschutzerklärung umzusetzen, z.B. bei der Einführung neuer Services. Für Ihren erneuten Besuch gilt
                dann die neue Datenschutzerklärung.
            </p>
        </section>
    </LegalPage>
);

export default DatenschutzDe;
