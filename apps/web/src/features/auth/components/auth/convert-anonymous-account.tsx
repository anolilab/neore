"use client";

import { useLingui } from "@lingui/react/macro";
import { Alert, AlertDescription } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { useAppForm } from "@neore/ui/components/form";
import PasswordInput from "@neore/ui/components/form/password-input";
import { Input } from "@neore/ui/components/input";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import cn from "@neore/ui/utils/cn";
import { CircleNotchIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useStore } from "@tanstack/react-form";
import { strictObject, string } from "zod";

import Captcha from "@/features/auth/components/captcha/captcha";
import useCaptcha from "@/features/auth/hooks/use-captcha";
import useEmailSchema from "@/features/auth/hooks/use-email-schema";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { withInviteToken } from "@/features/auth/lib/invite-token";
import { MIN_PASSWORD_LENGTH } from "@/features/auth/lib/password-rules";
import { getLocalizedError } from "@/features/auth/lib/utilities";
import type { PasswordValidation } from "@/features/auth/types/form-validation-types";
import { clearThreadListCache } from "@/features/chat/thread-list/lib/thread-list-cache";
import { PrivateField } from "@/features/hiding/components/private";
import { trackEvent } from "@/lib/analytics";

import { AUTH_FORM, AUTH_TITLE } from "./auth-styles";

export interface ConvertAnonymousAccountProperties {
    className?: string;
    classNames?: {
        alert?: string;
        base?: string;
        button?: string;
        card?: string;
        cardContent?: string;
        cardDescription?: string;
        cardHeader?: string;
        cardTitle?: string;
        error?: string;
        form?: string;
        input?: string;
        label?: string;
    };
    onSuccess?: () => void;
    passwordValidation?: PasswordValidation;
}

