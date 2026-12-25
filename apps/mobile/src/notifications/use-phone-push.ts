import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { addPushTokenListener, DEFAULT_ACTION_IDENTIFIER, useLastNotificationResponse } from "expo-notifications";
import { useRouter, useSegments } from "expo-router";
import { useEffect, useRef } from "react";
import { AppState } from "react-native";

import { appLock } from "../app-lock/phone-lock";
import { useAuth } from "../auth/auth-state";
import { canClaimLaunchReopen } from "../chat/launch-reopen";
import { getClient } from "../lib/lunora";
import { listenForApprovalTaps } from "./approval-actions";
import { answerHostPermission } from "./host-permission-answer";
import { canNavigateToTap, holdTapRoute, takeTapRoute } from "./pending-tap";
import {
    backendPushServer,
    configurePhoneNotifications,
    devicePushPlatform,
    dismissAccountNotifications,
    noteSignedInAccount,
    pushRegistrations,
    syncApprovalActions,
    syncExtensionAddress,
} from "./phone-push";
import { deviceLocale } from "./push-channel";
import { createAccountChecks, createForegroundGate, createPromptOffer, createTokenChangeFilter, pushIdsFromNotification, registerPhoneForPush, routeForPush } from "./push-registration";

/** `didRun`: no error (offline, no answer). `isRegistered`: the server now holds the token for this account. */
interface RegisterResult {
    didRun: boolean;
    isRegistered: boolean;
}

/**
 * Tracked, so sign-out can wait for it. It sends the token only while the session gate is open (sign-out closes it)
 * and `isAccountCurrent` holds (the account it registers for is still the one signed in).
 */
const register = async (canPrompt: boolean, isAccountCurrent: () => boolean = () => true): Promise<RegisterResult> =>
    await pushRegistrations.run(async (isSessionCurrent) => {
        try {
            const token = await registerPhoneForPush({
                canPrompt,
                isCurrent: () => isSessionCurrent() && isAccountCurrent(),
                language: deviceLocale(),
                platform: devicePushPlatform,
                server: backendPushServer(getClient()),
            });

            return { didRun: true, isRegistered: token !== undefined };
        } catch (error) {
            // eslint-disable-next-line no-console -- no logger in the app; a failed registration must not be silent
            console.warn("Could not register this phone for notifications.", error);

            return { didRun: false, isRegistered: false };
        }
    });

const promptOffer = createPromptOffer();

/** The signed-in account's registrations carry `isCurrent`; false while nobody is, or once its sign-out began. */
const signedIn: { account?: { isCurrent: boolean } } = {};

/** Set when the signed-in account's sign-out begins, cleared when it finishes (the status goes signed-out): a tap in between waits for the next sign-in. */
const signOutState = { isBegun: false };

/** Sign-out has begun: no prompt and no registration, offered or in the background, for the account that is leaving. */
export const endPhonePushForAccount = (): void => {
    signOutState.isBegun = true;

    if (signedIn.account) {
        signedIn.account.isCurrent = false;
    }

    delete signedIn.account;
    promptOffer.end();
};

/** Coming back to the front often (closing the notification shade, the permission prompt) registers at most this often. */
export const FOREGROUND_REGISTER_INTERVAL_MS = 60_000;

const setup = { inFlight: undefined as Promise<boolean> | undefined };

/** Registers the approval actions in the current language, unless they already are; a failure is logged and reported as `false`. */
const syncActionsNow = async (): Promise<boolean> => {
    try {
        await syncApprovalActions();

        return true;
    } catch (error: unknown) {
        // eslint-disable-next-line no-console -- no logger in the app; a failed setup must not be silent
        console.warn("Could not set up notifications.", error);

        return false;
    }
};

const attemptSetUp = async (): Promise<boolean> => {
    try {
        await configurePhoneNotifications();
        await syncExtensionAddress();

        return true;
    } catch (error: unknown) {
        // eslint-disable-next-line no-console -- no logger in the app; a failed setup must not be silent
        console.warn("Could not set up notifications.", error);

        return false;
    }
};

/**
 * The setup the approve and deny actions need. Concurrent callers share one attempt. A failed attempt is not remembered as done: the next
 * call tries again. `configurePhoneNotifications` runs once it has worked, so a retry after that costs nothing.
 */
