import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "geltung", title: "Für wen sie gilt" },
    { id: "widerrufsrecht", title: "Widerrufsrecht" },
    { id: "folgen", title: "Folgen des Widerrufs" },
    { id: "formular", title: "Muster-Widerrufsformular" },
    { id: "kuendigung", title: "Widerruf oder Kündigung" },
];

const WiderrufDe: FC = () => (
    <LegalPage contents={CONTENTS} language="de" path="/widerruf" stand="Stand: 2. Januar 2027" title={<>Widerrufs&shy;belehrung</>}>
        <section id="geltung">
            <h2>1. Für wen sie gilt</h2>
            <p>Verbraucher haben beim Kauf eines bezahlten Tarifs ein gesetzliches Widerrufsrecht. Unternehmer haben keines.</p>
            <p>
                Verkäuferin der bezahlten Tarife ist die Creem OÜ (bis 18. Dezember 2026: Armitage Labs OÜ), Rotermanni 14, 10111 Tallinn, Estland. „Wir“ und
                „uns“ meinen in der Belehrung und im Muster-Formular Creem.
            </p>
            <p>
                Auch wir, der Anbieter von Neore (Daniel Bannert, Bäckergasse 37, 93059 Regensburg, E-Mail: security@neore.ai), nehmen Ihren Widerruf entgegen
                und leiten ihn unverzüglich an Creem weiter. Am schnellsten geht es online: <Link to="/widerrufen">Vertrag widerrufen</Link>.
            </p>
        </section>
        <section id="widerrufsrecht">
            <h2>2. Widerrufsrecht</h2>
            <p>Sie haben das Recht, binnen vierzehn Tagen ohne Angabe von Gründen diesen Vertrag zu widerrufen.</p>
            <p>Die Widerrufsfrist beträgt vierzehn Tage ab dem Tag des Vertragsabschlusses.</p>
            <p>
                Um Ihr Widerrufsrecht auszuüben, müssen Sie uns (Creem OÜ, Rotermanni 14, 10111 Tallinn, Estland, E-Mail: support@creem.io) mittels einer
                eindeutigen Erklärung (z. B. ein mit der Post versandter Brief oder eine E-Mail) über Ihren Entschluss, diesen Vertrag zu widerrufen,
                informieren. Sie können dafür das beigefügte Muster-Widerrufsformular verwenden, das jedoch nicht vorgeschrieben ist.
            </p>
            <p>
                Sie können Ihr Widerrufsrecht auch online unter <Link to="/widerrufen">Vertrag widerrufen</Link> ausüben. Wenn Sie diese Online-Funktion nutzen,
                übermitteln wir Ihnen auf einem dauerhaften Datenträger (z. B. durch eine E-Mail) unverzüglich eine Eingangsbestätigung mit Informationen zum
                Inhalt der Widerrufserklärung sowie dem Datum und der Uhrzeit ihres Eingangs.
            </p>
            <p>
                Zur Wahrung der Widerrufsfrist reicht es aus, dass Sie die Mitteilung über die Ausübung des Widerrufsrechts vor Ablauf der Widerrufsfrist
                absenden.
            </p>
        </section>
        <section id="folgen">
            <h2>3. Folgen des Widerrufs</h2>
            <p>
                Wenn Sie diesen Vertrag widerrufen, haben wir Ihnen alle Zahlungen, die wir von Ihnen erhalten haben, einschließlich der Lieferkosten (mit
                Ausnahme der zusätzlichen Kosten, die sich daraus ergeben, dass Sie eine andere Art der Lieferung als die von uns angebotene, günstigste
                Standardlieferung gewählt haben), unverzüglich und spätestens binnen vierzehn Tagen ab dem Tag zurückzuzahlen, an dem die Mitteilung über Ihren
                Widerruf dieses Vertrags bei uns eingegangen ist. Für diese Rückzahlung verwenden wir dasselbe Zahlungsmittel, das Sie bei der ursprünglichen
                Transaktion eingesetzt haben, es sei denn, mit Ihnen wurde ausdrücklich etwas anderes vereinbart; in keinem Fall werden Ihnen wegen dieser
                Rückzahlung Entgelte berechnet.
            </p>
            <p>
                Haben Sie verlangt, dass die Dienstleistungen während der Widerrufsfrist beginnen soll, so haben Sie uns einen angemessenen Betrag zu zahlen,
                der dem Anteil der bis zu dem Zeitpunkt, zu dem Sie uns von der Ausübung des Widerrufsrechts hinsichtlich dieses Vertrags unterrichten, bereits
                erbrachten Dienstleistungen im Vergleich zum Gesamtumfang der im Vertrag vorgesehenen Dienstleistungen entspricht.
            </p>
        </section>
        <section id="formular">
            <h2>4. Muster-Widerrufsformular</h2>
            <p>(Wenn Sie den Vertrag widerrufen wollen, dann füllen Sie bitte dieses Formular aus und senden Sie es zurück.)</p>
            <ul>
                <li>An Creem OÜ, Rotermanni 14, 10111 Tallinn, Estland, E-Mail: support@creem.io:</li>
                <li>
                    Hiermit widerrufe(n) ich/wir (*) den von mir/uns (*) abgeschlossenen Vertrag über den Kauf der folgenden Waren (*)/die Erbringung der
                    folgenden Dienstleistung (*)
                </li>
                <li>Bestellt am (*)/erhalten am (*)</li>
                <li>Name des/der Verbraucher(s)</li>
                <li>Anschrift des/der Verbraucher(s)</li>
                <li>Unterschrift des/der Verbraucher(s) (nur bei Mitteilung auf Papier)</li>
                <li>Datum</li>
            </ul>
            <p>(*) Unzutreffendes streichen.</p>
        </section>
        <section id="kuendigung">
            <h2>5. Widerruf oder Kündigung</h2>
            <p>
                Der Widerruf macht den Kauf innerhalb der ersten 14 Tage rückgängig. Nach Ablauf der Frist können Sie jederzeit kündigen:{" "}
                <Link to="/kuendigen">Verträge hier kündigen</Link>.
            </p>
        </section>
    </LegalPage>
);

export default WiderrufDe;
