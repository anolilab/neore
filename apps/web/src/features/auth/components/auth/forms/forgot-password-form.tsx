"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useAppForm } from "@neore/ui/components/form";
import { Input } from "@neore/ui/components/input";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import cn from "@neore/ui/utils/cn";
import { CircleNotchIcon } from "@phosphor-icons/react";
import { useStore } from "@tanstack/react-form";
import type { BetterFetchOption } from "better-auth/react";
import { useEffect } from "react";
import * as z from "zod";

import useCaptcha from "@/features/auth/hooks/use-captcha";
import useEmailSchema from "@/features/auth/hooks/use-email-schema";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { getLocalizedError } from "@/features/auth/lib/utilities";
import { PrivateField } from "@/features/hiding/components/private";

import Captcha from "../../captcha/captcha";
import type { AuthFormClassNames } from "../auth-form";

export interface ForgotPasswordFormProperties {
    className?: string;
    classNames?: AuthFormClassNames;
    isSubmitting?: boolean;
    setIsSubmitting?: (value: boolean) => void;
}

const ForgotPasswordForm = ({ className, classNames, isSubmitting, setIsSubmitting }: ForgotPasswordFormProperties) => {
    const { t } = useLingui();
    const emailSchema = useEmailSchema();
    const isHydrated = useIsHydrated();
    const { captchaRef, getCaptchaHeaders, resetCaptcha } = useCaptcha();

    const { authClient, basePath, baseURL, navigate, toast, viewPaths } = useAuth();

    const formSchema = z.strictObject({
        email: emailSchema,
    });

    const form = useAppForm({
        defaultValues: {
            email: "",
        },
        onSubmit: async ({ value }) => {
            try {
                const fetchOptions: BetterFetchOption = {
                    headers: await getCaptchaHeaders("/request-password-reset"),
                    throw: true,
                };

                await authClient.requestPasswordReset({
                    email: value.email,
                    fetchOptions,
                    redirectTo: `${baseURL}${basePath}/${viewPaths.RESET_PASSWORD}`,
                });

                toast({
                    message: t`Email sent successfully`,
                    variant: "success",
                });

                navigate(`${basePath}/${viewPaths.SIGN_IN}${globalThis.location.search}`);
            } catch (error) {
                resetCaptcha();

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
        setIsSubmitting?.(isFormSubmitting);
    }, [isFormSubmitting, setIsSubmitting]);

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
                <form.AppField name="email">
                    {(field) => (
                        <field.FormItem>
                            <field.FormLabel className={classNames?.label}>{t`Email`}</field.FormLabel>

                            <PrivateField label={t`Email`} value={field.state.value}>
                                <field.FormControl>
                                    <Input
                                        autoComplete="email"
                                        className={classNames?.input}
                                        disabled={isSubmitting}
                                        onBlur={field.handleBlur}
                                        onChange={(e) => {
                                            field.handleChange(e.target.value);
                                        }}
                                        placeholder={t`Enter your email`}
                                        type="email"
                                        value={field.state.value}
                                    />
                                </field.FormControl>
                            </PrivateField>

                            <field.FormMessage className={classNames?.error} />
                        </field.FormItem>
                    )}
                </form.AppField>

                <Captcha action="/request-password-reset" ref={captchaRef} />

                <form.Subscribe selector={(state) => ({ canSubmit: state.canSubmit, isSubmitting: state.isSubmitting }) as unknown as typeof state}>
                    {({ canSubmit, isSubmitting: isSubmittingState }) => (
                        <Button className={cn("w-full", classNames?.button, classNames?.primaryButton)} disabled={!canSubmit || isSubmitting} type="submit">
                            {isSubmittingState || isSubmitting ? <CircleNotchIcon className="animate-spin" /> : t`Forgot password`}
                        </Button>
                    )}
                </form.Subscribe>
            </form>
        </form.AppForm>
    );
};

export default ForgotPasswordForm;
