"use client";

import { useLingui } from "@lingui/react/macro";
import type { IconType } from "@lobehub/icons";
import AlibabaText from "@lobehub/icons/es/Alibaba/components/Text";
import AnthropicText from "@lobehub/icons/es/Anthropic/components/Text";
import ArceeText from "@lobehub/icons/es/Arcee/components/Text";
import BflText from "@lobehub/icons/es/Bfl/components/Text";
import ByteDanceText from "@lobehub/icons/es/ByteDance/components/Text";
import CohereText from "@lobehub/icons/es/Cohere/components/Text";
import DeepSeekText from "@lobehub/icons/es/DeepSeek/components/Text";
import GoogleText from "@lobehub/icons/es/Google/components/BrandMono";
import HailuoText from "@lobehub/icons/es/Hailuo/components/Text";
import IBMText from "@lobehub/icons/es/IBM/components/Text";
import IdeogramText from "@lobehub/icons/es/Ideogram/components/Text";
import InceptionText from "@lobehub/icons/es/Inception/components/Text";
import KimiText from "@lobehub/icons/es/Kimi/components/Text";
import KlingText from "@lobehub/icons/es/Kling/components/Text";
import KreaText from "@lobehub/icons/es/Krea/components/Text";
import KwaipilotText from "@lobehub/icons/es/Kwaipilot/components/Text";
import LightricksText from "@lobehub/icons/es/Lightricks/components/Text";
import LumaText from "@lobehub/icons/es/Luma/components/Text";
import MetaAIText from "@lobehub/icons/es/MetaAI/components/Text";
import MinimaxText from "@lobehub/icons/es/Minimax/components/Text";
import MistralText from "@lobehub/icons/es/Mistral/components/Text";
import NovaText from "@lobehub/icons/es/Nova/components/Text";
import OpenAIText from "@lobehub/icons/es/OpenAI/components/Text";
import PikaText from "@lobehub/icons/es/Pika/components/Text";
import QwenText from "@lobehub/icons/es/Qwen/components/Text";
import RecraftText from "@lobehub/icons/es/Recraft/components/Text";
import RunwayText from "@lobehub/icons/es/Runway/components/Text";
import StepfunText from "@lobehub/icons/es/Stepfun/components/Text";
import TencentText from "@lobehub/icons/es/Tencent/components/Text";
import VercelText from "@lobehub/icons/es/Vercel/components/Text";
import ViduText from "@lobehub/icons/es/Vidu/components/Text";
import XAIText from "@lobehub/icons/es/XAI/components/Text";
import XiaomiMiMoText from "@lobehub/icons/es/XiaomiMiMo/components/Text";
import ZAIText from "@lobehub/icons/es/ZAI/components/Text";
import { IMAGE_CATALOG, TEXT_CATALOG, VIDEO_CATALOG } from "@neore/ai/models";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@neore/ui/components/accordion";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { CaretDownIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { FC, ReactNode } from "react";
import { useId, useState } from "react";

import type { Maker } from "../data/makers";
import { groupByMaker } from "../data/makers";
import { BeamLeave } from "../landing-chat/beam";
import { COLUMN, PAGE_MARGIN } from "../landing-chat/column";
import focusSection from "../landing-chat/focus-section";
import { HomeLink } from "../landing-chat/header-parts";
import MadeBy, { REPOSITORY_URL } from "../landing-chat/made-by";
import { USE_CASES } from "../use-cases/use-case-data";

const PROVIDER_ICONS: Record<string, IconType> = {
    "01.AI": LightricksText,
    Alibaba: AlibabaText,
    Amazon: NovaText,
    Anthropic: AnthropicText,
    Arcee: ArceeText,
    "Black Forest Labs": BflText,
    ByteDance: ByteDanceText,
    Cohere: CohereText,
    DeepSeek: DeepSeekText,
    Google: GoogleText,
    Hailuo: HailuoText,
    IBM: IBMText,
    Ideogram: IdeogramText,
    Inception: InceptionText,
    Kimi: KimiText,
    Kling: KlingText,
    Krea: KreaText,
    Kwaipilot: KwaipilotText,
    Lightricks: LightricksText,
    Luma: LumaText,
    Meta: MetaAIText,
    MiniMax: MinimaxText,
    Mistral: MistralText,
    OpenAI: OpenAIText,
    Pika: PikaText,
    Qwen: QwenText,
    Recraft: RecraftText,
    Runway: RunwayText,
    StepFun: StepfunText,
    Tencent: TencentText,
    Vercel: VercelText,
    Vidu: ViduText,
    Wan: AlibabaText,
    xAI: XAIText,
    Xiaomi: XiaomiMiMoText,
    "Z.AI": ZAIText,
};