const setUpNotifications = async (): Promise<boolean> => {
    setup.inFlight ??= attemptSetUp();

    const attempt = setup.inFlight;

    try {
        const isSetUp = await attempt;

        if (!isSetUp) {
            return false;
        }

        // The actions are checked against the current language, and registered again when it changed, before any registration
        // proceeds. This is the only place the sync runs, so it runs once per setup.
        return await syncActionsNow();
    } finally {
        if (setup.inFlight === attempt) {
            setup.inFlight = undefined;
        }
    }
};

/** How long an account check may hold up the checks and registrations queued after it. */
const ACCOUNT_CHECK_TIMEOUT_MS = 5000;

// eslint-disable-next-line no-console -- no logger in the app; a check that did not finish must not be silent
const accountChecks = createAccountChecks(ACCOUNT_CHECK_TIMEOUT_MS, console.warn);

/**
 * Another person signed in on this phone, now or before a relaunch: the alerts still on it are the previous account's,
 * and are removed. A check for an account that has already left does nothing. A phone that stays with one account keeps
 * its alerts. Every registration waits for the checks queued before it (`registerAfterSetUp`), so the new account's own
 * alerts cannot be removed after they arrive.
 */
const checkAccount = (userId: string, isCurrent: () => boolean): void => {
    accountChecks.run(async (isLive) => {
        const isOwner = () => isCurrent() && isLive();

        if (!isOwner()) {
            return;
        }

        try {
            await noteSignedInAccount(userId, dismissAccountNotifications, isOwner);
        } catch (error) {
            // eslint-disable-next-line no-console -- no logger in the app; alerts that could not be removed must not be silent
            console.warn("Could not remove the previous account's notifications.", error);
        }
    });
};

/** A registration that waits for the setup first: it does not register a phone whose alerts would lack their actions. */
const registerAfterSetUp = async (isPrompt: boolean, isCurrent: () => boolean): Promise<Awaited<ReturnType<typeof register>>> => {
    // A setup that failed does not stop the registration: without one the phone gets no alerts at all, where an alert without its
    // buttons still opens the app. The setup is tried again at the next registration.
    await accountChecks.settled();
    await setUpNotifications();

    return await register(isPrompt, isCurrent);
};

/**
 * The moment to ask: `userId` just sent a message, so a reply, a question or an approval may come while the app is in
 * the background. Only while that account is still the one signed in, at most once per sign-in; the system itself
 * shows its prompt only once. An attempt that failed (offline, the server did not answer) leaves that account's offer
 * open for its next message.
 */
export const offerPhonePush = async (userId: string): Promise<void> => {
    if (!promptOffer.claim(userId)) {
        return;
    }

    const { account } = signedIn;
    const { didRun } = await registerAfterSetUp(true, () => account?.isCurrent === true);

    if (!didRun) {
        promptOffer.release(userId);
    }
};

/**
 * Registers this phone under the signed-in account: at sign-in, whenever the system rotates the token, and each time
 * the app comes back to the front. The last one keeps the phone registered when notifications were turned on in the
 * system settings since, and takes the phone back if someone registered its token from another account.
 */
