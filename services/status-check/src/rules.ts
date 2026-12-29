/** What the page says and when it changes its mind. Pure: no clock, no network, no database. */

/** In the order of the page. */
export const PARTS = [
    { id: "site", name: "Website and apps" },
    { id: "chats", name: "Chats and account" },
    { id: "models", name: "AI models" },
    { id: "documents", name: "Reading documents" },
    { id: "browsing", name: "Browsing the web" },
    { id: "knowledge", name: "Knowledge search" },
] as const;

export type PartId = (typeof PARTS)[number]["id"];

/** What one minute's check found. */
export type Reading = "down" | "slow" | "works";

export interface Part {
    id: PartId;
    /** The last readings, oldest first. */
    recent: { at: number; reading: Reading }[];
    /** When `state` began: the first of the readings that changed it. */
    since: number;
    state: Reading | "unknown";
}

export interface Day {
    checked: number;
    day: string;
    down: number;
    part: PartId;
    slow: number;
}

const MINUTE = 60_000;
const CHANGE_AFTER = 3;
/** One missed minute is forgiven. After more, what came before is no longer "in a row". */
const LONGEST_GAP = 2.5 * MINUTE;
/** Without a check for this long, nobody knows the state. */
const SILENT_AFTER = 10 * MINUTE;

const DAYS_SHOWN = 90;

export const dayOf = (time: number): string => new Date(time).toISOString().slice(0, 10);

/** The first day the page still shows. */
export const firstDay = (now: number): string => dayOf(now - (DAYS_SHOWN - 1) * 24 * 60 * MINUTE);

export const newPart = (id: PartId): Part => {
    return { id, recent: [], since: 0, state: "unknown" };
};

const settle = (state: Part["state"], readings: Reading[]): Part["state"] => {
    if (readings.length < CHANGE_AFTER) {
        return state;
    }

    if (readings.every((reading) => reading === "down")) {
        return "down";
    }

    if (readings.every((reading) => reading === "works")) {
        return "works";
    }

    // Mixed. It leaves "works" when no reading was good, and leaves "down" when it answered each time.
    const leaves = state === "down" ? "down" : "works";

    return readings.includes(leaves) ? state : "slow";
};

/** One more minute. Without a reading the checker itself failed, which says nothing about the part. */
export const advance = (part: Part, reading: Reading | undefined, now: number): Part => {
    if (reading === undefined) {
        return part;
    }

    const last = part.recent.at(-1);
    const row = last && now - last.at <= LONGEST_GAP ? part.recent : [];
    const recent = [...row, { at: now, reading }].slice(-CHANGE_AFTER);
    const state = settle(
        part.state,
        recent.map((entry) => entry.reading),
    );

    return { ...part, recent, since: state === part.state ? part.since : (recent[0]?.at ?? now), state };
};

/** `/status.json`. Everyone can read it: state words, times and minutes, nothing else. */
export const publicStatus = (parts: Part[], days: Day[], now: number) => {
    const checks = parts.flatMap(({ recent }) => recent.at(-1)?.at ?? []);

    return {
        checkedAt: checks.length === 0 ? null : new Date(Math.max(...checks)).toISOString(),
        parts: PARTS.map(({ id, name }) => {
            const { recent, since, state } = parts.find((part) => part.id === id) ?? newPart(id);
            const last = recent.at(-1)?.at ?? 0;
            const isKnown = state !== "unknown" && now - last <= SILENT_AFTER;

            return {
                // Only days with a check are listed.
                days: days
                    .filter(({ part }) => part === id)
                    .map(({ checked, day, down, slow }) => {
                        return { checked, day, down, slow };
                    }),
                id,
                name,
                since: isKnown ? new Date(since).toISOString() : null,
                state: isKnown ? state : ("unknown" as const),
            };
        }),
    };
};
