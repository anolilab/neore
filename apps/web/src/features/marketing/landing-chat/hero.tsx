import { Trans, useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import type { FC, Ref } from "react";
import { useState } from "react";

import useInviteOnly from "@/features/auth/hooks/use-invite-only";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { markComposerDraft } from "@/features/chat/core/utils/draft-origin";
import Composer from "@/features/chat/thread/composer";

import LandingChatProvider from "../components/landing-chat-provider";
import { BeamAcross, BeamFromComposer } from "./beam";
import { BESIDE_BEAM } from "./column";
import type { When } from "./hero-schedule";
import { ABOVE_DAWN, DAWN_HEIGHT, Sunrise } from "./sunrise";
import useLandingSession from "./use-landing-session";
import useOpenMode from "./use-open-mode";
import WhenControl from "./when-control";

/** As wide as the composer, in the middle, with room on both sides for the beam. */
const MIDDLE = cn(BESIDE_BEAM, "lg:pe-[calc(var(--page-margin)+9.5rem)]");

/**
 * The night above, the morning below, and the composer on the horizon between them: the light falls into it, and leaves it as
 * the beam that runs beside the page. `skyRef` is the night, for the header, which is dark as long as it stands on it.
 */
const Hero: FC<{ skyRef: Ref<HTMLDivElement> }> = ({ skyRef }) => {
    const { t } = useLingui();
    const [when, setWhen] = useState<When>("night");
    const [shown, setShown] = useState(0);
    const mode = useModelStore((state) => state.newThreadMode);
    const { isSignedIn } = useLandingSession();
    const { canSignUp, inviteOnly } = useInviteOnly();
    const isComparing = useModelStore((state) => state.comparisonMode);
    const openText = useOpenMode("text");
    // Only words for one model can be a task: an image, a clip or a comparison is made at once.
    const isTask = when !== "now" && mode === "text" && !isComparing;
    const examples = [
        {
            label: t`Support tickets`,
            request: t`Read the new support tickets and write a summary`,
            result: t`Six people cannot open their invoice, two orders went to the old address, and the return form fails on phones.`,
            title: t`14 tickets, 3 things to fix`,
        },
        {
            label: t`Prices`,
            request: t`Look at the prices of three other bakeries and tell me what changed`,
            result: t`Harbour Bakery now asks $5.20 for a loaf, up from $4.80. The other two did not change.`,
            title: t`One price went up`,
        },
        {
            label: t`News`,
            request: t`Find what was written about our trade since yesterday`,
            result: t`Flour gets cheaper in spring. The other four articles repeat one press release.`,
            title: t`5 articles, 1 worth reading`,
        },
    ];
    const example = examples[shown] ?? examples[0];
    const results: Record<When, string> = { monday: t`On Monday`, night: t`In the morning`, now: t`In a moment`, weekdays: t`Before work` };
    // Requests to copy, not descriptions of the box.
    const hints = {
        audio: t`Good morning, we are open`,
        image: t`A yellow poster for our bakery`,
        text: when === "now" ? t`Plan two days in Lisbon` : (example?.request ?? ""),
        video: t`A loaf coming out of the oven`,
    };
    let next = t`Starts a chat.`;

    if (isTask && isSignedIn) {
        next = t`Opens as a task. You check it before it is saved.`;
    } else if (isTask) {
        next = inviteOnly && !canSignUp ? t`Becomes a task once you sign in.` : t`Becomes a task once you have a free account.`;
    } else if (mode === "text" && !isSignedIn) {
        next = t`Starts a chat. 20 messages a day are free with an account.`;
    }

    return (
        <section className={cn(DAWN_HEIGHT, "relative overflow-clip outline-none")} id="hero" tabIndex={-1}>
            {/* No layer of its own: the light comes up over this ground, and under the words. */}
            <div className={cn(MIDDLE, ABOVE_DAWN, "dark text-foreground relative bg-(--brand-ink) pt-10 md:pt-[clamp(2.5rem,8dvh,6rem)] lg:text-center")}>
                <div className="relative z-10">
                    <h1 className="mx-auto text-[clamp(3.25rem,8.4vw,7.25rem)] leading-[0.94] font-semibold tracking-[-0.06em] text-balance [word-break:auto-phrase] lg:-mx-[9.5rem]">
                        <Trans>Go to bed. It’s done.</Trans>
                    </h1>
                    <p className="mx-auto mt-6 max-w-[46ch] text-lg text-pretty [word-break:auto-phrase] max-lg:ms-0 md:text-xl">
                        {t`Say what should be done, and when. Neore does it with the model you pick, and a second one checks the result.`}
                    </p>
                </div>
            </div>
            <div className="bg-background relative">
                <Sunrise skyRef={skyRef} />
                <BeamFromComposer />
                <div className={cn(MIDDLE, "relative")}>
                    <div className="mx-auto max-w-[46rem]">
                        <LandingChatProvider when={when}>
                            <Composer
                                animateEntrance={false}
                                autoFocus={false}
                                minimal
                                placeholder={hints}
                                textControl={<WhenControl onChange={setWhen} value={when} />}
                            />
                        </LandingChatProvider>
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-8">
                            <ul aria-label={t`Examples`} className="flex flex-wrap gap-x-5">
                                {examples.map(({ label, request }, index) => (
                                    <li key={label}>
                                        <button
                                            className="focus-visible:ring-ring h-11 rounded-md underline underline-offset-4 outline-none focus-visible:ring-2"
                                            onClick={() => {
                                                setShown(index);
                                                setWhen((current) => (current === "now" ? "night" : current));
                                                openText();

                                                const { composerText, setComposerText } = useChatUIStore.getState();

                                                // The visitor's own words stay.
                                                if (composerText.trim() === "" || examples.some((other) => other.request === composerText)) {
                                                    setComposerText(request);
                                                    markComposerDraft("suggestion");
                                                }
                                            }}
                                            type="button"
                                        >
                                            {label}
                                        </button>
                                    </li>
                                ))}
                            </ul>
                            <p className="text-muted-foreground max-md:pb-2" role="status">
                                {next}
                            </p>
                        </div>
                        {isTask && example && (
                            <div className="border-border mt-6 grid gap-x-10 gap-y-3 border-t pt-6 pb-16 md:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)] md:pb-20">
                                <div>
                                    <p className="text-muted-foreground">{results[when]}</p>
                                    <h2 className="mt-1 text-2xl leading-tight font-semibold tracking-[-0.03em] text-balance">{example.title}</h2>
                                </div>
                                <div>
                                    <p className="text-lg text-pretty">{example.result}</p>
                                    <p className="text-muted-foreground mt-2">{t`An example. A second model checks each result.`}</p>
                                </div>
                            </div>
                        )}
                        {!isTask && <div className="h-24 md:h-28" />}
                    </div>
                </div>
                <BeamAcross className="relative md:hidden" />
            </div>
        </section>
    );
};

export default Hero;
