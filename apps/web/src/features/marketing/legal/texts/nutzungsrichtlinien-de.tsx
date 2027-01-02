import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "geltung", title: "Für wen sie gelten" },
    { id: "sexuell", title: "Keine sexuellen Inhalte" },
    { id: "personen", title: "Keine Manipulation echter Personen" },
    { id: "schaden", title: "Keine schädlichen Inhalte" },
    { id: "missbrauch", title: "Kein Missbrauch" },
    { id: "pruefung", title: "Wie wir das prüfen" },
    { id: "melden", title: "Verstöße melden" },
];

const NutzungsrichtlinienDe: FC = () => (
    <LegalPage contents={CONTENTS} language="de" path="/nutzungsrichtlinien" stand="Stand: 2. Januar 2027" title={<>Nutzungs&shy;richtlinien</>}>
        <section id="geltung">
            <h2>1. Für wen sie gelten</h2>
            <p>
                Diese Richtlinien gelten für alle, die Neore nutzen, mit und ohne Konto, im kostenlosen Tarif und in den bezahlten, im Chat, über Agenten,
                Workflows, Messenger und die Schnittstelle (API). Sie sind Teil der <Link to="/agb">AGB</Link>.
            </p>
        </section>
        <section id="sexuell">
            <h2>2. Keine sexuellen Inhalte</h2>
            <p>
                Sie dürfen Neore nicht verwenden, um pornografische, sexuell explizite oder sexuell anzügliche Inhalte (NSFW) zu erzeugen, zu bearbeiten oder zu
                verbreiten. Das gilt für Bilder, Videos, Ton und Text, auch wenn die dargestellten Personen erfunden sind. Dazu gehören
            </p>
            <ul>
                <li>Nacktdarstellungen in sexuellem Zusammenhang,</li>
                <li>das digitale Entkleiden von Personen,</li>
                <li>sexuelle oder romantische Rollenspiele mit einer KI-Figur.</li>
            </ul>
            <p>
                Sexuelle Inhalte mit Minderjährigen sind ausnahmslos verboten. Wir sperren das Konto und melden sie den Behörden, soweit das Gesetz es vorsieht
                oder erlaubt.
            </p>
            <p>Sachliche Inhalte zu Gesundheit, Aufklärung, Kunst und Wissenschaft sind als Text erlaubt, wenn sie nicht der sexuellen Erregung dienen.</p>
        </section>
        <section id="personen">
            <h2>3. Keine Manipulation echter Personen</h2>
            <p>Sie dürfen nicht</p>
            <ul>
                <li>Gesichter austauschen oder das Gesicht einer echten Person in andere Bilder oder Videos übertragen,</li>
                <li>
                    Deepfakes erstellen, also Bilder, Videos oder Tonaufnahmen, die eine echte Person etwas sagen oder tun lassen, was sie nicht gesagt oder
                    getan hat,
                </li>
                <li>die Stimme einer Person ohne deren Einwilligung nachbilden,</li>
                <li>sich als eine andere Person oder Organisation ausgeben.</li>
            </ul>
        </section>
        <section id="schaden">
            <h2>4. Keine schädlichen Inhalte</h2>
            <p>Verboten sind Inhalte und Handlungen, die</p>
            <ul>
                <li>zu Gewalt, Terrorismus, Hass oder Selbstverletzung aufrufen oder sie verherrlichen,</li>
                <li>extreme Gewalt zeigen,</li>
                <li>Menschen belästigen, bedrohen oder bloßstellen,</li>
                <li>den Bau von Waffen oder die Herstellung gefährlicher Stoffe ermöglichen,</li>
                <li>Ausweise, Rechnungen, Bescheinigungen oder andere Dokumente fälschen.</li>
            </ul>
        </section>
        <section id="missbrauch">
            <h2>5. Kein Missbrauch</h2>
            <p>Verboten sind</p>
            <ul>
                <li>Schadsoftware, Angriffe auf fremde Systeme und das Umgehen von Sicherheitsvorkehrungen,</li>
                <li>Betrug, Spam, gefälschte Bewertungen und massenhafte Falschinformation,</li>
                <li>das Zusammenstellen von Profilen über Privatpersonen und das Ausforschen von Menschen,</li>
                <li>die Verletzung von Urheber-, Marken- und anderen Schutzrechten,</li>
                <li>Praktiken, die Artikel 5 der Verordnung (EU) 2024/1689 (KI-Verordnung) verbietet,</li>
                <li>das Umgehen von Limits, Sperren und Filtern.</li>
            </ul>
            <p>Sicherheitsprüfungen an eigenen Systemen oder mit Erlaubnis des Betreibers sind erlaubt.</p>
        </section>
        <section id="pruefung">
            <h2>6. Wie wir das prüfen</h2>
            <p>
                Automatische Verfahren prüfen Eingaben und hochgeladene sowie erzeugte Bilder. Sie können eine Anfrage ablehnen oder eine Datei sperren. Sie
                können sich irren. Schreiben Sie uns dann an security@neore.ai, und ein Mensch prüft den Fall.
            </p>
            <p>
                Bei Verstößen können wir Inhalte entfernen, Funktionen einschränken oder das Konto sperren. Wie wir dabei vorgehen, steht in den{" "}
                <Link to="/agb">AGB</Link>.
            </p>
        </section>
        <section id="melden">
            <h2>7. Verstöße melden</h2>
            <p>Haben Sie einen Verstoß gesehen? Schreiben Sie an security@neore.ai und nennen Sie den Link und den Grund.</p>
        </section>
    </LegalPage>
);

export default NutzungsrichtlinienDe;
