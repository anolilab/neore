import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "ueberblick", title: "Overview" },
    { id: "infrastruktur", title: "Infrastructure" },
    { id: "modelle", title: "AI models" },
    { id: "werkzeuge", title: "Tools" },
    { id: "weitere", title: "Other recipients that do not process customer data on our behalf" },
    { id: "aenderungen", title: "Changes" },
];

const UnterauftragnehmerEn: FC = () => (
    <LegalPage contents={CONTENTS} language="en" path="/unterauftragnehmer" stand="Version of 2 January 2027" title="Sub-processors">
        <section id="ueberblick">
            <h2>1. Overview</h2>
            <p>
                This page names the providers that can process data for Neore. Which provider receives data in a given case depends on the model, tool or
                feature you use. Only the infrastructure is always involved.
            </p>
            <p>If you use your own access keys or connect your own accounts, the provider has a contract with you and is not a sub-processor of ours.</p>
        </section>
        <section id="infrastruktur">
            <h2>2. Infrastructure</h2>
            <ul>
                <li>
                    <strong>Cloudflare, Inc.</strong> (USA): running the application, databases, file storage, vector indexes, queues, AI models on Workers AI
                    (vectors, small helper models, image checks), the browser for agents, sending email, bot check, logs. Databases and file storage are in the
                    EU jurisdiction; the other parts are not fixed to the EU.
                </li>
            </ul>
        </section>
        <section id="modelle">
            <h2>3. AI models</h2>
            <p>These providers receive the input, attached files and the part of the chat needed for the answer when a model runs through them.</p>
            <ul>
                <li>
                    <strong>OpenRouter</strong> (USA): passes requests to many models, among them models from Anthropic, Google, OpenAI, Mistral and Meta.
                    OpenRouter uses further providers for this.
                </li>
                <li>
                    <strong>OpenAI</strong> (USA): text models, images, transcription of voice recordings.
                </li>
                <li>
                    <strong>Google</strong> (USA): Gemini models, images and videos.
                </li>
                <li>
                    <strong>Groq</strong> (USA): fast text models.
                </li>
                <li>
                    <strong>xAI</strong> (USA): Grok models and search on X.
                </li>
                <li>
                    <strong>Requesty</strong>: passes requests to models.
                </li>
                <li>
                    <strong>FAL.ai</strong> (USA): images, videos, music and speech output.
                </li>
                <li>
                    <strong>Black Forest Labs</strong> (Germany): images.
                </li>
                <li>
                    <strong>Replicate</strong> (USA): images and videos.
                </li>
                <li>
                    <strong>ElevenLabs</strong> (USA): transcription when dictating and in voice mode.
                </li>
            </ul>
        </section>
        <section id="werkzeuge">
            <h2>4. Tools</h2>
            <p>These providers receive only the input needed for the call, for example a search query or an address.</p>
            <ul>
                <li>
                    <strong>Search and reading pages:</strong> Exa, Tavily, Firecrawl, Parallel, Valyu, Supadata
                </li>
                <li>
                    <strong>Running program code and cloud coding agents:</strong> E2B
                </li>
                <li>
                    <strong>Data:</strong> GitHub, Google Maps, OpenWeather, Spotify, TMDB, CoinGecko, Amadeus, Wolfram Alpha, Yahoo Finance, ExchangeRate-API,
                    Stack Exchange
                </li>
            </ul>
        </section>
        <section id="weitere">
            <h2>5. Other recipients that do not process customer data on our behalf</h2>
            <ul>
                <li>
                    <strong>Creem OÜ</strong> (Estonia; until 18 December 2026: Armitage Labs OÜ): sells the paid plans and processes order, payment and invoice
                    data as its own controller.
                </li>
                <li>
                    <strong>PostHog, Inc.</strong> (USA): measurement of use after your consent, and error reports from the server.
                </li>
                <li>
                    <strong>Delivery services for notifications:</strong> Expo, Apple, Google, Mozilla and Microsoft, if you turn on notifications on a device.
                </li>
            </ul>
        </section>
        <section id="aenderungen">
            <h2>6. Changes</h2>
            <p>
                We inform customers who have a <Link to="/auftragsverarbeitung">data processing agreement</Link> with us about new or replaced sub-processors at
                least 30 days in advance by email.
            </p>
        </section>
    </LegalPage>
);

export default UnterauftragnehmerEn;
