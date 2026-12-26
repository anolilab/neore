import { useEffect, useState } from "react";

import { LLM_GATEWAY_URL, LUNORA_URL } from "@/lib/env";
import { readSignInRefusal, signInWithWebAuthFlow, watchReconnectNeeded } from "@/lib/extension-grant";
import { useSignOutUnfinished } from "@/lib/session";

import { BrandMark } from "../BrandMark";

/** The backend and gateway host patterns, as `manifest.config.ts` declares them. */
const hostOrigins = (): string[] =>
    [LUNORA_URL, LLM_GATEWAY_URL].flatMap((value) => {
        try {
            return value ? [`${new URL(value).origin}/*`] : [];
        } catch {
            return [];
        }
    });

/**
 * One button, in both builds. Sign-in happens on the web app in a window
 * `identity.launchWebAuthFlow` opens, so every method the app offers works
 * (password, Google, passkeys, 2FA) and no password is ever typed into the
 * extension — see `lib/extension-grant.ts`.
 *
 * A Chrome install that used to share the web app's cookie lands here once
 * after the update, and is told why (`migrateFromCookieSession`). A sign-out
 * whose grant storage kept lands here too, and says so: Settings, which ran it,
 * is gone by then.
 */
export function AuthPage() {
    const [error, setError] = useState<string>();
    const [isSigningIn, setIsSigningIn] = useState(false);
    const [reconnect, setReconnect] = useState(false);
    const signOutUnfinished = useSignOutUnfinished();

    const [refusal, setRefusal] = useState<string>();

    useEffect(() => watchReconnectNeeded(setReconnect), []);
    // Written before the grant goes, and this page mounts because it went: one read finds it.
    useEffect(() => {
        readSignInRefusal()
            .then(setRefusal)
            .catch(() => undefined);
    }, []);

    const signIn = () => {
        setError(undefined);
        setIsSigningIn(true);

        // MV3 host permissions can be withheld or revoked by the user (Firefox, and
        // Chrome's site access), and without them the backend is not CORS-exempt. The request must start
        // synchronously in the click handler; it resolves at once when granted.
        const permission = chrome.permissions.request({ origins: hostOrigins() });

        const run = async () => {
            try {
                if (!(await permission)) {
                    setError("Neore needs access to its own servers to sign in.");

                    return;
                }

                // Success is observed through storage: the session hook re-renders the panel.
                await signInWithWebAuthFlow();
            } catch (signInError: unknown) {
                setError(signInError instanceof Error ? signInError.message : "Sign-in failed.");
            } finally {
                setIsSigningIn(false);
            }
        };

        void run();
    };

    const idleLabel = reconnect ? "Connect" : "Sign in";

    return (
        <main className="bg-surface-main text-foreground flex min-h-screen flex-col gap-4 p-6">
            <BrandMark className="h-[18px] w-[30px]" />
            <div className="flex flex-1 flex-col justify-end gap-4">
                <h1 className="text-3xl leading-tight font-medium tracking-tight text-balance">Ask about the page you are on.</h1>
                {reconnect && (
                    <p className="bg-muted rounded-xl p-3 text-sm" role="status">
                        Neore has a new way to sign in. Connect your account once to keep chatting.
                    </p>
                )}
                {refusal && (
                    <p className="bg-muted rounded-xl p-3 text-sm" role="status">
                        {refusal}
                    </p>
                )}
                <p className="text-muted-foreground text-sm">Sign in with your Neore account. A window opens where you sign in and approve this extension.</p>
                <button
                    className="bg-primary text-primary-label hover:bg-primary-hover focus-visible:outline-ring flex h-11 items-center justify-center rounded-xl text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid disabled:opacity-50"
                    disabled={isSigningIn}
                    onClick={signIn}
                    type="button"
                >
                    {isSigningIn ? "Waiting for sign-in…" : idleLabel}
                </button>
                {signOutUnfinished && (
                    <p className="text-destructive text-sm" role="alert">
                        Sign-out did not finish: this browser could not forget the account. It stays signed out, and is removed the next time the panel opens.
                    </p>
                )}
                {error && (
                    <p className="text-destructive text-sm" role="alert">
                        {error}
                    </p>
                )}
            </div>
        </main>
    );
}
