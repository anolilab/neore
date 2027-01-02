"use client";

import { useLingui } from "@lingui/react/macro";
import { buttonVariants } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";
import { useState } from "react";

import { AUTH_FORM, AUTH_TITLE } from "@/features/auth/components/auth/auth-styles";
import GatePage from "@/features/auth/components/auth/gate-page";

import type { SentDeclaration } from "./contract-end-form";
import ContractEndForm from "./contract-end-form";

interface ContractEndPageProps {
    /** `cancel`: § 312k BGB. `withdraw`: § 356a BGB. */
    purpose: "cancel" | "withdraw";
}

/** What was sent, with the moment it arrived. It can be saved as a file: the law asks for that, and the mail can get lost. */
const Receipt: FC<ContractEndPageProps & { sent: SentDeclaration }> = ({ purpose, sent }) => {
    const { i18n, t } = useLingui();
    const received = new Intl.DateTimeFormat(i18n.locale, { dateStyle: "long", timeStyle: "long" }).format(sent.receivedAt);
    const rows: [string, string][] = [
        [t`Received on`, received],
        [t`Reference`, sent.reference],
        [t`Declaration`, sent.kindLabel],
        [t`Name`, sent.name],
        [t`Email`, sent.email],
        [t`Contract`, sent.contract],
        ...(sent.reason ? [[t`Reason`, sent.reason] satisfies [string, string]] : []),
        ...(purpose === "cancel" ? [[t`To end on`, sent.endDate || t`At the earliest possible time`] satisfies [string, string]] : []),
    ];
    const title = purpose === "cancel" ? t`We have received your cancellation` : t`We have received your withdrawal`;
    const file = [title, "", ...rows.map(([label, value]) => `${label}: ${value}`), ""].join("\n");

    return (
        <div className="grid gap-7">
            <div aria-live="polite">
                <h1 className={AUTH_TITLE}>{title}</h1>
                <p className="text-muted-foreground mt-4 text-lg text-pretty">{t`A confirmation is on its way to ${sent.email}.`}</p>
            </div>
            <dl className="divide-border border-border divide-y border-y">
                {rows.map(([label, value]) => (
                    <div className="grid gap-x-4 py-2.5 sm:grid-cols-[9rem_minmax(0,1fr)]" key={label}>
                        <dt className="text-muted-foreground">{label}</dt>
                        <dd className="wrap-anywhere">{value}</dd>
                    </div>
                ))}
            </dl>
            <a
                className={cn(buttonVariants({ variant: "outline" }), AUTH_FORM.button, "justify-self-start")}
                download={`neore-${sent.reference}.txt`}
                href={`data:text/plain;charset=utf-8,${encodeURIComponent(file)}`}
            >
                {t`Save as a file`}
            </a>
        </div>
    );
};

/**
 * Cancelling or withdrawing without signing in. The page holds only what the law lists: the fields that name the person and the contract,
 * and one button. No offer to stay, and no detour.
 */
const ContractEndPage: FC<ContractEndPageProps> = ({ purpose }) => {
    const { t } = useLingui();
    const [sent, setSent] = useState<SentDeclaration>();

    return (
        <GatePage gate="wide">
            {sent ? (
                <Receipt purpose={purpose} sent={sent} />
            ) : (
                <div className="grid gap-7">
                    <div>
                        <h1 className={AUTH_TITLE}>{purpose === "cancel" ? t`Cancel a contract` : t`Withdraw from a contract`}</h1>
                        <p className="text-muted-foreground mt-4 text-lg text-pretty">
                            {purpose === "cancel"
                                ? t`For a paid Neore plan. You do not need to sign in.`
                                : t`For a paid Neore plan bought in the last 14 days. You do not need to sign in or give a reason.`}
                        </p>
                    </div>
                    <ContractEndForm onSent={setSent} purpose={purpose} />
                </div>
            )}
        </GatePage>
    );
};

export default ContractEndPage;
