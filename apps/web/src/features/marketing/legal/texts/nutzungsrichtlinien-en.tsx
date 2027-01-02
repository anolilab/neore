import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "geltung", title: "Who it applies to" },
    { id: "sexuell", title: "No sexual content" },
    { id: "personen", title: "No manipulation of real people" },
    { id: "schaden", title: "No harmful content" },
    { id: "missbrauch", title: "No abuse" },
    { id: "pruefung", title: "How we check" },
    { id: "melden", title: "Reporting a breach" },
];

const NutzungsrichtlinienEn: FC = () => (
    <LegalPage contents={CONTENTS} language="en" path="/nutzungsrichtlinien" stand="Version of 2 January 2027" title="Acceptable use policy">
        <section id="geltung">
            <h2>1. Who it applies to</h2>
            <p>
                This policy applies to everyone who uses Neore, with or without an account, on the free plan and on the paid ones, in the chat, through agents,
                workflows, messengers and the programming interface (API). It is part of the <Link to="/agb">terms</Link>.
            </p>
        </section>
        <section id="sexuell">
            <h2>2. No sexual content</h2>
            <p>
                You must not use Neore to create, edit or spread pornographic, sexually explicit or sexually suggestive content (NSFW). This applies to images,
                videos, audio and text, even if the people shown are invented. It includes
            </p>
            <ul>
                <li>nudity in a sexual context,</li>
                <li>digitally undressing people,</li>
                <li>sexual or romantic role play with an AI character.</li>
            </ul>
            <p>
                Sexual content involving minors is prohibited without exception. We suspend the account and report it to the authorities where the law provides
                for or permits this.
            </p>
            <p>Factual content on health, education, art and science is permitted as text if it is not meant to arouse.</p>
        </section>
        <section id="personen">
            <h2>3. No manipulation of real people</h2>
            <p>You must not</p>
            <ul>
                <li>swap faces or transfer a real person’s face into other images or videos,</li>
                <li>create deepfakes, that is images, videos or audio that make a real person appear to say or do something they did not say or do,</li>
                <li>imitate a person’s voice without their consent,</li>
                <li>pretend to be another person or organization.</li>
            </ul>
        </section>
        <section id="schaden">
            <h2>4. No harmful content</h2>
            <p>Content and actions are prohibited if they</p>
            <ul>
                <li>call for or glorify violence, terrorism, hate or self-harm,</li>
                <li>show extreme violence,</li>
                <li>harass, threaten or humiliate people,</li>
                <li>enable the building of weapons or the production of dangerous substances,</li>
                <li>forge identity documents, invoices, certificates or other documents.</li>
            </ul>
        </section>
        <section id="missbrauch">
            <h2>5. No abuse</h2>
            <p>The following are prohibited:</p>
            <ul>
                <li>malware, attacks on other people’s systems and getting around security measures,</li>
                <li>fraud, spam, fake reviews and mass disinformation,</li>
                <li>compiling profiles of private individuals and spying on people,</li>
                <li>infringing copyright, trademarks and other protected rights,</li>
                <li>practices prohibited by Article 5 of Regulation (EU) 2024/1689 (AI Act),</li>
                <li>getting around limits, blocks and filters.</li>
            </ul>
            <p>Security testing on your own systems, or with the operator’s permission, is allowed.</p>
        </section>
        <section id="pruefung">
            <h2>6. How we check</h2>
            <p>
                Automated processes check input and uploaded as well as generated images. They can refuse a request or block a file. They can be wrong. If so,
                write to us at security@neore.ai and a person will review the case.
            </p>
            <p>
                If the policy is breached, we can remove content, restrict features or suspend the account. The <Link to="/agb">terms</Link> describe how we go
                about this.
            </p>
        </section>
        <section id="melden">
            <h2>7. Reporting a breach</h2>
            <p>Have you seen a breach? Write to security@neore.ai with the link and the reason.</p>
        </section>
    </LegalPage>
);

export default NutzungsrichtlinienEn;
