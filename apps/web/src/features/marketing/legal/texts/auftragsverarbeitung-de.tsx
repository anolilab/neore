import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "parteien", title: "Parteien und Geltung" },
    { id: "gegenstand", title: "Gegenstand, Art, Zweck und Dauer" },
    { id: "daten", title: "Arten der Daten und betroffene Personen" },
    { id: "weisungen", title: "Weisungen" },
    { id: "vertraulichkeit", title: "Vertraulichkeit" },
    { id: "sicherheit", title: "Sicherheit der Verarbeitung" },
    { id: "unterauftrag", title: "Unterauftragsverarbeiter" },
    { id: "unterstuetzung", title: "Unterstützung des Auftraggebers" },
    { id: "verletzung", title: "Verletzungen des Schutzes personenbezogener Daten" },
    { id: "loeschung", title: "Rückgabe und Löschung" },
    { id: "nachweise", title: "Nachweise und Kontrollen" },
    { id: "haftung", title: "Haftung, Laufzeit und Rangfolge" },
    { id: "massnahmen", title: "Anlage: Technische und organisatorische Maßnahmen" },
];

const AuftragsverarbeitungDe: FC = () => (
    <LegalPage
        contents={CONTENTS}
        language="de"
        path="/auftragsverarbeitung"
        stand="Vertrag nach Art. 28 DSGVO. Stand: 2. Januar 2027"
        title={<>Auftrags&shy;verarbeitung</>}
    >
        <section id="parteien">
            <h2>1. Parteien und Geltung</h2>
            <p>
                (1) Auftraggeber ist das Unternehmen oder die andere verantwortliche Stelle, die Neore nach den <Link to="/agb">AGB</Link> nutzt. Auftragnehmer
                ist Daniel Bannert, Bäckergasse 37, 93059 Regensburg, E-Mail security@neore.ai.
            </p>
            <p>
                (2) Dieser Vertrag ist Bestandteil des Nutzungsvertrags. Er gilt, soweit der Auftragnehmer personenbezogene Daten im Auftrag des Auftraggebers
                verarbeitet. Er gilt nicht für die private Nutzung durch Verbraucher.
            </p>
            <p>
                (3) Nicht erfasst sind Konto- und Anmeldedaten, die Abwehr von Missbrauch, die Abrechnung und die eigene Messung der Nutzung. Dafür ist der
                Auftragnehmer selbst verantwortlich; es gilt die <Link to="/datenschutz">Datenschutzerklärung</Link>.
            </p>
            <p>
                (4) Ist der Auftraggeber selbst Auftragsverarbeiter, ist der Auftragnehmer sein Unterauftragsverarbeiter. Der Auftraggeber stellt sicher, dass
                sein Kunde dem zugestimmt hat.
            </p>
        </section>
        <section id="gegenstand">
            <h2>2. Gegenstand, Art, Zweck und Dauer</h2>
            <p>
                (1) Gegenstand ist die Verarbeitung der Inhalte, die der Auftraggeber und seine Nutzer in Neore eingeben, hochladen, verbinden oder erzeugen
                lassen.
            </p>
            <p>
                (2) Die Verarbeitung umfasst das Erheben, Speichern, Auswerten, Durchsuchbarmachen, Übermitteln an die gewählten Modelle, Werkzeuge und
                Empfänger, Anzeigen, Exportieren und Löschen. Zweck ist allein, den Dienst für den Auftraggeber zu erbringen. Der Auftragnehmer trainiert mit
                den Daten keine KI-Modelle.
            </p>
            <p>(3) Die Dauer entspricht der Laufzeit des Nutzungsvertrags zuzüglich der Zeit bis zur Löschung nach Ziffer 10.</p>
        </section>
        <section id="daten">
            <h2>3. Arten der Daten und betroffene Personen</h2>
            <p>
                (1) Verarbeitet werden, soweit sie Personenbezug haben: Unterhaltungen und Anweisungen, Dokumente, Bilder, Audio- und Videodateien, daraus
                abgeleitete Texte, Vektoren und Gedächtniseinträge, Inhalte verbundener Dienste, Messenger, Repositorys und Geräte, Aufgaben, Workflows und ihre
                Ergebnisse, Notizen sowie Protokolle über Werkzeugaufrufe.
            </p>
            <p>
                (2) Betroffen sind die Nutzer des Auftraggebers und Personen, über die Daten in den Inhalten enthalten sind, etwa Kunden, Interessenten,
                Beschäftigte und Kommunikationspartner.
            </p>
            <p>
                (3) Der Auftraggeber entscheidet, welche Daten er eingibt. Besondere Kategorien personenbezogener Daten (Art. 9 DSGVO) darf er nur eingeben,
                wenn er dazu berechtigt ist und die Maßnahmen in der Anlage dafür ausreichen.
            </p>
        </section>
        <section id="weisungen">
            <h2>4. Weisungen</h2>
            <p>
                (1) Der Auftragnehmer verarbeitet die Daten nur auf dokumentierte Weisung des Auftraggebers, auch bei Übermittlungen in ein Drittland. Weisungen
                sind dieser Vertrag, der Nutzungsvertrag und die Eingaben und Einstellungen im Dienst, insbesondere die Auswahl eines Modells oder Werkzeugs.
                Weitere Weisungen erteilt der Auftraggeber in Textform.
            </p>
            <p>
                (2) Ist der Auftragnehmer nach dem Recht der Union oder eines Mitgliedstaats zu einer anderen Verarbeitung verpflichtet, teilt er das vorher
                mit, soweit das Recht es nicht verbietet.
            </p>
            <p>
                (3) Hält der Auftragnehmer eine Weisung für rechtswidrig, weist er unverzüglich darauf hin. Er darf die Ausführung aussetzen, bis der
                Auftraggeber sie bestätigt oder ändert.
            </p>
        </section>
        <section id="vertraulichkeit">
            <h2>5. Vertraulichkeit</h2>
            <p>
                Zugriff auf die Daten erhalten nur Personen, die ihn zur Erbringung des Dienstes brauchen und die zur Vertraulichkeit verpflichtet sind oder
                einer gesetzlichen Verschwiegenheitspflicht unterliegen. Die Pflicht besteht nach Vertragsende fort.
            </p>
        </section>
        <section id="sicherheit">
            <h2>6. Sicherheit der Verarbeitung</h2>
            <p>
                Der Auftragnehmer trifft die nach Art. 32 DSGVO erforderlichen technischen und organisatorischen Maßnahmen. Ihr Stand ergibt sich aus der
                Anlage. Er darf sie weiterentwickeln, solange das vereinbarte Schutzniveau nicht unterschritten wird.
            </p>
        </section>
        <section id="unterauftrag">
            <h2>7. Unterauftragsverarbeiter</h2>
            <p>
                (1) Der Auftraggeber genehmigt allgemein den Einsatz von Unterauftragsverarbeitern. Die eingesetzten stehen auf der Seite{" "}
                <Link to="/unterauftragnehmer">Unterauftragnehmer</Link>.
            </p>
            <p>
                (2) Der Auftragnehmer kündigt neue oder ersetzte Unterauftragsverarbeiter mindestens 30 Tage vorher per E-Mail an den Inhaber der Organisation
                an. Der Auftraggeber kann innerhalb dieser Frist aus einem datenschutzrechtlichen Grund in Textform widersprechen. Finden die Parteien keine
                Lösung, kann er den Nutzungsvertrag zum Zeitpunkt der Änderung kündigen; im Voraus bezahlte Beträge werden anteilig erstattet.
            </p>
            <p>
                (3) Der Auftragnehmer verpflichtet jeden Unterauftragsverarbeiter vertraglich auf im Wesentlichen dieselben Datenschutzpflichten und haftet für
                dessen Pflichterfüllung wie für die eigene.
            </p>
            <p>(4) Übermittlungen in ein Drittland erfolgen nur, wenn die Voraussetzungen der Art. 44 ff. DSGVO erfüllt sind.</p>
            <p>
                (5) Anbieter, mit denen der Auftraggeber einen eigenen Vertrag hat, etwa über eigene Zugangsschlüssel, verbundene Konten, Messenger oder selbst
                eingetragene Endpunkte, sind keine Unterauftragsverarbeiter des Auftragnehmers.
            </p>
        </section>
        <section id="unterstuetzung">
            <h2>8. Unterstützung des Auftraggebers</h2>
            <p>
                (1) Der Auftragnehmer unterstützt den Auftraggeber mit geeigneten Maßnahmen dabei, Anträge betroffener Personen nach Kapitel III DSGVO zu
                erfüllen. Wendet sich eine Person direkt an den Auftragnehmer, leitet er den Antrag unverzüglich weiter.
            </p>
            <p>
                (2) Er unterstützt den Auftraggeber bei den Pflichten nach Art. 32 bis 36 DSGVO, soweit es diese Verarbeitung betrifft und er über die
                Informationen verfügt.
            </p>
        </section>
        <section id="verletzung">
            <h2>9. Verletzungen des Schutzes personenbezogener Daten</h2>
            <p>
                Der Auftragnehmer meldet dem Auftraggeber eine Verletzung, die den Auftrag betrifft, unverzüglich nach Bekanntwerden per E-Mail an den Inhaber
                der Organisation. Die Meldung beschreibt, soweit bekannt, die Art der Verletzung, die betroffenen Personen und Datensätze, die wahrscheinlichen
                Folgen und die Maßnahmen. Fehlende Angaben reicht er nach.
            </p>
        </section>
        <section id="loeschung">
            <h2>10. Rückgabe und Löschung</h2>
            <p>
                (1) Der Auftraggeber kann Daten während der Laufzeit selbst exportieren und löschen. Nach Vertragsende kann er seine Daten 30 Tage lang abrufen
                oder ihre Herausgabe in einem gängigen Format verlangen.
            </p>
            <p>
                (2) Danach löscht der Auftragnehmer die Daten, soweit keine gesetzliche Aufbewahrungspflicht besteht, und bestätigt das auf Verlangen in
                Textform. Verlangt der Auftraggeber die Löschung früher, löscht er sie dann.
            </p>
        </section>
        <section id="nachweise">
            <h2>11. Nachweise und Kontrollen</h2>
            <p>(1) Der Auftragnehmer stellt alle Informationen bereit, die nötig sind, um die Einhaltung von Art. 28 DSGVO nachzuweisen.</p>
            <p>
                (2) Der Auftraggeber oder ein von ihm beauftragter, zur Verschwiegenheit verpflichteter Prüfer darf die Einhaltung überprüfen, auch vor Ort.
                Prüfungen kündigt er in der Regel 14 Tage vorher an. Sie finden höchstens einmal im Jahr statt, außer eine Aufsichtsbehörde verlangt sie oder es
                besteht ein konkreter Verdacht auf einen Verstoß. Daten anderer Kunden sind ausgenommen.
            </p>
        </section>
        <section id="haftung">
            <h2>12. Haftung, Laufzeit und Rangfolge</h2>
            <p>(1) Für die Haftung zwischen den Parteien gelten die AGB. Art. 82 DSGVO bleibt unberührt.</p>
            <p>
                (2) Dieser Vertrag gilt, solange der Auftragnehmer Daten des Auftraggebers verarbeitet. Bei Widersprüchen geht er in Fragen des Datenschutzes
                den AGB vor.
            </p>
            <p>(3) Der Auftraggeber kann eine unterzeichnete Fassung unter security@neore.ai anfordern.</p>
        </section>
        <section id="massnahmen">
            <h2>13. Anlage: Technische und organisatorische Maßnahmen</h2>
            <ul>
                <li>
                    <strong>Speicherort:</strong> Datenbanken (Cloudflare D1), Durable Objects und Dateispeicher (Cloudflare R2) des Produktivsystems sind auf
                    die EU-Jurisdiktion von Cloudflare festgelegt. Nicht auf die EU festgelegt sind die Ausführung der Anwendung, Warteschlangen,
                    Zwischenspeicher (KV), Vektorindizes, Workers AI, Protokolle und Ablaufberichte.
                </li>
                <li>
                    <strong>Trennung:</strong> Die Daten eines Nutzers liegen in einem eigenen, nach seiner Kennung getrennten Datenbereich. Abfragen prüfen
                    zusätzlich auf Zeilenebene, ob der Aufrufer Zugriff hat.
                </li>
                <li>
                    <strong>Zugriff:</strong> Rollen und Rechte je Organisation, Zwei-Faktor-Anmeldung und Passkeys; Verwaltungsfunktionen nur für
                    Administratoren der Plattform. Ihre Handlungen werden protokolliert.
                </li>
                <li>
                    <strong>Verschlüsselung:</strong> Übertragung über TLS. Hinterlegte Zugangsschlüssel, Zugangsdaten verbundener Dienste und gespeicherte
                    Website-Logins werden zusätzlich mit AES-GCM verschlüsselt.
                </li>
                <li>
                    <strong>Freigaben:</strong> Handlungen auf gekoppelten Geräten erfordern die Zustimmung des Nutzers oder eine von ihm erteilte
                    Dauerfreigabe. Öffentliche Kopien von Unterhaltungen laufen nach 1, 7 oder 30 Tagen ab.
                </li>
                <li>
                    <strong>Schutz vor Missbrauch:</strong> Begrenzung der Zugriffshäufigkeit, signierte Aufrufe zwischen den Diensten, Sperre interner Adressen
                    beim Abruf von Websites.
                </li>
                <li>
                    <strong>Löschung:</strong> Feste Aufbewahrungsfristen mit regelmäßiger Bereinigung; automatische Tests prüfen, dass neue Datenarten bei
                    Kontolöschung und Export berücksichtigt werden.
                </li>
                <li>
                    <strong>Entwicklung:</strong> Prüfung von Änderungen, automatische Tests und Suche nach Geheimnissen vor der Veröffentlichung.
                </li>
            </ul>
        </section>
    </LegalPage>
);

export default AuftragsverarbeitungDe;
