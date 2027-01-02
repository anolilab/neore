"use client";

import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { CardContent } from "@neore/ui/components/card";
import { useAppForm } from "@neore/ui/components/form";
import { Input } from "@neore/ui/components/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import { XIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useId, useState } from "react";
import * as z from "zod";

import type { SettingsCardProperties } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import { useActiveOrganization } from "@/features/auth/hooks/organization-management";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import ContractNotice from "@/features/billing/components/contract-notice";
import useBillingOptions from "@/features/billing/hooks/use-billing-options";
import useCheckout from "@/features/billing/hooks/use-checkout";
import { PrivateField } from "@/features/hiding/components/private";
import { useCRPC } from "@/lib/lunora/crpc";

import { getLocalizedError } from "../../lib/utilities";

// Common AI models
const AVAILABLE_MODELS = [
    "gemini-1.5-flash",
    "gemini-1.5-pro",
    "gemini-2.0-flash",
    "claude-3-haiku-20240307",
    "claude-3-5-sonnet-20241022",
    "claude-3-opus-20240229",
    "gpt-4o-mini",
    "gpt-4o",
    "gpt-4-turbo",
];

type BillingInfo = NonNullable<ReturnOf<typeof api.auth.billing.getBillingInfo>>;

interface BillingSettingsEditorProperties extends SettingsCardProperties {
    billingInfo: BillingInfo;
}

