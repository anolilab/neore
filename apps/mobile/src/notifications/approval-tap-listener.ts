/**
 * The tap listener for approval alerts, without the device API: it takes the two expo-notifications calls it needs, so it runs
 * the same in a test. `approval-actions.ts` passes in the real ones.
 */
import type { ApprovalAnswer, HostPermissionAnswer, NotificationTap } from "./approval-response";
import { answerApprovalFromTap, answerHostPermissionFromTap } from "./approval-response";

/** A tap as the listener reads it: the action and the alert's data, plus the alert's identifier. */
export interface TapResponse extends NotificationTap {
    notification: { request: { content: { data?: unknown }; identifier: string } };
}

/** The two expo-notifications calls the listener makes. */
export interface TapSource {
    addListener: (listener: (response: TapResponse) => Promise<void>) => { remove: () => void };
    getLast: () => Promise<TapResponse | null | undefined>;
}

export interface ApprovalTapListener {
    /** Settles once the launch response, if any, has been read and answered (or skipped). */
    launched: Promise<void>;
    remove: () => void;
}

/** What became of a tap: answered, failed (the person is told, and a new tap tries again), or not answered by this listener (left for another). */
type TapOutcome = "answered" | "failed" | "not-answered";

/**
 * The taps that were answered, by notification and action. A tap is recorded only once its answer succeeds, so a default tap
 * (which answers nothing) never blocks a later approve or deny, and a refused answer can be retried by a new tap. Shared across
 * listeners, so a tap answered before a restart is not answered again.
 */
const answeredTaps = new Set<string>();

/**
 * The responses already handled. Expo keeps the last response whether or not a listener already got it, so it is read on every
 * subscription. A response stays marked once its answer succeeded or failed, whether it came live or as the launch response, so a
 * restart or a new sign-in does not send it again. One that was skipped (not answered, for example during sign-out) is unmarked, so
 * the next listener can answer it.
 */
const replayedLaunches = new Set<string>();

/** The answers in flight, by tap, across every listener: a tap replaced by a new subscription while it is answered is not sent twice. */
const pendingAnswers = new Map<string, Promise<TapOutcome>>();

/** The shape of a machine code such as `CONFLICT` or `RATE_LIMITED`: upper case, digits and underscores, bounded. */
const MACHINE_CODE = /^[A-Z][A-Z0-9_]{0,39}$/u;

/**
 * The code an error carries, for the log, when it has the shape of a machine code. Anything else, including a message or a token that
 * a code might carry, is logged as "unknown".
 */
const failureCode = (error: unknown): string => {
    if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && MACHINE_CODE.test(error.code)) {
        return error.code;
    }

    return "unknown";
};

const tapKey = (response: TapResponse): string => `${response.notification.request.identifier}\u{0}${response.actionIdentifier}`;

/** What the listener keeps and calls beyond the cloud answer; each is replaceable in a test. */
export interface TapListenerOptions {
    /** The taps answered, shared by every listener unless a test gives its own. */
    answered?: Set<string>;
    /** Answers a tap on a host-run chat's permission alert; without it such a tap is not answered here. */
    answerHost?: (value: HostPermissionAnswer) => Promise<boolean | undefined>;
    /** Called with the failure's code when an answer to a host-run chat's permission alert could not be sent: the phone has no screen to retry it on. Not called once the listener is removed. */
    onHostFailed?: (code: string) => void;
    /** The responses already handled, shared by every listener unless a test gives its own. */
    replayed?: Set<string>;
}

/**
 * Answers each approve or deny tap with `answer`. A tap that opened the app from closed is not delivered to the listener: it is
 * the launch response, read on subscribe and handled once. A tap that is also the launch response is answered once, and a tap
 * already answered, or already tried and failed, is not answered again by a later listener. Two deliveries of the same tap at the
 * same moment answer once. After `remove`, no tap is answered, including a launch response that was still being read. A tap on a
 * host-run chat's permission alert goes to `options.answerHost`; without it such a tap is not answered here.
 */
