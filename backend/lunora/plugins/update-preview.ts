/**
 * What the update preview tells the person about each child: its kind and title, and, where the action is not the obvious one,
 * why. It only describes the plan `diffUpdate` made; it never changes it, so the plan stays what `updatePlugin` applies.
 * Nothing here holds a secret: a new webhook is flagged, its secret is issued once when the update runs.
 */
import type { PlanEntry } from "../skills/bundle-plan";
import type { ChildKind, UpdateAction } from "./logic";

/** The installed child, as `loadInstalledForUpdate` reads it. */
export interface PreviewChild {
    /** A trigger's stored cron expression and time zone; empty for any other kind. */
    cronExpression: string;
    currentHash: string;
    entryKey: string;
    /** A group chat that has a message or a pin: an update that drops it keeps it. */
    hasMessages: boolean;
    /** A rated skill: removal always keeps it, so an update that drops it detaches it instead of deleting it. A group chat that uses it is not counted: the apply decides that. */
    keptOnRemoval: boolean;
    kind: ChildKind;
    /** A group chat the owner shared privately: an update that drops it keeps it, as it keeps one with messages. */
    sharedPrivately: boolean;
    timezone: string;
    title: string;
    triggerType: string;
    /** A webhook trigger's stored signature scheme; empty for any other. */
    webhookScheme: string;
}

export interface ScheduleChange {
    from: { cron: string; timezone: string };
    to: { cron: string; timezone: string };
}

export interface PreviewStep {
    action: UpdateAction;
    entryKey: string;
    kind: ChildKind;
    /** True when the step makes a webhook with a new URL; its secret is shown once, after the update. */
    newWebhook?: boolean;
    reason?: string;
    schedule?: ScheduleChange;
    title: string;
}

const describeSchedule = (value: { cron: string; timezone: string }): string => `${value.cron} (${value.timezone || "your time zone"})`;

const describeStep = (
    step: { action: UpdateAction; entryKey: string },
    entries: ReadonlyArray<PlanEntry>,
    children: ReadonlyArray<PreviewChild>,
): PreviewStep => {
    const entry = entries.find((candidate) => candidate.key === step.entryKey);
    const child = children.find((candidate) => candidate.entryKey === step.entryKey);
    const removal = step.action === "delete" || step.action === "detach";
    // A removal names the installed child; every other step names what the new file has.
    const kind = (removal ? child?.kind : (entry?.kind ?? child?.kind)) ?? "skill";
    const title = (removal ? child?.title : entry?.title) || child?.title || entry?.title || step.entryKey;
    const replaced = child !== undefined && entry !== undefined && child.kind !== entry.kind;
    const reasons: string[] = [];
    const result: PreviewStep = { action: step.action, entryKey: step.entryKey, kind, title };
    const planned = entry?.plan;

    switch (step.action) {
        case "create": {
            if (replaced) {
                reasons.push(`It replaces the ${child.kind} that had this key.`);
            }

            if (planned?.kind === "trigger" && planned.create.type === "webhook") {
                result.newWebhook = true;
                reasons.push("A new webhook: it gets a new URL, and its secret is shown once after the update.");
            }

            break;
        }
        case "delete": {
            if (child?.kind === "group" && (child.hasMessages || child.sharedPrivately)) {
                reasons.push("Kept and taken out of the plugin while it has messages or pins or is shared, else deleted.");
            } else if (child?.kind === "skill" && child.keptOnRemoval) {
                reasons.push("Kept as yours and taken out of the plugin while it has ratings or a group chat uses it, else removed.");
            } else if (child?.kind === "skill" && !replaced) {
                reasons.push("Removed, unless a group chat still uses it then.");
            } else if (replaced) {
                reasons.push(`Removed: the new version has a ${entry.kind} under this key.`);
            } else if (child?.kind === "group") {
                reasons.push("Deleted: the new version drops it, and it has no messages or pins.");
            }

            break;
        }
        case "detach": {
            reasons.push(
                replaced
                    ? `Kept as yours and taken out of the plugin: you edited it, and the new version has a ${entry.kind} under this key.`
                    : "Kept as yours and taken out of the plugin: you edited it, and the new version drops it.",
            );

            break;
        }
        case "keep-edited": {
            if (child?.currentHash === "missing") {
                reasons.push("Kept as it is: its row was deleted.");
            } else if (child?.currentHash === "shared") {
                reasons.push("Kept as it is: you shared it, so it counts as edited.");
            } else {
                reasons.push("Kept as it is: you edited it.");
            }

            break;
        }
        case "update": {
            if (planned?.kind === "group") {
                reasons.push("Rewritten in place. Its messages and pins stay.");
            } else if (planned?.kind === "trigger") {
                const to = planned.create;
                const toScheme = to.webhookSignatureScheme ?? "timestamped";

                if (child && child.triggerType !== "" && child.triggerType !== to.type) {
                    reasons.push(`Its type changes from ${child.triggerType} to ${to.type}.`);
                }

                if (to.type === "webhook" && child && (child.triggerType !== "webhook" || child.webhookScheme !== toScheme)) {
                    result.newWebhook = true;
                    reasons.push(
                        child.triggerType === "webhook"
                            ? "Its signature scheme changes, so it is replaced by a new webhook with a new URL and a secret shown once."
                            : "It becomes a new webhook with a new URL and a secret shown once.",
                    );
                }

                if (child && to.type === "schedule" && child.triggerType === "schedule") {
                    const from = { cron: child.cronExpression, timezone: child.timezone };
                    const next = { cron: to.cronExpression ?? "", timezone: to.timezone?.trim() ?? "" };

                    if (from.cron !== next.cron || from.timezone !== next.timezone) {
                        result.schedule = { from, to: next };
                        reasons.push(`Its schedule changes from ${describeSchedule(from)} to ${describeSchedule(next)}.`);
                    }
                }

                reasons.push("It is switched off after the update, and you turn it on again.");
            }

            break;
        }
        default: {
            break;
        }
    }

    if (reasons.length > 0) {
        result.reason = reasons.join(" ");
    }

    return result;
};

/** The preview of each step of `plan`, and, for a downgrade, the children it replaces or removes. */
export const describeUpdate = (
    plan: ReadonlyArray<{ action: UpdateAction; entryKey: string }>,
    entries: ReadonlyArray<PlanEntry>,
    installed: ReadonlyArray<PreviewChild>,
    downgrade: boolean,
): { plan: PreviewStep[]; replaces: PreviewStep[] } => {
    const steps = plan.map((step) => describeStep(step, entries, installed));

    return {
        plan: steps,
        // Every delete is listed: what keeps a child (messages, pins, ratings, a chat using a skill) can change before the update runs.
        replaces: downgrade ? steps.filter((step) => step.action === "update" || step.action === "delete") : [],
    };
};

/** Entry keys counted by kind (`skill:`, `trigger:`, `group:`), for the counts-only event of an action. */
export const countKinds = (keys: ReadonlyArray<string>): { groupChats: number; skills: number; triggers: number } => {
    return {
        groupChats: keys.filter((key) => key.startsWith("group:")).length,
        skills: keys.filter((key) => key.startsWith("skill:")).length,
        triggers: keys.filter((key) => key.startsWith("trigger:")).length,
    };
};
