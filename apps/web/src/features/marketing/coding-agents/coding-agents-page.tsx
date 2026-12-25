import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";

import { LinkButton } from "@/components/link-button";
import useInviteOnly from "@/features/auth/hooks/use-invite-only";

import LandingFooter from "../components/landing-footer";
import { HEADING, SECTION, SMALL_HEADING, TEXT_LINK } from "../components/public-page";
import { BeamFall } from "../landing-chat/beam";
import { COLUMN, PAGE_MARGIN } from "../landing-chat/column";
import SiteHeader from "../landing-chat/site-header";
import useLandingSession from "../landing-chat/use-landing-session";
import AppWindow from "./app-window";

/** What the desktop app could install on 2026-12-24: the registry's agents with a checksum, or with a pinned npm version. */
const COMPUTER_AGENTS = [
    "Claude Code",
    "Codex",
    "Gemini CLI",
    "GitHub Copilot",
    "OpenCode",
    "Amp",
    "Cline",
    "goose",
    "Grok Build",
    "Kiro CLI",
    "Kilo",
    "Qwen Code",
    "Mistral Vibe",
    "Kimi Code",
    "Factory Droid",
    "Auggie CLI",
    "GitLab Duo",
];

/** Opens a chat with a request to finish. A run needs an account, so a visitor signs in on the way. */
const StartInCloud: FC = () => {
    const { t } = useLingui();
    const { isSignedIn } = useLandingSession();
    const { signUpHref } = useInviteOnly();
    const prompt = t`Let Claude Code change my repository on GitHub. Repository: … What to do: …`;
    const chat = `/chat?prompt=${encodeURIComponent(prompt)}`;

    // An invitation in the address is already part of the sign-up link.
    const signIn = `${signUpHref}${signUpHref.includes("?") ? "&" : "?"}redirectTo=${encodeURIComponent(chat)}`;

    return (
        <LinkButton size="xl" to={isSignedIn ? chat : signIn}>
            {t`Run one in the cloud`}
        </LinkButton>
    );
};

/** The page for people who write software. It leads with what runs in the cloud, because the desktop app has no public release yet. */
const CodingAgentsPage: FC = () => {
    const { t } = useLingui();

    const bands = [
        {
            detail: t`Say it in plain words. Claude Code or Codex starts on a fresh copy of your repository, once you approve.`,
            ground: "bg-(--spectrum-blue) text-white",
            name: t({ context: "step with a coding agent", message: "Ask" }),
        },
        {
            detail: t`Read the changed lines in the chat. Nothing reaches your repository until you ask for a pull request.`,
            ground: "bg-(--spectrum-green) text-(--brand-ink)",
            name: t({ context: "step with a coding agent", message: "Read" }),
        },
        {
            detail: t`Open the pull request from the chat. Its checks, comments and the merge button are in Neore too.`,
            ground: "bg-(--spectrum-yellow) text-(--brand-ink)",
            name: t({ context: "step with a coding agent", message: "Merge" }),
        },
        {
            detail: t`Give a task a time, such as every Monday at eight. You get a notification when it is done.`,
            ground: "bg-(--spectrum-red) text-(--brand-ink)",
            name: t({ context: "step with a coding agent", message: "Leave" }),
        },
    ];

    const places = [
        {
            detail: t`Claude Code or Codex in a fresh sandbox, on your own Anthropic or OpenAI key. One run at a time, up to 20 minutes.`,
            name: t`In the cloud`,
            when: t`Works today`,
        },
        {
            detail: t`Seventeen agents. Claude and Codex can use the plan you already pay for, and the login stays on that computer. For macOS and Linux.`,
            name: t`On your computer`,
            when: t`Comes with the desktop app`,
        },
        {
            detail: t`Add it over SSH with your own key. The agent works there, and its chat is in the same list.`,
            name: t`On your server`,
            when: t`Comes with the desktop app`,
        },
    ];

    return (
        <div className={cn(PAGE_MARGIN, "dark bg-background text-foreground min-h-dvh overflow-x-clip text-base")}>
            <SiteHeader />
            <main>
                <div className="relative overflow-clip">
                    <BeamFall className="hidden xl:block" />
                    <div className={cn(COLUMN, "relative pt-14 md:pt-20")}>
                        <h1 className="max-w-[9em] text-[clamp(2.75rem,7.2vw,6.5rem)] leading-[0.95] font-semibold tracking-[-0.06em] text-balance wrap-break-word [word-break:auto-phrase]">
                            {t`All your agents in one window`}
                        </h1>
                        <p className="mt-7 max-w-[34ch] text-lg text-pretty md:text-xl">
                            {t`Claude Code and Codex beside your other chats. Ask, read the change and merge, without another tab.`}
                        </p>
                        <div className="mt-8 flex flex-wrap gap-3">
                            <StartInCloud />
                            <LinkButton className="bg-background! hover:bg-muted!" size="xl" to="/docs/coding-agents" variant="outline">
                                {t`How it works`}
                            </LinkButton>
                        </div>
                        <div className="mt-14 md:mt-16">
                            <AppWindow />
                        </div>
                    </div>
                </div>
                <ul className="grid sm:grid-cols-2 xl:grid-cols-4">
                    {bands.map(({ detail, ground, name }) => (
                        <li className={cn("flex min-h-56 flex-col justify-between gap-10 px-5 py-7 md:min-h-80 md:px-7", ground)} key={name}>
                            <h2 className="text-[clamp(2.5rem,4vw,3.75rem)] leading-none font-semibold tracking-[-0.05em]">{name}</h2>
                            <p className="max-w-[30ch] text-lg leading-snug text-pretty">{detail}</p>
                        </li>
                    ))}
                </ul>
                <section aria-labelledby="where-they-run" className={SECTION}>
                    <h2 className={HEADING} id="where-they-run">
                        {t`Where they run`}
                    </h2>
                    <ul className="border-border mt-9 grid border-t md:grid-cols-3 md:gap-x-8">
                        {places.map(({ detail, name, when }) => (
                            <li className="border-border border-b py-7" key={name}>
                                <h3 className={SMALL_HEADING}>{name}</h3>
                                <p className="mt-1">{when}</p>
                                <p className="text-muted-foreground mt-4 text-pretty">{detail}</p>
                            </li>
                        ))}
                    </ul>
                </section>
                <section aria-labelledby="more-agents" className={cn(SECTION, "pb-24 md:pb-36")}>
                    <h2 className={HEADING} id="more-agents">
                        {t`Seventeen agents on your own computer`}
                    </h2>
                    <p className="text-muted-foreground mt-5 max-w-[58ch] text-lg text-pretty">
                        {t`The desktop app runs the agents you know in the folders you choose, and shows you what they ask to do. It has no public release yet.`}{" "}
                        <Link className={cn(TEXT_LINK, "text-foreground")} to="/download">
                            {t`See the downloads`}
                        </Link>
                    </p>
                    <ul
                        className="mt-10 flex flex-wrap gap-x-7 gap-y-1 text-[clamp(1.5rem,2.9vw,2.5rem)] leading-tight font-semibold tracking-[-0.035em]"
                        translate="no"
                    >
                        {COMPUTER_AGENTS.map((agent) => (
                            <li key={agent}>{agent}</li>
                        ))}
                    </ul>
                </section>
            </main>
            <LandingFooter slogan={false} />
        </div>
    );
};

export default CodingAgentsPage;
