import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "anbieter", title: "Angaben gemäß § 5 DDG" },
    { id: "kontakt", title: "Kontakt" },
    { id: "steuer", title: "Umsatzsteuer-ID und Wirtschafts-ID" },
    { id: "redaktion", title: "Verantwortlich für den Inhalt nach § 18 Abs. 2 MStV" },
    { id: "verkauf", title: "Verkäufer der bezahlten Tarife" },
    { id: "schlichtung", title: "Verbraucherstreitbeilegung" },
    { id: "inhalte", title: "Haftung für Inhalte und Links" },
    { id: "urheberrecht", title: "Urheberrecht" },
];

const ImpressumDe: FC = () => (
    <LegalPage contents={CONTENTS} language="de" path="/impressum" title="Impressum">
        <section id="anbieter">
            <h2>1. Angaben gemäß § 5 DDG</h2>
            <p>
                Daniel Bannert
                <br />
                Bäckergasse 37
                <br />
                93059 Regensburg
            </p>
        </section>
        <section id="kontakt">
            <h2>2. Kontakt</h2>
            <p>
                Telefon: +49 (0) 152 28644614
                <br />
                E-Mail: d.bannert@anolilab.de
            </p>
        </section>
        <section id="steuer">
            <h2>3. Umsatzsteuer-ID und Wirtschafts-ID</h2>
            <p>
                Umsatzsteuer-Identifikationsnummer gemäß § 27a UStG: DE283340539
                <br />
                Wirtschafts-Identifikationsnummer gemäß § 139c AO: DE283340539-00001
            </p>
        </section>
        <section id="redaktion">
            <h2>4. Verantwortlich für den Inhalt nach § 18 Abs. 2 MStV</h2>
            <p>
                Daniel Bannert
                <br />
                Bäckergasse 37
                <br />
                93059 Regensburg
            </p>
        </section>
        <section id="verkauf">
            <h2>5. Verkäufer der bezahlten Tarife</h2>
            <p>
                Bezahlte Tarife verkauft die Creem OÜ (bis 18. Dezember 2026: Armitage Labs OÜ), Registernummer 16977866, Rotermanni 14, 10111 Tallinn, Estland,
                in eigenem Namen. Näheres regeln die <Link to="/agb">AGB</Link>.
            </p>
        </section>
        <section id="schlichtung">
            <h2>6. Verbraucherstreitbeilegung</h2>
            <p>Wir sind nicht bereit und nicht verpflichtet, an Streitbeilegungsverfahren vor einer Verbraucherschlichtungsstelle teilzunehmen.</p>
        </section>
        <section id="inhalte">
            <h2>7. Haftung für Inhalte und Links</h2>
            <p>
                Für eigene Inhalte auf diesen Seiten sind wir nach den allgemeinen Gesetzen verantwortlich. Für fremde Informationen, die wir im Auftrag von
                Nutzern übermitteln oder speichern, gelten die Artikel 4 bis 8 der Verordnung (EU) 2022/2065 (Gesetz über digitale Dienste). Eine allgemeine
                Pflicht, solche Informationen zu überwachen, besteht nicht.
            </p>
            <p>
                Unser Angebot enthält Links zu Websites Dritter. Für deren Inhalte ist der jeweilige Anbieter verantwortlich. Erfahren wir von einer
                Rechtsverletzung, entfernen wir den Inhalt oder den Link umgehend. Hinweise nehmen wir unter security@neore.ai entgegen.
            </p>
        </section>
        <section id="urheberrecht">
            <h2>8. Urheberrecht</h2>
            <p>
                Die von uns erstellten Texte, Bilder und Gestaltungen auf diesen Seiten sind urheberrechtlich geschützt. Nutzungen außerhalb der gesetzlichen
                Erlaubnisse bedürfen unserer Zustimmung. Für den veröffentlichten Quellcode gilt die dort angegebene Lizenz.
            </p>
            <p>Produktnamen und Marken von Modellanbietern gehören ihren Inhabern.</p>
        </section>
    </LegalPage>
);

export default ImpressumDe;
