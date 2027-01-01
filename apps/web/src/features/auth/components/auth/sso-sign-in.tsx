import { useLingui } from "@lingui/react/macro";
import { Alert, AlertDescription } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import cn from "@neore/ui/utils/cn";
import { CircleNotchIcon } from "@phosphor-icons/react";
import { Link, useSearch } from "@tanstack/react-router";
import type { FormEvent } from "react";
import { useId, useState } from "react";

import usePageRestored from "@/features/auth/hooks/use-page-restored";
import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { authCallbackURL, resolveSignInRedirect } from "@/features/auth/lib/sign-in-redirect";
import { ssoRefusal, startSso } from "@/features/auth/lib/sso-sign-in";
import { isValidEmail } from "@/features/auth/lib/utilities";
import { PrivateField } from "@/features/hiding/components/private";
import { TEAM_PLAN_REQUIRED } from "@/features/team-plan/lib/team-plan-error";

import { AUTH_FORM, AUTH_TITLE } from "./auth-styles";

const codeOf = (error: unknown): string => {
    const code = (error as { error?: { code?: unknown } } | null)?.error?.code;

    return typeof code === "string" ? code : "";
};

/** Signing in through a company's own identity provider: the work address says which one. Also where a refused sign-in lands, with the reason. */
const SsoSignIn = () => {
    const { authClient, basePath, baseURL, persistClient, redirectTo: providerRedirectTo, viewPaths } = useAuth();
    const { i18n, t } = useLingui();
    const search = useSearch({ strict: false }) as { error?: unknown; redirectTo?: string };
    const id = useId();
    const [email, setEmail] = useState("");
    const [isPending, setIsPending] = useState(false);
    const [refusal, setRefusal] = useState(() => (typeof search.error === "string" ? search.error : undefined));

    usePageRestored(() => setIsPending(false));

    // The sign-in itself worked and the organization cannot take somebody new right now: a page of its own, not an error above the form.
    if (refusal === TEAM_PLAN_REQUIRED) {
        return (
            <div className="w-full">
                <div className="grid gap-4">
                    <h1 className={AUTH_TITLE}>{t`You cannot join this organization right now`}</h1>
                    <p className="text-muted-foreground max-w-[46ch] text-lg text-pretty">{i18n._(ssoRefusal(refusal))}</p>
                </div>
                <Link
                    className="text-foreground focus-visible:ring-ring mt-7 inline-block rounded-xs font-medium underline underline-offset-4 outline-none focus-visible:ring-2"
                    onClick={() => setRefusal(undefined)}
                    search={search.redirectTo ? { redirectTo: search.redirectTo } : {}}
                    to="/auth/sign-in"
                >
                    {t`Back to sign-in`}
                </Link>
            </div>
        );
    }

    const start = async (event: FormEvent) => {
        event.preventDefault();
        setIsPending(true);
        setRefusal(undefined);

        try {
            const redirectTo = resolveSignInRedirect(undefined, search.redirectTo, providerRedirectTo);

            // The button keeps spinning: the browser is on its way to the provider.
            await startSso(
                authClient,
                { email: email.trim() },
                { callbackURL: authCallbackURL({ basePath, baseURL, persistClient, redirectTo, viewPaths }), redirectTo },
            );
        } catch (error) {
            setRefusal(codeOf(error));
            setIsPending(false);
        }
    };

    return (
        <div className="w-full">
            <div className="grid gap-4">
                <h1 className={AUTH_TITLE}>{t`Single sign-on`}</h1>
                <p className="text-muted-foreground max-w-[46ch] text-lg text-pretty">{t`Enter your work email. We take you to your company's own sign-in page.`}</p>
            </div>
            <form className="mt-7 grid gap-6" onSubmit={start}>
                {refusal !== undefined && (
                    <Alert variant="destructive">
                        <AlertDescription>{i18n._(ssoRefusal(refusal))}</AlertDescription>
                    </Alert>
                )}
                <div className="grid gap-2">
                    <Label className={AUTH_FORM.label} htmlFor={id}>{t`Work email`}</Label>
                    <PrivateField label={t`Work email`} value={email}>
                        <Input
                            autoComplete="email"
                            className={AUTH_FORM.input}
                            disabled={isPending}
                            id={id}
                            onChange={(event) => setEmail(event.target.value)}
                            required
                            type="email"
                            value={email}
                        />
                    </PrivateField>
                </div>
                <Button className={cn("w-full", AUTH_FORM.button, AUTH_FORM.primaryButton)} disabled={isPending || !isValidEmail(email.trim())} type="submit">
                    {isPending ? (
                        <CircleNotchIcon aria-hidden={false} aria-label={t`Opening your company's sign-in page`} className="animate-spin" />
                    ) : (
                        t`Continue`
                    )}
                </Button>
                <Link
                    className="text-foreground focus-visible:ring-ring justify-self-start rounded-xs font-medium underline underline-offset-4 outline-none focus-visible:ring-2"
                    search={search.redirectTo ? { redirectTo: search.redirectTo } : {}}
                    to="/auth/sign-in"
                >
                    {t`Sign in another way`}
                </Link>
            </form>
        </div>
    );
};

export default SsoSignIn;
