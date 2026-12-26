import type { HeldSecret } from "@neore/ai/utils";
import { containsSecret, secretToken, secretTokenIds, settleSecretToken, withSecretLine } from "@neore/ai/utils";
import { useCallback, useLayoutEffect, useState } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { heldSecretsOf, useHeldSecretsStore } from "@/features/chat/core/stores/held-secrets-store";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";

import type { HeldPress } from "./use-composer-secret-guard";

export const SECRET_ATTACH_FLAG = "composer-secret-attach";

/** An open review: the secrets it is about, and the press that waits for it (`undefined`: the person opened it to look). */
export interface SecretReview {
    epoch: number;
    /** False once the chat, the account or the composer it was opened for is gone. */
    isCurrent: () => boolean;
    missing: string[];
    press?: { held: HeldPress };
    secrets: HeldSecret[];
    threadId: string | undefined;
}

interface ComposerSecretReviewOptions {
    /** The chat the composer belongs to right now; `null` once it unmounted. */
    getChatKey: () => string | null | undefined;
    setText: (text: string) => void;
    threadId: string | undefined;
}

/** The chips of `draft` alone: what stays in the composer when its text moves to a file, so a send still asks about them. */
export const secretChipsOf = (draft: string): string =>
    secretTokenIds(draft)
        .map((id) => secretToken(id))
        .join(" ");

/**
 * Keeps a pasted secret out of the draft, and settles what was kept out before a send. Off unless the `composer-secret-attach` flag is
 * on. A paste goes through `holdPaste`: its secrets move to the tab's memory (`held-secrets-store.ts`) and the draft, or the file a
 * long paste becomes, gets a token for each, drawn as a chip. A send of a draft with a token is held and opens the review, where every
 * secret is saved, left out or put back; the press goes on once all are. "Attach a secret" (a typed value) has its own dialog.
 */
export const useComposerSecretReview = ({ getChatKey, setText, threadId }: ComposerSecretReviewOptions) => {
    const isEnabled = useFeatureFlagEnabled(SECRET_ATTACH_FLAG) === true;
    /** The chat and the account's epoch a dialog belongs to: work for another one stops. */
    const epoch = useHeldSecretsStore((state) => state.epoch);
    const [attaching, setAttaching] = useState<Pick<SecretReview, "epoch" | "isCurrent" | "threadId"> | null>(null);
    const [review, setReview] = useState<SecretReview | null>(null);

    const { data: sessionData, error: sessionError, isPending } = useAuthSession();
    // `undefined` while it is not known who is signed in, a failed read included; nobody counts as an account of its own.
    const account = sessionData?.user?.id ?? (isPending || sessionError ? undefined : "");

    // Before the first paint of a composer that another account uses now.
    useLayoutEffect(() => {
        if (account !== undefined) {
            useHeldSecretsStore.getState().claim(account);
        }
    }, [account]);

    // Another chat or account came up under a dialog: it is not about that one's draft. Adjusted during render, so it never shows there.
    if (review !== null && (review.threadId !== threadId || review.epoch !== epoch)) {
        setReview(null);
    }

    if (attaching !== null && (attaching.threadId !== threadId || attaching.epoch !== epoch)) {
        setAttaching(null);
    }

    const here = useCallback((): Pick<SecretReview, "epoch" | "isCurrent" | "threadId"> => {
        const chatKey = getChatKey();
        const { epoch: now } = useHeldSecretsStore.getState();

        return { epoch: now, isCurrent: () => getChatKey() === chatKey && useHeldSecretsStore.getState().epoch === now, threadId };
    }, [getChatKey, threadId]);

    /** A pasted text as the draft may have it, and the tokens in it. `before` is the draft's text before the place it goes to. */
    const holdPaste = useCallback(
        (pasted: string, before: string): { text: string; tokens: string[] } => {
            if (!isEnabled) {
                return { text: pasted, tokens: [] };
            }

            const { ids, text } = useHeldSecretsStore.getState().hold(pasted, before);

            return { text, tokens: ids.map((id) => secretToken(id)) };
        },
        [isEnabled],
    );

    /** The draft with every secret in it held, the typed ones included: before a review, and before its text becomes a file. */
    const holdDraft = useCallback((): string => {
        const draft = useChatUIStore.getState().composerText;

        if (!isEnabled) {
            return draft;
        }

        const { text } = useHeldSecretsStore.getState().hold(draft);

        if (text !== draft) {
            setText(text);
        }

        return text;
    }, [isEnabled, setText]);

    /** Opens the review of every secret in the draft; false when it has none that is not decided already. */
    const open = useCallback(
        (press?: SecretReview["press"]): boolean => {
            const ids = secretTokenIds(holdDraft());

            if (ids.length === 0) {
                return false;
            }

            const secrets = heldSecretsOf(ids);

            setReview({ ...here(), missing: ids.filter((id) => secrets.every((secret) => secret.id !== id)), ...(press !== undefined && { press }), secrets });

            return true;
        },
        [here, holdDraft],
    );

    /** True when the draft still names a secret: the press waits for the review, which is now open. */
    const holdsSend = useCallback(
        (held: HeldPress): boolean => {
            if (!isEnabled || secretTokenIds(useChatUIStore.getState().composerText).length === 0) {
                return false;
            }

            return open({ held });
        },
        [isEnabled, open],
    );

    /** One secret is decided. The draft is read as it is now: the person may have kept typing. Returns what took the token's place. */
    const settle = useCallback(
        (id: string, replacement: "typed" | { line: string }): string => {
            const [secret] = heldSecretsOf([id]);
            const text = replacement === "typed" ? (secret?.value ?? "") : replacement.line;
            const store = useHeldSecretsStore.getState();

            store.settle(text);
            store.release(id);
            setText(settleSecretToken(useChatUIStore.getState().composerText, id, text));

            return text;
        },
        [setText],
    );

    // A typed value leaves the draft only when the shared detector reads it as a secret: a short header value such as `42` would
    // otherwise take every `42` of the message with it.
    const attached = useCallback(
        (line: string, value: string): void => {
            // Saved, but the draft on screen is another chat's by now: the line does not go there.
            if (attaching?.isCurrent() !== true) {
                return;
            }

            useHeldSecretsStore.getState().settle(line);
            setText(withSecretLine(useChatUIStore.getState().composerText, containsSecret(value) ? [value, value.trim()] : [], line));
            setAttaching(null);
        },
        [attaching, setText],
    );
    const openAttach = useCallback((): void => setAttaching(here()), [here]);
    const closeAttach = useCallback((): void => setAttaching(null), []);
    const openReview = useCallback((): void => {
        open();
    }, [open]);
    const closeReview = useCallback((): void => setReview(null), []);

    return {
        attached,
        closeAttach,
        closeReview,
        holdDraft,
        holdPaste,
        holdsSend,
        isAttaching: attaching !== null,
        isEnabled,
        openAttach,
        openReview,
        /** Opens the review again when something in the draft is still undecided; false when nothing is. */
        reopenReview: open,
        review,
        settle,
    };
};