export const attachApprovalTapListener = (
    source: TapSource,
    answer: (value: ApprovalAnswer) => Promise<boolean | undefined>,
    { answered = answeredTaps, answerHost, onHostFailed, replayed = replayedLaunches }: TapListenerOptions = {},
): ApprovalTapListener => {
    let isActive = true;

    // "answered" and "failed" settle the tap for good (after a failure, only a new tap tries again); "not-answered" is a tap this
    // listener did not answer, and is left for another listener to read.
    const answerOnce = async (response: TapResponse, key: string): Promise<TapOutcome> => {
        try {
            let isAnswered = await answerApprovalFromTap(response, answer);

            // A permission alert of a host-run chat names a request, not an approval: the cloud reader leaves it, and it is answered here.
            if (!isAnswered && answerHost !== undefined) {
                try {
                    isAnswered = await answerHostPermissionFromTap(response, answerHost);
                } catch (error: unknown) {
                    // The phone has no screen that answers a host request: say so, so the person answers where they can. A listener that
                    // was removed (the account signed out while the answer was out) says nothing: the notice would show over the sign-in
                    // screen or the next account's. The failure is still returned, so the tap is recorded and not answered again.
                    if (isActive) {
                        onHostFailed?.(failureCode(error));
                    }

                    throw error;
                }
            }

            if (isAnswered) {
                answered.add(key);

                return "answered";
            }

            return "not-answered";
        } catch (error: unknown) {
            // eslint-disable-next-line no-console -- no logger in the app; a failed answer must not be silent
            console.warn(`Could not answer the tool approval from its notification (${failureCode(error)}).`);

            return "failed";
        }
    };

    const answerTap = async (response: TapResponse): Promise<TapOutcome> => {
        const key = tapKey(response);

        if (answered.has(key)) {
            return "answered";
        }

        if (!isActive) {
            return "not-answered";
        }

        // An answer already in flight settles this tap, unless it was skipped: then this listener, if it is still active, waits for
        // it and tries again. Trying again re-reads the map, so concurrent listeners never submit the same answer twice.
        const pending = pendingAnswers.get(key);

        if (pending !== undefined) {
            const outcome = await pending;

            if (outcome !== "not-answered" || !isActive) {
                return outcome;
            }

            return await answerTap(response);
        }

        const attempt = answerOnce(response, key);

        pendingAnswers.set(key, attempt);

        try {
            return await attempt;
        } finally {
            pendingAnswers.delete(key);
        }
    };

    const launched = (async (): Promise<void> => {
        try {
            const launch = await source.getLast();

            // A listener removed while the launch response was being read leaves it for the next listener: it does not claim it.
            if (launch && isActive) {
                // Keyed by the tap, not the alert: a default tap on an alert must not hide a later approve or deny on the same alert.
                const launchKey = tapKey(launch);

                if (!replayed.has(launchKey)) {
                    // Marked while its answer is in flight, so no other listener reads it too; unmarked again when it was skipped, so
                    // the next listener (after a sign-in, say) can answer it.
                    replayed.add(launchKey);

                    const outcome = await answerTap(launch);

                    if (outcome === "not-answered") {
                        replayed.delete(launchKey);
                    }
                }
            }
        } catch {
            // eslint-disable-next-line no-console -- no logger in the app; a failed read must not be silent
            console.warn("Could not read the notification that opened the app.");
        }
    })();

    const subscription = source.addListener(async (response: TapResponse): Promise<void> => {
        const outcome = await answerTap(response);

        // Expo keeps this response as the last one, so a later listener's launch read returns it too: mark a tap that settled here
        // (answered, or failed and told) so it is not answered again minutes later, when the request may still be pending.
        if (outcome !== "not-answered") {
            replayed.add(tapKey(response));
        }
    });

    return {
        launched,
        remove: () => {
            isActive = false;
            subscription.remove();
        },
    };
};
