"use client";

import { useLingui } from "@lingui/react/macro";
import { SETTLE_DAYS, settleDaysOf } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Switch } from "@neore/ui/components/switch";
import { Textarea } from "@neore/ui/components/textarea";
import type { FC } from "react";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { useUpdateUserSettings, useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";

const LINE_BREAK_RE = /\r?\n/;

/** Off, then the presets. Anything else the server refuses (7-365 whole days). */
const AUTO_ARCHIVE_DAYS = [0, 30, 90, 180, 365] as const;

const SETTLE_CHOICES = [0, ...SETTLE_DAYS] as const;

/**
 * Chat lifecycle controls, mounted in the chat retention card: temporary chats
 * by default, settling and auto-archiving idle chats, and the web search domain blocklist. Each save is a
 * plain `updateUserSettings`; "off" is sent as `false` / `0` / `[]`, never
 * `undefined`, because the server's patch treats `undefined` as "leave alone".
 */
const ChatLifecycleControls: FC = () => {
    const { t } = useLingui();
    const { requestNoun } = useRequestWords();
    const { data: userSettings } = useUserSettings();
    const updateUserSettings = useUpdateUserSettings();
    // Each toggle's write is queued and sends the cached value when its turn comes, so a quick second toggle can save the
    // newer value under the first toggle's message. Only the newest toggle announces what was saved.
    const toggles = useRef(0);
    // The textarea's text while it differs from the saved list; `undefined` shows the saved list.
    const [blocklistDraft, setBlocklistDraft] = useState<string | undefined>(undefined);

    const savedBlocklist = userSettings?.searchDomainBlocklist ?? [];
    const blocklistText = blocklistDraft ?? savedBlocklist.join("\n");
    const autoArchiveDays = userSettings?.autoArchiveAfterDays ?? 0;
    const settleDays = settleDaysOf(userSettings?.settleIdleChatsAfterDays) ?? 0;

    const save = (changes: Record<string, unknown>, successMessage: string, onSaved?: () => void) => {
        updateUserSettings.mutate(changes, {
            onError: (error) => {
                toast.error(error instanceof Error && error.message ? error.message : t`Failed to save settings`);
            },
            onSuccess: () => {
                onSaved?.();
                toast.success(successMessage);
            },
        });
    };

    return (
        <>
            <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                    <Label className="text-base font-medium" htmlFor="new-chats-temporary">
                        {t`Start new chats as temporary`}
                    </Label>
                    <p className="text-muted-foreground text-sm" id="new-chats-temporary-description">
                        {t`New chats are deleted automatically after the retention period above. You can make one permanent from its menu.`}
                    </p>
                </div>
                <Switch
                    aria-describedby="new-chats-temporary-description"
                    checked={userSettings?.newChatsTemporary === true}
                    id="new-chats-temporary"
                    onCheckedChange={(checked) => {
                        save({ newChatsTemporary: checked }, checked ? t`New chats start temporary` : t`New chats start permanent`);
                    }}
                />
            </div>

            <div className="space-y-2">
                <Label className="text-base font-medium" htmlFor="settle-idle-chats">
                    {t`Settle idle chats`}
                </Label>
                <p className="text-muted-foreground text-sm" id="settle-idle-chats-description">
                    {t`Finished chats with no activity for this long move to a collapsed Settled group in the chat list. A new message, run or request brings a chat back. Nothing is archived or deleted.`}
                </p>
                <Select
                    onValueChange={(value) => {
                        const days = Number(value);

                        save({ settleIdleChatsAfterDays: days }, days === 0 ? t`Idle chats stay where they are` : t`Idle chats will settle after ${days} days`);
                    }}
                    value={String(settleDays)}
                >
                    <SelectTrigger aria-describedby="settle-idle-chats-description" id="settle-idle-chats">
                        <SelectValue>
                            {(value: string | null) => {
                                const days = Number(value);

                                return days === 0 ? t`Off` : t`${days} days`;
                            }}
                        </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                        {SETTLE_CHOICES.map((days) => (
                            <SelectItem key={days} value={String(days)}>
                                {days === 0 ? t`Off` : t`${days} days`}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </div>

            <div className="space-y-2">
                <Label className="text-base font-medium" htmlFor="auto-archive-after-days">
                    {t`Auto-archive inactive chats`}
                </Label>
                <p className="text-muted-foreground text-sm" id="auto-archive-description">
                    {t`Chats with no activity for this long are archived. Archived chats stay searchable.`}
                </p>
                <Select
                    onValueChange={(value) => {
                        const days = Number(value);

                        save({ autoArchiveAfterDays: days }, days === 0 ? t`Auto-archive turned off` : t`Inactive chats will be archived after ${days} days`);
                    }}
                    value={String(autoArchiveDays)}
                >
                    <SelectTrigger aria-describedby="auto-archive-description" id="auto-archive-after-days">
                        <SelectValue>
                            {(value: string | null) => {
                                const days = Number(value);

                                return days === 0 ? t`Off` : t`${days} days`;
                            }}
                        </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                        {AUTO_ARCHIVE_DAYS.map((days) => (
                            <SelectItem key={days} value={String(days)}>
                                {days === 0 ? t`Off` : t`${days} days`}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </div>

            <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                    <Label className="text-base font-medium" htmlFor="auto-archive-merged-chats">
                        {t`Auto-archive merged chats`}
                    </Label>
                    <p className="text-muted-foreground text-sm" id="auto-archive-merged-chats-description">
                        {t`Archive a chat when its linked ${requestNoun} is merged. A chat with a reply you have not read stays until you read it. Archived chats stay searchable.`}
                    </p>
                </div>
                <Switch
                    // Off until the settings load: a write queued before then could take the server's old value and drop the choice.
                    aria-describedby="auto-archive-merged-chats-description"
                    checked={userSettings?.autoArchiveMergedChats === true}
                    disabled={userSettings === undefined}
                    id="auto-archive-merged-chats"
                    onCheckedChange={(checked) => {
                        // The queued path: a quick second toggle must not be overtaken by the first write.
                        toggles.current += 1;
                        const toggle = toggles.current;

                        updateUserSettings
                            .updateLatest(() => {
                                return { autoArchiveMergedChats: checked };
                            })
                            .then(() => {
                                if (toggle === toggles.current) {
                                    toast.success(checked ? t`Merged chats will be archived` : t`Merged chats stay as they are`);
                                }

                                return undefined;
                            })
                            .catch((error: unknown) => {
                                toast.error(error instanceof Error && error.message ? error.message : t`Failed to save settings`);
                            });
                    }}
                />
            </div>

            <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                    <Label className="text-base font-medium" htmlFor="keep-open-pull-request-chats">
                        {t`Keep chats with an open ${requestNoun}`}
                    </Label>
                    <p className="text-muted-foreground text-sm" id="keep-open-pull-request-chats-description">
                        {t`Auto-archive skips a chat while it is linked to a ${requestNoun} that is still open.`}
                    </p>
                </div>
                <Switch
                    aria-describedby="keep-open-pull-request-chats-description"
                    checked={userSettings?.keepOpenPullRequestChats !== false}
                    id="keep-open-pull-request-chats"
                    onCheckedChange={(checked) => {
                        save(
                            { keepOpenPullRequestChats: checked },
                            checked ? t`Chats with an open ${requestNoun} are kept` : t`Chats with an open ${requestNoun} can be archived`,
                        );
                    }}
                />
            </div>

            <div className="space-y-2">
                <Label className="text-base font-medium" htmlFor="search-domain-blocklist">
                    {t`Blocked websites for web search`}
                </Label>
                <p className="text-muted-foreground text-sm" id="search-domain-blocklist-description">
                    {t`One domain per line, for example example.com. Results from these sites and their subdomains are never shown, even if the assistant asks for them.`}
                </p>
                <Textarea
                    aria-describedby="search-domain-blocklist-description"
                    id="search-domain-blocklist"
                    onChange={(event) => setBlocklistDraft(event.target.value)}
                    placeholder="example.com"
                    rows={4}
                    value={blocklistText}
                />
                <Button
                    disabled={updateUserSettings.isPending || blocklistDraft === undefined}
                    onClick={() => {
                        const lines = (blocklistDraft ?? "")
                            .split(LINE_BREAK_RE)
                            .map((line) => line.trim())
                            .filter((line) => line !== "");

                        save({ searchDomainBlocklist: lines }, t`Blocked websites saved`, () => setBlocklistDraft(undefined));
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                >
                    {t`Save blocked websites`}
                </Button>
            </div>
        </>
    );
};

export default ChatLifecycleControls;
