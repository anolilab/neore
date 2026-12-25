import { useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import Answer from "./answer";

const PlacesAnswer: FC = () => {
    const { t } = useLingui();
    const places = [
        { detail: t`Nothing to install`, doc: "chat", name: t`In the browser` },
        { detail: t`macOS, Windows and Linux. It can use the folders you share`, doc: "devices", name: t`On your desktop` },
        { detail: t`iOS and Android, still early`, name: t`On your phone` },
        { detail: t`An extension for Chrome and Firefox`, name: t`Beside any page` },
        { detail: t`Telegram, WhatsApp, Slack or Discord`, doc: "messenger", name: t`In your messenger` },
        { detail: t`Through the public API`, doc: "api", name: t`In your own code` },
    ];

    return (
        <Answer id="places" question={t`Where can I use it?`} reply={<p>{t`Start in the browser. It is in these places too.`}</p>} split>
            <ul className="divide-border border-border divide-y border-y">
                {places.map(({ detail, doc, name }) => (
                    <li className="grid gap-x-6 py-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:items-baseline" key={name}>
                        <span className="text-xl font-semibold tracking-[-0.02em]">
                            {doc ? (
                                <Link className="text-primary-text" params={{ _splat: doc }} to="/docs/$">
                                    {name}
                                </Link>
                            ) : (
                                name
                            )}
                        </span>
                        <span className="text-muted-foreground">{detail}</span>
                    </li>
                ))}
            </ul>
        </Answer>
    );
};

export default PlacesAnswer;
