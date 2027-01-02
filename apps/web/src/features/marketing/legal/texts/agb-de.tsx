import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "anbieter", title: "Anbieter und Geltung" },
    { id: "leistungen", title: "Leistungen" },
    { id: "konto", title: "Konto und Gastzugang" },
    { id: "vertragsschluss", title: "Vertragsschluss" },
    { id: "preise", title: "Preise und Zahlung" },
    { id: "laufzeit", title: "Laufzeit und Kündigung" },
    { id: "widerruf", title: "Widerrufsrecht für Verbraucher" },
    { id: "nutzung", title: "Zulässige Nutzung" },
    { id: "inhalte", title: "Ihre Inhalte und die Ergebnisse" },
    { id: "agenten", title: "Agenten, Automatisierungen und eigene Geräte" },
    { id: "aenderung-dienst", title: "Änderungen des Dienstes" },
    { id: "aenderung-bedingungen", title: "Änderungen der Preise und dieser Bedingungen" },
    { id: "verfuegbarkeit", title: "Verfügbarkeit" },
    { id: "maengel", title: "Rechte bei Mängeln" },
    { id: "haftung", title: "Haftung" },
    { id: "sperre", title: "Sperrung" },
    { id: "meldung", title: "Rechtswidrige Inhalte melden" },
    { id: "export", title: "Ihre Daten bei Vertragsende" },
    { id: "datenschutz", title: "Datenschutz und Auftragsverarbeitung" },
    { id: "schluss", title: "Schlussbestimmungen" },
];