// Mounted only once the organization's billing read has loaded, so its fields start from that organization's values.
const BillingSettingsEditor = ({ billingInfo, className, classNames, ...properties }: BillingSettingsEditorProperties) => {
    const { toast } = useAuth();
    const { t } = useLingui();
    const billingEmailId = useId();
    const allowedModelsId = useId();
    const crpc = useCRPC();
    const queryClient = useQueryClient();

    const updateBillingMutation = useMutation(crpc.auth.billing.updateBillingSettings.mutationOptions());
    const { isPending: checkoutPending, openPortal, startCheckout } = useCheckout();
    const { yearly } = useBillingOptions();

    const [selectedModels, setSelectedModels] = useState<string[]>(billingInfo.allowedModels ?? []);
    const selectedModelSet = new Set(selectedModels);

    // The tier follows the Creem subscription (or a platform admin), so the owner
    // form only edits contact e-mail and models.
    const formSchema = z.object({
        billingEmail: z.union([z.email({ error: t`Invalid email address` }), z.literal("")]),
    });

    const form = useAppForm({
        defaultValues: {
            billingEmail: billingInfo.billingEmail ?? "",
        },
        onSubmit: async ({ value }) => {
            try {
                await updateBillingMutation.mutateAsync({
                    allowedModels: selectedModels.length > 0 ? selectedModels : undefined,
                    billingEmail: value.billingEmail || undefined,
                });

                await queryClient.invalidateQueries({ queryKey: crpc.auth.billing.getBillingInfo.queryKey({}) });

                toast({
                    message: t`Billing settings updated successfully`,
                    variant: "success",
                });
            } catch (error) {
                toast({
                    message: getLocalizedError({ error, t }),
                    variant: "error",
                });
            }
        },
        validators: {
            onChange: formSchema,
        },
    });

    const handleAddModel = useCallback((model: string) => {
        setSelectedModels((previous) => {
            if (previous.includes(model)) {
                return previous;
            }

            return [...previous, model];
        });
    }, []);

    const handleRemoveModel = useCallback((model: string) => {
        setSelectedModels((previous) => previous.filter((m) => m !== model));
    }, []);

    const { isSubmitting } = form.state;

    return (
        <form.AppForm>
            <form
                onSubmit={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    void form.handleSubmit();
                }}
            >
                <SettingsCard
                    actionLabel={t`Save`}
                    className={className}
                    classNames={classNames}
                    description={t`Configure the billing contact and available AI models`}
                    title={t`Billing settings`}
                    {...properties}
                >
                    {/* Tier and credits: read-only, managed by the platform's billing system */}
                    <SettingsRow
                        control={
                            <>
                                <strong className="text-sm">{billingInfo.baseTier}</strong>
                                {billingInfo.creemSubscriptionId ? (
                                    <Button
                                        disabled={checkoutPending}
                                        onClick={() => {
                                            void openPortal("organization");
                                        }}
                                        size="sm"
                                        type="button"
                                        variant="outline"
                                    >
                                        {t`Manage Team subscription`}
                                    </Button>
                                ) : (
                                    <>
                                        <Button
                                            disabled={checkoutPending}
                                            onClick={() => {
                                                void startCheckout("team");
                                            }}
                                            size="sm"
                                            type="button"
                                        >
                                            {yearly.team ? t`Upgrade organization to Team, monthly` : t`Upgrade organization to Team`}
                                        </Button>
                                        {yearly.team ? (
                                            <Button
                                                disabled={checkoutPending}
                                                onClick={() => {
                                                    void startCheckout("team", "year");
                                                }}
                                                size="sm"
                                                type="button"
                                                variant="outline"
                                            >
                                                {t`Pay yearly`}
                                            </Button>
                                        ) : null}
                                    </>
                                )}
                            </>
                        }
                        description={t`Your plan and credit allowance follow your subscription.`}
                        title={t`Current tier:`}
                    />
                    <ContractNotice />

                    <SettingsRow control={<strong className="text-sm">{billingInfo.creditsPerUser}</strong>} title={t`Credits per user:`} />

                    {/* Billing email */}
                    <form.AppField name="billingEmail">
                        {(field) => (
                            // A titled row under the card's own heading; its title labels the input, so the settings search can focus it.
                            <SettingsRow
                                control={
                                    <div className="w-full @lg/settings-row:w-72">
                                        <field.FormItem>
                                            {/* `render` puts the id on the input itself; the default wrapper <div> would leave the label pointing at a non-control. */}
                                            <PrivateField label={t`Billing email`} value={field.state.value}>
                                                <field.FormControl
                                                    id={billingEmailId}
                                                    render={
                                                        <Input
                                                            className={classNames?.input}
                                                            disabled={isSubmitting}
                                                            onBlur={field.handleBlur}
                                                            onChange={(e) => field.handleChange(e.target.value)}
                                                            placeholder={t`Enter billing email`}
                                                            type="email"
                                                            value={field.state.value}
                                                        />
                                                    }
                                                />
                                            </PrivateField>
                                            <field.FormMessage className={classNames?.error} />
                                        </field.FormItem>
                                    </div>
                                }
                                htmlFor={billingEmailId}
                                title={t`Billing email`}
                            />
                        )}
                    </form.AppField>

                    {/* Allowed Models */}
                    <SettingsRow
                        description={t`Select which AI models organization members can use. Leave empty for enterprise to allow all models.`}
                        htmlFor={allowedModelsId}
                        title={t`Allowed AI models`}
                    >
                        <div className="space-y-2">
                            <div className="flex flex-wrap gap-2">
                                {selectedModels.map((model) => (
                                    <Badge className="gap-1" key={model} variant="secondary">
                                        {model}
                                        <button
                                            aria-label={t`Remove ${model}`}
                                            className="hover:bg-muted ml-1 rounded-full p-0.5"
                                            disabled={isSubmitting}
                                            onClick={() => handleRemoveModel(model)}
                                            type="button"
                                        >
                                            <XIcon aria-hidden="true" className="h-3 w-3" />
                                        </button>
                                    </Badge>
                                ))}
                            </div>
                            <Select
                                disabled={isSubmitting}
                                onValueChange={(value) => {
                                    if (value) {
                                        handleAddModel(value);
                                    }
                                }}
                                value=""
                            >
                                <SelectTrigger className={classNames?.input} id={allowedModelsId}>
                                    <SelectValue placeholder={t`Add a model...`} />
                                </SelectTrigger>
                                <SelectContent>
                                    {AVAILABLE_MODELS.filter((m) => !selectedModelSet.has(m)).map((model) => (
                                        <SelectItem key={model} value={model}>
                                            {model}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    </SettingsRow>
                </SettingsCard>
            </form>
        </form.AppForm>
    );
};

const BillingSettingsCardSkeleton = ({ className, classNames, ...properties }: SettingsCardProperties) => {
    const { t } = useLingui();

    return (
        <SettingsCard
            actionLabel={t`Save`}
            className={className}
            classNames={classNames}
            description={t`Configure the billing contact and available AI models`}
            isPending
            title={t`Billing settings`}
            {...properties}
        >
            <CardContent className={cn("space-y-4", classNames?.content)}>
                <Skeleton className={cn("h-9 w-full", classNames?.skeleton)} />
                <Skeleton className={cn("h-9 w-full", classNames?.skeleton)} />
                <Skeleton className={cn("h-20 w-full", classNames?.skeleton)} />
            </CardContent>
        </SettingsCard>
    );
};

const BillingSettingsForm = ({ className, classNames, ...properties }: SettingsCardProperties) => {
    const { t } = useLingui();
    const crpc = useCRPC();

    // Every member may read the active organization's tier and credits; only an owner gets the editing controls.
    // The server decides ownership (`isOwner`), the same rule its billing mutation applies. An organization-update permission is
    // not enough: admins hold it too.
    // One-shot (`live: false`): a live subscription answers from its last value, so after an organization switch it would keep the
    // previous organization's plan. The switch resets this read, so the next read is the new organization's.
    // With no subscription nothing pushes a plan change (the Creem webhook, a platform admin), so the read is stale at once: it refetches
    // on mount and when the window regains focus, which is how a return from checkout picks up the new plan.
    const {
        data: billingInfo,
        isError: isBillingError,
        isPending: isBillingPending,
    } = useQuery({
        ...crpc.auth.billing.getBillingInfo.queryOptions({}, { live: false }),
        staleTime: 0,
    });

    // A failed read is "unknown", not the Free plan: show the error instead of fallback values or plan buttons. This holds even when
    // an earlier read is still cached (a failed refetch after an organization switch), and when the read returned nothing.
    if (!isBillingPending && (isBillingError || billingInfo === null)) {
        return (
            <SettingsCard
                className={className}
                classNames={classNames}
                description={t`Billing details for this organization`}
                title={t`Billing settings`}
                {...properties}
            >
                <CardContent className={cn("space-y-4", classNames?.content)}>
                    <p className="text-destructive text-sm" role="alert">
                        {t`Could not load your organization's billing details. Try again later.`}
                    </p>
                </CardContent>
            </SettingsCard>
        );
    }

    // Until the read lands, no field is shown, so none can start with another organization's values.
    if (!billingInfo) {
        return <BillingSettingsCardSkeleton className={className} classNames={classNames} {...properties} />;
    }

    if (billingInfo.isOwner !== true) {
        return (
            <SettingsCard
                className={className}
                classNames={classNames}
                description={t`Only organization owners can manage billing settings`}
                title={t`Billing settings`}
                {...properties}
            >
                <CardContent className={classNames?.content}>
                    <SettingsRow control={<strong className="text-sm">{billingInfo.baseTier}</strong>} title={t`Current tier:`} />
                    <SettingsRow control={<strong className="text-sm">{billingInfo.creditsPerUser}</strong>} title={t`Credits per user:`} />
                </CardContent>
            </SettingsCard>
        );
    }

    return <BillingSettingsEditor billingInfo={billingInfo} className={className} classNames={classNames} {...properties} />;
};

const BillingSettingsCard = ({ className, classNames, ...properties }: SettingsCardProperties) => {
    const { authClient } = useAuth();

    const { data: activeOrganization, isPending } = useActiveOrganization(authClient);

    if (isPending) {
        return <BillingSettingsCardSkeleton className={className} classNames={classNames} {...properties} />;
    }

    // No organization: the personal plan card is the whole billing page.
    if (!activeOrganization) {
        return null;
    }

    return <BillingSettingsForm className={className} classNames={classNames} {...properties} />;
};

export default BillingSettingsCard;
