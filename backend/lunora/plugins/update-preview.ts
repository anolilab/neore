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
    /** A skill kept for a reason other than this install's own group chats: it is rated, or a chat outside the install names it. */
    keptApartFromGroups: boolean;
    /** A skill that removal keeps (rated, or named by a group chat): an update that drops it detaches it instead of deleting it. */
    keptOnRemoval: boolean;
    kind: ChildKind;
    /** The entry keys of this install's group chats that name the skill. An update that deletes them no longer holds the skill. */
    namedByGroups: string[];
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
            if (child?.kind === "group" && child.hasMessages) {
                reasons.push("Kept and taken out of the plugin: it has messages or pins.");
            } else if (child?.kind === "skill" && child.keptOnRemoval) {
                reasons.push("Kept as yours and taken out of the plugin: it has ratings or a group chat uses it.");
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

/**
 * Whether removal keeps each skill child once the plan has run: a group chat of the install that the plan deletes (it has no messages
 * or pins) no longer names its skills, because the group is retired before the skill is removed.
 */
const withPlannedRemovals = (plan: ReadonlyArray<{ action: UpdateAction; entryKey: string }>, children: ReadonlyArray<PreviewChild>): PreviewChild[] => {
    const deletedGroups = new Set(
        plan
            .filter((step) => step.action === "delete")
            .map((step) => children.find((child) => child.entryKey === step.entryKey))
            .filter((child) => child?.kind === "group" && !child.hasMessages)
            .map((child) => child!.entryKey),
    );

    return children.map((child) =>
        child.kind === "skill" &&
        child.keptOnRemoval &&
        !child.keptApartFromGroups &&
        child.namedByGroups.length > 0 &&
        child.namedByGroups.every((key) => deletedGroups.has(key))
            ? { ...child, keptOnRemoval: false }
            : child,
    );
};

/** The preview of each step of `plan`, and, for a downgrade, the children it replaces or removes. */
export const describeUpdate = (
    plan: ReadonlyArray<{ action: UpdateAction; entryKey: string }>,
    entries: ReadonlyArray<PlanEntry>,
    installed: ReadonlyArray<PreviewChild>,
    downgrade: boolean,
): { plan: PreviewStep[]; replaces: PreviewStep[] } => {
    const children = withPlannedRemovals(plan, installed);
    const steps = plan.map((step) => describeStep(step, entries, children));
    // A group with messages or pins, or a skill that is rated or used by a group chat, is kept by a delete step, so a downgrade does not replace it.
    const kept = (step: PreviewStep): boolean =>
        children.some(
            (child) => child.entryKey === step.entryKey && (child.kind === "group" ? child.hasMessages : child.kind === "skill" && child.keptOnRemoval),
        );

    return {
        plan: steps,
        replaces: downgrade ? steps.filter((step) => step.action === "update" || (step.action === "delete" && !kept(step))) : [],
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
