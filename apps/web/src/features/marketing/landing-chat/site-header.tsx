import { useLingui } from "@lingui/react/macro";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@neore/ui/components/accordion";
import { Button } from "@neore/ui/components/button";
import {
    NavigationMenu,
    NavigationMenuContent,
    NavigationMenuItem,
    NavigationMenuLink,
    NavigationMenuList,
    NavigationMenuTrigger,
} from "@neore/ui/components/navigation-menu";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@neore/ui/components/sheet";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { useState } from "react";

import { usePublicClicks } from "../lib/public-clicks";
import { USE_CASES } from "../use-cases/use-case-data";
import { COLUMN, PAGE_MARGIN } from "./column";
import { HomeLink, LoginButton, NAV_LINK, StartButton } from "./header-parts";
import { APPS, MODEL_KINDS } from "./site-links";
import useJump, { focusSection } from "./use-jump";
import useLandingSession from "./use-landing-session";

const TRIGGER = "h-11 px-3 text-base font-normal [&_svg]:size-4";
const PANEL_LINK = "px-3 py-2.5 text-base leading-normal focus-visible:ring-2! focus-visible:ring-ring! focus-visible:ring-inset";
const PANEL_ROW = cn(PANEL_LINK, "flex-col items-start gap-0");

const appLink = (app: (typeof APPS)[number]) => ("to" in app ? <Link to={app.to} /> : <Link params={{ _splat: app.doc }} to="/docs/$" />);

const WideMenu: FC = () => {
    const { i18n, t } = useLingui();

    return (
        <NavigationMenu aria-label={t`Main`} className="me-auto hidden xl:flex">
            <NavigationMenuList className="gap-1">
                <NavigationMenuItem>
                    <NavigationMenuTrigger className={TRIGGER}>{t`Models`}</NavigationMenuTrigger>
                    <NavigationMenuContent className="w-[42rem] p-3">
                        <div className="grid grid-cols-3">
                            {MODEL_KINDS.map(({ hash, label, models }) => (
                                <ul key={hash}>
                                    <li>
                                        <NavigationMenuLink className={cn(PANEL_LINK, "font-semibold")} closeOnClick render={<Link hash={hash} to="/models" />}>
                                            {i18n._(label)}
                                        </NavigationMenuLink>
                                    </li>
                                    {models.map(({ name, slug }) => (
                                        <li key={slug}>
                                            <NavigationMenuLink
                                                className={PANEL_LINK}
                                                closeOnClick
                                                render={<Link params={{ modelSlug: slug }} to="/models/$modelSlug" />}
                                                translate="no"
                                            >
                                                {name}
                                            </NavigationMenuLink>
                                        </li>
                                    ))}
                                </ul>
                            ))}
                        </div>
                        <div className="border-border mt-2 border-t pt-2">
                            <NavigationMenuLink className={PANEL_LINK} closeOnClick render={<Link to="/models" />}>
                                {t`See every model`}
                            </NavigationMenuLink>
                        </div>
                    </NavigationMenuContent>
                </NavigationMenuItem>
                <NavigationMenuItem>
                    <NavigationMenuTrigger className={TRIGGER}>{t`Use cases`}</NavigationMenuTrigger>
                    <NavigationMenuContent className="w-[30rem] p-3">
                        <ul>
                            {USE_CASES.map(({ eyebrow, slug, title }) => (
                                <li key={slug}>
                                    <NavigationMenuLink
                                        className={PANEL_ROW}
                                        closeOnClick
                                        render={<Link params={{ useCaseSlug: slug }} to="/use-cases/$useCaseSlug" />}
                                    >
                                        <span className="font-semibold">{i18n._(eyebrow)}</span>
                                        <span className="text-muted-foreground">{i18n._(title)}</span>
                                    </NavigationMenuLink>
                                </li>
                            ))}
                        </ul>
                    </NavigationMenuContent>
                </NavigationMenuItem>
                <NavigationMenuItem>
                    <NavigationMenuLink className={cn(PANEL_LINK, "rounded-md")} closeOnClick render={<Link to="/coding-agents" />}>
                        {t`Code`}
                    </NavigationMenuLink>
                </NavigationMenuItem>
                <NavigationMenuItem>
                    <NavigationMenuTrigger className={TRIGGER}>{t`Apps`}</NavigationMenuTrigger>
                    <NavigationMenuContent className="w-[22rem] p-3">
                        <ul>
                            {APPS.map((app) => (
                                <li key={app.label.id}>
                                    <NavigationMenuLink className={PANEL_ROW} closeOnClick render={appLink(app)}>
                                        <span className="font-semibold">{i18n._(app.label)}</span>
                                        <span className="text-muted-foreground">{i18n._(app.detail)}</span>
                                    </NavigationMenuLink>
                                </li>
                            ))}
                        </ul>
                    </NavigationMenuContent>
                </NavigationMenuItem>
                <NavigationMenuItem>
                    <NavigationMenuLink
                        className={cn(PANEL_LINK, "rounded-md")}
                        closeOnClick
                        onClick={() => focusSection("pricing")}
                        render={<Link hash="pricing" to="/" />}
                    >
                        {t`Pricing`}
                    </NavigationMenuLink>
                </NavigationMenuItem>
                <NavigationMenuItem>
                    <NavigationMenuLink className={cn(PANEL_LINK, "rounded-md")} closeOnClick render={<Link to="/docs" />}>
                        {t`Documentation`}
                    </NavigationMenuLink>
                </NavigationMenuItem>
            </NavigationMenuList>
        </NavigationMenu>
    );
};

