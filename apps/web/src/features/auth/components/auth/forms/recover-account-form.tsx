"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useAppForm } from "@neore/ui/components/form";
import { Input } from "@neore/ui/components/input";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import cn from "@neore/ui/utils/cn";
import { CircleNotchIcon } from "@phosphor-icons/react";
import { useStore } from "@tanstack/react-form";
import { useEffect } from "react";
import * as z from "zod";

import useOnSuccessTransition from "@/features/auth/hooks/use-success-transition";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { getLocalizedError } from "@/features/auth/lib/utilities";

import type { AuthFormClassNames } from "../auth-form";

export interface RecoverAccountFormProperties {
    className?: string;
    classNames?: AuthFormClassNames;
    isSubmitting?: boolean;
    redirectTo?: string;
    setIsSubmitting?: (value: boolean) => void;
}

const RecoverAccountForm = ({ className, classNames, isSubmitting, redirectTo, setIsSubmitting }: RecoverAccountFormProperties) => {
    const { t } = useLingui();
    const isHydrated = useIsHydrated();

    const { authClient, toast } = useAuth();

    const { isPending: transitionPending, onSuccess } = useOnSuccessTransition({
        redirectTo,
    });

    const formSchema = z.strictObject({
        code: z
            .string()
            .trim()
            .min(1, {
                message: t`Backup code is required`,
            })
            .refine((value) => value.length >= 6, {
                error: t`Backup code is invalid`,
            }),
    });

    const form = useAppForm({
        defaultValues: {
            code: "",
        },
        onSubmit: async ({ value }: { value: { code: string } }) => {
            try {
                await authClient.twoFactor.verifyBackupCode({
                    code: value.code.trim(),
                    fetchOptions: { throw: true },
                });

                await onSuccess();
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

    const isFormSubmitting = useStore(form.store, (state) => state.isSubmitting);

    useEffect(() => {
        setIsSubmitting?.(Boolean(isFormSubmitting || transitionPending));
    }, [isFormSubmitting, transitionPending, setIsSubmitting]);

    return (
        <form.AppForm>
            <form
                className={cn("grid w-full gap-6", className, classNames?.base)}
                noValidate={isHydrated}
                onSubmit={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    void form.handleSubmit();
                }}
                suppressHydrationWarning
            >
                <form.AppField name="code">
                    {(field) => (
                        <field.FormItem>
                            <field.FormLabel className={classNames?.label}>{t`Backup code`}</field.FormLabel>

                            <field.FormControl>
                                {/* Not boxes of a fixed length: a code is longer than the authenticator's, with a hyphen and both cases. */}
                                <Input
                                    autoCapitalize="none"
                                    autoComplete="off"
                                    autoCorrect="off"
                                    className={classNames?.input}
                                    disabled={isSubmitting}
                                    onBlur={field.handleBlur}
                                    onChange={(e) => {
                                        field.handleChange(e.target.value);
                                    }}
                                    spellCheck={false}
                                    value={field.state.value}
                                />
                            </field.FormControl>

                            <field.FormMessage className={classNames?.error} />
                        </field.FormItem>
                    )}
                </form.AppField>

                <div className="grid gap-4">
                    <form.Subscribe selector={(state) => ({ canSubmit: state.canSubmit, isSubmitting: state.isSubmitting }) as unknown as typeof state}>
                        {({ canSubmit, isSubmitting: isSubmittingState }) => (
                            <Button className={cn(classNames?.button, classNames?.primaryButton)} disabled={!canSubmit || isSubmitting} type="submit">
                                {(isSubmittingState || isSubmitting) && <CircleNotchIcon className="animate-spin" />}
                                {t`Recover account`}
                            </Button>
                        )}
                    </form.Subscribe>
                </div>
            </form>
        </form.AppForm>
    );
};

export default RecoverAccountForm;
