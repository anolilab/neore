import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "anbieter", title: "Information under Section 5 DDG (German Digital Services Act)" },
    { id: "kontakt", title: "Contact" },
    { id: "steuer", title: "VAT ID and business ID" },
    { id: "redaktion", title: "Responsible for the content under Section 18(2) MStV" },
    { id: "verkauf", title: "Seller of the paid plans" },
    { id: "schlichtung", title: "Consumer dispute resolution" },
    { id: "inhalte", title: "Liability for content and links" },
    { id: "urheberrecht", title: "Copyright" },
];

const ImpressumEn: FC = () => (
    <LegalPage contents={CONTENTS} language="en" path="/impressum" title="Imprint">
        <section id="anbieter">
            <h2>1. Information under Section 5 DDG (German Digital Services Act)</h2>
            <p>
                Daniel Bannert
                <br />
                Bäckergasse 37
                <br />
                93059 Regensburg
                <br />
                Germany
            </p>
        </section>
        <section id="kontakt">
            <h2>2. Contact</h2>
            <p>
                Phone: +49 (0) 152 28644614
                <br />
                Email: d.bannert@anolilab.de
            </p>
        </section>
        <section id="steuer">
            <h2>3. VAT ID and business ID</h2>
            <p>
                VAT identification number under Section 27a UStG: DE283340539
                <br />
                Business identification number under Section 139c AO: DE283340539-00001
            </p>
        </section>
        <section id="redaktion">
            <h2>4. Responsible for the content under Section 18(2) MStV</h2>
            <p>
                Daniel Bannert
                <br />
                Bäckergasse 37
                <br />
                93059 Regensburg
                <br />
                Germany
            </p>
        </section>
        <section id="verkauf">
            <h2>5. Seller of the paid plans</h2>
            <p>
                Paid plans are sold by Creem OÜ (until 18 December 2026: Armitage Labs OÜ), register number 16977866, Rotermanni 14, 10111 Tallinn, Estonia, in
                its own name. The <Link to="/agb">terms</Link> have the details.
            </p>
        </section>
        <section id="schlichtung">
            <h2>6. Consumer dispute resolution</h2>
            <p>We are neither willing nor obliged to take part in dispute resolution proceedings before a consumer arbitration board.</p>
        </section>
        <section id="inhalte">
            <h2>7. Liability for content and links</h2>
            <p>
                We are responsible for our own content on these pages under the general laws. Articles 4 to 8 of Regulation (EU) 2022/2065 (Digital Services
                Act) apply to third-party information that we transmit or store on behalf of users. There is no general duty to monitor such information.
            </p>
            <p>
                Our site contains links to third-party websites. Their providers are responsible for what is on them. If we learn of an infringement, we remove
                the content or the link without delay. We accept notices at security@neore.ai.
            </p>
        </section>
        <section id="urheberrecht">
            <h2>8. Copyright</h2>
            <p>
                The texts, images and designs we created for these pages are protected by copyright. Uses beyond what the law permits need our consent.
                Published source code is subject to the licence stated there.
            </p>
            <p>Product names and trademarks of model providers belong to their owners.</p>
        </section>
    </LegalPage>
);

export default ImpressumEn;
