import { useLingui } from "@lingui/react/macro";
import { Avatar, AvatarFallback, AvatarGroup, AvatarGroupCount, AvatarImage } from "@neore/ui/components/avatar";
import { UsersIcon } from "@phosphor-icons/react";

import type { ThreadParticipants } from "./types";

/** Faces a row shows; the rest are a "+n". */
const FACES_SHOWN = 2;

const UNSAFE_CHARACTERS = /[\\\s\p{Cc}]/u;
const INLINE_IMAGE = /^data:image\/(?:png|jpe?g|webp|gif);base64,/iu;

/**
 * A grantee's picture is theirs to choose, and loading it from another host would tell that host the owner's address, which the
 * share dialog never does. Profile pictures uploaded in the app are stored inline (`data:image/…`), so only those, and paths on this
 * origin, load; anything else (a sign-in provider's host included) gets the generated face.
 */
export const isOwnAvatarSource = (source: string): boolean => {
    if (INLINE_IMAGE.test(source)) {
        return true;
    }

    // A backslash, tab, CR or LF can turn "/…" into another host once a browser has normalised it.
    if (UNSAFE_CHARACTERS.test(source)) {
        return false;
    }

    try {
        const parsed = new URL(source, globalThis.location.origin);

        return parsed.origin === globalThis.location.origin && (parsed.protocol === "http:" || parsed.protocol === "https:");
    } catch {
        return false;
    }
};

/** The names of the people in a chat, worded for its label and its tooltip. */
export const useSharedWithLabel = (participants: ThreadParticipants | undefined): string | undefined => {
    const { i18n, t } = useLingui();

    if (participants === undefined) {
        return undefined;
    }

    const hidden = participants.count - participants.people.length;
    const names = participants.people.map((person) => person.name || t`Someone`);

    // Not every grant was read: the names known are not the whole list.
    if (participants.coverage !== "complete") {
        names.push(t`more people`);
    } else if (hidden > 0) {
        names.push(t`${hidden} more`);
    }

    const nameList = new Intl.ListFormat(i18n.locale, { style: "long", type: "conjunction" }).format(names);

    return t`Shared with ${nameList}`;
};

interface ThreadParticipantsMarkProps {
    label: string;
    participants: ThreadParticipants;
}

/** The people a chat is shared with, on its row: the shared icon, up to two faces and a "+n" for the rest. The names are in the title's tooltip. */
const ThreadParticipantsMark = ({ label, participants }: ThreadParticipantsMarkProps) => {
    const { i18n } = useLingui();
    const faces = participants.people.slice(0, FACES_SHOWN);
    const rest = Math.max(0, participants.count - faces.length);
    // Exact only when every grant was read; otherwise a floor, written "+n+".
    const isFloor = participants.coverage !== "complete";
    const remainder = `+${rest > 0 ? new Intl.NumberFormat(i18n.locale).format(rest) : ""}${isFloor ? "+" : ""}`.replace("++", "+");

    return (
        <span aria-label={label} className="text-muted-foreground flex shrink-0 items-center gap-1" role="img">
            <UsersIcon aria-hidden="true" className="size-3" />
            <AvatarGroup aria-hidden="true" className="-space-x-1.5">
                {faces.map((person) => (
                    <Avatar className="size-4 after:hidden" key={person.userId}>
                        {person.image && isOwnAvatarSource(person.image) && <AvatarImage alt="" src={person.image} />}
                        <AvatarFallback name={person.name || person.userId} />
                    </Avatar>
                ))}
                {(rest > 0 || isFloor) && (
                    // repo-rule-disable-next-line pixel-text-size -- a count inside a 16px avatar
                    <AvatarGroupCount className="size-4 text-[9px] tabular-nums" dir="ltr">
                        {remainder}
                    </AvatarGroupCount>
                )}
            </AvatarGroup>
        </span>
    );
};

export default ThreadParticipantsMark;
