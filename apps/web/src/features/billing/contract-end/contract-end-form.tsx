"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { Button } from "@neore/ui/components/button";
import { useAppForm } from "@neore/ui/components/form";
import { Input } from "@neore/ui/components/input";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { Textarea } from "@neore/ui/components/textarea";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import { CircleNotchIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useId, useState } from "react";
import * as z from "zod";

import { AUTH_FORM } from "@/features/auth/components/auth/auth-styles";
import { PrivateField } from "@/features/hiding/components/private";
import { useAction } from "@/lib/lunora/crpc";

/** Where a declaration goes when the form cannot send it. The terms name the same address. */
const FALLBACK_EMAIL = "security@neore.ai";

interface Declaration {
    contract: string;
    email: string;
    /** `YYYY-MM-DD`, or empty for as early as possible. */
    endDate: string;
    kind: "cancel" | "terminate" | "withdraw";
    name: string;
    reason: string;
}

export interface SentDeclaration extends Declaration {
    /** `kind`, in the reader's language. */
    kindLabel: string;
    receivedAt: number;
    reference: string;
}

interface ContractEndFormProps {
    onSent: (sent: SentDeclaration) => void;
    purpose: "cancel" | "withdraw";
}

const ContractEndForm: FC<ContractEndFormProps> = ({ onSent, purpose }) => {
    const { i18n, t } = useLingui();
    const isHydrated = useIsHydrated();
    const declare = useAction(api.billing.declarations.declareContractEnd);
    const [hasFailed, setHasFailed] = useState(false);
    const kindId = useId();
    const kindLabels: Record<Declaration["kind"], string> = {
        cancel: t`Cancel at the next possible time`,
        terminate: t`Cancel for an important reason`,
        withdraw: t`Withdrawal`,
    };
    const defaultValues: Declaration = { contract: "", email: "", endDate: "", kind: purpose, name: "", reason: "" };

    const form = useAppForm({
        defaultValues,
        onSubmit: async ({ value }) => {
            setHasFailed(false);

            // Built before the `try`: the compiler gives up on a condition inside one.
            const reason = value.kind === "terminate" ? value.reason : "";
            const declaration = {
                contract: value.contract,
                email: value.email,
                kind: value.kind,
                locale: i18n.locale,
                name: value.name,
                ...(value.endDate !== "" && { endDate: value.endDate }),
                ...(reason !== "" && { reason }),
            };

            try {
                const receipt = await declare(declaration);

                onSent({ ...value, ...receipt, kindLabel: kindLabels[value.kind], reason });
            } catch {
                setHasFailed(true);
            }
        },
        validators: {
            onSubmit: z.object({
                contract: z
                    .string()
                    .trim()
                    .min(1, t`Say which plan it is about`)
                    .max(200),
                email: z.email({ error: t`Invalid email address` }).max(254),
                endDate: z.string(),
                kind: z.enum(["cancel", "terminate", "withdraw"]),
                name: z
                    .string()
                    .trim()
                    .min(1, t`Enter your name`)
                    .max(120),
                reason: z.string().max(500),
            }),
        },
    });

    return (
        <form.AppForm>
            <form
                className="grid w-full gap-6"
                noValidate={isHydrated}
                onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    void form.handleSubmit();
                }}
                suppressHydrationWarning
            >
                {purpose === "cancel" && (
                    <form.AppField name="kind">
                        {(field) => (
                            <div className="grid gap-2">
                                <span className={AUTH_FORM.label} id={kindId}>{t`Kind of cancellation`}</span>
                                <RadioGroup
                                    aria-labelledby={kindId}
                                    onValueChange={(value) => {
                                        field.handleChange(value === "terminate" ? "terminate" : "cancel");
                                    }}
                                    value={field.state.value}
                                >
                                    {(["cancel", "terminate"] as const).map((kind) => (
                                        <label className="flex min-h-8 items-center gap-2.5" htmlFor={`${kindId}-${kind}`} key={kind}>
                                            <RadioGroupItem id={`${kindId}-${kind}`} value={kind} />
                                            {kindLabels[kind]}
                                        </label>
                                    ))}
                                </RadioGroup>
                            </div>
                        )}
                    </form.AppField>
                )}

                <form.Subscribe selector={(state) => state.values.kind}>
                    {(kind) =>
                        kind === "terminate" && (
                            <form.AppField name="reason">
                                {(field) => (
                                    <field.FormItem>
                                        <field.FormLabel className={AUTH_FORM.label}>{t`Reason`}</field.FormLabel>
                                        <field.FormControl>
                                            <Textarea
                                                className="text-base sm:text-base"
                                                maxLength={500}
                                                onBlur={field.handleBlur}
                                                onChange={(event) => {
                                                    field.handleChange(event.target.value);
                                                }}
                                                spellCheck
                                                value={field.state.value}
                                            />
                                        </field.FormControl>
                                    </field.FormItem>
                                )}
                            </form.AppField>
                        )
                    }
                </form.Subscribe>

                <form.AppField name="name">
                    {(field) => (
                        <field.FormItem>
                            <field.FormLabel className={AUTH_FORM.label}>{t`Name`}</field.FormLabel>
                            <field.FormControl>
                                <Input
                                    autoComplete="name"
                                    className={AUTH_FORM.input}
                                    maxLength={120}
                                    onBlur={field.handleBlur}
                                    onChange={(event) => {
                                        field.handleChange(event.target.value);
                                    }}
                                    value={field.state.value}
                                />
                            </field.FormControl>
                            <field.FormMessage className={AUTH_FORM.error} />
                        </field.FormItem>
                    )}
                </form.AppField>

                <form.AppField name="email">
                    {(field) => (
                        <field.FormItem>
                            <field.FormLabel className={AUTH_FORM.label}>{t`Email`}</field.FormLabel>
                            <PrivateField label={t`Email`} value={field.state.value}>
                                <field.FormControl>
                                    <Input
                                        autoComplete="email"
                                        className={AUTH_FORM.input}
                                        maxLength={254}
                                        onBlur={field.handleBlur}
                                        onChange={(event) => {
                                            field.handleChange(event.target.value);
                                        }}
                                        type="email"
                                        value={field.state.value}
                                    />
                                </field.FormControl>
                            </PrivateField>
                            <field.FormDescription>{t`The address you ordered with. The confirmation goes there.`}</field.FormDescription>
                            <field.FormMessage className={AUTH_FORM.error} />
                        </field.FormItem>
                    )}
                </form.AppField>

                <form.AppField name="contract">
                    {(field) => (
                        <field.FormItem>
                            <field.FormLabel className={AUTH_FORM.label}>{t`Contract`}</field.FormLabel>
                            <field.FormControl>
                                <Input
                                    className={AUTH_FORM.input}
                                    maxLength={200}
                                    onBlur={field.handleBlur}
                                    onChange={(event) => {
                                        field.handleChange(event.target.value);
                                    }}
                                    value={field.state.value}
                                />
                            </field.FormControl>
                            <field.FormDescription>{t`For example Pro, or Team with the name of the organization. An order number helps.`}</field.FormDescription>
                            <field.FormMessage className={AUTH_FORM.error} />
                        </field.FormItem>
                    )}
                </form.AppField>

                {purpose === "cancel" && (
                    <form.AppField name="endDate">
                        {(field) => (
                            <field.FormItem>
                                <field.FormLabel className={AUTH_FORM.label}>{t`End of the contract (optional)`}</field.FormLabel>
                                <field.FormControl>
                                    <Input
                                        className={AUTH_FORM.input}
                                        onBlur={field.handleBlur}
                                        onChange={(event) => {
                                            field.handleChange(event.target.value);
                                        }}
                                        type="date"
                                        value={field.state.value}
                                    />
                                </field.FormControl>
                                <field.FormDescription>{t`Left empty, it ends as early as possible.`}</field.FormDescription>
                            </field.FormItem>
                        )}
                    </form.AppField>
                )}

                {hasFailed && (
                    <p className="text-destructive" role="alert">
                        <Trans>
                            This could not be sent. Try again, or write to{" "}
                            <a className="underline underline-offset-4" href={`mailto:${FALLBACK_EMAIL}`}>
                                {FALLBACK_EMAIL}
                            </a>
                            : that counts just the same.
                        </Trans>
                    </p>
                )}

                <form.Subscribe selector={(state) => state.isSubmitting}>
                    {(isSubmitting) => (
                        <Button className={AUTH_FORM.button} disabled={isSubmitting} type="submit">
                            {isSubmitting && <CircleNotchIcon aria-hidden="true" className="animate-spin" />}
                            {purpose === "cancel" ? t`Cancel now` : t`Confirm withdrawal`}
                        </Button>
                    )}
                </form.Subscribe>
            </form>
        </form.AppForm>
    );
};

export default ContractEndForm;