/** Every model maker by name, in four columns that read downwards. */
const MAKER_COLUMNS: Maker[][] = (() => {
    const sorted = groupByMaker([...TEXT_CATALOG, ...IMAGE_CATALOG, ...VIDEO_CATALOG]).toSorted((a, b) => a.name.localeCompare(b.name, "en"));
    const height = Math.ceil(sorted.length / 4);

    return [0, 1, 2, 3].map((column) => sorted.slice(column * height, (column + 1) * height));
})();

const LINK =
    "focus-visible:ring-ring inline-block rounded-md py-2 decoration-[max(1px,0.08em)] underline-offset-[0.2em] outline-none hover:underline focus-visible:ring-2";

const Group: FC<{ children: ReactNode; title: string }> = ({ children, title }) => {
    const titleId = useId();

    return (
        <div>
            <h3 className="mb-2 font-semibold" id={titleId}>
                {title}
            </h3>
            <ul aria-labelledby={titleId}>{children}</ul>
        </div>
    );
};

const Models: FC = () => {
    const { t } = useLingui();
    const listId = useId();
    const [open, setOpen] = useState(false);

    return (
        <section aria-labelledby="footer-models" className="border-border py-12 not-first:border-t md:py-16">
            <div className="flex flex-wrap items-baseline justify-between gap-x-8 md:mb-8">
                <h2 className="text-xl font-semibold tracking-[-0.02em]" id="footer-models">
                    {t`Models by maker`}
                </h2>
                <Link className={cn(LINK, "underline")} to="/models">
                    {t`See every model`}
                </Link>
            </div>
            {/* On a phone the makers alone would be a window high. */}
            <Button
                aria-controls={listId}
                aria-expanded={open}
                className="mt-5 w-full justify-between md:hidden"
                onClick={() => setOpen(!open)}
                size="xl"
                variant="outline"
            >
                {t`Show every maker`}
                <CaretDownIcon aria-hidden="true" className={cn("transition-transform duration-[120ms] motion-reduce:transition-none", open && "rotate-180")} />
            </Button>
            <div className={cn("grid grid-cols-2 items-start gap-x-5 max-md:mt-6 md:gap-x-8 lg:grid-cols-4", !open && "max-md:hidden")} id={listId}>
                {MAKER_COLUMNS.map((makers) => (
                    // `hiddenUntilFound` keeps the links in the page while closed, for search engines and the browser's own search (on a phone, once the list is open).
                    <Accordion className="border-0" hiddenUntilFound key={makers[0]?.name} multiple>
                        {makers.map(({ models, name }) => {
                            const Logo = PROVIDER_ICONS[name];

                            return (
                                <AccordionItem className="border-border border-t not-last:border-b-0" key={name} value={name}>
                                    <AccordionTrigger className="focus-visible:ring-ring min-h-12 items-center gap-2 px-0 text-base focus-visible:ring-2 focus-visible:ring-inset rtl:**:data-[slot=accordion-trigger-icon]:mr-auto rtl:**:data-[slot=accordion-trigger-icon]:ml-0">
                                        {Logo ? (
                                            <>
                                                <Logo aria-hidden="true" className="max-w-[calc(100%-1.5rem)]!" size={18} />
                                                <span className="sr-only">{name}</span>
                                            </>
                                        ) : (
                                            <span translate="no">{name}</span>
                                        )}
                                    </AccordionTrigger>
                                    <AccordionContent className="pb-4">
                                        {/* Seven and a half rows: the cut one says that the list goes on. */}
                                        <ul className="-mx-2 max-h-[16.9rem] overflow-y-auto">
                                            {models.map((model) => (
                                                <li key={model.slug}>
                                                    <Link
                                                        className={cn(LINK, "text-muted-foreground py-1.5 text-base no-underline! hover:underline!")}
                                                        params={{ modelSlug: model.slug }}
                                                        to="/models/$modelSlug"
                                                        translate="no"
                                                    >
                                                        {model.name}
                                                    </Link>
                                                </li>
                                            ))}
                                        </ul>
                                    </AccordionContent>
                                </AccordionItem>
                            );
                        })}
                    </Accordion>
                ))}
            </div>
        </section>
    );
};

