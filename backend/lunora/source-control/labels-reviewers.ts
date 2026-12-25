/**
 * Changing the labels and reviewers of a pull request: what a change may hold before the host is asked, sending it in parts where the
 * host has no one call for all of it, and telling what the host did not take. A host may pass over a change without a word (a tier
 * that allows one reviewer, a person without access), so the state it answers afterwards is what counts, never what was asked for.
 */
import type { HostCapabilityKey } from "./capabilities";
import { isHostCapabilityAvailable } from "./capabilities";
import type { HostDriver } from "./driver";
import { HostApiError } from "./origin-fetch";
import type { HostTokenOutcome } from "./host-token";
import type { LabelsAndReviewers, LabelsAndReviewersChange, PullRequestRef } from "./types";
import type { WriteOutcome } from "./write-host";
import { writeToHost } from "./write-host";

/** Labels one change may add, and as many it may take away. */
export const MAX_LABELS_PER_CHANGE = 20;
/** Longest name a label has on any host. */
export const LABEL_MAX_CHARS = 255;

const lower = (name: string): string => name.toLowerCase();

/** What the change needs the host to offer. */
const capabilitiesOf = (change: LabelsAndReviewersChange): HostCapabilityKey[] => [
    ...(change.addLabels.length + change.removeLabels.length > 0 ? (["labels.edit"] as const) : []),
    ...(change.addReviewers.length > 0 ? (["reviewers.request"] as const) : []),
    ...(change.removeReviewers.length > 0 ? (["reviewers.remove"] as const) : []),
];

/** Why this change is not sent, or `null`. Asked before any token is read. */
export const problemWith = (driver: HostDriver, change: LabelsAndReviewersChange): string | null => {
    const { reviewers: maxReviewers } = driver.view.limits;
    const labels = [...change.addLabels, ...change.removeLabels];
    const logins = [...change.addReviewers, ...change.removeReviewers];

    if (labels.length + logins.length === 0) {
        return "Nothing to change";
    }

    if (driver.changeLabelsAndReviewers === undefined || capabilitiesOf(change).some((key) => !isHostCapabilityAvailable(driver.view.capabilities, key))) {
        return "This host does not offer that";
    }

    if ([change.addLabels, change.removeLabels].some((names) => names.length > MAX_LABELS_PER_CHANGE)) {
        return `Change at most ${String(MAX_LABELS_PER_CHANGE)} labels at a time`;
    }

    if ([change.addReviewers, change.removeReviewers].some((names) => names.length > maxReviewers)) {
        return `Change at most ${String(maxReviewers)} reviewers at a time`;
    }

    if (labels.some((label) => label.trim() === "" || label.length > LABEL_MAX_CHARS)) {
        return "A label needs a name";
    }

    // Someone listed already can be a group, whose name is no login: only a name to add is checked.
    const badLogin = change.addReviewers.find((login) => !driver.isReviewerLogin(login));

    return badLogin === undefined ? null : `"${badLogin}" is not a valid login`;
};

/** The names of the change that the host's own state does not show. */
export const notAppliedOf = (change: LabelsAndReviewersChange, state: LabelsAndReviewers): string[] => {
    const labels = new Set(state.labels.map((name) => lower(name)));
    const reviewers = new Set(state.reviewers.map((name) => lower(name)));

    return [
        ...change.addLabels.filter((name) => !labels.has(lower(name))),
        ...change.removeLabels.filter((name) => labels.has(lower(name))),
        ...change.addReviewers.filter((name) => !reviewers.has(lower(name))),
        ...change.removeReviewers.filter((name) => reviewers.has(lower(name))),
    ];
};

/**
 * Runs the parts of one change, one after another. A refusal of the first is the refusal of the change, since nothing was written; one
 * of a later part leaves the parts before it standing, so it is answered with its reason and the rest still runs. Any other failure of
 * a later part (the host limits requests, does not answer) ends as unconfirmed: said plainly, it would read as nothing changed.
 */
export const sendInParts = async (parts: ReadonlyArray<() => Promise<void>>): Promise<string | undefined> => {
    let refusal: string | undefined;
    let isWritten = false;

    for (const part of parts) {
        try {
            await part();
            isWritten = true;
        } catch (error) {
            if (!isWritten) {
                throw error;
            }

            const isRefusal = error instanceof HostApiError && !error.unconfirmed && !error.rateLimited && error.status >= 400 && error.status < 500;

            if (!isRefusal) {
                throw new HostApiError("A part of the change was made, and the rest could not be confirmed", 0, false, { unconfirmed: true });
            }

            refusal ??= error.detail ?? error.message;
        }
    }

    return refusal;
};

/** Sends a change {@link problemWith} had nothing against, and says what of it the host's own state does not show. */
export const sendLabelsAndReviewers = async (
    driver: HostDriver,
    token: HostTokenOutcome,
    ref: PullRequestRef,
    change: LabelsAndReviewersChange,
): Promise<WriteOutcome<LabelsAndReviewers & { notApplied: string[] }>> =>
    await writeToHost(driver, token, async (request) => {
        const state = await driver.changeLabelsAndReviewers?.(request, ref, change);

        if (state === undefined) {
            throw new HostApiError("This host does not offer that", 422);
        }

        return { ...state, notApplied: notAppliedOf(change, state) };
    });
