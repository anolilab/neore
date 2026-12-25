import { Trans, useLingui } from "@lingui/react/macro";
import type { ModelCatalogEntry } from "@neore/ai/models";
import { IMAGE_CATALOG, VIDEO_CATALOG } from "@neore/ai/models";
import { Button } from "@neore/ui/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { ToggleGroup, ToggleGroupItem } from "@neore/ui/components/toggle-group";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import type { FC, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

import Answer from "./answer";
import { BESIDE_BEAM } from "./column";
import { BakeryPoster, CheckoutChange, CheckoutClip, HoursChange, LoafClip, ReleasePicture } from "./examples";
import { hasResult, Result } from "./results";
import useMakeInChat from "./use-make-in-chat";

export type Kind = "code" | "images" | "video";

export const isKind = (value: string): value is Kind => ["code", "images", "video"].includes(value);

type Who = "bakery" | "team";

interface Band {
    example: Record<Who, { ask: string; details: string; picture: ReactNode }>;
    ground: string;
    kind: Kind;
    name: string;
    needs: ReactNode;
    onAsk: (text: string) => void;
    /** What each model is good at, after its own description in the catalogue. For code: what an agent runs on in each place. */
    picks: { model: ReactNode; need: string }[];
    pictureSize: string;
}

const BAND_LINK = "rounded-xs underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-current";

const ModelLink: FC<{ catalog: ModelCatalogEntry[]; slug: string }> = ({ catalog, slug }) => (
    <Link className={BAND_LINK} params={{ modelSlug: slug }} to="/models/$modelSlug" translate="no">
        {catalog.find((model) => model.slug === slug)?.name ?? slug}
    </Link>
);

interface MakeBandsProps {
    onOpen: (kind: Kind) => void;
    open: Kind;
}

