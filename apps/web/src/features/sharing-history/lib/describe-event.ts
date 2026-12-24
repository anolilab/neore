import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";

export type SharingHistoryPage = ReturnOf<typeof api.sharing_history.functions.listSharingHistory>;
export type SharingHistoryEvent = SharingHistoryPage["page"][number];
export type SharingHistoryPerson = SharingHistoryEvent["actor"];
export type SharingHistoryItemKind = SharingHistoryEvent["itemKind"];

/** The words for the access levels an event can carry: a thread permission, or what an organization's members may do to an item. */
const LEVEL_LABELS: Record<string, MessageDescriptor> = {
    admin: msg`Admin`,
    edit: msg`Can edit`,
    none: msg`Not set`,
    read: msg`Read Only`,
    suggest: msg`Can suggest changes`,
    view: msg`View only`,
    write: msg`Read & Write`,
};

/** What happened, without naming who or what: those are their own lines, so no language has to agree a sentence around a name. */
const EVENT_LABELS: Record<string, MessageDescriptor> = {
    "proposal.accepted": msg`Suggestion accepted`,
    "proposal.expired": msg`Suggestion expired`,
    "proposal.rejected": msg`Suggestion rejected`,
    "proposal.requested": msg`Change suggested`,
    "proposal.stale": msg`Suggestion out of date`,
    "proposal.withdrawn": msg`Suggestion withdrawn`,
    "ruleFile.access_changed": msg`Member access to rule files changed`,
    "skill.access_changed": msg`Member access to a skill changed`,
    "skill.edited_by_other": msg`Skill edited by someone other than its owner`,
    "skill.shared": msg`Skill shared with the organization`,
    "skill.unshared": msg`Skill no longer shared with the organization`,
    "thread.access_changed": msg`Access changed`,
    "thread.access_removed": msg`Access removed`,
    "thread.invite_accepted": msg`Invite accepted`,
    "thread.invite_revoked": msg`Invite revoked`,
    "thread.invited": msg`Invite created`,
    "thread.made_private": msg`Public link turned off`,
    "thread.made_public": msg`Public link turned on`,
    "thread.org_shared": msg`Shared with the organization`,
    "thread.org_unshared": msg`No longer shared with the organization`,
    "thread.snapshot_created": msg`Snapshot link created`,
    "thread.snapshot_revoked": msg`Snapshot link revoked`,
};

/** The kinds the history can be filtered by, in the order the filter lists them. */
export const FILTERABLE_KINDS = Object.keys(EVENT_LABELS);

export const eventLabel = (kind: string): MessageDescriptor => EVENT_LABELS[kind] ?? msg`Sharing changed`;

/** The level before and after, as in "Read Only → Admin"; `undefined` when the event carries no level. */
export const levelChange = (
    event: Pick<SharingHistoryEvent, "levelFrom" | "levelTo">,
    translate: (descriptor: MessageDescriptor) => string,
): string | undefined => {
    if (event.levelTo === undefined) {
        return undefined;
    }

    const word = (level: string): string => {
        const label = LEVEL_LABELS[level];

        return label ? translate(label) : level;
    };

    return event.levelFrom === undefined ? word(event.levelTo) : `${word(event.levelFrom)} → ${word(event.levelTo)}`;
};

export const actorLine = (person: SharingHistoryPerson): MessageDescriptor => {
    switch (person.type) {
        case "deleted": {
            return msg`By a deleted account`;
        }
        case "system": {
            return msg`Done automatically`;
        }
        case "you": {
            return msg`By you`;
        }
        default: {
            const { name } = person;

            // An account can have no name (a sign-up by link sends none); its address is not shown in its place.
            return name ? msg`By ${name}` : msg`By another member`;
        }
    }
};

export const subjectLine = (person: SharingHistoryPerson): MessageDescriptor => {
    switch (person.type) {
        case "deleted": {
            return msg`For a deleted account`;
        }
        case "you": {
            return msg`For you`;
        }
        default: {
            const { name } = person;

            return name ? msg`For ${name}` : msg`For another member`;
        }
    }
};

/** The item's current title when the viewer can still read it, else only what kind of thing it is. */
export const itemLine = (event: Pick<SharingHistoryEvent, "itemKind" | "itemTitle">): MessageDescriptor => {
    const title = event.itemTitle;

    switch (event.itemKind) {
        case "ruleFile": {
            return title === undefined ? msg`A project's rule files` : msg`Rule files: ${title}`;
        }
        case "skill": {
            return title === undefined ? msg`A skill` : msg`Skill: ${title}`;
        }
        default: {
            return title === undefined ? msg`A chat` : msg`Chat: ${title}`;
        }
    }
};