const GROUP_TRIGGER =
    "focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-inset items-center px-0 py-4 text-xl font-semibold rtl:**:data-[slot=accordion-trigger-icon]:mr-auto rtl:**:data-[slot=accordion-trigger-icon]:ml-0";
const GROUP_LINK = cn(NAV_LINK, "-ms-5 block no-underline!");
const PLAIN_ROW = "focus-visible:ring-ring block py-4 text-xl font-semibold outline-none focus-visible:ring-2 focus-visible:ring-inset";

const NarrowMenu: FC = () => {
    const { i18n, t } = useLingui();
    const [open, setOpen] = useState(false);
    const { finalFocus, jumpTo } = useJump();
    const { showLogin } = useLandingSession();
    // The page can stay mounted behind the sheet, for example from one page of the documentation to the next.
    const close = () => setOpen(false);

    return (
        <Sheet onOpenChange={setOpen} open={open}>
            <SheetTrigger render={<Button className="max-sm:-me-4 xl:hidden" size="xl" variant="ghost" />}>{t`Menu`}</SheetTrigger>
            <SheetContent
                className="overflow-y-auto overscroll-contain px-5 pb-8 text-base data-[side=right]:w-full data-[side=right]:sm:max-w-md"
                finalFocus={finalFocus}
                showCloseButton={false}
            >
                <div className="bg-popover sticky top-0 z-10 flex h-16 shrink-0 items-center justify-between">
                    <SheetTitle className="text-base font-normal">{t`Menu`}</SheetTitle>
                    <Button className="-me-4" onClick={close} size="xl" variant="ghost">
                        {t`Close`}
                    </Button>
                </div>
                <nav aria-label={t`Main`} className="divide-border border-border divide-y border-y">
                    <div>
                        <Accordion className="divide-border divide-y border-0">
                            <AccordionItem className="border-0" value="models">
                                <AccordionTrigger className={GROUP_TRIGGER}>{t`Models`}</AccordionTrigger>
                                <AccordionContent className="pb-4">
                                    {MODEL_KINDS.map(({ hash, label }) => (
                                        <Link className={GROUP_LINK} hash={hash} key={hash} onClick={close} to="/models">
                                            {i18n._(label)}
                                        </Link>
                                    ))}
                                </AccordionContent>
                            </AccordionItem>
                            <AccordionItem className="border-0" value="use-cases">
                                <AccordionTrigger className={GROUP_TRIGGER}>{t`Use cases`}</AccordionTrigger>
                                <AccordionContent className="pb-4">
                                    {USE_CASES.map(({ eyebrow, slug }) => (
                                        <Link className={GROUP_LINK} key={slug} onClick={close} params={{ useCaseSlug: slug }} to="/use-cases/$useCaseSlug">
                                            {i18n._(eyebrow)}
                                        </Link>
                                    ))}
                                </AccordionContent>
                            </AccordionItem>
                            <AccordionItem className="border-0" value="apps">
                                <AccordionTrigger className={GROUP_TRIGGER}>{t`Apps`}</AccordionTrigger>
                                <AccordionContent className="pb-4">
                                    {APPS.map((app) =>
                                        "to" in app ? (
                                            <Link className={GROUP_LINK} key={app.label.id} onClick={close} to={app.to}>
                                                {i18n._(app.label)}
                                            </Link>
                                        ) : (
                                            <Link className={GROUP_LINK} key={app.label.id} onClick={close} params={{ _splat: app.doc }} to="/docs/$">
                                                {i18n._(app.label)}
                                            </Link>
                                        ),
                                    )}
                                </AccordionContent>
                            </AccordionItem>
                        </Accordion>
                    </div>
                    <Link className={PLAIN_ROW} onClick={close} to="/coding-agents">
                        {t`Code`}
                    </Link>
                    <Link
                        className={PLAIN_ROW}
                        hash="pricing"
                        onClick={() => {
                            jumpTo("pricing");
                            close();
                        }}
                        to="/"
                    >{t`Pricing`}</Link>
                    <Link className={PLAIN_ROW} onClick={close} to="/docs">
                        {t`Documentation`}
                    </Link>
                    {showLogin && (
                        <Link className={PLAIN_ROW} onClick={close} to="/auth/sign-in">
                            {t`Login`}
                        </Link>
                    )}
                </nav>
                <StartButton className="mt-6 sm:hidden" />
            </SheetContent>
        </Sheet>
    );
};

/** The whole site in the bar: what is behind each word opens under it. A phone has no room for the start button in every language, so it is in the menu there. `className` gives the bar the page's own ground. */
const SiteHeader: FC<{ className?: string }> = ({ className }) => {
    // Here because every public page has this header.
    usePublicClicks();

    return (
        <header className={cn(PAGE_MARGIN, "bg-background text-foreground sticky top-0 z-40 text-base", className)}>
            <div className={cn(COLUMN, "flex h-16 items-center gap-2")}>
                <HomeLink className="me-auto xl:me-6" />
                <WideMenu />
                <NarrowMenu />
                <LoginButton className="max-xl:hidden" />
                {/* The edge is the text's colour on a coloured ground, where the hairline would not be seen. */}
                <StartButton
                    className={cn(
                        "max-sm:hidden",
                        className &&
                            "border-current! bg-transparent! hover:bg-muted! focus-visible:ring-ring! focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                    )}
                />
            </div>
        </header>
    );
};

export default SiteHeader;
