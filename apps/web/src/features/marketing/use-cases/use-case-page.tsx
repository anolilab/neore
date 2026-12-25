import { useLingui } from "@lingui/react/macro";
import { Link } from "@tanstack/react-router";

import { LinkButton } from "@/components/link-button";

import PublicPage, { HEADING, SECTION, TEXT_LINK } from "../components/public-page";
import type { UseCase } from "./use-case-data";
import { USE_CASE_VISUALS } from "./use-case-visuals";
import { VisualPlayback } from "./visuals/visual-playback";

/** One use-case page: what the job is, the steps the agent takes, the controls, and one animated visual. */
export const UseCasePage = ({ useCase }: { useCase: UseCase }) => {
    const { i18n, t } = useLingui();
    const Visual = USE_CASE_VISUALS[useCase.slug];

    return (
        <PublicPage
            action={
                <LinkButton size="xl" to="/chat">
                    {t`Try it free`}
                </LinkButton>
            }
            ground="useCases"
            lead={<p>{i18n._(useCase.summary)}</p>}
            parent={
                <Link className={TEXT_LINK} to="/use-cases">
                    {t`All use cases`}
                </Link>
            }
            title={i18n._(useCase.title)}
            titleSize="long"
        >
            <section aria-labelledby="steps-heading" className={SECTION}>
                <h2 className={HEADING} id="steps-heading">
                    {t`How it works`}
                </h2>
                <div className="mt-9 grid gap-x-16 gap-y-10 lg:grid-cols-[7fr_5fr] lg:items-start">
                    <ol className="border-border border-t max-lg:order-1">
                        {useCase.steps.map((step, index) => (
                            <li className="border-border grid grid-cols-[2.5rem_minmax(0,1fr)] border-b py-5 text-lg" key={step.id}>
                                <span aria-hidden="true" className="text-muted-foreground font-mono text-base leading-7">
                                    {index + 1}
                                </span>
                                <p className="max-w-[60ch] text-pretty">{i18n._(step)}</p>
                            </li>
                        ))}
                    </ol>
                    {/* The drawings are made for ink, in both themes. */}
                    <div className="dark bg-background text-foreground rounded-xl lg:sticky lg:top-24">
                        <VisualPlayback>
                            <Visual />
                        </VisualPlayback>
                    </div>
                </div>
            </section>
            <section aria-labelledby="controls-heading" className={SECTION}>
                <h2 className={HEADING} id="controls-heading">
                    {t`Where you stay in control`}
                </h2>
                <ul className="border-border mt-9 grid gap-x-16 border-t md:grid-cols-2">
                    {useCase.controls.map((control) => (
                        <li className="border-border max-w-none border-b py-6 text-lg text-pretty" key={control.id}>
                            {i18n._(control)}
                        </li>
                    ))}
                </ul>
            </section>
        </PublicPage>
    );
};
