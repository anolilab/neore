import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";
import { useState } from "react";

import type { MemoryItemData } from "@/features/settings/components/personalization/memory-item";
import MemoryItem from "@/features/settings/components/personalization/memory-item";

import Answer from "./answer";
import focusSection from "./focus-section";

/** 10:00 UTC: the same day from Honolulu to Auckland, so the server and the browser write the same date. */
const LEARNED = Date.UTC(2026, 10, 3, 10);

/** The settings' own rows are small print: here, text to read and buttons for a finger. No CSS `zoom`: it puts the type menu in the wrong place. */
const LARGER =
    "[&_[class*='text-[10px]']]:text-[0.8125rem] lg:[&_[class*='text-[10px]']]:text-xs [&_button]:min-h-8 [&_button]:min-w-8 pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11 [&_li>p]:text-lg [&_svg]:size-4";

const MemoryAnswer: FC = () => {
    const { t } = useLingui();
    const samples = (): MemoryItemData[] => {
        const shared = { createdAt: LEARNED, fromBot: false, hasEvidence: false, lastConfirmedAt: LEARNED, source: "auto" };

        return [
            { ...shared, _id: "home", memory: t`I live in Berlin.`, pinned: false, type: "identity" },
            { ...shared, _id: "style", memory: t`Keep answers short, and show the code first.`, pinned: true, type: "preference" },
            { ...shared, _id: "work", memory: t`We launch the new billing page in January.`, pinned: false, type: "context" },
        ];
    };
    const [memories, setMemories] = useState<MemoryItemData[]>(samples);

    const change = (memoryId: string, changes: Partial<MemoryItemData>) => {
        setMemories((current) => current.map((memory) => (memory._id === memoryId ? { ...memory, ...changes } : memory)));
    };

    return (
        <Answer
            id="memory"
            question={t`Will it remember me?`}
            reply={
                <p>
                    {t`Tell it something once, and later chats know it. You can read, change and delete every memory, like these three. Memory is off until you turn it on.`}
                </p>
            }
            split
        >
            <div className="surface-flat rounded-xl px-5 py-2 sm:px-6">
                {memories.length > 0 ? (
                    <ul className={LARGER}>
                        {memories.map((memory) => (
                            <MemoryItem
                                busy={false}
                                key={memory._id}
                                memory={memory}
                                onDelete={(memoryId: string) => setMemories((current) => current.filter((entry) => entry._id !== memoryId))}
                                onSave={(memoryId: string, { dates, memory: text, type }) => {
                                    change(memoryId, { ...dates, ...(text !== undefined && { memory: text }), ...(type !== undefined && { type }) });
                                }}
                                onTogglePin={(memoryId: string, pinned: boolean) => change(memoryId, { pinned })}
                                relativeTime={() => t`today`}
                            />
                        ))}
                    </ul>
                ) : (
                    <div className="flex flex-wrap items-center justify-between gap-4 py-4">
                        <p>{t`Nothing left to remember.`}</p>
                        <Button
                            autoFocus
                            onClick={() => {
                                setMemories(samples());
                                // This button goes away with the click.
                                focusSection("memory");
                            }}
                            size="xl"
                            variant="outline"
                        >
                            {t`Bring them back`}
                        </Button>
                    </div>
                )}
            </div>
        </Answer>
    );
};

export default MemoryAnswer;
