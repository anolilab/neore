"use client";

/**
 * What can be done with a message, as one list: each entry has an id, a name and an icon, and is drawn either as a row of the message's menu or,
 * for the ones the person picked (`preferences.quickEntries`), as a button under the message.
 */
import { useLingui } from "@lingui/react/macro";
import { MessageAction } from "@neore/ui/components/ai-elements/message";
import { DropdownMenuItem } from "@neore/ui/components/dropdown-menu";
import type { Icon } from "@phosphor-icons/react";
import {
    ArrowUUpLeftIcon,
    BrainIcon,
    ClockCounterClockwiseIcon,
    DownloadSimpleIcon,
    FileTextIcon,
    FlaskIcon,
    GitBranchIcon,
    ImageIcon,
    LinkIcon,
    ListChecksIcon,
    MicrophoneIcon,
    PencilSimpleIcon,
    PushPinIcon,
    SpeakerHighIcon,
    TranslateIcon,
    VideoCameraIcon,
} from "@phosphor-icons/react";
import type { FC } from "react";
import { createContext, use } from "react";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

export type MessageRole = "prompt" | "reply";

const ENTRY_ICONS = {
    copyPlain: FileTextIcon,
    download: DownloadSimpleIcon,
    edit: PencilSimpleIcon,
    evalCase: FlaskIcon,
    fork: GitBranchIcon,
    image: ImageIcon,
    memories: BrainIcon,
    pin: PushPinIcon,
    promptLink: LinkIcon,
    readAloud: SpeakerHighIcon,
    restoreFiles: ClockCounterClockwiseIcon,
    restoreInput: ArrowUUpLeftIcon,
    select: ListChecksIcon,
    translate: TranslateIcon,
    video: VideoCameraIcon,
    voice: MicrophoneIcon,
} satisfies Record<string, Icon>;

export type EntryId = keyof typeof ENTRY_ICONS;

/** The entries of each kind of message, in the menu's order; a line stands between two groups. */
export const ENTRY_GROUPS: Record<MessageRole, ReadonlyArray<ReadonlyArray<EntryId>>> = {
    prompt: [
        ["copyPlain", "download", "promptLink", "pin", "select"],
        ["restoreInput", "restoreFiles"],
    ],
    reply: [
        ["copyPlain", "download", "pin", "select"],
        ["fork", "edit", "readAloud", "translate"],
        ["image", "video", "voice"],
        ["memories", "evalCase"],
    ],
};

/** How many a person can put beside the two that always stand there: more would push the model and the time out of the row. */
export const MAX_QUICK_ENTRIES = 4;

export const useEntryNames = (): Record<EntryId, string> => {
    const { t } = useLingui();

    return {
        copyPlain: t`Copy as plain text`,
        download: t`Download as Markdown`,
        edit: t`Edit`,
        evalCase: t`Save as eval case`,
        fork: t`Fork conversation`,
        image: t`Generate image`,
        memories: t`Memories used`,
        pin: t`Pin message`,
        promptLink: t`Copy prompt link`,
        readAloud: t`Read aloud`,
        restoreFiles: t`Restore files to before this turn`,
        restoreInput: t`Restore to input`,
        select: t`Select messages to forward`,
        translate: t`Translate`,
        video: t`Generate video`,
        voice: t`Generate voice`,
    };
};

export const entryIcon = (id: EntryId): Icon => ENTRY_ICONS[id];

/** The picked ones in the menu's order. What is stored may name an entry an older or newer version has: that one is left out. */
export const quickEntriesOf = (stored: ReadonlyArray<string> | undefined, role: MessageRole): EntryId[] =>
    ENTRY_GROUPS[role]
        .flat()
        .filter((id) => stored?.includes(id) === true)
        .slice(0, MAX_QUICK_ENTRIES);

/** The entries the person put under this kind of message, on this device. */
export const useQuickEntries = (role: MessageRole): EntryId[] => {
    const stored = useUIStateStore((state) => state.preferences.quickEntries?.[role]);

    return quickEntriesOf(stored, role);
};

/** Where an entry is drawn. */
export const EntryPlaceContext = createContext<"bar" | "menu">("menu");

/** One entry: a row in the menu, a button with its name as the tooltip in the bar. */
export const MessageEntry: FC<{ icon?: Icon; id: EntryId; label?: string; onClick: () => void }> = ({ icon, id, label, onClick }) => {
    const names = useEntryNames();
    const place = use(EntryPlaceContext);
    const EntryIcon = icon ?? ENTRY_ICONS[id];
    const name = label ?? names[id];

    if (place === "bar") {
        return (
            <MessageAction data-entry={id} onClick={onClick} tooltip={name}>
                <EntryIcon aria-hidden="true" className="size-4" />
            </MessageAction>
        );
    }

    return (
        <DropdownMenuItem onClick={onClick}>
            <EntryIcon aria-hidden="true" className="size-4" />
            {name}
        </DropdownMenuItem>
    );
};
