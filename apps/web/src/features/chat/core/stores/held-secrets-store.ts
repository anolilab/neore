import type { HeldSecret } from "@neore/ai/utils";
import { holdSecrets, secretTokenIds } from "@neore/ai/utils";
import { create } from "zustand";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { onSessionSwitchClear } from "@/features/chat/split/composer-drafts";

/** The longest text read for secrets: a second or so of work. A paste over it can only become a file, and the person is told it was not read. */
export const MAX_SECRET_SCAN_CHARS = 1_000_000;

/**
 * The decided texts that still count: those the draft on screen holds. A decision is about one message, so once it is sent, or another
 * chat's draft is up, the same key is asked about again.
 */
const decidedInDraft = (settled: ReadonlyArray<string>): string[] => {
    const { composerText } = useChatUIStore.getState();

    return settled.filter((text) => composerText.includes(text));
};

interface HeldSecretsState {
    /**
     * Says who is signed in here. Another account than the one before, as after a switch in another tab, which runs none of this tab's
     * own sign-out, clears everything.
     */
    claim: (account: string) => void;
    clear: () => void;
    /** Moves with every `clear`: work that began for one account stops when it does. */
    epoch: number;

    /**
     * `text` with a token for each secret in it. The values are kept here, under the tokens' ids. `before` is the draft's text right
     * before the place `text` goes to: a label there can make a value a secret. A text over `MAX_SECRET_SCAN_CHARS` comes back unread.
     */
    hold: (text: string, before?: string) => { ids: string[]; text: string };
    /** The account the values belong to, once one has claimed the store. */
    owner: string | undefined;
    release: (id: string) => void;
    /** The values by id. */
    secrets: Readonly<Record<string, string>>;
    /** Remembers a text the person decided about (the line of a saved key, a value put back as typed), so it is not held again. */
    settle: (text: string) => void;
    settled: ReadonlyArray<string>;
}

/** How much of the text before a paste is read for a label. */
const CONTEXT_CHARS = 500;

/** A number from 0 up to 1, from the browser's cryptographic source: an id says nothing about the ones before it. */
const random = (): number => (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) / 2 ** 32;

/**
 * The secrets taken out of the composer's drafts, in this tab's memory only: no storage, no devtools, nothing synced. A draft holds
 * a token for each (`held-secrets.ts` in `@neore/ai/utils`), so a draft that is stored, parked, queued or restored never holds a
 * value, and after a reload its tokens have none left. All of it goes when the account changes or the session ends.
 */
export const useHeldSecretsStore = create<HeldSecretsState>()((set, get) => {
    onSessionSwitchClear((phase) => {
        if (phase === "after") {
            get().clear();
        }
    });

    // A sent message, or an emptied draft, ends what was decided for it: a value sent as typed does not stay in memory.
    useChatUIStore.subscribe((state) => {
        if (state.composerText === "" && get().settled.length > 0) {
            set({ settled: [] });
        }
    });

    return {
        claim: (account) => {
            if (get().owner !== undefined && get().owner !== account) {
                get().clear();
            }

            set({ owner: account });
        },
        clear: () => set({ epoch: get().epoch + 1, secrets: {}, settled: [] }),
        epoch: 0,
        hold: (text, before) => {
            if (text.length > MAX_SECRET_SCAN_CHARS) {
                return { ids: [], text };
            }

            const { held, text: safe } = holdSecrets(text, {
                before: before?.slice(-CONTEXT_CHARS),
                random,
                settled: decidedInDraft(get().settled),
                takenIds: Object.keys(get().secrets),
            });

            if (held.length > 0) {
                set({ secrets: { ...get().secrets, ...Object.fromEntries(held.map(({ id, value }) => [id, value])) } });
            }

            return { ids: held.map(({ id }) => id), text: safe };
        },
        owner: undefined,
        release: (id) => {
            const others = Object.entries(get().secrets).filter(([held]) => held !== id);

            set({ secrets: Object.fromEntries(others) });
        },
        secrets: {},
        settle: (text) => {
            if (text === "") {
                return;
            }

            const { settled } = get();
            // While a token stands in the draft, a decided text may be in what is under it: dropped now, it would be asked about for ever.
            const stillCounting = secretTokenIds(useChatUIStore.getState().composerText).length > 0 ? settled : decidedInDraft(settled);

            set({ settled: [...stillCounting.filter((other) => other !== text), text] });
        },
        settled: [],
    };
});

/** Whether `text` holds a secret the person has not decided about, at that place of the draft. Keeps nothing. */
export const wouldHold = (text: string, before = ""): boolean =>
    text.length <= MAX_SECRET_SCAN_CHARS &&
    holdSecrets(text, { before: before.slice(-CONTEXT_CHARS), random, settled: decidedInDraft(useHeldSecretsStore.getState().settled) }).held.length > 0;

/** The held secret behind each of `ids`; an id without one (its value went with a reload) is left out. */
export const heldSecretsOf = (ids: ReadonlyArray<string>): HeldSecret[] => {
    const { secrets } = useHeldSecretsStore.getState();

    return ids.flatMap((id) => (secrets[id] === undefined ? [] : [{ id, value: secrets[id] }]));
};
