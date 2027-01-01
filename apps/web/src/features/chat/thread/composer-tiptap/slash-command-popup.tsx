/**
 * SlashCommandPopup - Suggestion popup for slash commands in the tiptap composer
 *
 * Shows command, model, prompt, and skill suggestions when the user types `/`.
 * Reuses the existing Command UI components for a consistent look.
 */
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { GatewayModel } from "@neore/ai/models";
import { api } from "@neore/backend/api";
import type { Doc } from "@neore/backend/dataModel";
import { ProviderIcon } from "@neore/ui/components/ai-elements/provider-icon";
import { Command, CommandEmpty, CommandGroup, CommandGroupLabel, CommandItem, CommandList } from "@neore/ui/components/command";
import { CheckIcon, FileTextIcon, LightningIcon, StarIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { clsx } from "clsx";
import type { FC } from "react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useModelPickerPopupActions } from "@/components/model-picker/model-picker-popup-store";
import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import useCompactThread from "@/features/chat/compaction/use-compact-thread";
import useClearContext from "@/features/chat/context-reset/use-clear-context";
import { selectSelectedModel, useModelStore } from "@/features/chat/core/stores/model-store";
import { noteSavedPrompt } from "@/features/chat/core/utils/draft-origin";
import { isSendAndNextKeyPress } from "@/features/keyboard/lib/send-and-next-binding";
import { useLunoraActionOptions } from "@/lib/lunora/crpc";

import { matchesSkillPrefix } from "../skill-trigger";
import type { ComposerSlashState, SlashCommandMatch } from "./extensions/slash-command";
import { clearedCommandRange, isBareCommand, isBareCommandId, isPrefixOfCommand } from "./extensions/slash-command";
import { POPUP_ENTER_MOTION, POPUP_ROW_MOTION } from "./popup-motion";

/** A prompt row as the backend sends it: an unset optional column is absent, never `null`. */
type SavedPrompt = Doc<"prompts">;
/** A skill row as the backend sends it: an unset optional column is absent, never `null`. */
type SavedSkill = Doc<"skills">;

("use client");

// ============================================================================
// Types
// ============================================================================

type MenuType = "commands" | "models" | "prompts" | "skills" | undefined;

interface SlashCommandPopupProps {
    /** The chat the composer belongs to; passed in, since a signed-out page has no chat provider to read it from. */
    currentThreadId?: string;
    /** Rect of the editor element for positioning */
    editorRect: DOMRect | null;
    favoriteModelIds: string[];
    match: SlashCommandMatch | null;
    models: GatewayModel[];
    /** Called to dismiss the popup (e.g., after selecting a model) */
    onDismiss: () => void;
    /** Runs `/fork` and resolves to whether the chat was forked. Present only while the chat can be forked, which is when the menu lists it. */
    onFork?: () => Promise<boolean>;
    /** Puts a saved prompt or a skill's command in place of the slash text: words the person did not type. */
    onInsert: (from: number, to: number, text: string) => void;
    /** Reports whether the menu is showing. A slash with nothing to list shows none, so the composer may open another list. */
    onOpenChange?: (open: boolean) => void;
    /** Puts text the person did not type in front of the draft's first words and leaves the caret where it is. */
    onPrepend: (text: string) => void;
    /** Called to replace the slash text range in the editor */
    onReplace: (from: number, to: number, replacement: string) => void;
    /** The editor's whole text now; a `/clear` that finished reads it, so an edit the menu has not seen yet is not cut. */
    readDraft: () => string;
    /** Whether the composer this list belongs to offers the send-and-next command: its chord is then the editor's, not the list's. */
    sendAndNextOffered?: boolean;
    /** The person has typed in the composer (`use-mention-prefetch.ts`): load the prompts and skills now, so "/prompt" and "/skill" open with them. */
    warm?: boolean;
}

// `/model` stays first: the list is not filtered for a partial command, so Enter on a bare `/` picks the first entry,
// and a paid compaction must not be what it picks.
const COMMANDS = [
    { description: msg`Switch AI model`, id: "model", label: "model" },
    { description: msg`Insert a saved prompt`, id: "prompt", label: "prompt" },
    { description: msg`Invoke a skill`, id: "skill", label: "skill" },
    { description: msg`Condense older messages for the model`, id: "compact", label: "compact" },
    { description: msg`Start a new context: earlier messages are no longer sent to the model`, id: "clear", label: "clear" },
    { description: msg`Fork this chat from its last reply into a new chat`, id: "fork", label: "fork" },
] as const;

const MENU_WIDTH = 300;

// ============================================================================
// Filter helpers
// ============================================================================

const filterModels = (models: GatewayModel[], query: string, favoriteModelIds: string[], isProUser: boolean): GatewayModel[] => {
    let filtered = isProUser ? models : models.filter((m) => !m.isPremium);

    if (query) {
        const lowerQuery = query.toLowerCase();

        filtered = filtered.filter(
            (m) =>
                (m.name?.toLowerCase() ?? "").includes(lowerQuery) || m.id.toLowerCase().includes(lowerQuery) || m.provider?.toLowerCase().includes(lowerQuery),
        );
    }

    filtered.sort((a, b) => {
        const aFav = favoriteModelIds.includes(a.id);
        const bFav = favoriteModelIds.includes(b.id);

        if (aFav !== bFav) {
            return aFav ? -1 : 1;
        }

        return (a.name ?? "").localeCompare(b.name ?? "");
    });

    return filtered.slice(0, 10);
};

const filterPrompts = (prompts: SavedPrompt[], query: string): SavedPrompt[] => {
    if (!query) {
        return prompts.slice(0, 10);
    }

    const lowerQuery = query.toLowerCase();

    return prompts
        .filter(
            (p) =>
                p.name.toLowerCase().includes(lowerQuery) ||
                p.content.toLowerCase().includes(lowerQuery) ||
                p.description?.toLowerCase().includes(lowerQuery) ||
                p.tags?.some((tag: string) => tag.toLowerCase().includes(lowerQuery)),
        )
        .slice(0, 10);
};

const filterSkills = (skills: SavedSkill[], query: string): SavedSkill[] => {
    if (!query) {
        return skills.slice(0, 10);
    }

    const lowerQuery = query.toLowerCase();

    return skills
        .filter(
            (s) =>
                s.name.toLowerCase().includes(lowerQuery) ||
                s.slug.toLowerCase().includes(lowerQuery) ||
                s.description.toLowerCase().includes(lowerQuery) ||
                s.category?.toLowerCase().includes(lowerQuery),
        )
        .slice(0, 10);
};

// ============================================================================
// Main Component
// ============================================================================

const SlashCommandPopup: FC<SlashCommandPopupProps> = ({
    currentThreadId,
    editorRect,
    favoriteModelIds,
    match,
    models,
    onDismiss,
    onFork,
    onOpenChange,
    onInsert,
    onPrepend,
    onReplace,
    readDraft,
    sendAndNextOffered = false,
    warm = false,
}) => {
    const { i18n } = useLingui();
    const selectedModel = useModelStore(selectSelectedModel);
    const setSelectedModelStore = useModelStore((state) => state.setSelectedModel);
    const { open: openModelPickerPopup } = useModelPickerPopupActions();
    const { compact } = useCompactThread(currentThreadId);
    const { clear } = useClearContext(currentThreadId);

    const { data: sessionData } = useAuthSession();
    const user = sessionData?.user;
    const isProUser = (user as { plan?: string; role?: string } | undefined)?.plan === "premium" || user?.role === "admin";

    // Fetch prompts and skills. Offline they fail at once, as Lunora's own `useAction` does, instead of waiting paused for the
    // network (TanStack's default for a mutation): a failed load is tried again when the menu next opens.
    const { mutateAsync: getPrompts } = useMutation({ ...useLunoraActionOptions(api.prompts.functions.getPrompts), networkMode: "always" });
    const { mutateAsync: getSkills } = useMutation({ ...useLunoraActionOptions(api.skills.functions.getSkills), networkMode: "always" });
    const [prompts, setPrompts] = useState<SavedPrompt[]>([]);
    const [skills, setSkills] = useState<SavedSkill[]>([]);
    // Both follow the session's active organization, so a switch drops what was loaded for the previous one.
    const organizationId = sessionData?.session.activeOrganizationId ?? null;
    const loadedRef = useRef({ organizationId, prompts: false, skills: false });
    const [loadOrganizationId, setLoadOrganizationId] = useState(organizationId);

    // Loaded when the composer is warm (`use-mention-prefetch.ts`) or on the first "/" — not on mount: the editor mounts
    // this popup permanently, and two actions on every first paint of /chat queued on the one `__root__` shard (see
    // `e2e/first-paint.e2e.test.ts`). What failed is tried again once, when "/" opens or its submenu changes, never in a loop.
    const menuKey = match === null ? null : (match.command ?? "");
    const [load, setLoad] = useState<"done" | "failed" | "idle" | "pending">("idle");
    const [loadMenuKey, setLoadMenuKey] = useState(menuKey);

    if (loadMenuKey !== menuKey) {
        setLoadMenuKey(menuKey);
    }

    if (loadOrganizationId !== organizationId) {
        setLoadOrganizationId(organizationId);
        setPrompts([]);
        setSkills([]);
        setLoad("idle");
    }

    if ((load === "idle" && (menuKey !== null || warm)) || (load === "failed" && menuKey !== null && menuKey !== loadMenuKey)) {
        setLoad("pending");
    }

    useEffect(() => {
        if (load !== "pending") {
            return undefined;
        }

        let isCancelled = false;

        if (loadedRef.current.organizationId !== organizationId) {
            loadedRef.current = { organizationId, prompts: false, skills: false };
        }

        const loaded = loadedRef.current;
        // Each list is shown as soon as its own request answers: a slow one never holds back the other's menu.
        const promptsLoad = loaded.prompts
            ? undefined
            : getPrompts({}).then((result) => {
                  if (!isCancelled) {
                      loaded.prompts = true;
                      setPrompts(result as SavedPrompt[]);
                  }

                  return undefined;
              });
        const skillsLoad = loaded.skills
            ? undefined
            : getSkills({ sortBy: "recent" }).then((result) => {
                  if (!isCancelled) {
                      loaded.skills = true;
                      setSkills(result as SavedSkill[]);
                  }

                  return undefined;
              });

        void Promise.allSettled([promptsLoad, skillsLoad]).then(() => {
            if (!isCancelled) {
                setLoad(loaded.prompts && loaded.skills ? "done" : "failed");
            }

            return undefined;
        });

        return () => {
            isCancelled = true;
        };
    }, [getPrompts, getSkills, load, organizationId]);

    const [selectedIndex, setSelectedIndex] = useState(0);
    const commandListRef = useRef<HTMLDivElement | null>(null);
    // The match and thread as the editor holds them now: a `/clear` that finished after the person kept typing, or moved to
    // another chat, must not cut that text.
    const latestRef = useRef<ComposerSlashState>({ match, threadId: currentThreadId });

    useEffect(() => {
        latestRef.current = { match, threadId: currentThreadId };
    }, [match, currentThreadId]);

    // `/fork` is listed only while the chat can be forked: no completed reply, a reply still streaming or a chat that is not the
    // person's leaves it out, and the typed command then says why when it is sent.
    const forkOffered = onFork !== undefined;

    // Determine menu type and items
    const { items, type } = useMemo((): { items: ReadonlyArray<unknown>; type: MenuType } => {
        if (!match) return { items: [], type: undefined };

        if (match.command === undefined) {
            return { items: forkOffered ? COMMANDS : COMMANDS.filter((item) => item.id !== "fork"), type: "commands" };
        }

        // `/compact`, `/clear` and `/fork` take no argument: once typed in full each is the one entry, so Enter runs it instead of
        // sending the text. With text after it the menu stays closed, and Enter sends that text (for `/fork`, the composer refuses it).
        const { command } = match;

        if (isBareCommandId(command)) {
            return isBareCommand(match, command) && (command !== "fork" || forkOffered)
                ? { items: COMMANDS.filter((item) => item.id === command), type: "commands" }
                : { items: [], type: undefined };
        }

        if (match.command === "model") {
            return { items: filterModels(models, match.query, favoriteModelIds, isProUser), type: "models" };
        }

        if (match.command === "prompt") {
            return { items: filterPrompts(prompts, match.query), type: "prompts" };
        }

        if (match.command === "skill") {
            return {
                items:
                    match.trigger === "$" ? skills.filter((skill) => matchesSkillPrefix(skill, match.query)).slice(0, 10) : filterSkills(skills, match.query),
                type: "skills",
            };
        }

        return { items: [], type: undefined };
    }, [match, models, favoriteModelIds, isProUser, prompts, skills, forkOffered]);

    const itemCount = items.length;
    const isOpen = match !== null && itemCount > 0;

    useEffect(() => {
        onOpenChange?.(isOpen);
    }, [isOpen, onOpenChange]);

    // Reset the highlight when the item list changes. Adjusted during render
    // rather than through an effect so the popup never paints one frame with a
    // selection that belongs to the previous menu.
    const itemsKey = `${type ?? ""}:${itemCount}`;
    const [previousItemsKey, setPreviousItemsKey] = useState(itemsKey);

    if (previousItemsKey !== itemsKey) {
        setPreviousItemsKey(itemsKey);
        setSelectedIndex(0);
    }

    // Helpers
    const setSelectedModel = useCallback(
        (modelId: string) => {
            const modelThreadId = useModelStore.getState().selectedModelThreadId;

            setSelectedModelStore(modelId, modelThreadId);
        },
        [setSelectedModelStore],
    );

    // Selection handlers
    const handleSelectCommand = useCallback(
        (commandId: string) => {
            if (!match) {
                return;
            }

            if (isBareCommandId(commandId)) {
                // Never drop typed text: the menu runs `/compact`, `/clear` or `/fork` only from a draft that is nothing but the
                // slash text, typed as the start of that command (`/c`, `/cle`), never from `/m` or with other text.
                if (!match.wholeDraft || match.query !== "" || !isPrefixOfCommand(match.text, commandId)) {
                    return;
                }

                // The command leaves the draft only once the reset (or the fork) is written; a refused one keeps it, and its hook says why.
                // It is removed where the editor holds it then, and only while the draft is still the bare command: text
                // typed during the request stays.
                if (commandId === "clear" || commandId === "fork") {
                    if (commandId === "fork" && onFork === undefined) {
                        return;
                    }

                    const selected: ComposerSlashState = { match, threadId: currentThreadId };
                    const finishCommand = async () => {
                        if (!(await (commandId === "clear" ? clear() : onFork?.()))) {
                            return;
                        }

                        const range = clearedCommandRange(selected, { ...latestRef.current, draft: readDraft() });

                        if (!range) {
                            return;
                        }

                        onReplace(range.from, range.to, "");
                        onDismiss();
                    };

                    void finishCommand();

                    return;
                }

                onReplace(match.from, match.to, "");
                onDismiss();
                void compact();
            } else if (commandId === "model") {
                openModelPickerPopup({
                    initialModelId: selectedModel,
                    onSelect: (modelId) => {
                        setSelectedModel(modelId);
                        onReplace(match.from, match.to, "");
                        onDismiss();
                    },
                });
                onReplace(match.from, match.to, "");
            } else {
                // Switch to sub-command mode (e.g., /prompt )
                onReplace(match.from, match.to, `/${commandId} `);
            }
        },
        [clear, compact, currentThreadId, match, onFork, onReplace, onDismiss, openModelPickerPopup, readDraft, selectedModel, setSelectedModel],
    );

    const handleSelectModel = useCallback(
        (model: GatewayModel) => {
            if (!match) {
                return;
            }

            if (model.isPremium && !isProUser) {
                return;
            }

            setSelectedModel(model.id);
            onReplace(match.from, match.to, "");
            onDismiss();
        },
        [match, isProUser, setSelectedModel, onReplace, onDismiss],
    );

    const handleSelectPrompt = useCallback(
        (prompt: SavedPrompt) => {
            if (!match) {
                return;
            }

            onInsert(match.from, match.to, prompt.content);
            // Into the draft's other text, which keeps its own mark.
            noteSavedPrompt(prompt, user?.id, { replaced: false });
            onDismiss();
        },
        [match, onInsert, onDismiss, user?.id],
    );

    const handleSelectSkill = useCallback(
        (skill: SavedSkill) => {
            if (!match) {
                return;
            }

            const command = `/${skill.slug} `;

            if (match.trigger === "$" && match.startOffset > 0) {
                // A skill runs only from the start of a message (`skills/slash-command.ts`): `$` typed further on puts the command there.
                onReplace(match.from, match.to, "");
                onPrepend(command);
            } else {
                onInsert(match.from, match.to, command);
            }

            onDismiss();
        },
        [match, onInsert, onPrepend, onReplace, onDismiss],
    );

    // Effect Events: the keydown listener is attached once per open/close and
    // per item count, instead of being torn down on every parent redraw that
    // rebuilds one of the selection handlers.
    const onCommitSelection = useEffectEvent(() => {
        const selected = items[selectedIndex];

        if (!selected) {
            return;
        }

        switch (type) {
            case "commands": {
                handleSelectCommand((selected as { id: string }).id);
                break;
            }
            case "models": {
                handleSelectModel(selected as GatewayModel);
                break;
            }
            case "prompts": {
                handleSelectPrompt(selected as SavedPrompt);
                break;
            }
            case "skills": {
                handleSelectSkill(selected as SavedSkill);
                break;
            }
            default: {
                break;
            }
        }
    });

    const onEscape = useEffectEvent(() => {
        onDismiss();
    });

    // Keyboard navigation
    useEffect(() => {
        if (!isOpen) {
            return undefined;
        }

        const handleKeyDown = (event: KeyboardEvent) => {
            // The editor's command chord is not a pick in the list.
            if (isSendAndNextKeyPress(event, sendAndNextOffered)) {
                return;
            }

            if (event.key === "ArrowDown") {
                event.preventDefault();
                event.stopPropagation();
                setSelectedIndex((previous) => (previous + 1) % itemCount);
            } else if (event.key === "ArrowUp") {
                event.preventDefault();
                event.stopPropagation();
                setSelectedIndex((previous) => (previous - 1 + itemCount) % itemCount);
            } else if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                event.stopPropagation();
                onCommitSelection();
            } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onEscape();
            }
        };

        globalThis.addEventListener("keydown", handleKeyDown, { capture: true });

        return () => globalThis.removeEventListener("keydown", handleKeyDown, true);
    }, [isOpen, itemCount, sendAndNextOffered]);

    if (!isOpen || !editorRect) {
        return null;
    }

    // Position above the editor
    const position = {
        left: editorRect.left,
        top: editorRect.top,
    };

    const selectedValue = (() => {
        const selected = items[selectedIndex];

        if (!selected) {
            return undefined;
        }

        if (type === "commands") return (selected as { id: string }).id;

        if (type === "models") {
            return (selected as GatewayModel).id;
        }

        if (type === "prompts") {
            return (selected as SavedPrompt)._id;
        }

        if (type === "skills") {
            return (selected as SavedSkill)._id;
        }

        return undefined;
    })();

    return createPortal(
        <div
            className="fixed z-50"
            style={{
                left: `${position.left}px`,
                top: `${position.top}px`,
                transform: "translateY(-100%)",
            }}
        >
            <div
                className={clsx("bg-popover text-popover-foreground surface-edge overflow-hidden rounded-xl", POPUP_ENTER_MOTION)}
                style={{ width: MENU_WIDTH }}
            >
                <Command onValueChange={() => {}} value={selectedValue}>
                    <div className="outline-none" ref={commandListRef} tabIndex={-1}>
                        <CommandList className="max-h-[300px]">
                            {type === "commands" && (
                                <CommandGroup>
                                    <CommandGroupLabel>
                                        <Trans>Commands</Trans>
                                    </CommandGroupLabel>
                                    {(items as ReadonlyArray<(typeof COMMANDS)[number]>).map((command, index) => (
                                        <CommandItem
                                            className={clsx(POPUP_ROW_MOTION, index === selectedIndex && "bg-accent text-accent-foreground")}
                                            key={command.id}
                                            onClick={(e) => {
                                                e.preventDefault();
                                                handleSelectCommand(command.id);
                                            }}
                                            value={command.id}
                                        >
                                            <span className="font-medium">/{command.id}</span>
                                            <span className="text-muted-foreground ml-2 text-xs">{i18n._(command.description)}</span>
                                        </CommandItem>
                                    ))}
                                </CommandGroup>
                            )}
                            {type === "models" && (
                                <CommandGroup>
                                    <CommandGroupLabel>
                                        <Trans>Switch Model</Trans>
                                    </CommandGroupLabel>
                                    {(items as GatewayModel[]).map((model, index) => {
                                        const isSelected = selectedModel === model.id;
                                        const isSelectable = !model.isPremium || isProUser;

                                        return (
                                            <CommandItem
                                                className={clsx(
                                                    POPUP_ROW_MOTION,
                                                    index === selectedIndex && "bg-accent text-accent-foreground",
                                                    !isSelectable && "cursor-not-allowed opacity-50",
                                                )}
                                                disabled={!isSelectable}
                                                key={model.id}
                                                onClick={(e) => {
                                                    e.preventDefault();

                                                    if (isSelectable) {
                                                        handleSelectModel(model);
                                                    }
                                                }}
                                                value={model.id}
                                            >
                                                <div className="flex min-w-0 flex-1 items-center gap-2">
                                                    {model.displayProvider && (
                                                        <ProviderIcon
                                                            className="size-3"
                                                            provider={model.provider || model.displayProvider}
                                                            providerIcon={model.displayProvider}
                                                        />
                                                    )}
                                                    <span className="flex-1 truncate text-left font-medium">{model.name ?? model.id}</span>
                                                </div>
                                                {isSelected && <CheckIcon className="text-primary-text ml-auto size-4" />}
                                            </CommandItem>
                                        );
                                    })}
                                </CommandGroup>
                            )}
                            {type === "prompts" && (
                                <CommandGroup>
                                    <CommandGroupLabel>
                                        <Trans>Insert Prompt</Trans>
                                    </CommandGroupLabel>
                                    {(items as SavedPrompt[]).map((prompt, index) => (
                                        <CommandItem
                                            className={clsx(POPUP_ROW_MOTION, index === selectedIndex && "bg-accent text-accent-foreground")}
                                            key={prompt._id}
                                            onClick={(e) => {
                                                e.preventDefault();
                                                handleSelectPrompt(prompt);
                                            }}
                                            value={prompt._id}
                                        >
                                            <div className="flex min-w-0 flex-1 items-center gap-2">
                                                {prompt.isFavorite ? (
                                                    <StarIcon className="text-foreground size-4 shrink-0" weight="fill" />
                                                ) : (
                                                    <FileTextIcon className="text-muted-foreground size-4 shrink-0" />
                                                )}
                                                <div className="min-w-0 flex-1">
                                                    <span className="block truncate font-medium">{prompt.name}</span>
                                                    <span className="text-muted-foreground block truncate text-xs">
                                                        {prompt.content.slice(0, 50)}
                                                        {prompt.content.length > 50 ? "..." : ""}
                                                    </span>
                                                </div>
                                            </div>
                                        </CommandItem>
                                    ))}
                                </CommandGroup>
                            )}
                            {type === "skills" && (
                                <CommandGroup>
                                    <CommandGroupLabel>
                                        <Trans>Invoke Skill</Trans>
                                    </CommandGroupLabel>
                                    {(items as SavedSkill[]).map((skill, index) => (
                                        <CommandItem
                                            className={clsx(POPUP_ROW_MOTION, index === selectedIndex && "bg-accent text-accent-foreground")}
                                            key={skill._id}
                                            onClick={(e) => {
                                                e.preventDefault();
                                                handleSelectSkill(skill);
                                            }}
                                            value={skill._id}
                                        >
                                            <div className="flex min-w-0 flex-1 items-center gap-2">
                                                <LightningIcon className="text-primary-text size-4 shrink-0" />
                                                <div className="min-w-0 flex-1">
                                                    <span className="block truncate font-medium">{skill.name}</span>
                                                    <span className="text-muted-foreground block truncate text-xs">
                                                        /{skill.slug} - {skill.description.slice(0, 40)}
                                                        {skill.description.length > 40 ? "..." : ""}
                                                    </span>
                                                </div>
                                            </div>
                                        </CommandItem>
                                    ))}
                                </CommandGroup>
                            )}
                            {items.length === 0 && (
                                <CommandEmpty>
                                    <Trans>No results found</Trans>
                                </CommandEmpty>
                            )}
                        </CommandList>
                    </div>
                </Command>
            </div>
        </div>,
        document.body,
    );
};

export default SlashCommandPopup;
