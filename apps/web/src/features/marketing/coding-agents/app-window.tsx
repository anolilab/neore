import { Plural, useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { GitPullRequestIcon, TerminalWindowIcon } from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";

import { ToolApprovalView } from "@/features/chat/thread/tool-approval-view";

const CHANGE = [
    { number: 41, text: "  const total = (cart) =>" },
    { kind: "removed", number: 42, text: "-   sum(cart.items) * 1.19;" },
    { kind: "added", number: 42, text: "+   sum(cart.items.map(withTax));" },
    { number: 43, text: "" },
    { kind: "added", number: 44, text: "+ const withTax = (item) =>" },
    { kind: "added", number: 45, text: "+   round(item.price * 1.19);" },
] as const;

const LINE = { added: "bg-emerald-500/15 text-emerald-300", removed: "bg-rose-500/15 text-rose-300" };

const Working: FC = () => (
    <span className="flex gap-1">
        <i className="bg-muted-foreground size-1 rounded-full" />
        <i className="bg-muted-foreground size-1 rounded-full" />
        <i className="bg-muted-foreground size-1 rounded-full" />
    </span>
);

const Chat: FC<{ children: ReactNode; className?: string; title: string }> = ({ children, className, title }) => (
    <div className={cn("flex min-w-0 flex-col gap-4 p-4", className)}>
        <p className="font-medium">{title}</p>
        {children}
    </div>
);

const Asked: FC<{ children: ReactNode }> = ({ children }) => <p className="bg-muted max-w-[85%] self-end rounded-xl px-3.5 py-2.5 text-pretty">{children}</p>;

const nothing = () => {};

/**
 * The app with two chats side by side: a finished run of Claude Code, and Codex waiting to be let in. Both run in the cloud, so the
 * drawing shows only what works without the desktop app. Drawn from the app's own parts, and one picture to a screen reader.
 */
const AppWindow: FC = () => {
    const { t } = useLingui();
    // Named as in the app's own run and approval cards, so their translations are used here too.
    const agentLabel = "Claude Code";
    const repo = "harbour/shop";
    const tool = "delegateToCodingAgent";
    const fileCount = 2;
    const chats = [
        { detail: t`Claude Code, in the cloud`, state: null, title: t`Round each invoice line` },
        { detail: t`Codex, in the cloud`, state: <span className="font-medium">{t`Approval`}</span>, title: t`Login test fails sometimes` },
        { detail: t`Chat`, state: <Working />, title: t`Compare three laptops` },
        { detail: t`Chat, every Monday`, state: null, title: t`Check for old packages` },
        { detail: t`Chat`, state: null, title: t`Invite for the summer party` },
        { detail: t`Chat`, state: null, title: t`Answer the supplier` },
    ];

    return (
        <div
            aria-label={t`The app with a list of chats and two of them open. In one, Claude Code has fixed an invoice and shows the changed lines. In the other, Codex waits for approval before it starts.`}
            className="bg-card ring-border overflow-clip rounded-t-xl text-sm ring-1"
            role="img"
        >
            <div aria-hidden="true" className="divide-border grid md:grid-cols-2 md:divide-x lg:grid-cols-[17rem_minmax(0,1.1fr)_minmax(0,1fr)]" inert>
                <div className="hidden p-3 lg:block">
                    <p className="flex gap-3.5 px-2.5 pt-1 pb-4 font-medium">
                        {t`Active`}
                        <span className="text-muted-foreground">{t`Needs you`}</span>
                        <span className="text-muted-foreground">{t`Working`}</span>
                    </p>
                    <ul>
                        {chats.map(({ detail, state, title }, index) => (
                            <li className={cn("rounded-lg px-2.5 py-2", index === 0 && "bg-muted")} key={title}>
                                <span className="flex items-center justify-between gap-3">
                                    <span className="truncate font-medium">{title}</span>
                                    {state}
                                </span>
                                <span className="text-muted-foreground">{detail}</span>
                            </li>
                        ))}
                    </ul>
                </div>
                <Chat title={t`Round each invoice line`}>
                    <Asked>{t`The invoice total is a cent off when an item has a discount. Find out why and fix it.`}</Asked>
                    <div className="border-border rounded-lg border p-3">
                        <p className="flex items-center gap-2">
                            <TerminalWindowIcon className="text-muted-foreground size-4 shrink-0" />
                            <span className="min-w-0 flex-1 truncate font-medium">{t`${agentLabel} on ${repo}`}</span>
                            <Badge>{t`Done`}</Badge>
                        </p>
                        <p className="mt-2 text-pretty">{t`Tax was added to the total, never to each line, so the cents drifted. I round every line now and added a test.`}</p>
                        <p className="text-muted-foreground mt-3 mb-1 text-xs font-medium">
                            <Plural one="Changes (# file)" other="Changes (# files)" value={fileCount} />
                        </p>
                        <div className="bg-muted/40 overflow-clip rounded-md py-2 font-mono text-xs leading-5" dir="ltr" translate="no">
                            {CHANGE.map((line) => (
                                <p className={cn("flex gap-3 px-3 whitespace-pre", "kind" in line && LINE[line.kind])} key={`${line.number}${line.text}`}>
                                    <span className="text-muted-foreground w-5 text-end">{line.number}</span>
                                    {line.text}
                                </p>
                            ))}
                        </div>
                        <Button className="mt-3" size="sm" tabIndex={-1}>
                            <GitPullRequestIcon />
                            {t`Create PR`}
                        </Button>
                    </div>
                </Chat>
                <Chat className="max-md:border-border max-md:border-t" title={t`Login test fails sometimes`}>
                    <Asked>{t`Let Codex find out why the login test fails once in a while.`}</Asked>
                    <p className="max-w-[46ch] text-pretty">{t`I can start Codex on a fresh copy of the repository. It will repeat the test until it fails, then look for the cause.`}</p>
                    <ToolApprovalView
                        canAllowForAPeriod={false}
                        disabled={false}
                        heading={t`Allow "${tool}"?`}
                        input={undefined}
                        isOwner
                        onRespond={nothing}
                        submitted={null}
                        tool={tool}
                    />
                </Chat>
            </div>
        </div>
    );
};

export default AppWindow;