/** The end of every public page, on ink (a step lighter when the page is ink itself): what Neore is, every model maker, every page, and the beam on its way out. `slogan={false}` after a page that ends with a call of its own. */
const LandingFooter: FC<{ slogan?: boolean }> = ({ slogan = true }) => {
    const { i18n, t } = useLingui();

    return (
        <footer className={cn(PAGE_MARGIN, "dark bg-background dark:bg-card text-foreground overflow-clip font-sans text-base")}>
            <div className={COLUMN}>
                {slogan && (
                    <div className="grid gap-x-16 gap-y-6 py-16 md:py-24 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] lg:items-end">
                        <p className="text-[clamp(2.5rem,6vw,4.75rem)] leading-[0.98] font-semibold tracking-[-0.05em] text-balance [word-break:auto-phrase]">
                            {t`Artificial intelligence + human creativity`}
                        </p>
                        <p className="text-muted-foreground text-lg text-pretty">
                            {t`Chat, images, video, documents and code. One workspace, one subscription, and free to start.`}
                        </p>
                    </div>
                )}
                <Models />
                <div className="border-border grid gap-x-8 gap-y-12 border-t pt-12 pb-16 md:pt-16 lg:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]">
                    <div>
                        <HomeLink className="-mt-2.5" />
                        <p className="text-muted-foreground mt-3 max-w-[34ch] text-pretty">
                            <MadeBy />
                        </p>
                    </div>
                    <nav aria-label={t`Footer`} className="grid grid-cols-2 gap-x-5 gap-y-12 md:grid-cols-4 md:gap-x-8">
                        <Group title={t`Product`}>
                            <li>
                                <Link className={LINK} hash="features" onClick={() => focusSection("make")} to="/">
                                    {t`Features`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/coding-agents">
                                    {t`Coding agents`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/compare">
                                    {t`Compare models`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/chatgpt-alternative">
                                    {t`Switch from ChatGPT`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/pricing">
                                    {t`Pricing`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/download">
                                    {t`Download`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/chat">
                                    {t`Open the chat`}
                                </Link>
                            </li>
                        </Group>
                        <Group title={t`Use cases`}>
                            {USE_CASES.map(({ eyebrow, slug }) => (
                                <li key={slug}>
                                    <Link className={LINK} params={{ useCaseSlug: slug }} to="/use-cases/$useCaseSlug">
                                        {i18n._(eyebrow)}
                                    </Link>
                                </li>
                            ))}
                            <li>
                                <Link className={LINK} to="/use-cases">
                                    {t`All use cases`}
                                </Link>
                            </li>
                        </Group>
                        <Group title={t`Resources`}>
                            <li>
                                <Link className={LINK} to="/docs">
                                    {t`Documentation`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} params={{ _splat: "api" }} to="/docs/$">
                                    {t`API`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/developers">
                                    {t`Developers`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} hash="faq" onClick={() => focusSection("faq")} to="/">
                                    {t`Questions`}
                                </Link>
                            </li>
                            <li>
                                <a className={LINK} href={REPOSITORY_URL} translate="no">
                                    GitHub
                                </a>
                            </li>
                        </Group>
                        <Group title={t`Legal`}>
                            <li>
                                <Link className={LINK} to="/agb">
                                    {t`Terms`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/nutzungsrichtlinien">
                                    {t`Acceptable use`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/datenschutz">
                                    {t`Privacy`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/impressum">
                                    {t`Imprint`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/auftragsverarbeitung">
                                    {t`Data processing`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/unterauftragnehmer">
                                    {t`Sub-processors`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/widerruf">
                                    {t`Right of withdrawal`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/kuendigen">
                                    {t`Cancel contracts here`}
                                </Link>
                            </li>
                            <li>
                                <Link className={LINK} to="/widerrufen">
                                    {t`Withdraw from a contract`}
                                </Link>
                            </li>
                        </Group>
                    </nav>
                </div>
                <div className="border-border text-muted-foreground grid gap-x-8 gap-y-4 border-t py-8 text-sm lg:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]">
                    <p>
                        © <span suppressHydrationWarning>{new Date().getFullYear()}</span> Neore. {t`All rights reserved.`}
                    </p>
                    <p className="max-w-[75ch] text-pretty">
                        {t`This platform is an independent product and is not affiliated with, endorsed by, or officially connected to any AI model provider. All model names, trademarks, and brand identities are the property of their respective owners.`}
                    </p>
                </div>
            </div>
            <div className="border-border border-t">
                <BeamLeave />
            </div>
        </footer>
    );
};

export default LandingFooter;