const ConvertAnonymousAccount = ({ className, classNames, onSuccess, passwordValidation: customPasswordValidation }: ConvertAnonymousAccountProperties) => {
    const passwordValidation = { minLength: MIN_PASSWORD_LENGTH, ...customPasswordValidation };
    const { minLength } = passwordValidation;
    const isHydrated = useIsHydrated();
    const { authClient, toast } = useAuth();
    const { t } = useLingui();
    const emailSchema = useEmailSchema();

    const formSchema = strictObject({
        confirmPassword: string().min(1, {
            message: t`Please confirm your password`,
        }),
        email: emailSchema,
        password: (() => {
            let schema = string().min(1, {
                message: t`Password is required`,
            });

            if (passwordValidation?.minLength) {
                schema = schema.min(passwordValidation.minLength, {
                    message: t`Password is too short`,
                });
            }

            if (passwordValidation?.maxLength) {
                schema = schema.max(passwordValidation.maxLength, {
                    message: t`Password is too long`,
                });
            }

            if (passwordValidation?.regex) {
                schema = schema.regex(passwordValidation.regex, {
                    message: t`Invalid password`,
                });
            }

            return schema;
        })(),
    }).refine((data) => data.password === data.confirmPassword, {
        error: t`Passwords do not match`,
        path: ["confirmPassword"],
    });

    const { captchaRef, getCaptchaHeaders, resetCaptcha } = useCaptcha();

    const form = useAppForm({
        defaultValues: {
            confirmPassword: "",
            email: "",
            password: "",
        },
        onSubmit: async ({ value }) => {
            const defaultName = value.email.split("@", 1)[0] ?? ""; // Use email prefix as default name

            try {
                // Converting creates a NEW user (better-auth links the anonymous one
                // afterwards), so it goes through the same invite-only gate as any
                // other registration. The token is only present when the visitor
                // arrived on an invitation link.
                await authClient.signUp.email(
                    withInviteToken({
                        email: value.email,
                        fetchOptions: { headers: await getCaptchaHeaders("/sign-up/email"), throw: true },
                        name: defaultName,
                        password: value.password,
                    }),
                );

                trackEvent("anonymous_converted", { provider: "email" });
                clearThreadListCache();

                toast({
                    message: t`Account converted successfully! Please check your email to verify your account.`,
                    variant: "default",
                });

                if (onSuccess) {
                    onSuccess();
                }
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

    // The form store already tracks the in-flight submit; mirroring it into
    // local state via an effect only bought an extra render.
    const isSubmitting = useStore(form.store, (state) => state.isSubmitting);

    return (
        <div className={cn("flex w-full max-w-[26rem] flex-col gap-6", className, classNames?.base)}>
            <div className={cn("grid gap-4", classNames?.cardHeader)}>
                <h1 className={cn(AUTH_TITLE, classNames?.cardTitle)}>{t`Convert to a full account`}</h1>
                <p className={cn("text-muted-foreground text-lg", classNames?.cardDescription)}>
                    {t`Create a permanent account to save your data and access it from any device.`}
                </p>
            </div>

            <div className={cn("grid gap-6", classNames?.cardContent)}>
                <Alert className={classNames?.alert}>
                    <WarningCircleIcon className="h-4 w-4" />
                    <AlertDescription className="text-base">{t`Your current anonymous session will be converted to a permanent account.`}</AlertDescription>
                </Alert>

                <form.AppForm>
                    <form
                        className={cn("grid gap-6", classNames?.form)}
                        noValidate={isHydrated}
                        onSubmit={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            void form.handleSubmit();
                        }}
                    >
                        <form.AppField name="email">
                            {(field) => (
                                <field.FormItem>
                                    <field.FormLabel className={cn(AUTH_FORM.label, classNames?.label)}>{t`Email`}</field.FormLabel>
                                    <PrivateField label={t`Email`} value={field.state.value}>
                                        <field.FormControl>
                                            <Input
                                                autoComplete="email"
                                                className={cn(AUTH_FORM.input, classNames?.input)}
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
                                    <field.FormMessage className={cn(AUTH_FORM.error, classNames?.error)} />
                                </field.FormItem>
                            )}
                        </form.AppField>

                        <form.AppField name="password">
                            {(field) => (
                                <field.FormItem>
                                    <field.FormLabel className={cn(AUTH_FORM.label, classNames?.label)}>{t`Password`}</field.FormLabel>
                                    <field.FormControl>
                                        <PasswordInput
                                            autoComplete="new-password"
                                            className={cn(AUTH_FORM.input, classNames?.input)}
                                            disabled={isSubmitting}
                                            onBlur={field.handleBlur}
                                            onChange={(e) => {
                                                field.handleChange(e.target.value);
                                            }}
                                            placeholder={t`Enter your password`}
                                            value={field.state.value}
                                        />
                                    </field.FormControl>
                                    <field.FormDescription className="text-base">{t`At least ${minLength} characters`}</field.FormDescription>
                                    <field.FormMessage className={cn(AUTH_FORM.error, classNames?.error)} />
                                </field.FormItem>
                            )}
                        </form.AppField>

                        <form.AppField name="confirmPassword">
                            {(field) => (
                                <field.FormItem>
                                    <field.FormLabel className={cn(AUTH_FORM.label, classNames?.label)}>{t`Confirm Password`}</field.FormLabel>
                                    <field.FormControl>
                                        <PasswordInput
                                            autoComplete="new-password"
                                            className={cn(AUTH_FORM.input, classNames?.input)}
                                            disabled={isSubmitting}
                                            onBlur={field.handleBlur}
                                            onChange={(e) => {
                                                field.handleChange(e.target.value);
                                            }}
                                            placeholder={t`Confirm your password`}
                                            value={field.state.value}
                                        />
                                    </field.FormControl>
                                    <field.FormMessage className={cn(AUTH_FORM.error, classNames?.error)} />
                                </field.FormItem>
                            )}
                        </form.AppField>

                        <Captcha action="/sign-up/email" ref={captchaRef} />

                        <Button className={cn("w-full", AUTH_FORM.button, classNames?.button)} disabled={isSubmitting} type="submit">
                            {isSubmitting ? <CircleNotchIcon className="mr-2 h-4 w-4 animate-spin" /> : null}
                            {t`Convert Account`}
                        </Button>
                    </form>
                </form.AppForm>
            </div>
        </div>
    );
};

export default ConvertAnonymousAccount;
