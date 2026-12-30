/**
 * What a Diagnostics page on another device of the person is answered (`acp_usage_read`, `acp_usage_stop`): the same view the page on this computer gets, made to fit what the
 * backend keeps for the minute it waits there. The core signs only this closed document (`device-core/src/acp_usage.rs`), and nothing here keeps or logs it.
 */
import type { StopOutcome } from "./stop";
import type { UsageNow, UsagePast } from "./view";

/** What the backend takes (`OUTPUT_MAX_BYTES` in the core). */
const MAX_BYTES = 64 * 1024;
const MAX_NAME_CHARS = 64;
/** How many programs of each session are named, when all are too many. */
const PROGRAMS_NAMED = [Infinity, 40, 20, 10, 5, 2, 0];

/** The core signs no name with a separator in it, which would look like a path. */
// eslint-disable-next-line no-control-regex -- control characters are what is being replaced
const nameOf = (name: string): string => [...name.replaceAll(/[\u{0}-\u{1F}\u{7F}-\u{9F}/\\]/gu, "_")].slice(0, MAX_NAME_CHARS).join("");

/** A share to a hundredth of a percent, everything else whole: more says nothing on a page and makes each answer longer. */
const shortened = (key: string, value: unknown): unknown => {
    if (typeof value === "number") {
        return key === "cpu" || key === "used" ? Math.round(value * 10_000) / 10_000 : Math.round(value);
    }

    return typeof value === "string" && (key === "name" || key === "agentName") ? nameOf(value) : value;
};

const written = (view: UsageNow | UsagePast): string => JSON.stringify(view, shortened);

/** The heaviest of the programs, whose sums stay whole beside them. */
const named = <T extends { programs: { memoryKb: number }[] }>(group: T, most: number): T => {
    return { ...group, programs: group.programs.toSorted((left, right) => right.memoryKb - left.memoryKb).slice(0, most) };
};

/** Shorter and shorter forms of a view: fewer programs named, or only the latest slow times. */
// eslint-disable-next-line func-style -- a generator
function* formsOf(view: UsageNow | UsagePast): Generator<UsageNow | UsagePast> {
    if (view.kind === "now") {
        for (const most of PROGRAMS_NAMED) {
            yield { ...view, app: named(view.app, most), sessions: view.sessions.map((session) => named(session, most)) };
        }

        return;
    }

    for (let most = view.slow.length; most > 0; most = Math.floor(most / 2)) {
        yield { ...view, slow: view.slow.slice(-most) };
    }

    yield { ...view, slow: [] };
}

export const remoteDocument = (view: UsageNow | UsagePast): string => {
    for (const form of formsOf(view)) {
        const text = written(form);

        if (Buffer.byteLength(text) <= MAX_BYTES) {
            return text;
        }
    }

    throw new Error("too_long");
};

export const stopDocument = (outcome: StopOutcome): string => JSON.stringify({ kind: "stop", outcome });
