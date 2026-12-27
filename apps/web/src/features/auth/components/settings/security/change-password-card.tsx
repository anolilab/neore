"use client";

import { useLingui } from "@lingui/react/macro";
import { CardContent } from "@neore/ui/components/card";
import { useAppForm } from "@neore/ui/components/form";
import PasswordInput from "@neore/ui/components/form/password-input";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import { useQueryClient } from "@tanstack/react-query";
import { use } from "react";
import * as z from "zod";

import type { SettingsCardClassNames } from "@/components/settings/settings-card";
import SettingsCard from "@/components/settings/settings-card";
import SettingsRow from "@/components/settings/settings-row";
import Captcha from "@/features/auth/components/captcha/captcha";
import { useListAccounts } from "@/features/auth/hooks/account-management";
import { useSession } from "@/features/auth/hooks/session-user-management";
import useCaptcha from "@/features/auth/hooks/use-captcha";
import useCredentialChangeBlock from "@/features/auth/hooks/use-credential-change-block";
import { AuthQueryContext } from "@/features/auth/lib/auth-query-provider";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { MIN_PASSWORD_LENGTH } from "@/features/auth/lib/password-rules";
import { getLocalizedError } from "@/features/auth/lib/utilities";

import type { PasswordValidation } from "../../../types/form-validation-types";

export interface ChangePasswordCardProperties {
    accounts?: { providerId: string }[] | null;
    className?: string;
    classNames?: SettingsCardClassNames;
    isPending?: boolean;
    passwordValidation?: PasswordValidation;
    skipHook?: boolean;
}

type ChangePasswordCardContentProperties = Omit<ChangePasswordCardProperties, "skipHook">;

/** A field's place while the accounts load, laid out as its row. Not a `SettingsRow`: that makes the title a heading, and a heading with only a skeleton in it is empty. */
const LoadingRow = ({ className }: { className?: string }) => (
    <div className="not-first:border-border/50 @container/settings-row py-3 not-first:border-t">
        <div className="flex flex-col gap-3 @lg/settings-row:grid @lg/settings-row:grid-cols-[minmax(0,1fr)_auto] @lg/settings-row:items-center @lg/settings-row:gap-8">
            <Skeleton className={cn("h-4 w-32", className)} />
            <Skeleton className={cn("h-9 w-full @lg/settings-row:w-72", className)} />
        </div>
    </div>
);

