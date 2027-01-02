import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "anbieter", title: "Provider and scope" },
    { id: "leistungen", title: "What we provide" },
    { id: "konto", title: "Account and guest access" },
    { id: "vertragsschluss", title: "How the contract is made" },
    { id: "preise", title: "Prices and payment" },
    { id: "laufzeit", title: "Term and cancellation" },
    { id: "widerruf", title: "Right of withdrawal for consumers" },
    { id: "nutzung", title: "Permitted use" },
    { id: "inhalte", title: "Your content and the results" },
    { id: "agenten", title: "Agents, automations and your own devices" },
    { id: "aenderung-dienst", title: "Changes to the service" },
    { id: "aenderung-bedingungen", title: "Changes to prices and to these terms" },
    { id: "verfuegbarkeit", title: "Availability" },
    { id: "maengel", title: "Rights in the event of defects" },
    { id: "haftung", title: "Liability" },
    { id: "sperre", title: "Suspension" },
    { id: "meldung", title: "Reporting illegal content" },
    { id: "export", title: "Your data when the contract ends" },
    { id: "datenschutz", title: "Data protection and processing on your behalf" },
    { id: "schluss", title: "Final provisions" },
];

const AgbEn: FC = () => (
    <LegalPage contents={CONTENTS} language="en" path="/agb" stand="Version of 2 January 2027" title="Terms of Service">
        <section id="anbieter">
            <h2>1. Provider and scope</h2>
            <p>
                (1) Neore is provided by Daniel Bannert, Bäckergasse 37, 93059 Regensburg, Germany, phone +49 (0) 152 28644614, email security@neore.ai (“we”).
                More details are in the <Link to="/impressum">imprint</Link>.
            </p>
            <p>
                (2) These terms apply to the use of Neore in the browser, in the apps, through messengers, on the command line and through the programming
                interface (API), on the free plan and on the paid plans.
            </p>
            <p>
                (3) Neore is for consumers and for businesses. A consumer is someone who enters into the contract for purposes that are mainly outside their
                trade, business or self-employed profession (Section 13 of the German Civil Code, BGB). Rules that apply to only one of the two groups say so.
            </p>
            <p>(4) Differing terms of a business apply only if we have agreed to them in text form.</p>
        </section>
        <section id="leistungen">
            <h2>2. What we provide</h2>
            <p>
                (1) Neore is an online service with which you can chat with AI models from different providers, create images, videos, music and documents, and
                have AI agents carry out tasks.
            </p>
            <p>
                (2) The scope of the plans, in particular the daily limits and the available models, is described in the{" "}
                <Link to="/pricing">price overview</Link> as it stands when you order. The daily limits start again at midnight UTC.
            </p>
            <p>
                (3) The answers are produced by AI systems, not by people. Most models come from third parties, and which models are available can change under
                section 11.
            </p>
            <p>(4) For Enterprise contracts the individual agreement takes precedence.</p>
        </section>
        <section id="konto">
            <h2>3. Account and guest access</h2>
            <p>(1) You may create an account if you are at least 18 years old. Your details must be correct.</p>
            <p>(2) Keep your credentials and API keys secret. Tell us without delay if you suspect that someone is using your account without permission.</p>
            <p>(3) Anyone who creates an account or an organization for a business must be entitled to represent it.</p>
            <p>(4) Where we offer guest access, you can try Neore without an account to a limited extent. There is no right to it.</p>
        </section>
        <section id="vertragsschluss">
            <h2>4. How the contract is made</h2>
            <p>(1) The contract for free use is made when you set up your account.</p>
            <p>
                (2) The paid plans are sold by Creem OÜ (until 18 December 2026: Armitage Labs OÜ), register number 16977866, Rotermanni 14, 10111 Tallinn,
                Estonia (“Creem”), as the seller in its own name (merchant of record). You choose the plan in Neore and are taken to Creem’s order page, where
                you can check and change your entries before sending them. The purchase contract is made with Creem and is subject to{" "}
                <a href="https://www.creem.io/buyer-terms" rel="noopener noreferrer" target="_blank">
                    Creem’s buyer terms
                </a>
                .
            </p>
            <p>
                (3) We provide the service itself. These terms apply between you and us for its use. The paid plan is active as soon as Creem confirms the
                payment to us.
            </p>
            <p>
                (4) The language of the contract is German. The English version is a translation; the German version is decisive. You can open, print and save
                these terms on this page at any time.
            </p>
        </section>
        <section id="preise">
            <h2>5. Prices and payment</h2>
            <p>
                (1) The total price that Creem’s order page shows before you order is decisive. It includes value added tax where it is due. Creem issues the
                invoice and collects the payment.
            </p>
            <p>
                (2) Paid plans are paid in advance for the billing period you chose. On the Team plan the price depends on the number of members of the
                organization; when members join or leave, the number of seats billed changes with them.
            </p>
            <p>(3) If a payment finally fails, the paid plan ends and the free plan applies.</p>
            <p>(4) If you add your own access keys or your own subscription with a model provider, you pay that provider’s own charges under its terms.</p>
        </section>
        <section id="laufzeit">
            <h2>6. Term and cancellation</h2>
            <p>
                (1) Plans paid monthly run for one month and renew for one month at a time unless they are cancelled. You can cancel at any time to the end of
                the current billing period, without a notice period.
            </p>
            <p>
                (2) Where we offer yearly payment, the contract first runs for one year. After that, consumers can cancel at any time with notice of no more
                than one month, even if another year has already been billed; the unused part of the price is then refunded.
            </p>
            <p>(3) You can cancel</p>
            <ul>
                <li>
                    on the page <Link to="/kuendigen">Cancel contracts here</Link>, without signing in,
                </li>
                <li>in the settings under “Billing” with “Manage subscription”,</li>
                <li>in text form, for example by email to security@neore.ai.</li>
            </ul>
            <p>
                (4) You can end the free plan at any time by deleting your account in the settings. Cancel a paid plan before you delete your account if you
                still want to use the time you have paid for; the Pro plan ends at once together with the account.
            </p>
            <p>
                (5) We can cancel the free plan with four weeks’ notice and paid plans with one month’s notice to the end of the billing period, in text form.
            </p>
            <p>(6) The right of both sides to terminate for an important reason is not affected.</p>
        </section>
        <section id="widerruf">
            <h2>7. Right of withdrawal for consumers</h2>
            <p>
                Consumers can withdraw from the purchase of a paid plan within 14 days. The details are in the <Link to="/widerruf">withdrawal notice</Link>. To
                withdraw online, use the page <Link to="/widerrufen">Withdraw from a contract</Link>.
            </p>
        </section>
        <section id="nutzung">
            <h2>8. Permitted use</h2>
            <p>(1) You must not use Neore to</p>
            <ul>
                <li>break the law or prepare criminal offences,</li>
                <li>infringe the rights of others, in particular copyright, trademark and personality rights,</li>
                <li>
                    create or spread pornographic, sexually explicit or sexually suggestive content (NSFW); depictions of child sexual abuse are prohibited
                    without exception,
                </li>
                <li>swap the faces of real people, transfer them into other images or videos, or create deepfakes of them,</li>
                <li>deceive people, for example with false identities or mass disinformation,</li>
                <li>spread malware, break into other people’s systems or send unwanted bulk messages,</li>
                <li>carry out practices prohibited by Article 5 of Regulation (EU) 2024/1689 (AI Act),</li>
                <li>get around limits, blocks or safeguards, or disrupt the service.</li>
            </ul>
            <p>
                The <Link to="/nutzungsrichtlinien">acceptable use policy</Link> has details and examples; it is part of these terms.
            </p>
            <p>
                (2) Neore is not intended to decide about people on its own where the decision has legal or similarly significant effects for them, for example
                on job applications, loans, insurance or treatment.
            </p>
            <p>(3) Connect only content, accounts, repositories, servers and devices that you are entitled to use.</p>
            <p>(4) Individual models are also subject to their provider’s usage rules, where we point you to them before use.</p>
            <p>(5) You may not resell access. Using the API in your own applications is not affected.</p>
        </section>
        <section id="inhalte">
            <h2>9. Your content and the results</h2>
            <p>
                (1) Your input and files remain yours. You grant us the non-exclusive rights we need to provide the service to you, in particular to store and
                process content and to send it to the models and tools you choose. These rights end when you delete the content; statutory retention duties are
                not affected.
            </p>
            <p>
                (2) We do not train AI models on your content. Whether a model provider stores or analyses input depends on its terms. In the settings you can
                exclude providers that may use data for training.
            </p>
            <p>
                (3) We claim no rights in the results. As far as we are concerned you may use them freely, including commercially. Whether a result is protected
                by copyright or affects the rights of others depends on the individual case. Other users can receive the same or similar results.
            </p>
            <p>
                (4) AI results can be wrong, incomplete or out of date. Check them before you rely on them or pass them on. They do not replace legal, medical,
                tax or other professional advice.
            </p>
            <p>(5) If you publish results, the law may require you to label them as artificially generated.</p>
        </section>
        <section id="agenten">
            <h2>10. Agents, automations and your own devices</h2>
            <p>
                (1) Agents, scheduled tasks, triggers and workflows act on your instructions, with your access and on your behalf. They can send messages,
                change files, run program code and call services you have connected.
            </p>
            <p>
                (2) Check an approval before you give it, and give standing approvals only if you are willing to bear the possible consequences. Back up data
                and repositories an agent works on.
            </p>
            <p>(3) If you connect a messenger or share a chat, you decide who receives content from it. Section 15 is not affected.</p>
        </section>
        <section id="aenderung-dienst">
            <h2>11. Changes to the service</h2>
            <p>
                (1) We keep developing Neore. On paid plans we change the service beyond what is needed to keep it in conformity with the contract only for a
                valid reason. Valid reasons are that
            </p>
            <ul>
                <li>a model or tool provider discontinues or changes its offer or makes it considerably more expensive,</li>
                <li>laws, courts or authorities require it,</li>
                <li>the security of the service or the prevention of abuse requires it,</li>
                <li>we adapt features to new technology or to a larger number of users.</li>
            </ul>
            <p>
                (2) The change causes you no additional cost, and we inform you about it clearly and understandably. If we replace a model, we choose a
                comparable one where possible.
            </p>
            <p>
                (3) If the change affects your access or the usability more than insignificantly, we inform you by email at least 30 days in advance about its
                nature and time and about your rights. You can then end the contract free of charge within 30 days of receiving the information, or of the
                change if that happens later. Amounts paid for the time after that are refunded.
            </p>
        </section>
        <section id="aenderung-bedingungen">
            <h2>12. Changes to prices and to these terms</h2>
            <p>
                (1) We offer you changes to prices and to these terms in text form at least six weeks before they are planned to start. They apply to your
                current contract only if you expressly agree. Silence or continued use does not count as agreement.
            </p>
            <p>(2) If you do not agree, the contract continues on the previous terms. Our right to ordinary cancellation under section 6(5) remains.</p>
        </section>
        <section id="verfuegbarkeit">
            <h2>13. Availability</h2>
            <p>
                We work to keep the service running without disruption. We promise a particular availability only where this has been agreed separately.
                Maintenance, outages at model providers and events beyond our control can limit the service for a time. Your statutory rights in the event of
                defects are not affected.
            </p>
        </section>
        <section id="maengel">
            <h2>14. Rights in the event of defects</h2>
            <p>
                (1) The statutory rights in the event of defects apply. For consumers these are in particular the rules on digital products (Sections 327 et
                seq. BGB), including the duty to provide updates.
            </p>
            <p>
                (2) Towards businesses we are liable for defects that already existed when the contract was made only if we are at fault; Section 536a(1)
                alternative 1 BGB does not apply in this respect.
            </p>
            <p>(3) Please report defects to security@neore.ai. Consumers lose no rights by not reporting a defect.</p>
        </section>
        <section id="haftung">
            <h2>15. Liability</h2>
            <p>
                (1) We have unlimited liability for intent and gross negligence, for injury to life, body or health, under the German Product Liability Act, for
                defects concealed in bad faith, and where we have given a guarantee.
            </p>
            <p>
                (2) For slight negligence we are liable only if we breach an essential contractual duty. That is a duty whose fulfilment makes the proper
                performance of the contract possible in the first place and on which you may regularly rely, for example the duty to provide the service and to
                protect stored data from unauthorised access. Liability is then limited to the damage that was foreseeable when the contract was made and is
                typical for this kind of contract.
            </p>
            <p>(3) Otherwise liability for slight negligence is excluded.</p>
            <p>
                (4) These rules also apply to our legal representatives, employees and agents. Claims of data subjects under Article 82 GDPR are not affected.
            </p>
        </section>
        <section id="sperre">
            <h2>16. Suspension</h2>
            <p>
                (1) We can remove content, restrict features or suspend an account if there are concrete indications that you are breaking the law or seriously
                breaching these terms. We choose the mildest suitable measure and take your legitimate interests into account.
            </p>
            <p>
                (2) Where it is possible and reasonable, we hear you first. In every case we tell you the reason. You can object to the measure by email to
                security@neore.ai; a person then reviews it again. You are free to go to court.
            </p>
            <p>(3) An automated process checks uploaded images for sexual content and blocks them where necessary. You can object to this too.</p>
        </section>
        <section id="meldung">
            <h2>17. Reporting illegal content</h2>
            <p>
                (1) The single point of contact for authorities and for users under Articles 11 and 12 of Regulation (EU) 2022/2065 (Digital Services Act) is
                security@neore.ai. We answer in German and English.
            </p>
            <p>
                (2) We accept notices of illegal content in shared chats, pages or links at the same address. Please give the exact link, the reason why the
                content is illegal, your name and your email address, and confirm that your information is correct and complete to the best of your knowledge.
                Name and email address are not needed if the notice concerns child sexual abuse.
            </p>
            <p>(3) We confirm receipt, examine the notice promptly, carefully and objectively, and tell you our decision.</p>
        </section>
        <section id="export">
            <h2>18. Your data when the contract ends</h2>
            <p>
                (1) While your account exists, you can export your data in the settings as a machine-readable file. When a paid plan ends, your data stays on
                the free plan. If you delete your account, we delete your data as described in the <Link to="/datenschutz">privacy policy</Link>.
            </p>
            <p>(2) If we cancel the contract, you can still retrieve your data for 30 days after it ends, unless there are legal reasons against it.</p>
            <p>
                (3) Customers who want to switch to another provider or to their own systems tell us so in text form at security@neore.ai. The notice period is
                two months at most. After that we support the switch within no more than 30 days, keep the service running during that time and provide all
                exportable data; you can extend the period once. If 30 days are technically not feasible, we say so with reasons within 14 working days and name
                a period of no more than seven months. The data then remains retrievable for at least 30 days and is deleted afterwards. The contract ends once
                the switch is complete. We charge nothing for switching (Articles 23 to 31 of Regulation (EU) 2023/2854, Data Act).
            </p>
        </section>
        <section id="datenschutz">
            <h2>19. Data protection and processing on your behalf</h2>
            <p>
                The <Link to="/datenschutz">privacy policy</Link> describes how we process personal data. Where we process personal data on behalf of a business
                or another controller, the <Link to="/auftragsverarbeitung">data processing agreement</Link> applies as well; it is part of these terms.
            </p>
        </section>
        <section id="schluss">
            <h2>20. Final provisions</h2>
            <p>
                (1) German law applies, without the UN Convention on Contracts for the International Sale of Goods. If you are a consumer habitually resident in
                another country, the mandatory consumer protection rules of that country remain applicable.
            </p>
            <p>(2) If you are a merchant, a legal entity under public law or a special fund under public law, the place of jurisdiction is Regensburg.</p>
            <p>(3) We are neither willing nor obliged to take part in dispute resolution proceedings before a consumer arbitration board.</p>
            <p>(4) If a provision is invalid, the others remain valid. The invalid provision is replaced by the law.</p>
        </section>
    </LegalPage>
);

export default AgbEn;
