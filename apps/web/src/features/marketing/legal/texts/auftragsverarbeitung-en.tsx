import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "parteien", title: "Parties and scope" },
    { id: "gegenstand", title: "Subject, nature, purpose and duration" },
    { id: "daten", title: "Types of data and data subjects" },
    { id: "weisungen", title: "Instructions" },
    { id: "vertraulichkeit", title: "Confidentiality" },
    { id: "sicherheit", title: "Security of processing" },
    { id: "unterauftrag", title: "Sub-processors" },
    { id: "unterstuetzung", title: "Assisting the customer" },
    { id: "verletzung", title: "Personal data breaches" },
    { id: "loeschung", title: "Return and deletion" },
    { id: "nachweise", title: "Evidence and audits" },
    { id: "haftung", title: "Liability, term and precedence" },
    { id: "massnahmen", title: "Annex: technical and organisational measures" },
];

const AuftragsverarbeitungEn: FC = () => (
    <LegalPage
        contents={CONTENTS}
        language="en"
        path="/auftragsverarbeitung"
        stand="Agreement under Art. 28 GDPR. Version of 2 January 2027"
        title="Data processing agreement"
    >
        <section id="parteien">
            <h2>1. Parties and scope</h2>
            <p>
                (1) The customer is the business or other controller that uses Neore under the <Link to="/agb">terms</Link>. The processor is Daniel Bannert,
                Bäckergasse 37, 93059 Regensburg, Germany, email security@neore.ai.
            </p>
            <p>
                (2) This agreement is part of the contract of use. It applies where the processor processes personal data on behalf of the customer. It does not
                apply to private use by consumers.
            </p>
            <p>
                (3) It does not cover account and sign-in data, the prevention of abuse, billing and our own measurement of use. The processor is the controller
                for these; the <Link to="/datenschutz">privacy policy</Link> applies.
            </p>
            <p>(4) If the customer is itself a processor, the processor is its sub-processor. The customer ensures that its own customer has agreed to this.</p>
        </section>
        <section id="gegenstand">
            <h2>2. Subject, nature, purpose and duration</h2>
            <p>(1) The subject is the processing of the content that the customer and its users enter, upload, connect or have generated in Neore.</p>
            <p>
                (2) The processing comprises collecting, storing, analysing, making searchable, sending to the chosen models, tools and recipients, displaying,
                exporting and deleting. The only purpose is to provide the service to the customer. The processor does not train AI models on the data.
            </p>
            <p>(3) The duration is the term of the contract of use plus the time until deletion under section 10.</p>
        </section>
        <section id="daten">
            <h2>3. Types of data and data subjects</h2>
            <p>
                (1) The following are processed where they relate to a person: chats and instructions, documents, images, audio and video files, texts, vectors
                and memories derived from them, content of connected services, messengers, repositories and devices, tasks, workflows and their results, notes,
                and records of tool calls.
            </p>
            <p>
                (2) Data subjects are the customer’s users and people whose data is contained in the content, for example customers, prospects, employees and
                correspondents.
            </p>
            <p>
                (3) The customer decides which data it enters. It may enter special categories of personal data (Art. 9 GDPR) only if it is entitled to do so
                and the measures in the annex are sufficient for them.
            </p>
        </section>
        <section id="weisungen">
            <h2>4. Instructions</h2>
            <p>
                (1) The processor processes the data only on documented instructions from the customer, including transfers to a third country. Instructions are
                this agreement, the contract of use, and the entries and settings in the service, in particular the choice of a model or tool. The customer
                gives further instructions in text form.
            </p>
            <p>(2) If Union or Member State law requires the processor to process the data otherwise, it says so beforehand unless the law prohibits this.</p>
            <p>
                (3) If the processor considers an instruction unlawful, it points this out without delay. It may suspend carrying it out until the customer
                confirms or changes it.
            </p>
        </section>
        <section id="vertraulichkeit">
            <h2>5. Confidentiality</h2>
            <p>
                Only people who need access to provide the service, and who are bound to confidentiality or under a statutory duty of secrecy, have access to
                the data. The duty continues after the contract ends.
            </p>
        </section>
        <section id="sicherheit">
            <h2>6. Security of processing</h2>
            <p>
                The processor takes the technical and organisational measures required by Art. 32 GDPR. The annex sets out their current state. The processor
                may develop them further as long as the agreed level of protection is not reduced.
            </p>
        </section>
        <section id="unterauftrag">
            <h2>7. Sub-processors</h2>
            <p>
                (1) The customer gives general authorisation for the use of sub-processors. Those in use are listed on the page{" "}
                <Link to="/unterauftragnehmer">Sub-processors</Link>.
            </p>
            <p>
                (2) The processor announces new or replaced sub-processors at least 30 days in advance by email to the owner of the organization. Within this
                period the customer can object in text form on data protection grounds. If the parties find no solution, the customer can terminate the contract
                of use at the time of the change; amounts paid in advance are refunded pro rata.
            </p>
            <p>
                (3) The processor binds every sub-processor by contract to essentially the same data protection duties and is liable for their performance as
                for its own.
            </p>
            <p>(4) Data is transferred to a third country only if the requirements of Art. 44 et seq. GDPR are met.</p>
            <p>
                (5) Providers with whom the customer has its own contract, for example through its own access keys, connected accounts, messengers or endpoints
                it has entered itself, are not sub-processors of the processor.
            </p>
        </section>
        <section id="unterstuetzung">
            <h2>8. Assisting the customer</h2>
            <p>
                (1) The processor assists the customer with suitable measures in responding to requests from data subjects under Chapter III GDPR. If a person
                contacts the processor directly, it forwards the request without delay.
            </p>
            <p>
                (2) It assists the customer with its duties under Art. 32 to 36 GDPR where they concern this processing and the processor has the information.
            </p>
        </section>
        <section id="verletzung">
            <h2>9. Personal data breaches</h2>
            <p>
                The processor notifies the customer of a breach affecting this processing without undue delay after becoming aware of it, by email to the owner
                of the organization. The notice describes, as far as known, the nature of the breach, the people and records concerned, the likely consequences
                and the measures. Missing information is supplied later.
            </p>
        </section>
        <section id="loeschung">
            <h2>10. Return and deletion</h2>
            <p>
                (1) The customer can export and delete data itself during the term. After the contract ends it can retrieve its data for 30 days or ask for it
                in a common format.
            </p>
            <p>
                (2) The processor then deletes the data, unless the law requires it to be kept, and confirms this in text form on request. If the customer asks
                for deletion earlier, the processor deletes it then.
            </p>
        </section>
        <section id="nachweise">
            <h2>11. Evidence and audits</h2>
            <p>(1) The processor provides all information needed to demonstrate compliance with Art. 28 GDPR.</p>
            <p>
                (2) The customer, or an auditor it has appointed who is bound to secrecy, may verify compliance, including on site. Audits are normally
                announced 14 days in advance. They take place no more than once a year, unless a supervisory authority requires one or there is a concrete
                suspicion of a breach. Data of other customers is excluded.
            </p>
        </section>
        <section id="haftung">
            <h2>12. Liability, term and precedence</h2>
            <p>(1) The terms of service govern liability between the parties. Art. 82 GDPR is not affected.</p>
            <p>
                (2) This agreement applies for as long as the processor processes data of the customer. In data protection matters it takes precedence over the
                terms of service.
            </p>
            <p>(3) The customer can request a signed copy at security@neore.ai.</p>
        </section>
        <section id="massnahmen">
            <h2>13. Annex: technical and organisational measures</h2>
            <ul>
                <li>
                    <strong>Location:</strong> The production system’s databases (Cloudflare D1), Durable Objects and file storage (Cloudflare R2) are fixed to
                    Cloudflare’s EU jurisdiction. Not fixed to the EU are the execution of the application, queues, caches (KV), vector indexes, Workers AI,
                    logs and traces.
                </li>
                <li>
                    <strong>Separation:</strong> Each user’s data is in its own area, separated by the user’s identifier. Queries also check row by row whether
                    the caller has access.
                </li>
                <li>
                    <strong>Access:</strong> Roles and permissions per organization, two-factor sign-in and passkeys; administrative functions only for platform
                    administrators. What they do is logged.
                </li>
                <li>
                    <strong>Encryption:</strong> Transmission over TLS. Stored access keys, credentials of connected services and saved website logins are
                    additionally encrypted with AES-GCM.
                </li>
                <li>
                    <strong>Approvals:</strong> Actions on paired devices need the user’s consent or a standing approval given by the user. Public copies of
                    chats expire after 1, 7 or 30 days.
                </li>
                <li>
                    <strong>Protection against abuse:</strong> Rate limits, signed calls between the services, and a block on internal addresses when websites
                    are fetched.
                </li>
                <li>
                    <strong>Deletion:</strong> Fixed retention periods with regular clean-up; automated tests check that new kinds of data are covered by
                    account deletion and export.
                </li>
                <li>
                    <strong>Development:</strong> Review of changes, automated tests and a search for secrets before release.
                </li>
            </ul>
        </section>
    </LegalPage>
);

export default AuftragsverarbeitungEn;
