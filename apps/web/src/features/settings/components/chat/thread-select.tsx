"use client";

import { useLingui } from "@lingui/react/macro";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";

import { isThreadLocked } from "@/features/chat/thread-list/thread-lock";
import { useCRPC } from "@/lib/lunora/crpc";

const THREAD_CHOICES = 30;

interface ThreadSelectProps {
    id: string;
    onChange: (threadId: string) => void;
    value: string;
}

/**
 * Picks one of the recent chats. Rendered only where a thread is wanted, so the list is fetched only then. A locked chat is listed as a stub with no
 * title, and a routine cannot read one, so it is not a choice for a new source; one already selected keeps its row, so an edit still shows it.
 */
const ThreadSelect: FC<ThreadSelectProps> = ({ id, onChange, value }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data: threads } = useQuery(
        crpc.chat.functions.searchThreads.queryOptions(
            { excludeTemporary: true, paginationOpts: { cursor: null, endCursor: null, numItems: THREAD_CHOICES }, searchQuery: "" },
            { live: false },
        ),
    );
    const choices = (threads?.page ?? []).filter((thread) => !isThreadLocked(thread.lockedAt));
    // A thread the list no longer holds keeps a row of its own, so the trigger names it instead of its id.
    const missing = value !== "" && choices.every((thread) => thread._id !== value);
    const items = [
        ...(missing ? [{ label: t`Selected thread`, value }] : []),
        ...choices.map((thread) => {
            return { label: thread.title || t`Untitled`, value: thread._id };
        }),
    ];

    return (
        <Select items={items} onValueChange={(next) => onChange(next ?? "")} value={value}>
            <SelectTrigger id={id}>
                <SelectValue placeholder={t`Pick a thread`} />
            </SelectTrigger>
            <SelectContent>
                {items.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                        {item.label}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
};

export default ThreadSelect;