export const usePhonePush = (): void => {
    const { hasToken, status, user } = useAuth();
    const router = useRouter();
    const response = useLastNotificationResponse();
    const isOnSignIn = useSegments()[0] === "sign-in";
    const handled = useRef<string | undefined>(undefined);
    const userId = status === "signed-in" && hasToken ? user?.id : undefined;

    // A tapped notification opens its chat (the chat list when it names none). An approval alert's body opens its chat too;
    // its approve and deny buttons answer it (`approval-tap-listener`), and a tap is never an answer.
    useEffect(() => {
        // A sign-out ends with the status going signed-out: from then on a tap belongs to the next sign-in, not the one that left.
        if (status === "signed-out") {
            signOutState.isBegun = false;
        }

        // A tap during a sign-out waits for the next sign-in instead of navigating to the account that is leaving.
        const isSigningOut = signOutState.isBegun;

        if (response?.actionIdentifier === DEFAULT_ACTION_IDENTIFIER && handled.current !== response.notification.request.identifier) {
            const { request } = response.notification;

            handled.current = request.identifier;
            // A launch from a notification opens its chat, not the one the launch would reopen.
            canClaimLaunchReopen();
            holdTapRoute(routeForPush(pushIdsFromNotification(request)), { whileSignedOut: status !== "signed-in" || isSigningOut });
        }

        // Still signing in (or on the sign-in screen): the sign-in gate goes there instead of the chat list.
        if (!isSigningOut && canNavigateToTap({ isOnSignIn, status })) {
            const route = takeTapRoute();

            if (route !== undefined) {
                router.push(route);
            }
        }
    }, [isOnSignIn, response, router, status]);

    // Set up early, so an alert that arrives as the phone registers already carries its approve and deny actions. Every
    // registration tries the same setup first (`registerAfterSetUp`).
    useEffect(() => {
        setUpNotifications();
    }, []);

    useEffect(() => {
        if (userId === undefined) {
            return undefined;
        }

        // A tap on an approval alert answers it as the signed-in account, through the procedure the chat's own card uses.
        // Offline it is refused, never queued (`onlineOnly`). Once that account's sign-out has begun, no tap is answered: the
        // answer reports that it was skipped, so the tap is not recorded as answered and can be read again.
        const subscription = listenForApprovalTaps(
            async (answer) => {
                // An alert's buttons work on an open phone in anyone's hand: with the app locked, the answer waits for its owner.
                await appLock.untilOpen();

                if (signedIn.account?.isCurrent !== true) {
                    return false;
                }

                await getClient().mutation(
                    api.chat.tool_permissions.respondToToolApproval,
                    { approvalId: answer.approvalId, channel: "push-action", decision: answer.decision, threadId: answer.threadId as Id<"threads"> },
                    { onlineOnly: true },
                );

                return true;
            },
            // A coding agent's permission request, answered through the procedure the web uses. Its Approve reads the chat's pending
            // requests first (`host-permission-answer.ts`), so a request answered or ended before the tap fails like a stale approval
            // and allows nothing else.
            async (answer) => {
                await appLock.untilOpen();

                // The account that was signed in at the tap. Approve waits for the pending read, and a sign-out can begin meanwhile
                // while the token is still set: the account is asked again after the read and right before the answer, and a
                // sign-out in between sends nothing (reported as skipped, with no notice).
                const { account } = signedIn;

                if (account?.isCurrent !== true) {
                    return false;
                }

                return await answerHostPermission(
                    {
                        answer: async (call) =>
                            await getClient().mutation(api.acp.remote.answerHostPermission, { ...call, threadId: call.threadId as Id<"threads"> }, { onlineOnly: true }),
                        pending: async (threadId, signal) =>
                            await getClient().query(api.acp.remote.getHostPendingPermissions, { threadId: threadId as Id<"threads"> }, { signal }),
                    },
                    answer,
                    () => signedIn.account === account && account.isCurrent,
                );
            },
        );

        return () => {
            subscription.remove();
        };
    }, [userId]);

    useEffect(() => {
        if (userId === undefined) {
            return undefined;
        }

        // Keyed by the account: another account signing in registers the same token, which moves it to them.
        const account = { isCurrent: true };
        const isCurrent = () => account.isCurrent;
        const foreground = createForegroundGate(FOREGROUND_REGISTER_INTERVAL_MS);
        const isRotation = createTokenChangeFilter();
        const registerSilently = async (): Promise<boolean> => {
            const { isRegistered } = await registerAfterSetUp(false, isCurrent);

            return isRegistered;
        };

        // A new sign-in reopens the gate the last sign-out closed and is offered the prompt again. Its registration
        // counts toward the foreground spacing.
        checkAccount(userId, isCurrent);

        pushRegistrations.open();
        signedIn.account = account;
        promptOffer.begin(userId);
        foreground.run(registerSilently);

        const tokenSubscription = addPushTokenListener(({ data }) => {
            if (typeof data === "string" && isRotation(data)) {
                registerSilently();
            }
        });
        const appStateSubscription = AppState.addEventListener("change", (state) => {
            if (state !== "active") {
                return;
            }

            setUpNotifications();

            foreground.run(registerSilently);
        });

        return () => {
            account.isCurrent = false;
            endPhonePushForAccount();
            tokenSubscription.remove();
            appStateSubscription.remove();
        };
    }, [userId]);
};
