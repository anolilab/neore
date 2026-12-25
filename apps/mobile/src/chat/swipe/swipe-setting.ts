import { createSerialQueue } from "@/lib/serial-queue";

export const SWIPE_CHOICES = ["none", "snooze", "archive", "delete"] as const;

export type SwipeChoice = (typeof SWIPE_CHOICES)[number];

export type SwipeSide = "left" | "right";

/** What a swipe of a chat's row does, by the way the finger moves. */
export type SwipeActions = Readonly<Record<SwipeSide, SwipeChoice>>;

export const DEFAULT_SWIPE_ACTIONS: SwipeActions = { left: "archive", right: "snooze" };

/** The key in the phone's secure store, where the app keeps its settings. */
const SWIPE_KEY = "neore.swipe-actions";

interface Store {
    getItem: (key: string) => Promise<string | null>;
    setItem: (key: string, value: string) => Promise<void>;
}

const isChoice = (value: unknown): value is SwipeChoice => SWIPE_CHOICES.includes(value as SwipeChoice);

/** A stored value this version does not know (an older or newer app wrote it) falls back for its side only. */
const parse = (stored: string | null): SwipeActions => {
    if (stored === null) {
        return DEFAULT_SWIPE_ACTIONS;
    }

    const [left, right] = stored.split(",", 2);

    return { left: isChoice(left) ? left : DEFAULT_SWIPE_ACTIONS.left, right: isChoice(right) ? right : DEFAULT_SWIPE_ACTIONS.right };
};

/**
 * The swipe actions, kept in the phone's store and shared by the list and Settings: the list follows a change at once. The defaults
 * hold until the store has answered, and when it cannot be read: a swipe deletes only for a person who chose that, and is asked even then.
 */
export const createSwipeSetting = (store: Store) => {
    const inOrder = createSerialQueue();
    const listeners = new Set<() => void>();
    let current = DEFAULT_SWIPE_ACTIONS;
    let loading: Promise<void> | undefined;
    // A choice made while the stored one was still being read is the newer one.
    let isChosen = false;

    const publish = (next: SwipeActions) => {
        current = next;

        for (const listener of listeners) {
            listener();
        }
    };

    return {
        get: (): SwipeActions => current,

        /** Reads the stored choice, once however often it is asked; a failed read is tried again the next time. */
        load: async (): Promise<void> => {
            loading ??= inOrder(async () => {
                const stored = parse(await store.getItem(SWIPE_KEY));

                if (!isChosen) {
                    publish(stored);
                }
            });

            try {
                await loading;
            } catch (error) {
                loading = undefined;

                throw error;
            }
        },

        /** Applies the choice at once and stores it; one that cannot be stored is taken back. */
        set: async (side: SwipeSide, choice: SwipeChoice): Promise<void> => {
            const before = current;
            const next = { ...current, [side]: choice };

            isChosen = true;
            publish(next);

            try {
                await inOrder(async () => await store.setItem(SWIPE_KEY, `${next.left},${next.right}`));
            } catch (error) {
                publish(before);

                throw error;
            }
        },
        subscribe: (listener: () => void): () => void => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
    };
};
