import { useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";

import { LinkButton } from "@/components/link-button";

import PublicPage, { HEADING } from "../components/public-page";
import { COLUMN } from "../landing-chat/column";
import { USE_CASES } from "./use-case-data";

export const UseCasesIndexPage = () => {
    const { i18n, t } = useLingui();

    return (
        <PublicPage
            action={
                <LinkButton size="xl" to="/chat">
                    {t`Try it free`}
                </LinkButton>
            }
            ground="useCases"
            lead={<p>{t`Five jobs to hand over, how each one works, and where you stay in control.`}</p>}
            title={t`Hand it over`}
        >
            <ul>
                {USE_CASES.map(({ slug, summary, title }) => (
                    <li className={`${COLUMN} border-border hover:bg-muted relative border-b`} key={slug}>
                        <div className="grid gap-x-16 gap-y-4 py-10 md:py-14 lg:grid-cols-[7fr_5fr] lg:items-end">
                            <h2 className={HEADING}>
                                {/* The whole row is the link, and its name is only the title. */}
                                <Link
                                    className="focus-visible:after:ring-ring outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset"
                                    params={{ useCaseSlug: slug }}
                                    to="/use-cases/$useCaseSlug"
                                >
                                    {i18n._(title)}
                                </Link>
                            </h2>
                            <p className="text-muted-foreground max-w-[52ch] text-lg text-pretty">{i18n._(summary)}</p>
                        </div>
                    </li>
                ))}
            </ul>
        </PublicPage>
    );
};