const ChangePasswordCardContent = ({
    accounts,
    className,
    classNames,
    isPending,
    passwordValidation: passwordValidationProperty,
}: ChangePasswordCardContentProperties) => {
    const { authClient, basePath, baseURL, credentials, toast, viewPaths } = useAuth();
    const { t } = useLingui();
    const credentialBlock = useCredentialChangeBlock();

    const confirmPasswordEnabled = credentials?.confirmPassword;
    const contextPasswordValidation = credentials?.passwordValidation;

    const passwordValidation = { ...contextPasswordValidation, ...passwordValidationProperty };

    const { data: sessionData } = useSession(authClient);
    const queryClient = useQueryClient();
    const { listSessionsKey, sessionKey } = use(AuthQueryContext);
    const { captchaRef, getCaptchaHeaders, resetCaptcha } = useCaptcha();

    const formSchema = z
        .object({
            confirmPassword: confirmPasswordEnabled
                ? (() => {
                      let schema = z.string().min(1, {
                          message: t`Confirm password is required`,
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
                  })()
                : z.string(),
            currentPassword: (() => {
                let schema = z.string().min(1, {
                    message: t`Current password is required`,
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
            newPassword: (() => {
                let schema = z.string().min(1, {
                    message: t`New password is required`,
                });

                schema = schema.min(passwordValidation.minLength ?? MIN_PASSWORD_LENGTH, {
                    message: t`Password is too short`,
                });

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
        })
        .refine((data) => !confirmPasswordEnabled || data.newPassword === data.confirmPassword, {
            error: t`Passwords do not match`,
            path: ["confirmPassword"],
        });

    const form = useAppForm({
        defaultValues: {
            confirmPassword: "",
            currentPassword: "",
            newPassword: "",
        },
        onSubmit: async ({ value }) => {
            try {
                await authClient.changePassword({
                    currentPassword: value.currentPassword,
                    fetchOptions: { throw: true },
                    newPassword: value.newPassword,
                    revokeOtherSessions: true,
                });

                toast({
                    message: t`Password changed successfully`,
                    variant: "success",
                });

                form.reset();

                // The change ended every session and started a new one here, so the list below and this session's id are old.
                await Promise.all([queryClient.invalidateQueries({ queryKey: sessionKey }), queryClient.invalidateQueries({ queryKey: listSessionsKey })]);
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

    const setPasswordForm = useAppForm({
        defaultValues: {},
        onSubmit: async () => {
            if (!sessionData) {
                return;
            }

            const email = sessionData?.user.email;

            try {
                await authClient.requestPasswordReset({
                    email,
                    fetchOptions: { headers: await getCaptchaHeaders("/request-password-reset"), throw: true },
                    redirectTo: `${baseURL}${basePath}/${viewPaths.RESET_PASSWORD}`,
                });

                // The response was single-use: a second request needs a fresh one.
                resetCaptcha();

                toast({
                    message: t`Password reset email sent`,
                    variant: "success",
                });
            } catch (error) {
                resetCaptcha();

                toast({
                    message: getLocalizedError({ error, t }),
                    variant: "error",
                });
            }
        },
    });

    const credentialsLinked = accounts?.some((accumulator) => accumulator.providerId === "credential");

    if (!isPending && !credentialsLinked) {
        return (
            <setPasswordForm.AppForm>
                <form
                    onSubmit={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        void setPasswordForm.handleSubmit();
                    }}
                >
                    <SettingsCard
                        actionLabel={t`Set Password`}
                        className={className}
                        classNames={classNames}
                        description={t`Set a password for your account`}
                        disabled={credentialBlock.blocked}
                        instructions={credentialBlock.reason}
                        isPending={isPending}
                        title={t`Set Password`}
                    />
                    <Captcha action="/request-password-reset" ref={captchaRef} />
                </form>
            </setPasswordForm.AppForm>
        );
    }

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
                    description={t`Change your account password`}
                    disabled={credentialBlock.blocked}
                    instructions={credentialBlock.reason ?? t`Enter your current password and choose a new one`}
                    isPending={isPending}
                    title={t`Change Password`}
                >
                    <CardContent className={classNames?.content}>
                        {isPending || !accounts ? (
                            <>
                                <LoadingRow className={classNames?.skeleton} />
                                <LoadingRow className={classNames?.skeleton} />

                                {confirmPasswordEnabled && <LoadingRow className={classNames?.skeleton} />}
                            </>
                        ) : (
                            <>
                                <form.AppField name="currentPassword">
                                    {(field) => (
                                        <SettingsRow
                                            control={
                                                <field.FormItem className="w-full @lg/settings-row:w-72">
                                                    <field.FormControl>
                                                        <PasswordInput
                                                            aria-label={t`Current Password`}
                                                            autoComplete="current-password"
                                                            className={classNames?.input}
                                                            onBlur={field.handleBlur}
                                                            onChange={(e) => {
                                                                field.handleChange(e.target.value);
                                                            }}
                                                            placeholder={t`Enter current password`}
                                                            value={field.state.value}
                                                        />
                                                    </field.FormControl>

                                                    <field.FormMessage className={classNames?.error} />
                                                </field.FormItem>
                                            }
                                            title={t`Current Password`}
                                        />
                                    )}
                                </form.AppField>

                                <form.AppField name="newPassword">
                                    {(field) => (
                                        <SettingsRow
                                            control={
                                                <field.FormItem className="w-full @lg/settings-row:w-72">
                                                    <field.FormControl>
                                                        <PasswordInput
                                                            aria-label={t`New Password`}
                                                            autoComplete="new-password"
                                                            className={classNames?.input}
                                                            enableToggle
                                                            onBlur={field.handleBlur}
                                                            onChange={(e) => {
                                                                field.handleChange(e.target.value);
                                                            }}
                                                            placeholder={t`Enter new password`}
                                                            value={field.state.value}
                                                        />
                                                    </field.FormControl>

                                                    <field.FormMessage className={classNames?.error} />
                                                </field.FormItem>
                                            }
                                            title={t`New Password`}
                                        />
                                    )}
                                </form.AppField>

                                {confirmPasswordEnabled && (
                                    <form.AppField name="confirmPassword">
                                        {(field) => (
                                            <SettingsRow
                                                control={
                                                    <field.FormItem className="w-full @lg/settings-row:w-72">
                                                        <field.FormControl>
                                                            <PasswordInput
                                                                aria-label={t`Confirm Password`}
                                                                autoComplete="new-password"
                                                                className={classNames?.input}
                                                                enableToggle
                                                                onBlur={field.handleBlur}
                                                                onChange={(e) => {
                                                                    field.handleChange(e.target.value);
                                                                }}
                                                                placeholder={t`Confirm new password`}
                                                                value={field.state.value}
                                                            />
                                                        </field.FormControl>

                                                        <field.FormMessage className={classNames?.error} />
                                                    </field.FormItem>
                                                }
                                                title={t`Confirm Password`}
                                            />
                                        )}
                                    </form.AppField>
                                )}
                            </>
                        )}
                    </CardContent>
                </SettingsCard>
            </form>
        </form.AppForm>
    );
};

const ChangePasswordCardWithAccounts = (properties: Omit<ChangePasswordCardContentProperties, "accounts" | "isPending">) => {
    const { authClient } = useAuth();
    const { data, isPending } = useListAccounts(authClient);

    return <ChangePasswordCardContent {...properties} accounts={data} isPending={isPending} />;
};

const ChangePasswordCard = ({ skipHook, ...properties }: ChangePasswordCardProperties) =>
    skipHook ? <ChangePasswordCardContent {...properties} /> : <ChangePasswordCardWithAccounts {...properties} />;

export default ChangePasswordCard;