/** Three bands of light over the whole width. The chosen one opens, the others stay strips. */
const MakeBands: FC<MakeBandsProps> = ({ onOpen, open }) => {
    const { t } = useLingui();
    const makeImage = useMakeInChat("image");
    const makeVideo = useMakeInChat("video");
    const askForCode = useMakeInChat("text");
    const [who, setWho] = useState<Who>("bakery");
    const shown = useRef(open);

    // In a narrow window the band above closes as this one opens, which can leave its name above the window.
    useEffect(() => {
        const band = document.querySelector(`#${open}`);

        if (shown.current !== open && band && band.getBoundingClientRect().top < 0) {
            band.scrollIntoView();
        }

        shown.current = open;
    }, [open]);

    const imageDetails = t`Write what you want to see. Or add up to four pictures of your own and say what to change: cut something out, make it larger, give it another style.`;
    const videoDetails = t`Start from a sentence, or from one photo that begins to move. The clip renders while you go on working in the chat.`;

    const bands: Band[] = [
        {
            example: {
                bakery: {
                    ask: t`Make a poster for our second bakery. It opens on 1 March. Yellow and black.`,
                    details: imageDetails,
                    picture: <BakeryPoster />,
                },
                team: { ask: t`Make a picture for our 2.0 release: one big number on green.`, details: imageDetails, picture: <ReleasePicture /> },
            },
            ground: "bg-(--spectrum-blue) text-white",
            kind: "images",
            name: t`Images`,
            needs: t`Several image models are in the free plan, with a small daily limit. The others need Pro.`,
            onAsk: makeImage,
            picks: [
                { model: <ModelLink catalog={IMAGE_CATALOG} slug="flux-1-1-pro-ultra" />, need: t`Photos that look real` },
                { model: <ModelLink catalog={IMAGE_CATALOG} slug="recraft-v3" />, need: t`Pictures with words in them` },
                { model: <ModelLink catalog={IMAGE_CATALOG} slug="nano-banana-2" />, need: t`Editing your own picture` },
                { model: <ModelLink catalog={IMAGE_CATALOG} slug="nano-banana-2-lite" />, need: t`Many quick tries` },
            ],
            pictureSize: "w-52 xl:w-80",
        },
        {
            example: {
                bakery: { ask: t`Film a loaf coming out of the oven, five seconds.`, details: videoDetails, picture: <LoafClip /> },
                team: { ask: t`Film a phone where one tap turns into a green tick, five seconds.`, details: videoDetails, picture: <CheckoutClip /> },
            },
            ground: "bg-(--spectrum-yellow) text-(--brand-ink)",
            kind: "video",
            name: t`Video`,
            needs: t`Most video models need Pro. The free plan has fast ones, with a small daily limit.`,
            onAsk: makeVideo,
            picks: [
                { model: <ModelLink catalog={VIDEO_CATALOG} slug="veo-3-1" />, need: t`Clips with their own sound` },
                { model: <ModelLink catalog={VIDEO_CATALOG} slug="kling-2-5-turbo" />, need: t`Smooth movement` },
                { model: <ModelLink catalog={VIDEO_CATALOG} slug="seedance-2-0-fast" />, need: t`Many quick tries` },
            ],
            pictureSize: "w-52 xl:w-80",
        },
        {
            example: {
                bakery: {
                    ask: t`Put the opening hours of the new bakery on our website.`,
                    details: t`Claude Code or OpenAI Codex changes the code behind your website. You see every change before anything goes live.`,
                    picture: <HoursChange />,
                },
                team: {
                    ask: t`Our checkout test has failed since yesterday. Find out why and fix it.`,
                    details: t`Claude Code or OpenAI Codex works in a folder on your computer, or in a cloud sandbox. On your computer, other agents that speak ACP work too. You read every changed line, and can open a pull request from it.`,
                    picture: <CheckoutChange />,
                },
            },
            ground: "bg-(--spectrum-red) text-(--brand-ink)",
            kind: "code",
            name: t`Code`,
            needs: (
                <Trans>
                    On your computer (macOS or Linux), you sign in to the agent itself. Neore never sees that login. In the cloud, each run is billed to your
                    key.{" "}
                    <Link className={BAND_LINK} hash="sign-in-with-your-claude-or-chatgpt-plan" params={{ _splat: "devices" }} to="/docs/$">
                        How it works
                    </Link>
                </Trans>
            ),
            onAsk: askForCode,
            picks: [
                { model: t`Your Claude or ChatGPT plan`, need: t`On your computer` },
                { model: t`Your Anthropic or OpenAI key`, need: t`In the cloud` },
            ],
            pictureSize: "w-full max-w-96 xl:w-88 2xl:w-112 2xl:max-w-none",
        },
    ];

    return (
        <>
            <Answer
                id="make"
                question={t`What can it make?`}
                reply={<p>{t`Images, video and code, in the same chat as your questions. Here is each one, for a bakery or for a software team.`}</p>}
            >
                <ToggleGroup
                    aria-label={t`Examples for`}
                    className="-ms-4"
                    onValueChange={(values) => {
                        const next = values?.[0];

                        if (next === "bakery" || next === "team") {
                            setWho(next);
                        }
                    }}
                    spacing={1}
                    value={[who]}
                >
                    <ToggleGroupItem className="h-11 px-4 text-base aria-pressed:font-semibold" value="bakery">
                        {t`A bakery`}
                    </ToggleGroupItem>
                    <ToggleGroupItem className="h-11 px-4 text-base aria-pressed:font-semibold" value="team">
                        {t`A software team`}
                    </ToggleGroupItem>
                </ToggleGroup>
            </Answer>
            <div className="relative -mt-10 flex flex-col md:mt-0 xl:min-h-[48rem] xl:flex-row">
                {bands.map(({ example, ground, kind, name, needs, onAsk, picks, pictureSize }) => {
                    const isOpen = kind === open;
                    const { ask, details, picture } = example[who];

                    return (
                        <Collapsible
                            className={cn(
                                "relative flex min-w-0 flex-col overflow-clip outline-none transition-[flex-grow] duration-[420ms] ease-[cubic-bezier(0.77,0,0.175,1)] motion-reduce:transition-none xl:basis-0",
                                ground,
                                isOpen ? "xl:grow-[8]" : "xl:grow",
                            )}
                            id={kind}
                            key={kind}
                            onOpenChange={() => onOpen(kind)}
                            open={isOpen}
                            tabIndex={-1}
                        >
                            {/* An upright name would ask for the height of the window, so a closed band's name takes no part in the height. */}
                            <h3 className={cn("shrink-0", !isOpen && "xl:absolute xl:inset-0")}>
                                <CollapsibleTrigger
                                    className={cn(
                                        "flex w-full px-5 py-5 text-start leading-[0.85] font-semibold tracking-[-0.06em] outline-none focus-visible:ring-4 focus-visible:ring-current focus-visible:ring-inset xl:px-10 xl:py-9",
                                        isOpen
                                            ? "text-[clamp(4rem,11vw,10.5rem)] whitespace-nowrap"
                                            : "text-[2rem] xl:h-full xl:items-center xl:rtl:justify-end xl:px-9 xl:py-0 xl:text-[clamp(2.75rem,4.5vw,4rem)] xl:[writing-mode:vertical-rl]",
                                    )}
                                >
                                    {name}
                                </CollapsibleTrigger>
                            </h3>
                            <CollapsibleContent className={cn("flex-1 overflow-visible!", !isOpen && "max-xl:hidden")}>
                                {/* As wide as the open band from the start, so nothing in it wraps anew while it opens. */}
                                <div className="flex h-full flex-col gap-10 px-5 pb-10 xl:w-[80vw] xl:flex-row xl:items-end xl:justify-between xl:gap-12 xl:px-10">
                                    <div className="grid flex-1 gap-10 md:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] xl:items-end xl:gap-12">
                                        <div className="max-w-[36ch] text-lg leading-snug">
                                            <p className="text-pretty">{details}</p>
                                            <p className="mt-6 mb-4 font-semibold text-pretty">“{ask}”</p>
                                            <Button
                                                className="border-current! bg-transparent! text-current! hover:underline focus-visible:ring-2! focus-visible:ring-current!"
                                                onClick={() => onAsk(ask)}
                                                size="xl"
                                                variant="outline"
                                            >
                                                {t`Ask this in the chat`}
                                            </Button>
                                        </div>
                                        <div className="max-w-[36ch] leading-snug">
                                            <h4 className="mb-2 text-lg font-semibold">{kind === "code" ? t`What it runs on` : t`Which model for what`}</h4>
                                            <dl className="divide-y divide-current/30 border-y border-current/30">
                                                {picks.map(({ model, need }) => (
                                                    <div
                                                        className={cn("flex justify-between gap-x-6 py-2.5", kind === "code" ? "flex-col" : "flex-wrap")}
                                                        key={need}
                                                    >
                                                        <dt>{need}</dt>
                                                        <dd className="font-semibold">{model}</dd>
                                                    </div>
                                                ))}
                                            </dl>
                                            <p className="mt-3">{needs}</p>
                                        </div>
                                    </div>
                                    <div className={cn("shrink-0", kind !== "code" && "xl:-mt-40", pictureSize)}>
                                        {hasResult(`${who}-${kind}`) ? <Result name={`${who}-${kind}`} request={ask} /> : picture}
                                    </div>
                                </div>
                            </CollapsibleContent>
                        </Collapsible>
                    );
                })}
            </div>
            <p className={cn(BESIDE_BEAM, "max-w-none pt-6 pb-20 text-pretty md:pb-14")}>
                {hasResult(`${who}-${open}`) ? t`Neore made this from the request beside it.` : t`The picture is a drawn example.`}{" "}
                <Trans>
                    Neore also writes documents and makes slides, tables and music.{" "}
                    <Link className="text-primary-text" params={{ _splat: "tools" }} to="/docs/$">
                        See every tool
                    </Link>
                </Trans>
            </p>
        </>
    );
};

export default MakeBands;
