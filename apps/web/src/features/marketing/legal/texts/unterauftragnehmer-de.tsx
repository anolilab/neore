import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import LegalPage from "../legal-page";

const CONTENTS = [
    { id: "ueberblick", title: "Überblick" },
    { id: "infrastruktur", title: "Infrastruktur" },
    { id: "modelle", title: "KI-Modelle" },
    { id: "werkzeuge", title: "Werkzeuge" },
    { id: "weitere", title: "Weitere Empfänger, die keine Kundendaten im Auftrag verarbeiten" },
    { id: "aenderungen", title: "Änderungen" },
];

const UnterauftragnehmerDe: FC = () => (
    <LegalPage contents={CONTENTS} language="de" path="/unterauftragnehmer" stand="Stand: 2. Januar 2027" title={<>Unterauftrag&shy;nehmer</>}>
        <section id="ueberblick">
            <h2>1. Überblick</h2>
            <p>
                Diese Seite nennt die Anbieter, die Daten für Neore verarbeiten können. Welcher Anbieter im Einzelfall Daten erhält, hängt davon ab, welches
                Modell, welches Werkzeug oder welche Funktion Sie verwenden. Nur die Infrastruktur ist immer beteiligt.
            </p>
            <p>
                Nutzen Sie eigene Zugangsschlüssel oder verbinden Sie eigene Konten, hat der jeweilige Anbieter einen Vertrag mit Ihnen und ist kein
                Unterauftragnehmer von uns.
            </p>
        </section>
        <section id="infrastruktur">
            <h2>2. Infrastruktur</h2>
            <ul>
                <li>
                    <strong>Cloudflare, Inc.</strong> (USA): Betrieb der Anwendung, Datenbanken, Dateispeicher, Vektorindizes, Warteschlangen, KI-Modelle auf
                    Workers AI (Vektoren, kleine Hilfsmodelle, Prüfung von Bildern), Browser für Agenten, Versand von E-Mails, Sicherheitsabfrage, Protokolle.
                    Datenbanken und Dateispeicher liegen in der EU-Jurisdiktion, die übrigen Teile sind nicht auf die EU festgelegt.
                </li>
            </ul>
        </section>
        <section id="modelle">
            <h2>3. KI-Modelle</h2>
            <p>Diese Anbieter erhalten die Eingabe, angehängte Dateien und den für die Antwort nötigen Gesprächsverlauf, wenn ein Modell über sie läuft.</p>
            <ul>
                <li>
                    <strong>OpenRouter</strong> (USA): vermittelt Anfragen an viele Modelle, darunter Modelle von Anthropic, Google, OpenAI, Mistral und Meta.
                    OpenRouter setzt dafür weitere Anbieter ein.
                </li>
                <li>
                    <strong>OpenAI</strong> (USA): Textmodelle, Bilder, Umschrift von Sprachaufnahmen.
                </li>
                <li>
                    <strong>Google</strong> (USA): Gemini-Modelle, Bilder und Videos.
                </li>
                <li>
                    <strong>Groq</strong> (USA): schnelle Textmodelle.
                </li>
                <li>
                    <strong>xAI</strong> (USA): Grok-Modelle und die Suche auf X.
                </li>
                <li>
                    <strong>Requesty</strong>: vermittelt Anfragen an Modelle.
                </li>
                <li>
                    <strong>FAL.ai</strong> (USA): Bilder, Videos, Musik und Sprachausgabe.
                </li>
                <li>
                    <strong>Black Forest Labs</strong> (Deutschland): Bilder.
                </li>
                <li>
                    <strong>Replicate</strong> (USA): Bilder und Videos.
                </li>
                <li>
                    <strong>ElevenLabs</strong> (USA): Umschrift beim Diktieren und im Sprachmodus.
                </li>
            </ul>
        </section>
        <section id="werkzeuge">
            <h2>4. Werkzeuge</h2>
            <p>Diese Anbieter erhalten nur die Eingabe, die für den Aufruf nötig ist, zum Beispiel eine Suchanfrage oder eine Adresse.</p>
            <ul>
                <li>
                    <strong>Suche und Abruf von Seiten:</strong> Exa, Tavily, Firecrawl, Parallel, Valyu, Supadata
                </li>
                <li>
                    <strong>Ausführung von Programmcode und Coding-Agenten in der Cloud:</strong> E2B
                </li>
                <li>
                    <strong>Daten:</strong> GitHub, Google Maps, OpenWeather, Spotify, TMDB, CoinGecko, Amadeus, Wolfram Alpha, Yahoo Finance, ExchangeRate-API,
                    Stack Exchange
                </li>
            </ul>
        </section>
        <section id="weitere">
            <h2>5. Weitere Empfänger, die keine Kundendaten im Auftrag verarbeiten</h2>
            <ul>
                <li>
                    <strong>Creem OÜ</strong> (Estland; bis 18. Dezember 2026: Armitage Labs OÜ): verkauft die bezahlten Tarife und verarbeitet Bestell-,
                    Zahlungs- und Rechnungsdaten in eigener Verantwortung.
                </li>
                <li>
                    <strong>PostHog, Inc.</strong> (USA): Messung der Nutzung nach Ihrer Einwilligung sowie Fehlerberichte des Servers.
                </li>
                <li>
                    <strong>Zustelldienste für Mitteilungen:</strong> Expo, Apple, Google, Mozilla und Microsoft, wenn Sie Mitteilungen auf einem Gerät
                    einschalten.
                </li>
            </ul>
        </section>
        <section id="aenderungen">
            <h2>6. Änderungen</h2>
            <p>
                Über neue oder ersetzte Unterauftragnehmer informieren wir Kunden, mit denen ein{" "}
                <Link to="/auftragsverarbeitung">Vertrag über die Auftragsverarbeitung</Link> besteht, mindestens 30 Tage vorher per E-Mail.
            </p>
        </section>
    </LegalPage>
);

export default UnterauftragnehmerDe;
