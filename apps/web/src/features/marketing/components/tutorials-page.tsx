import { useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import { LinkButton } from "@/components/link-button";

import { TUTORIAL_GROUPS } from "../data/tutorials";
import PublicPage, { HEADING, SECTION, SMALL_HEADING } from "./public-page";

const TutorialsPage: FC = () => {
    const { i18n, t } = useLingui();

    return (
        <PublicPage
            action={
                <LinkButton size="xl" to="/docs">
                    {t`Read the documentation`}
                </LinkButton>
            }
            ground="tutorials"
            lead={<p>{t`From your first chat to work that runs by itself. Each one opens the page that shows you how.`}</p>}
            title={t`Tutorials`}
        >
            {TUTORIAL_GROUPS.map(({ id, name, tutorials }) => (
                <section aria-labelledby={id} className={SECTION} key={id}>
                    <h2 className={HEADING} id={id}>
                        {i18n._(name)}
                    </h2>
                    <ul className="border-border mt-7 border-t">
                        {tutorials.map(({ description, doc, hash, title }) => (
                            <li
                                className="border-border hover:bg-muted relative grid gap-x-16 gap-y-1 border-b py-6 lg:grid-cols-[5fr_7fr] lg:items-baseline"
                                key={title.id}
                            >
                                <h3 className={SMALL_HEADING}>
                                    <Link
                                        className="focus-visible:after:ring-ring outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset"
                                        hash={hash}
                                        params={{ _splat: doc }}
                                        to="/docs/$"
                                    >
                                        {i18n._(title)}
                                    </Link>
                                </h3>
                                <p className="text-muted-foreground max-w-[64ch] text-pretty">{i18n._(description)}</p>
                            </li>
                        ))}
                    </ul>
                </section>
            ))}
        </PublicPage>
    );
};

export default TutorialsPage;
