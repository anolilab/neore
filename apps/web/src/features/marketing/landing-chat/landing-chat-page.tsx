"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { Link, useLocation } from "@tanstack/react-router";
import type { FC } from "react";
import { useEffect, useState } from "react";

import Composer from "@/features/chat/thread/composer";

import LandingChatProvider from "../components/landing-chat-provider";
import LandingFooter from "../components/landing-footer";
import { Topic } from "./answer";
import ApprovalAnswer from "./approval-answer";
import { BeamAcross, BeamEnd, BeamStart } from "./beam";
import { BESIDE_BEAM, COLUMN, PAGE_MARGIN } from "./column";
import type { Kind } from "./make-bands";
import MakeBands, { isKind } from "./make-bands";
import MemoryAnswer from "./memory-answer";
import ModelsAnswer from "./models-answer";
import MoreAnswer from "./more-answer";
import PlacesAnswer from "./places-answer";
import PricingAnswer from "./pricing-answer";
import ScheduleAnswer from "./schedule-answer";
import SiteHeader from "./site-header";
import { focusSection } from "./use-jump";

const HEADLINE = "[word-break:auto-phrase] text-[clamp(2.75rem,9vw,7.25rem)] leading-[0.95] font-semibold tracking-[-0.06em]";

/**
 * The main page is itself a chat: the visitor asks, and each answer is a working part of the app.
 * One beam of light runs beside it. At every topic one colour leaves the beam and becomes the line above it.
 */
const LandingChatPage: FC = () => {
    const { t } = useLingui();
    // Requests to copy, not descriptions of the box.
    const hints = {
        audio: t`Good morning, we are open`,
        image: t`A yellow poster for our bakery`,
        text: t`Plan two days in Lisbon`,
        video: t`A loaf coming out of the oven`,
    };
    const [kind, setKind] = useState<Kind>("images");
    const hash = useLocation({ select: (location) => location.hash });

    // An address such as /#video opens that band. After hydration, as the server never sees the hash.
    useEffect(() => {
        if (isKind(hash)) {
            setKind(hash);
        }
    }, [hash]);

    const show = (picked: Kind) => {
        setKind(picked);
        focusSection(picked);
    };

    return (
        <LandingChatProvider>
            <div className={cn(PAGE_MARGIN, "bg-background text-foreground h-dvh overflow-x-clip overflow-y-auto scroll-pt-16 text-base")}>
                <SiteHeader />
                <main>
                    <section className="relative overflow-clip outline-none" id="hero" tabIndex={-1}>
                        <BeamStart />
                        <BeamAcross className="md:hidden" />
                        <div className={cn(BESIDE_BEAM, "pt-8 pb-20 md:pt-48 md:pb-28")}>
                            <h1 className={HEADLINE}>
                                <Trans>
                                    Many models.
                                    <br />
                                    One chat.
                                </Trans>
                            </h1>
                            <div className="mt-10 max-w-3xl">
                                <p className="[&_a]:focus-visible:ring-ring mb-5 max-w-[42ch] text-lg text-pretty [&_a]:rounded-xs [&_a]:underline [&_a]:underline-offset-4 [&_a]:outline-none [&_a]:focus-visible:ring-2">
                                    <Trans>
                                        Ask a question,{" "}
                                        <Link hash="images" onClick={() => show("images")} to="/">
                                            make images
                                        </Link>{" "}
                                        and{" "}
                                        <Link hash="video" onClick={() => show("video")} to="/">
                                            video
                                        </Link>
                                        , or{" "}
                                        <Link hash="code" onClick={() => show("code")} to="/">
                                            change code
                                        </Link>
                                        . You pick who does it.
                                    </Trans>
                                </p>
                                <Composer animateEntrance={false} autoFocus={false} minimal placeholder={hints} />
                                <p className="text-muted-foreground mt-4">{t`Free to start, with 20 messages a day. No credit card.`}</p>
                            </div>
                        </div>
                    </section>
                    <Topic colour={6}>
                        <ModelsAnswer />
                    </Topic>
                    <Topic colour={5} id="features">
                        <MakeBands onOpen={setKind} open={kind} />
                    </Topic>
                    <Topic colour={4}>
                        <ApprovalAnswer />
                    </Topic>
                    <Topic colour={3}>
                        <ScheduleAnswer />
                        <MemoryAnswer />
                    </Topic>
                    <Topic colour={2}>
                        <PlacesAnswer />
                    </Topic>
                    <Topic colour={1}>
                        <PricingAnswer />
                    </Topic>
                    <Topic colour={0}>
                        <MoreAnswer />
                    </Topic>
                    <section aria-labelledby="landing-your-turn" className="relative overflow-clip">
                        <BeamEnd />
                        <BeamAcross className="xl:hidden" closing />
                        <div className={cn(COLUMN, "pt-12 pb-28 xl:pt-48 xl:pb-48")}>
                            <h2 className={HEADLINE} id="landing-your-turn">
                                {t`Your turn`}
                            </h2>
                            <div className="mt-10 max-w-3xl">
                                <Composer animateEntrance={false} autoFocus={false} minimal placeholder={hints} />
                            </div>
                        </div>
                    </section>
                </main>
                <LandingFooter slogan={false} />
            </div>
        </LandingChatProvider>
    );
};

export default LandingChatPage;