const AgbDe: FC = () => (
    <LegalPage contents={CONTENTS} language="de" path="/agb" stand="Stand: 2. Januar 2027" title={<>Allgemeine Geschäfts&shy;bedingungen</>}>
        <section id="anbieter">
            <h2>1. Anbieter und Geltung</h2>
            <p>
                (1) Anbieter von Neore ist Daniel Bannert, Bäckergasse 37, 93059 Regensburg, Telefon +49 (0) 152 28644614, E-Mail security@neore.ai („wir“).
                Weitere Angaben stehen im <Link to="/impressum">Impressum</Link>.
            </p>
            <p>
                (2) Diese Bedingungen gelten für die Nutzung von Neore im Browser, in den Apps, über Messenger, über die Kommandozeile und über die
                Schnittstelle (API), im kostenlosen Tarif und in den bezahlten Tarifen.
            </p>
            <p>
                (3) Neore richtet sich an Verbraucher und an Unternehmer. Verbraucher ist, wer den Vertrag zu Zwecken schließt, die überwiegend weder seiner
                gewerblichen noch seiner selbständigen beruflichen Tätigkeit zugerechnet werden können (§ 13 BGB). Regelungen, die nur für eine der beiden
                Gruppen gelten, sind so bezeichnet.
            </p>
            <p>(4) Abweichende Geschäftsbedingungen eines Unternehmers gelten nur, wenn wir ihnen in Textform zugestimmt haben.</p>
        </section>
        <section id="leistungen">
            <h2>2. Leistungen</h2>
            <p>
                (1) Neore ist ein Online-Dienst, mit dem Sie mit KI-Modellen verschiedener Anbieter chatten, Bilder, Videos, Musik und Dokumente erstellen und
                Aufgaben von KI-Agenten ausführen lassen können.
            </p>
            <p>
                (2) Den Umfang der Tarife, insbesondere die Tageslimits und die verfügbaren Modelle, beschreibt die <Link to="/pricing">Preisübersicht</Link> in
                der Fassung zum Zeitpunkt Ihrer Bestellung. Die Tageslimits beginnen jeweils um 0 Uhr UTC neu.
            </p>
            <p>
                (3) Die Antworten erzeugen KI-Systeme, keine Menschen. Die Modelle stammen überwiegend von Dritten, und welche Modelle verfügbar sind, kann sich
                nach Ziffer 11 ändern.
            </p>
            <p>(4) Für Enterprise-Verträge gilt vorrangig die einzelne Vereinbarung.</p>
        </section>
        <section id="konto">
            <h2>3. Konto und Gastzugang</h2>
            <p>(1) Ein Konto darf anlegen, wer mindestens 18 Jahre alt ist. Ihre Angaben müssen richtig sein.</p>
            <p>
                (2) Halten Sie Zugangsdaten und API-Schlüssel geheim. Teilen Sie uns unverzüglich mit, wenn Sie vermuten, dass jemand Ihr Konto unbefugt nutzt.
            </p>
            <p>(3) Wer ein Konto oder eine Organisation für ein Unternehmen anlegt, muss berechtigt sein, es zu vertreten.</p>
            <p>(4) Soweit wir einen Gastzugang anbieten, können Sie Neore ohne Konto in begrenztem Umfang ausprobieren. Einen Anspruch darauf gibt es nicht.</p>
        </section>
        <section id="vertragsschluss">
            <h2>4. Vertragsschluss</h2>
            <p>(1) Der Vertrag über die kostenlose Nutzung kommt zustande, wenn Sie Ihr Konto einrichten.</p>
            <p>
                (2) Die bezahlten Tarife verkauft die Creem OÜ (bis 18. Dezember 2026: Armitage Labs OÜ), Registernummer 16977866, Rotermanni 14, 10111 Tallinn,
                Estland („Creem“), als Verkäuferin in eigenem Namen (Merchant of Record). Sie wählen den Tarif in Neore aus und werden zur Bestellseite von
                Creem geleitet. Dort können Sie Ihre Angaben vor dem Absenden prüfen und ändern. Der Kaufvertrag kommt mit Creem zustande; für ihn gelten die{" "}
                <a href="https://www.creem.io/buyer-terms" rel="noopener noreferrer" target="_blank">
                    Käuferbedingungen von Creem
                </a>
                .
            </p>
            <p>
                (3) Den Dienst selbst erbringen wir. Für seine Nutzung gelten zwischen Ihnen und uns diese Bedingungen. Der bezahlte Tarif ist freigeschaltet,
                sobald Creem uns die Zahlung bestätigt.
            </p>
            <p>
                (4) Vertragssprache ist Deutsch. Die englische Fassung ist eine Übersetzung; maßgeblich ist die deutsche Fassung. Sie können diese Bedingungen
                auf dieser Seite jederzeit aufrufen, drucken und speichern.
            </p>
        </section>
        <section id="preise">
            <h2>5. Preise und Zahlung</h2>
            <p>
                (1) Maßgeblich ist der Gesamtpreis, den die Bestellseite von Creem vor Ihrer Bestellung anzeigt. Er enthält die Umsatzsteuer, soweit sie
                anfällt. Creem stellt die Rechnung aus und zieht die Zahlung ein.
            </p>
            <p>
                (2) Bezahlte Tarife werden für den gewählten Abrechnungszeitraum im Voraus bezahlt. Im Tarif Team richtet sich der Preis nach der Zahl der
                Mitglieder der Organisation; kommen Mitglieder hinzu oder scheiden sie aus, ändert sich die Zahl der abgerechneten Plätze entsprechend.
            </p>
            <p>(3) Schlägt eine Zahlung endgültig fehl, endet der bezahlte Tarif, und es gilt der kostenlose Tarif.</p>
            <p>
                (4) Hinterlegen Sie eigene Zugangsschlüssel oder ein eigenes Abonnement eines Modellanbieters, entstehen Ihnen dort eigene Kosten nach dessen
                Bedingungen.
            </p>
        </section>
        <section id="laufzeit">
            <h2>6. Laufzeit und Kündigung</h2>
            <p>
                (1) Monatlich bezahlte Tarife laufen einen Monat und verlängern sich jeweils um einen Monat, wenn sie nicht gekündigt werden. Sie können
                jederzeit zum Ende des laufenden Abrechnungszeitraums kündigen, ohne eine Frist einzuhalten.
            </p>
            <p>
                (2) Soweit wir jährliche Zahlung anbieten, läuft der Vertrag zunächst ein Jahr. Verbraucher können ihn danach jederzeit mit einer Frist von
                höchstens einem Monat kündigen, auch wenn bereits ein weiteres Jahr abgerechnet wurde; der nicht verbrauchte Teil des Preises wird dann
                erstattet.
            </p>
            <p>(3) Kündigen können Sie</p>
            <ul>
                <li>
                    über die Seite <Link to="/kuendigen">Verträge hier kündigen</Link>, auch ohne Anmeldung,
                </li>
                <li>in den Einstellungen unter „Abrechnung“ über „Abonnement verwalten“,</li>
                <li>in Textform, zum Beispiel per E-Mail an security@neore.ai.</li>
            </ul>
            <p>
                (4) Den kostenlosen Tarif können Sie jederzeit beenden, indem Sie Ihr Konto in den Einstellungen löschen. Kündigen Sie einen bezahlten Tarif,
                bevor Sie Ihr Konto löschen, wenn Sie die bezahlte Zeit noch nutzen möchten; mit dem Konto endet auch der Tarif Pro sofort.
            </p>
            <p>
                (5) Wir können den kostenlosen Tarif mit einer Frist von vier Wochen und bezahlte Tarife mit einer Frist von einem Monat zum Ende des
                Abrechnungszeitraums in Textform kündigen.
            </p>
            <p>(6) Das Recht beider Seiten zur Kündigung aus wichtigem Grund bleibt unberührt.</p>
        </section>
        <section id="widerruf">
            <h2>7. Widerrufsrecht für Verbraucher</h2>
            <p>
                Verbraucher können den Kauf eines bezahlten Tarifs innerhalb von 14 Tagen widerrufen. Die Einzelheiten stehen in der{" "}
                <Link to="/widerruf">Widerrufsbelehrung</Link>. Online widerrufen Sie über die Seite <Link to="/widerrufen">Vertrag widerrufen</Link>.
            </p>
        </section>
        <section id="nutzung">
            <h2>8. Zulässige Nutzung</h2>
            <p>(1) Sie dürfen Neore nicht verwenden, um</p>
            <ul>
                <li>gegen Gesetze zu verstoßen oder Straftaten vorzubereiten,</li>
                <li>Rechte anderer zu verletzen, insbesondere Urheber-, Marken- und Persönlichkeitsrechte,</li>
                <li>
                    pornografische, sexuell explizite oder sexuell anzügliche Inhalte (NSFW) zu erzeugen oder zu verbreiten; Darstellungen sexuellen Missbrauchs
                    von Kindern sind ausnahmslos verboten,
                </li>
                <li>Gesichter echter Personen auszutauschen, in andere Bilder oder Videos zu übertragen oder Deepfakes von ihnen zu erstellen,</li>
                <li>Menschen zu täuschen, etwa durch gefälschte Identitäten oder massenhafte Falschinformation,</li>
                <li>Schadsoftware zu verbreiten, in fremde Systeme einzudringen oder unerwünschte Massennachrichten zu versenden,</li>
                <li>Praktiken auszuführen, die Artikel 5 der Verordnung (EU) 2024/1689 (KI-Verordnung) verbietet,</li>
                <li>Limits, Sperren oder Sicherheitsvorkehrungen zu umgehen oder den Betrieb zu stören.</li>
            </ul>
            <p>
                Einzelheiten und Beispiele stehen in den <Link to="/nutzungsrichtlinien">Nutzungsrichtlinien</Link>; sie sind Teil dieser Bedingungen.
            </p>
            <p>
                (2) Neore ist nicht dafür bestimmt, allein über Menschen zu entscheiden, wenn die Entscheidung für sie rechtliche oder ähnlich erhebliche Folgen
                hat, etwa bei Bewerbungen, Krediten, Versicherungen oder Behandlungen.
            </p>
            <p>(3) Binden Sie nur Inhalte, Konten, Repositorys, Server und Geräte ein, zu deren Nutzung Sie berechtigt sind.</p>
            <p>(4) Für einzelne Modelle gelten zusätzlich die Nutzungsregeln ihres Anbieters, soweit wir Sie vor der Nutzung darauf hinweisen.</p>
            <p>(5) Zugänge dürfen Sie nicht weiterverkaufen. Die Nutzung über die API in eigenen Anwendungen bleibt davon unberührt.</p>
        </section>
        <section id="inhalte">
            <h2>9. Ihre Inhalte und die Ergebnisse</h2>
            <p>
                (1) Ihre Eingaben und Dateien bleiben Ihre. Sie räumen uns die einfachen Rechte ein, die wir brauchen, um den Dienst für Sie zu erbringen,
                insbesondere Inhalte zu speichern, zu verarbeiten und an die von Ihnen gewählten Modelle und Werkzeuge zu übermitteln. Diese Rechte enden, wenn
                Sie die Inhalte löschen; gesetzliche Aufbewahrungspflichten bleiben unberührt.
            </p>
            <p>
                (2) Wir trainieren mit Ihren Inhalten keine KI-Modelle. Ob ein Modellanbieter Eingaben speichert oder auswertet, richtet sich nach seinen
                Bedingungen. In den Einstellungen können Sie Anbieter ausschließen, die Daten zum Training verwenden können.
            </p>
            <p>
                (3) An den Ergebnissen beanspruchen wir keine Rechte. Im Verhältnis zu uns dürfen Sie sie frei nutzen, auch gewerblich. Ob ein Ergebnis
                urheberrechtlich geschützt ist oder Rechte anderer berührt, hängt vom Einzelfall ab. Andere Nutzer können gleiche oder ähnliche Ergebnisse
                erhalten.
            </p>
            <p>
                (4) KI-Ergebnisse können falsch, unvollständig oder veraltet sein. Prüfen Sie sie, bevor Sie sich darauf verlassen oder sie weitergeben. Sie
                ersetzen keine rechtliche, medizinische, steuerliche oder andere fachliche Beratung.
            </p>
            <p>(5) Veröffentlichen Sie Ergebnisse, können Sie gesetzlich verpflichtet sein, sie als künstlich erzeugt zu kennzeichnen.</p>
        </section>
        <section id="agenten">
            <h2>10. Agenten, Automatisierungen und eigene Geräte</h2>
            <p>
                (1) Agenten, geplante Aufgaben, Auslöser und Workflows handeln nach Ihren Vorgaben, mit Ihren Zugängen und in Ihrem Auftrag. Sie können
                Nachrichten senden, Dateien ändern, Programmcode ausführen und Dienste aufrufen, die Sie verbunden haben.
            </p>
            <p>
                (2) Prüfen Sie eine Freigabe, bevor Sie sie erteilen, und erteilen Sie Dauerfreigaben nur, wenn Sie die möglichen Folgen tragen wollen. Sichern
                Sie Daten und Repositorys, an denen ein Agent arbeitet.
            </p>
            <p>(3) Verbinden Sie einen Messenger oder teilen Sie eine Unterhaltung, entscheiden Sie, wer Inhalte daraus erhält. Ziffer 15 bleibt unberührt.</p>
        </section>
        <section id="aenderung-dienst">
            <h2>11. Änderungen des Dienstes</h2>
            <p>
                (1) Wir entwickeln Neore weiter. In bezahlten Tarifen ändern wir den Dienst über das hinaus, was zur Erhaltung der Vertragsmäßigkeit nötig ist,
                nur aus einem triftigen Grund. Triftige Gründe sind,
            </p>
            <ul>
                <li>dass ein Modell- oder Werkzeuganbieter sein Angebot einstellt, ändert oder wesentlich verteuert,</li>
                <li>dass Gesetze, Gerichte oder Behörden es verlangen,</li>
                <li>dass die Sicherheit des Dienstes oder die Abwehr von Missbrauch es erfordert,</li>
                <li>dass wir Funktionen an neue Technik oder eine gestiegene Nutzerzahl anpassen.</li>
            </ul>
            <p>
                (2) Durch die Änderung entstehen Ihnen keine zusätzlichen Kosten, und wir informieren Sie klar und verständlich darüber. Ersetzen wir ein
                Modell, wählen wir nach Möglichkeit ein vergleichbares.
            </p>
            <p>
                (3) Beeinträchtigt die Änderung Ihren Zugang oder die Nutzbarkeit mehr als nur unerheblich, informieren wir Sie mindestens 30 Tage vorher per
                E-Mail über Art und Zeitpunkt der Änderung und über Ihre Rechte. Sie können den Vertrag dann innerhalb von 30 Tagen ab Zugang der Information,
                oder ab der Änderung, wenn diese später erfolgt, kostenlos beenden. Für die Zeit danach bezahlte Beträge werden erstattet.
            </p>
        </section>
        <section id="aenderung-bedingungen">
            <h2>12. Änderungen der Preise und dieser Bedingungen</h2>
            <p>
                (1) Preisänderungen und Änderungen dieser Bedingungen bieten wir Ihnen mindestens sechs Wochen vor dem geplanten Beginn in Textform an. Sie
                gelten für Ihren laufenden Vertrag nur, wenn Sie ausdrücklich zustimmen. Schweigen oder die weitere Nutzung gilt nicht als Zustimmung.
            </p>
            <p>
                (2) Stimmen Sie nicht zu, gilt der Vertrag zu den bisherigen Bedingungen weiter. Unser Recht zur ordentlichen Kündigung nach Ziffer 6 Absatz 5
                bleibt bestehen.
            </p>
        </section>
        <section id="verfuegbarkeit">
            <h2>13. Verfügbarkeit</h2>
            <p>
                Wir bemühen uns um einen störungsfreien Betrieb. Eine bestimmte Verfügbarkeit sagen wir nur zu, wenn das gesondert vereinbart ist. Wartung,
                Störungen bei Modellanbietern und Ereignisse außerhalb unseres Einflusses können den Dienst vorübergehend einschränken. Die gesetzlichen Rechte
                bei Mängeln bleiben unberührt.
            </p>
        </section>
        <section id="maengel">
            <h2>14. Rechte bei Mängeln</h2>
            <p>
                (1) Es gelten die gesetzlichen Rechte bei Mängeln. Für Verbraucher sind das insbesondere die Vorschriften über digitale Produkte (§§ 327 ff.
                BGB) einschließlich der Pflicht zu Aktualisierungen.
            </p>
            <p>
                (2) Gegenüber Unternehmern haften wir für Mängel, die bei Vertragsschluss schon vorhanden waren, nur bei Verschulden; § 536a Absatz 1
                Alternative 1 BGB gilt insoweit nicht.
            </p>
            <p>(3) Mängel melden Sie bitte an security@neore.ai. Verbraucher verlieren keine Rechte, wenn sie einen Mangel nicht melden.</p>
        </section>
        <section id="haftung">
            <h2>15. Haftung</h2>
            <p>
                (1) Wir haften unbeschränkt bei Vorsatz und grober Fahrlässigkeit, bei Verletzung von Leben, Körper oder Gesundheit, nach dem
                Produkthaftungsgesetz, bei arglistig verschwiegenen Mängeln und soweit wir eine Garantie übernommen haben.
            </p>
            <p>
                (2) Bei leichter Fahrlässigkeit haften wir nur, wenn wir eine wesentliche Vertragspflicht verletzen. Das ist eine Pflicht, deren Erfüllung die
                ordnungsgemäße Durchführung des Vertrags erst ermöglicht und auf deren Einhaltung Sie regelmäßig vertrauen dürfen, zum Beispiel die Pflicht, den
                Dienst bereitzustellen und gespeicherte Daten vor unbefugtem Zugriff zu schützen. Die Haftung ist dann auf den bei Vertragsschluss
                vorhersehbaren, vertragstypischen Schaden begrenzt.
            </p>
            <p>(3) Im Übrigen ist die Haftung bei leichter Fahrlässigkeit ausgeschlossen.</p>
            <p>
                (4) Diese Regeln gelten auch für unsere gesetzlichen Vertreter, Beschäftigten und Erfüllungsgehilfen. Ansprüche betroffener Personen nach
                Artikel 82 DSGVO bleiben unberührt.
            </p>
        </section>
        <section id="sperre">
            <h2>16. Sperrung</h2>
            <p>
                (1) Wir können Inhalte entfernen, Funktionen einschränken oder ein Konto sperren, wenn konkrete Anhaltspunkte dafür bestehen, dass Sie gegen
                Gesetze oder erheblich gegen diese Bedingungen verstoßen. Wir wählen das mildeste geeignete Mittel und berücksichtigen Ihre berechtigten
                Interessen.
            </p>
            <p>
                (2) Soweit es möglich und zumutbar ist, hören wir Sie vorher an. In jedem Fall nennen wir Ihnen den Grund. Sie können der Maßnahme per E-Mail an
                security@neore.ai widersprechen; ein Mensch prüft sie dann erneut. Der Rechtsweg steht Ihnen offen.
            </p>
            <p>
                (3) Hochgeladene Bilder prüft ein automatisches Verfahren auf sexuelle Inhalte und sperrt sie gegebenenfalls. Auch dagegen können Sie
                Widerspruch einlegen.
            </p>
        </section>
        <section id="meldung">
            <h2>17. Rechtswidrige Inhalte melden</h2>
            <p>
                (1) Zentrale Kontaktstelle für Behörden und für Nutzer nach Artikel 11 und 12 der Verordnung (EU) 2022/2065 (Gesetz über digitale Dienste) ist
                security@neore.ai. Wir antworten auf Deutsch und Englisch.
            </p>
            <p>
                (2) Hinweise auf rechtswidrige Inhalte in geteilten Unterhaltungen, Seiten oder Links nehmen wir unter derselben Adresse entgegen. Nennen Sie
                bitte den genauen Link, den Grund, warum der Inhalt rechtswidrig ist, Ihren Namen und Ihre E-Mail-Adresse, und bestätigen Sie, dass Ihre Angaben
                nach bestem Wissen richtig und vollständig sind. Name und E-Mail-Adresse sind nicht nötig, wenn es um sexuellen Missbrauch von Kindern geht.
            </p>
            <p>(3) Wir bestätigen den Eingang, prüfen den Hinweis zeitnah, sorgfältig und objektiv und teilen Ihnen unsere Entscheidung mit.</p>
        </section>
        <section id="export">
            <h2>18. Ihre Daten bei Vertragsende</h2>
            <p>
                (1) Solange Ihr Konto besteht, können Sie Ihre Daten in den Einstellungen als maschinenlesbare Datei exportieren. Endet ein bezahlter Tarif,
                bleiben Ihre Daten im kostenlosen Tarif erhalten. Löschen Sie Ihr Konto, löschen wir Ihre Daten nach Maßgabe der{" "}
                <Link to="/datenschutz">Datenschutzerklärung</Link>.
            </p>
            <p>
                (2) Kündigen wir den Vertrag, können Sie Ihre Daten noch 30 Tage nach seinem Ende abrufen, soweit dem keine rechtlichen Gründe entgegenstehen.
            </p>
            <p>
                (3) Kunden, die zu einem anderen Anbieter oder auf eigene Systeme wechseln wollen, teilen uns das in Textform an security@neore.ai mit. Die
                Ankündigungsfrist beträgt höchstens zwei Monate. Danach unterstützen wir den Wechsel innerhalb von höchstens 30 Tagen, halten den Dienst in
                dieser Zeit aufrecht und stellen alle exportierbaren Daten bereit; Sie können den Zeitraum einmal verlängern. Ist das in 30 Tagen technisch
                nicht möglich, teilen wir das innerhalb von 14 Arbeitstagen mit Begründung mit und nennen einen Zeitraum von höchstens sieben Monaten.
                Anschließend bleiben die Daten mindestens 30 Tage abrufbar und werden dann gelöscht. Mit dem vollzogenen Wechsel endet der Vertrag. Entgelte für
                den Wechsel berechnen wir nicht (Artikel 23 bis 31 der Verordnung (EU) 2023/2854, Datenverordnung).
            </p>
        </section>
        <section id="datenschutz">
            <h2>19. Datenschutz und Auftragsverarbeitung</h2>
            <p>
                Wie wir personenbezogene Daten verarbeiten, beschreibt die <Link to="/datenschutz">Datenschutzerklärung</Link>. Verarbeiten wir personenbezogene
                Daten im Auftrag eines Unternehmers oder einer anderen verantwortlichen Stelle, gilt zusätzlich der{" "}
                <Link to="/auftragsverarbeitung">Vertrag über die Auftragsverarbeitung</Link>; er ist Teil dieser Bedingungen.
            </p>
        </section>
        <section id="schluss">
            <h2>20. Schlussbestimmungen</h2>
            <p>
                (1) Es gilt deutsches Recht ohne das UN-Kaufrecht. Haben Sie als Verbraucher Ihren gewöhnlichen Aufenthalt in einem anderen Staat, bleiben die
                zwingenden Verbraucherschutzvorschriften dieses Staates anwendbar.
            </p>
            <p>(2) Sind Sie Kaufmann, juristische Person des öffentlichen Rechts oder öffentlich-rechtliches Sondervermögen, ist Regensburg Gerichtsstand.</p>
            <p>(3) Wir sind nicht bereit und nicht verpflichtet, an Streitbeilegungsverfahren vor einer Verbraucherschlichtungsstelle teilzunehmen.</p>
            <p>(4) Ist eine Bestimmung unwirksam, bleiben die übrigen wirksam. An die Stelle der unwirksamen Bestimmung tritt das Gesetz.</p>
        </section>
    </LegalPage>
);

export default AgbDe;
