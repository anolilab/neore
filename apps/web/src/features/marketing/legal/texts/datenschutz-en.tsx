import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "verantwortlicher", title: "Controller" },
    { id: "uebersicht", title: "Overview of processing" },
    { id: "rechtsgrundlagen", title: "Legal bases" },
    { id: "sicherheit", title: "Security measures" },
    { id: "hosting", title: "Providing the online service and web hosting" },
    { id: "registrierung", title: "Registration, sign-in and user account" },
    { id: "vertraege", title: "Paid plans, cancellation and withdrawal" },
    { id: "kontakt", title: "Contacting us" },
    { id: "webanalyse", title: "Web analytics and optimisation" },
    { id: "ki", title: "Use of AI models" },
    { id: "auftragsverarbeiter", title: "Recipients" },
    { id: "drittland", title: "International data transfers" },
    { id: "cookies", title: "Cookies and storage technologies" },
    { id: "rechte", title: "Rights of data subjects" },
    { id: "loeschung", title: "Deletion of data" },
    { id: "aenderungen", title: "Changes to this privacy policy" },
];

const DatenschutzEn: FC = () => (
    <LegalPage contents={CONTENTS} language="en" path="/datenschutz" stand="Version of 2 January 2027" title="Privacy policy">
        <section id="verantwortlicher">
            <h2>1. Controller</h2>
            <p>
                Daniel Bannert
                <br />
                Bäckergasse 37
                <br />
                93059 Regensburg
                <br />
                Germany
            </p>
            <p>
                Email for data protection questions: security@neore.ai
                <br />
                Phone: +49 (0) 152 28644614
            </p>
            <p>
                We have not appointed a data protection officer. More details are in the <Link to="/impressum">imprint</Link>.
            </p>
            <p>
                Where we process content on behalf of a business or another body, that body is the controller. The{" "}
                <Link to="/auftragsverarbeitung">data processing agreement</Link> then applies.
            </p>
        </section>
        <section id="uebersicht">
            <h2>2. Overview of processing</h2>
            <p>This overview summarises the types of data processed and the purposes of processing, and names the people concerned.</p>
            <h3>Types of data processed</h3>
            <ul>
                <li>Master data (e.g. names, email addresses)</li>
                <li>Usage data (e.g. pages visited, access times)</li>
                <li>Content data (e.g. text input, chat messages, uploaded documents)</li>
                <li>Contact data (e.g. email addresses)</li>
                <li>Meta and communication data (e.g. IP addresses, device information)</li>
                <li>Contract data (e.g. subject of the contract, term)</li>
                <li>Payment data (e.g. for paid subscriptions)</li>
            </ul>
            <h3>Categories of data subjects</h3>
            <ul>
                <li>Users (e.g. website visitors, users of online services)</li>
                <li>Business partners</li>
                <li>Prospects</li>
            </ul>
            <h3>Purposes of processing</h3>
            <ul>
                <li>Providing contractual services and customer service</li>
                <li>Providing the online service and making it easy to use</li>
                <li>Security measures</li>
                <li>Audience measurement and web analytics</li>
                <li>Contact requests and communication</li>
                <li>Managing and answering enquiries</li>
            </ul>
        </section>
        <section id="rechtsgrundlagen">
            <h2>3. Legal bases</h2>
            <p>These are the legal bases of the GDPR on which we process personal data:</p>
            <ul>
                <li>
                    <strong>Consent (Art. 6(1)(a) GDPR)</strong> – The data subject has consented to the processing of their personal data for a specific
                    purpose.
                </li>
                <li>
                    <strong>Performance of a contract (Art. 6(1)(b) GDPR)</strong> – Processing is necessary for the performance of a contract to which the data
                    subject is a party, or for steps before entering into a contract.
                </li>
                <li>
                    <strong>Legal obligation (Art. 6(1)(c) GDPR)</strong> – Processing is necessary to comply with a legal obligation, for example a duty to
                    keep records.
                </li>
                <li>
                    <strong>Legitimate interests (Art. 6(1)(f) GDPR)</strong> – Processing is necessary for the legitimate interests of the controller or a
                    third party, unless the interests or fundamental rights of the data subject override them.
                </li>
            </ul>
        </section>
        <section id="sicherheit">
            <h2>4. Security measures</h2>
            <p>
                We take appropriate technical and organisational measures in line with the legal requirements to ensure a level of protection appropriate to the
                risk. In doing so we take into account the state of the art, the cost of implementation, the nature, scope, circumstances and purposes of the
                processing, and the varying likelihood and severity of the risk to the rights and freedoms of natural persons.
            </p>
            <p>
                The measures include in particular safeguarding the confidentiality, integrity and availability of data by controlling physical and electronic
                access to it, as well as its use, input, disclosure, availability and separation. We also have procedures for exercising data subjects’ rights,
                deleting data and responding to threats to the data.
            </p>
            <p>
                <strong>TLS/SSL encryption (https):</strong> We use TLS/SSL encryption to protect the data you send through our online service.
            </p>
        </section>
        <section id="hosting">
            <h2>5. Providing the online service and web hosting</h2>
            <p>
                We process users’ data in order to provide our online services to them. For this purpose we process the user’s IP address, which is necessary to
                deliver the content and functions of our online services to the user’s browser or device.
            </p>
            <ul>
                <li>
                    <strong>Types of data:</strong> usage data, meta and communication data, log data
                </li>
                <li>
                    <strong>Data subjects:</strong> users
                </li>
                <li>
                    <strong>Purposes:</strong> providing our online service and making it easy to use, information technology infrastructure
                </li>
                <li>
                    <strong>Legal basis:</strong> legitimate interests (Art. 6(1)(f) GDPR)
                </li>
            </ul>
            <h3>Cloudflare</h3>
            <p>
                We use the content delivery network (CDN) and the security services of Cloudflare. Provider: Cloudflare, Inc., 101 Townsend St, San Francisco,
                CA 94107, USA.
            </p>
            <p>
                Cloudflare offers a globally distributed content delivery network with DNS. Technically, the transfer of information between your browser and
                our website is routed through Cloudflare’s network. For some requests Cloudflare records logs and traces. They can contain the address
                requested, technical headers, the IP address, the status and the duration, and are used to find errors and ward off attacks. They are not
                limited to the EU.
            </p>
            <p>
                More information:{" "}
                <a href="https://www.cloudflare.com/privacypolicy/" rel="noopener noreferrer" target="_blank">
                    Cloudflare’s privacy policy
                </a>
            </p>
        </section>
        <section id="registrierung">
            <h2>6. Registration, sign-in and user account</h2>
            <p>
                Users can create an account. During registration they are told which details are required; these are processed to provide the account, on the
                basis of performance of a contract. The data processed includes in particular the sign-in information (email address and password).
            </p>
            <p>
                When you use our registration and sign-in functions and your account, we store the IP address and the time of the action. This is based on our
                legitimate interests and those of the users in protection against misuse and other unauthorised use.
            </p>
            <p>We store passwords only as a hash. For two-factor sign-in or a passkey we store the keys needed for it, not your fingerprint or your face.</p>
            <p>
                If you sign in through Google, GitHub, Microsoft or your organization’s sign-in, we receive your name, your email address, an identifier and,
                where available, your profile picture from there. The provider learns that you are signing in to Neore and processes this under its own
                responsibility. If your organization manages accounts automatically (SCIM), it sends us your details from its directory.
            </p>
            <p>
                We need your email address and name to create an account; without them it is not possible. Neore is not intended for people under 18. If we
                learn that a minor has created an account, we delete it. If you try Neore as a guest, we create an account without an email address. If you then
                sign in, we move the content to your account.
            </p>
            <h3>Bot check (Cloudflare Turnstile)</h3>
            <p>
                When you register, sign in or reset your password, Cloudflare Turnstile can check whether the request comes from a person. Cloudflare receives
                your IP address, technical characteristics of the connection and the browser identifier, and can store information on your device for this. The
                legal basis is our legitimate interest in protection against automated requests (Art. 6(1)(f) GDPR); access to your device is strictly necessary
                for this (Section 25(2) no. 2 TDDDG).
            </p>
            <ul>
                <li>
                    <strong>Types of data:</strong> master data, contact data, content data, meta and communication data
                </li>
                <li>
                    <strong>Legal basis:</strong> performance of a contract (Art. 6(1)(b) GDPR)
                </li>
            </ul>
        </section>
        <section id="vertraege">
            <h2>7. Paid plans, cancellation and withdrawal</h2>
            <p>
                The paid plans are sold by Creem OÜ (until 18 December 2026: Armitage Labs OÜ), Rotermanni 14, 10111 Tallinn, Estonia. Creem processes your
                order, payment and invoice data under its own responsibility;{" "}
                <a href="https://www.creem.io/privacy" rel="noopener noreferrer" target="_blank">
                    Creem’s privacy notice
                </a>{" "}
                applies. We do not receive card data.
            </p>
            <p>
                For the order we send Creem your email address, the identifier of your account or organization and the number of seats. From Creem we receive
                identifiers, status and periods of your subscription in order to activate the plan.
            </p>
            <p>
                If you cancel or withdraw using our forms, we store your name, your email address, the name of the contract, the kind and time of the
                declaration, the reason where given, and the end you want. You receive a confirmation by email, and we pass the details on to Creem as far as
                needed to carry it out. We have to be able to check your details even without an account, which is why we ask for them.
            </p>
            <ul>
                <li>
                    <strong>Legal basis:</strong> performance of a contract (Art. 6(1)(b) GDPR) and legal obligations (Art. 6(1)(c) GDPR together with Sections
                    312k and 356a BGB and Section 147 AO)
                </li>
            </ul>
        </section>
        <section id="kontakt">
            <h2>8. Contacting us</h2>
            <p>When you contact us (e.g. by email), we process your details as far as needed to answer your enquiry and take any steps you ask for.</p>
            <ul>
                <li>
                    <strong>Types of data:</strong> contact data, content data, usage data, meta and communication data
                </li>
                <li>
                    <strong>Legal basis:</strong> legitimate interests (Art. 6(1)(f) GDPR), performance of a contract (Art. 6(1)(b) GDPR)
                </li>
            </ul>
        </section>
        <section id="webanalyse">
            <h2>9. Web analytics and optimisation</h2>
            <p>
                We use web analytics services to evaluate and improve the use of our online service. The statistics help us improve what we offer and make it
                more interesting for users.
            </p>
            <h3>PostHog</h3>
            <p>We use the analytics platform PostHog. Provider: PostHog, Inc., 2261 Market Street #4008, San Francisco, CA 94114, USA.</p>
            <p>
                PostHog lets us analyse user behaviour on our website, including page views, clicks and interactions. We use PostHog to improve what we offer
                and adapt it to our users’ needs.
            </p>
            <p>
                If you have consented to analytics as a signed-in user, our server also records the assistant’s runs, in the chat and without an open browser
                (e.g. tasks, triggers, workflows, messenger replies): kind of run, model, reasoning effort, result and number of tokens. Content, titles and
                file names are not sent; a hash is used instead of your account ID. After you withdraw consent these runs are no longer sent; consent is valid
                for no more than one year.
            </p>
            <p>
                If you refuse analytics, PostHog sets no cookies and stores nothing on your device. In this case page views and interactions can be counted
                without cookies. For this PostHog forms a hash on its servers from technical details such as the IP address and browser identifier, which does
                not make you recognisable over a longer time. The legal basis is our legitimate interest in counting use (Art. 6(1)(f) GDPR). You can object to
                this at any time at security@neore.ai.
            </p>
            <p>
                Regardless of this consent, when a server error occurs our server sends an error report to PostHog so that we can fix it: type, place and text
                of the error, and the hash instead of your account ID (legitimate interest, Art. 6(1)(f) GDPR). These reports are deleted together with your
                account.
            </p>
            <ul>
                <li>
                    <strong>Types of data:</strong> usage data, meta and communication data (IP address, device type, browser)
                </li>
                <li>
                    <strong>Legal basis:</strong> consent (Art. 6(1)(a) GDPR), unless stated otherwise above
                </li>
            </ul>
            <p>
                More information:{" "}
                <a href="https://posthog.com/privacy" rel="noopener noreferrer" target="_blank">
                    PostHog’s privacy policy
                </a>
            </p>
        </section>
        <section id="ki">
            <h2>10. Use of AI models</h2>
            <p>
                Neore Chat lets you use different AI models (e.g. from OpenAI, Google, Anthropic and other providers). When you use these models, the text you
                enter, the documents you upload and other content data are sent to the AI provider concerned in order to generate the answer.
            </p>
            <ul>
                <li>
                    <strong>Types of data:</strong> content data (text input, documents, images)
                </li>
                <li>
                    <strong>Purpose:</strong> providing the contractual service (AI-assisted chat)
                </li>
                <li>
                    <strong>Legal basis:</strong> performance of a contract (Art. 6(1)(b) GDPR)
                </li>
                <li>
                    <strong>Note:</strong> Please do not enter sensitive personal data (e.g. health data, financial data) in the chat, because it is sent to
                    third parties.
                </li>
            </ul>
            <h3>Training</h3>
            <p>
                We do not train AI models on your content. Whether a model provider stores or analyses input depends on its terms. Providers may keep input and
                answers for a limited time in order to detect abuse. In the settings you can use “Never train on my data” to exclude providers that may use data
                for training.
            </p>
            <h3>Automatic image checks</h3>
            <p>
                An AI model on Cloudflare’s infrastructure checks uploaded images for sexual content. We store the result with the file; a match can lead to the
                file being blocked. You can ask for a person to check it: security@neore.ai. The legal basis is our legitimate interest in preventing abuse and
                illegal content (Art. 6(1)(f) GDPR).
            </p>
            <h3>Memories created automatically</h3>
            <p>
                Only if you expressly turn this feature on does an AI model analyse your chats in the background and derive individual statements about you
                (such as preferences, recurring ways of working or conditions you mentioned). These entries are stored with a category and an estimate of
                reliability and importance, are updated or replaced when information conflicts, and are used automatically in later chats to tailor answers to
                you.
            </p>
            <p>
                This is an automated analysis of content data, not an automated decision with legal effect within the meaning of Art. 22 GDPR. The feature is
                off by default; it works only once you turn it on in the settings under “Personalization”. There you can turn it off again at any time and view
                and delete individual entries or all of them.
            </p>
            <h3>Vector indexes (embeddings)</h3>
            <p>
                To make your chats, uploaded documents and memories searchable, this content is converted into numerical representations (embeddings) and stored
                in a vector index. The original content cannot be restored word for word from them, but they remain assigned to your account and are removed
                when it is deleted.
            </p>
            <h3>Other data sources</h3>
            <ul>
                <li>
                    <strong>Importing existing chats:</strong> If you upload an export from another service (e.g. ChatGPT, Claude, Gemini), we process its
                    content like your own chats. If the export contains information about other people, you are responsible for its lawfulness.
                </li>
                <li>
                    <strong>Messenger connections:</strong> If you connect a messenger (Telegram, Slack, Discord, WhatsApp, LINE, Feishu/Lark, Microsoft Teams
                    or WeChat), the messages addressed to the bot there are sent to us and processed like chat content. We store the credentials needed for this
                    in encrypted form. For the use of tools in replies to such messages, see below.
                </li>
                <li>
                    <strong>Retrieving web content:</strong> If you ask for research or for an address to be opened, our system retrieves the page. Its operator
                    receives the technical connection data of our service, not your IP address.
                </li>
                <li>
                    <strong>Your own API keys:</strong> If you store your own access keys for model providers or tools, they are stored in encrypted form and
                    used only for your own requests.
                </li>
                <li>
                    <strong>Connected accounts:</strong> If you connect services such as Google Drive, Gmail, Notion, Slack, GitHub, GitLab or Azure DevOps, we
                    store the access keys in encrypted form and retrieve the content needed for your requests and automations. The keys are deleted when you
                    disconnect.
                </li>
                <li>
                    <strong>Saved website logins:</strong> If you store a login in the vault so that an agent can sign in, we store the password in encrypted
                    form. It is neither displayed nor sent to an AI model.
                </li>
            </ul>
            <h3>Sharing, organizations and notifications</h3>
            <ul>
                <li>
                    <strong>Sharing:</strong> If you share a chat, a page or a project, the recipients see the content and your name. Anyone who knows a public
                    link can open it. The public copy of a chat expires after 1, 7 or 30 days; other sharing lasts until you end it.
                </li>
                <li>
                    <strong>Organizations:</strong> Owners and administrators see members, roles and usage analytics and can view a log of security-related
                    events.
                </li>
                <li>
                    <strong>Notifications:</strong> If you turn on notifications on a device, we store an identifier of the device. The notification runs
                    through the service of your browser or operating system (Google, Apple, Mozilla, Microsoft), and in the mobile app also through Expo.
                </li>
                <li>
                    <strong>Feedback:</strong> If you send us feedback from the app, we process your text, attached images and, if you agree, the page you are
                    writing from.
                </li>
            </ul>
            <ul>
                <li>
                    <strong>Legal basis:</strong> performance of a contract (Art. 6(1)(b) GDPR); for the organization’s logs and for feedback, legitimate
                    interests in security and improvement (Art. 6(1)(f) GDPR)
                </li>
            </ul>
            <h3>Tools in messenger replies</h3>
            <p>
                By default we answer messages from a messenger connection with text only. Only if you, as the owner of the connection, expressly enable tools
                for it may the reply use the tool groups you selected: web search, retrieving web pages, image generation, running program code, searching your
                knowledge base, date and time, and your connected connectors and MCP servers. Which tools are available follows only from your settings, not
                from the content of the incoming message.
            </p>
            <p>
                If a tool is called, content from the messenger messages, such as a search query derived from it, an address or an image description, reaches
                the tool or model provider concerned (see the section “Recipients”) or the service behind a connector you have connected. Replies with tools are
                generated with the model Gemini 2.5 Flash (Google). The tools run under your account, with your quota and your stored keys; generated images and
                files are sent back to the sender. If you enable the knowledge base or connectors, content from them can reach the senders of the messages in
                replies, so check whom you give access to the bot.
            </p>
            <ul>
                <li>
                    <strong>Data subjects:</strong> you as the owner of the connection, and the senders of the messenger messages
                </li>
                <li>
                    <strong>Legal basis:</strong> performance of a contract (Art. 6(1)(b) GDPR) towards you; for the senders’ data, legitimate interests (Art.
                    6(1)(f) GDPR) in answering the messages addressed to the bot
                </li>
            </ul>
            <h3>Voice mode and speech output</h3>
            <p>
                In hands-free voice mode, answers are read aloud. For signed-in users with an account, we send the text of the answer, in sections of no more
                than 1,000 characters each, and the chosen voice through our LLM gateway to FAL.ai, where the speech model MiniMax Speech generates the audio.
                The audio is returned to your browser only for playback and is stored neither in the chat nor as a file. Only usage details without the text are
                stored (number of characters, model, cost) in order to charge the cost to your credits, along with the number of characters for the daily quota.
                If you store your own FAL key, the transfer takes place under your own contract with fal.ai.
            </p>
            <p>
                For guest accounts, once the daily quota is used up, when an error occurs, and for the functions “Read aloud” and “Read replies aloud
                automatically”, we use your browser’s speech output instead. How your browser or operating system generates it (on the device or through a
                service of its maker) is beyond our control.
            </p>
            <p>
                For voice input in this mode and when dictating in the message box, the browser of a signed-in user sends the microphone signal directly to the
                transcription service ElevenLabs (Scribe); ElevenLabs also receives your IP address. If this service is not available, the browser uses its own
                speech recognition. We pass voice recordings from the mobile app to OpenAI for transcription and do not store the recording in the process.
            </p>
            <ul>
                <li>
                    <strong>Types of data:</strong> content data (answer text, voice input), usage data, meta and communication data
                </li>
                <li>
                    <strong>Legal basis:</strong> performance of a contract (Art. 6(1)(b) GDPR)
                </li>
            </ul>
            <h3>Running on your own devices (desktop app)</h3>
            <p>
                With the Neore desktop app you can pair your computer with your account as a device. Only after this pairing, which you confirm on the computer
                itself, may the AI assistant list, read and write files there in folders you have shared, run commands on a command line (in an operating system
                sandbox on macOS and Linux) and use MCP servers you have set up locally. Every single action is shown on the computer and runs only once you
                have allowed it there or given a standing approval for the tool concerned. Shared folders, local MCP servers and standing approvals are stored
                only on your computer. These tools are available only in your own chats that are not shared.
            </p>
            <p>We process the following on our servers:</p>
            <ul>
                <li>
                    <strong>Device data:</strong> name and operating system of the device, time of pairing and of last activity, the list of tools offered, and
                    a key stored in encrypted form with which requests and results are signed.
                </li>
                <li>
                    <strong>Activity log:</strong> for every action the tool, the input (e.g. file path or command), your decision, the status and the result or
                    output (no more than 64 KB), each linked to the chat. It is used for the display under “Device activity”.
                </li>
                <li>
                    <strong>Content in the chat:</strong> The result of an action, such as the content of a file that was read or the output of a command,
                    becomes part of the chat, is stored with it and is sent to the chosen AI model provider like other chat content.
                </li>
            </ul>
            <p>
                If you remove a device, its device data is deleted; the activity log remains until its retention period ends (section “Deletion of data”).
                Devices and the activity log are included in data export and account deletion.
            </p>
            <ul>
                <li>
                    <strong>Types of data:</strong> content data, usage data, meta and communication data (device information)
                </li>
                <li>
                    <strong>Legal basis:</strong> performance of a contract (Art. 6(1)(b) GDPR)
                </li>
            </ul>
            <h3>Coding agents</h3>
            <p>
                If you have a coding agent work on your paired computer, its messages, tool calls, questions and output are sent to us and stored in the chat.
                We do not read or store your sign-in with the agent’s provider. If the agent runs in the cloud, it works in an isolated environment of E2B. Only
                if you turn it on does the desktop app send counts of your coding agents’ use per day and model, without input, paths or content.
            </p>
            <ul>
                <li>
                    <strong>Legal basis:</strong> performance of a contract (Art. 6(1)(b) GDPR); for the counts, your consent (Art. 6(1)(a) GDPR)
                </li>
            </ul>
        </section>
        <section id="auftragsverarbeiter">
            <h2>11. Recipients</h2>
            <p>
                The following service providers can process data for us. Where they do so on our behalf, it is on the basis of a contract under Art. 28 GDPR.
                There is an overview on the page <Link to="/unterauftragnehmer">Sub-processors</Link>.
            </p>
            <h3>Cloudflare, Inc.</h3>
            <p>101 Townsend St, San Francisco, CA 94107, USA</p>
            <p>
                <strong>Purpose:</strong> content delivery network (CDN), DDoS protection, DNS and web hosting (Workers), and running our backend: database
                (D1), object storage for uploaded files (R2), Durable Objects, vector index for the knowledge base (Vectorize), queues, email delivery and
                browser rendering. Account, chat and document data are therefore stored with Cloudflare.
            </p>
            <h3>AI model providers</h3>
            <p>OpenRouter, Groq, xAI, Google, OpenAI, Requesty, FAL.ai, Black Forest Labs, Replicate</p>
            <p>
                <strong>Purpose:</strong> generating answers, images, video and audio. These providers receive the content of your input (prompts), attached
                files and the part of the chat needed for the answer. Which provider processes a given request depends on the chosen model. If you store your
                own API key (“bring your own key”), the transfer to that provider takes place on the basis of your own contract with it.
            </p>
            <p>
                FAL.ai also generates the speech output in voice mode (model MiniMax Speech); for this FAL.ai receives the answer text to be read aloud and the
                chosen voice.
            </p>
            <h3>ElevenLabs</h3>
            <p>
                <strong>Purpose:</strong> speech recognition (transcription) when dictating and in voice mode. Your browser sends the microphone signal directly
                to ElevenLabs with a short-lived access token that can be used once.
            </p>
            <h3>Tool and data providers</h3>
            <p>
                Exa, Tavily, Firecrawl, Parallel, Valyu (web search and research), E2B (running program code), GitHub, Google Maps, OpenWeather, Spotify, TMDB,
                CoinGecko, Amadeus, Supadata, Wolfram Alpha, Yahoo Finance, ExchangeRate-API, Stack Exchange
            </p>
            <p>
                <strong>Purpose:</strong> carrying out the tools you request in the chat and the tools you have enabled for messenger replies. Data is sent only
                if the tool is actually called during a chat, and is limited to the input needed for it (such as a search query, a URL or a code excerpt).
            </p>
            <h3>PostHog, Inc.</h3>
            <p>2261 Market Street #4008, San Francisco, CA 94114, USA</p>
            <p>
                <strong>Purpose:</strong> web analytics, product analytics, feature flags
            </p>
        </section>
        <section id="drittland">
            <h2>12. International data transfers</h2>
            <p>
                In the course of our processing, personal data is transferred to third countries outside the European Union and the European Economic Area, in
                particular to the USA.
            </p>
            <h3>Legal basis of the transfer</h3>
            <p>
                Transfers to the USA are based on the European Commission’s adequacy decision under Art. 45 GDPR on the EU-U.S. Data Privacy Framework (DPF).
                Where recipients are not certified under the DPF, we base the transfer on the EU Commission’s standard contractual clauses under Art. 46(2)(c)
                GDPR, supplemented by suitable technical and organisational measures.
            </p>
            <p>
                What counts is whether the recipient is listed as active in the{" "}
                <a href="https://www.dataprivacyframework.gov" rel="noopener noreferrer" target="_blank">
                    Data Privacy Framework list
                </a>
                .
            </p>
            <h3>Services concerned</h3>
            <ul>
                <li>
                    <strong>Cloudflare, Inc.</strong> – certified under the EU-U.S. DPF; databases and file storage are in the EU jurisdiction
                </li>
                <li>
                    <strong>AI model providers</strong> (OpenRouter, Groq, xAI, Google, OpenAI, Requesty, FAL.ai, Black Forest Labs, Replicate) – standard
                    contractual clauses (SCCs), where not certified under the EU-U.S. DPF
                </li>
                <li>
                    <strong>ElevenLabs</strong> – standard contractual clauses (SCCs), where not certified under the EU-U.S. DPF
                </li>
                <li>
                    <strong>Tool and data providers</strong> – standard contractual clauses (SCCs), where calling the tool triggers a transfer
                </li>
                <li>
                    <strong>PostHog, Inc.</strong> – certified under the EU-U.S. DPF
                </li>
            </ul>
            <p>You can request a copy of the standard contractual clauses from us. Our contact details are in the first section of this privacy policy.</p>
        </section>
        <section id="cookies">
            <h2>13. Cookies and storage technologies</h2>
            <p>
                We use cookies and comparable storage technologies (e.g. local storage) to provide our online service securely and conveniently. Under Section
                25(1) TDDDG, storing information on the user’s device and accessing it is permitted only with the user’s consent, unless it is strictly
                necessary for technical reasons (Section 25(2) TDDDG).
            </p>
            <h3>Necessary cookies</h3>
            <p>
                Some cookies are technically required for the website to work (e.g. session cookies for authentication). Under Section 25(2) TDDDG they do not
                need consent. The personal data connected with them is processed on the basis of our legitimate interests under Art. 6(1)(f) GDPR.
            </p>
            <p>They include:</p>
            <ul>
                <li>the sign-in session cookie,</li>
                <li>the “locale” cookie with your language (30 days),</li>
                <li>the “c15t” cookie and entry with your choice in the cookie banner,</li>
                <li>entries in the browser’s storage for display settings, drafts and use without a connection,</li>
                <li>the entries of Cloudflare Turnstile for the bot check.</li>
            </ul>
            <h3>Analytics cookies</h3>
            <p>
                Cookies for analytics purposes (e.g. PostHog) are set only with your consent under Section 25(1) TDDDG together with Art. 6(1)(a) GDPR. You can
                withdraw your consent at any time in the cookie settings.
            </p>
        </section>
        <section id="rechte">
            <h2>14. Rights of data subjects</h2>
            <p>As a data subject you have various rights under the GDPR, in particular under Art. 15 to 21 GDPR:</p>
            <ul>
                <li>
                    <strong>Right to object (Art. 21 GDPR):</strong> You have the right to object at any time, on grounds relating to your particular situation,
                    to the processing of your personal data that is based on Art. 6(1)(f) GDPR.
                </li>
                <li>
                    <strong>Right to withdraw consent:</strong> You have the right to withdraw consent you have given at any time.
                </li>
                <li>
                    <strong>Right of access (Art. 15 GDPR):</strong> You have the right to ask for confirmation of whether data concerning you is processed, and
                    to access this data.
                </li>
                <li>
                    <strong>Right to rectification (Art. 16 GDPR):</strong> You have the right to ask for inaccurate data concerning you to be corrected or
                    incomplete data to be completed.
                </li>
                <li>
                    <strong>Right to erasure (Art. 17 GDPR):</strong> You have the right to ask for data concerning you to be deleted without delay.
                </li>
                <li>
                    <strong>Right to restriction of processing (Art. 18 GDPR):</strong> You have the right to ask for processing to be restricted.
                </li>
                <li>
                    <strong>Right to data portability (Art. 20 GDPR):</strong> You have the right to receive the data concerning you in a structured, commonly
                    used and machine-readable format.
                </li>
                <li>
                    <strong>No automated decisions:</strong> We do not take decisions based solely on automated processing that have legal or similarly
                    significant effects on you (Art. 22 GDPR).
                </li>
                <li>
                    <strong>Right to complain to a supervisory authority:</strong> You have the right to complain to a supervisory authority if you consider
                    that the processing of your personal data infringes the GDPR.
                </li>
            </ul>
            <p>
                Write to us at security@neore.ai. You can also start access, export and deletion yourself in the settings under “Privacy & data”. The authority
                responsible for us is the Bavarian State Office for Data Protection Supervision, Promenade 18, 91522 Ansbach, Germany,{" "}
                <a href="https://www.lda.bayern.de" rel="noopener noreferrer" target="_blank">
                    www.lda.bayern.de
                </a>
                .
            </p>
        </section>
        <section id="loeschung">
            <h2>15. Deletion of data</h2>
            <p>
                We delete the data we process in line with the legal requirements as soon as the consent that permitted the processing is withdrawn or other
                permissions no longer apply (e.g. when the purpose of processing has ceased or the data is not needed for it).
            </p>
            <p>
                If data is not deleted because it is needed for other purposes permitted by law, its processing is restricted to those purposes. This means the
                data is blocked and not processed for other purposes. This applies, for example, to data that must be kept for reasons of commercial or tax law.
            </p>
            <p>Users can delete their account and the data connected with it at any time in the account settings.</p>
            <h3>Retention periods</h3>
            <p>Unless a longer statutory retention duty applies, the following periods apply:</p>
            <ul>
                <li>
                    <strong>Account, chat and document data:</strong> until you delete it. Deleting the account also removes chats, files, memories and vector
                    indexes.
                </li>
                <li>
                    <strong>History data of AI processing:</strong> 90 days.
                </li>
                <li>
                    <strong>Usage statistics</strong> (per day and skill: number of answers, tokens used and cost; the basis of the usage overview): 400 days.
                    The identifiers used to count each answer only once are deleted after two days, as soon as the one-time recording of older answers for your
                    account is complete.
                </li>
                <li>
                    <strong>Activity log of paired devices:</strong> 30 days from the action; clean-up runs regularly, and for accounts inactive for a longer
                    time at the latest on next use.
                </li>
                <li>
                    <strong>Sharing history of chats</strong> (who shared a chat, created or accepted an invitation, ended sharing, or changed or removed
                    access; also the chat, its owner, the person concerned, the organization where applicable, the access level and the time; only identifiers
                    and fixed values, no names, titles, email addresses or content; to settle disputes and check changed access on the basis of our legitimate
                    interests, Art. 6(1)(f) GDPR): 12 months from the event. When the account is deleted, your identifier is replaced by a placeholder. If other
                    people are involved, the entry remains until the 12 months end and can still allow conclusions about you through the other details (e.g.
                    chat and time); an entry without another person involved is deleted.
                </li>
                <li>
                    <strong>Declarations of cancellation and withdrawal:</strong> six years from the end of the year in which they were received (retention of
                    business letters, Section 147 AO).
                </li>
                <li>
                    <strong>An organization’s log of administration and security:</strong> 12 months.
                </li>
                <li>
                    <strong>Notifications in the app:</strong> 30 days.
                </li>
                <li>
                    <strong>Stored instructions of routines that have run:</strong> 28 days after the run ends.
                </li>
                <li>
                    <strong>Events of the programming interface (API) and their delivery:</strong> seven days.
                </li>
                <li>
                    <strong>Sign-in codes that have expired or are no longer needed, and counters to prevent abuse:</strong> regular deletion after they expire,
                    normally every hour.
                </li>
                <li>
                    <strong>Messages in other people’s chats:</strong> remain after your account is deleted and show “Deleted user” instead of your name.
                </li>
                <li>
                    <strong>Audio data of speech output:</strong> not stored.
                </li>
                <li>
                    <strong>Temporary chats:</strong> until the period you chose ends; deletion runs every hour.
                </li>
                <li>
                    <strong>Uploaded files not linked to a chat:</strong> deleted every hour.
                </li>
                <li>
                    <strong>Data exports provided:</strong> deleted after the download period ends, checked every six hours.
                </li>
                <li>
                    <strong>Requests under Art. 15 et seq. GDPR:</strong> handled within the period of Art. 12(3) GDPR; open requests expire after 30 days.
                </li>
            </ul>
        </section>
        <section id="aenderungen">
            <h2>16. Changes to this privacy policy</h2>
            <p>
                We reserve the right to adapt this privacy policy so that it always meets current legal requirements, or to reflect changes to our services, for
                example when new services are introduced. The new privacy policy then applies to your next visit.
            </p>
        </section>
    </LegalPage>
);

export default DatenschutzEn;
