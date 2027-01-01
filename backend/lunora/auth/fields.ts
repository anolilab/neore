import { isCustomModelId } from "@neore/ai/models";
import { MAX_THREAD_TITLE_INSTRUCTIONS_LENGTH } from "@neore/ai/constants";
import { v } from "lunorash/server";

import { MAX_BACKUP_MODELS } from "../chat/lib/backup-model";
import { MAX_SEARCH_DOMAIN_BLOCKLIST } from "../chat/tools/search-domains";
import { MAX_LENGTH } from "../lib/validators";
import { MAX_MODEL_NICKNAME_LENGTH, MAX_MODEL_NICKNAMES } from "./lib/model-nicknames";

/**
 * Every user-writable setting. `userId` is NOT here: `updateUserSettings` takes
 * this record verbatim and derives the owner from the caller's identity.
 *
 * This is the literal, and `userSettingsFields` below spreads it — the inverse
 * of the `const { userId: _, ...rest } = userSettingsFields` destructure it
 * replaces. Codegen resolves `.input()` from an object literal or a `const`
 * object literal the chain names; a destructuring REST is neither, so the old
 * shape generated `FunctionReference<"mutation", {}, void>` for a PUBLIC
 * mutation — arguments nothing type-checked at the client boundary. Reported as
 * `WARN procedure_arguments_unreadable`. See `vThreadCreateFields` in
 * `agent/validators.ts`.
 */
export const userSettingsFieldsWithoutUserId = {
    aboutMe: v.optional(v.string().max(MAX_LENGTH.long)), // User's background, preferences, or location to help AI understand them better (max 2000 chars)
    // Appearance: UI accent preset (`apps/web/src/features/appearance/lib/accent-presets.ts`).
    accentColor: v.optional(
        v.union(v.literal("default"), v.literal("blue"), v.literal("violet"), v.literal("green"), v.literal("orange"), v.literal("rose"), v.literal("teal")),
    ),
    // Ask before a sub-agent runs on another model than the reply that delegates (`sub-agents/delegation-model.ts`). Absent means on.
    askBeforeOtherModel: v.optional(v.boolean()),
    // Archive threads with no activity for this many days (`agent/auto-archive.ts`). 0 or absent = off.
    autoArchiveAfterDays: v.optional(
        v.number().check((value) => value === 0 || (Number.isSafeInteger(value) && value >= 7 && value <= 365), {
            message: "Auto-archive must be off or 7 to 365 days",
        }),
    ),
    // Archive a chat when a pull request it is linked to merges (`agent/auto-archive.ts#archiveMergedThread`). Absent = off.
    autoArchiveMergedChats: v.optional(v.boolean()),
    // Compact a thread's model context before a reply once it fills this percentage of the model's window (`agent/thread-compaction.ts`). 0 or absent = off.
    autoCompactThreshold: v.optional(
        v.number().check((value) => value === 0 || (Number.isSafeInteger(value) && value >= 50 && value <= 95), {
            message: "Auto-compact must be off or 50 to 95 percent",
        }),
    ),
    autoReadReplies: v.optional(v.boolean()), // Speak every finished assistant reply aloud. OPT-IN: absent means off.
    autoUpdateTimezone: v.optional(v.boolean()), // A device that moves to another time zone changes `timezone` and says so. OPT-IN: absent means the person is asked.
    // The person's own local model (`custom:<endpoint>/<model>`) that writes titles, commit and pull request text on their computer;
    // no cloud model writes them then. "" or absent = Neore's.
    backgroundModel: v.optional(
        v
            .string()
            .max(MAX_LENGTH.short)
            .check((value) => value === "" || isCustomModelId(value), { message: "Pick one of your own local models" }),
    ),
    backupModel: v.optional(v.string().max(MAX_LENGTH.short)), // The single backup model saved before `backupModels`; a write of it alone also sets `backupModels`. "" clears it.
    // Models a reply is retried on, in order, when the chosen model fails with an infrastructure error. Empty = none. Checked against the registry in `settingsUpsert`.
    backupModels: v.optional(
        v.array(v.string().max(MAX_LENGTH.short)).check((value) => value.length <= MAX_BACKUP_MODELS, {
            message: `At most ${MAX_BACKUP_MODELS} backup models`,
        }),
    ),
    // The list a `backupModels` write was built on. The write is refused (CONFLICT) when the stored list is no longer this
    // one, so an edit made on a stale copy (another tab) never overwrites a newer list. Never stored.
    backupModelsBase: v.optional(
        v.array(v.string().max(MAX_LENGTH.short)).check((value) => value.length <= MAX_BACKUP_MODELS, {
            message: `At most ${MAX_BACKUP_MODELS} backup models`,
        }),
    ),
    // Appearance: cap long chat code blocks at 24 lines with an expand toggle. Absent means ON.
    capLongCodeBlocks: v.optional(v.boolean()),
    // In-app toasts for chat events (`features/notifications/lib/chat-toasts.ts`). Absent means ON.
    chatFailedToastEnabled: v.optional(v.boolean()),
    chatFinishedToastEnabled: v.optional(v.boolean()),
    chatInputToastEnabled: v.optional(v.boolean()),
    // Appearance: how wide the chat column is (`apps/web/src/features/appearance/lib/display-preferences.ts`). Absent = standard.
    chatWidth: v.optional(v.union(v.literal("standard"), v.literal("wide"))),
    codeFont: v.optional(v.union(v.literal("fira-code"), v.literal("mono"), v.literal("consolas"), v.literal("jetbrains"), v.literal("source-code-pro"))),
    // Appearance: Shiki theme pair for code blocks (`apps/web/src/features/appearance/lib/code-themes.ts`).
    codeHighlightTheme: v.optional(
        v.union(
            v.literal("default"),
            v.literal("github"),
            v.literal("one"),
            v.literal("vitesse"),
            v.literal("catppuccin"),
            v.literal("min"),
            v.literal("solarized"),
        ),
    ),
    // Appearance: show line numbers in chat code blocks. Absent means off.
    codeLineNumbers: v.optional(v.boolean()),
    composerAutocompleteEnabled: v.optional(v.boolean()), // Ghost-text completions in the chat composer. OPT-IN: absent means off.
    composerVimMode: v.optional(v.boolean()), // Vim keys (normal/insert mode) in the chat composer. OPT-IN: absent means off.
    confirmBeforeArchiveChat: v.optional(v.boolean()), // Ask before a chat is archived (list, shortcut, palette). OPT-IN: absent means off.
    confirmBeforeDeleteChat: v.optional(v.boolean()), // Ask before a chat is deleted. Absent means on.
    confirmBeforeUnpinChat: v.optional(v.boolean()), // Ask before a pinned chat is unpinned. OPT-IN: absent means off.
    // Appearance: "high" forces the high-contrast tokens, "standard" forces them off, "system" (absent) follows `prefers-contrast: more`.
    contrast: v.optional(v.union(v.literal("system"), v.literal("standard"), v.literal("high"))),
    customInstructions: v.optional(v.string().max(MAX_LENGTH.document)), // Custom instructions for how AI should respond (max 3000 chars)
    dailyBriefEnabled: v.optional(v.boolean()), // Opt-in morning summary notification. OPT-IN: absent means off.
    // The permission mode a new chat starts with (`chat/lib/thread-permission-mode.ts`, `newChatPermissionMode`). Absent = auto.
    defaultPermissionMode: v.optional(v.union(v.literal("supervised"), v.literal("auto"), v.literal("full"))),
    // Appearance: UI spacing preset (`apps/web/src/features/appearance/lib/display-preferences.ts`). Absent = comfortable.
    density: v.optional(v.union(v.literal("compact"), v.literal("comfortable"), v.literal("spacious"))),
    dictationLanguage: v.optional(v.string().max(MAX_LENGTH.short)), // Default dictation language for new threads (BCP 47 code, e.g., "en-US", "es-ES")
    disableExternalLinkWarning: v.optional(v.boolean()),
    // Keep text typed and not sent on the server for the person's other devices (`drafts/`). Absent = `DRAFT_SYNC_DEFAULT`; off deletes the text that is there.
    draftSyncEnabled: v.optional(v.boolean()),
    enableFollowupSuggestions: v.optional(v.boolean()), // Enable/disable follow-up suggestions after assistant messages
    favoriteModels: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
    followUpsEnabled: v.optional(v.boolean()), // The agent may propose a reminder or a recurring task from a chat, created only after the person approves it. OPT-IN: absent means off.
    // A message sent while a reply streams joins that reply at its next step, instead of queueing behind it. Absent means queue.
    followUpSteer: v.optional(v.boolean()),
    hidePersonalInfo: v.optional(v.boolean()),
    hostFollowUpSteer: v.optional(v.boolean()), // A message sent during a coding agent's turn interrupts it and goes next. Absent means queue.
    id: v.optional(v.string().max(MAX_LENGTH.id)),
    isAdvancedUser: v.optional(v.boolean()),
    // Keep an idle chat out of auto-archive while it has a linked pull request that is open. Absent = on (`agent/auto-archive.ts`).
    keepOpenPullRequestChats: v.optional(v.boolean()),
    keyboardShortcuts: v.optional(
        v.object({
            archiveThread: v.optional(v.string().max(MAX_LENGTH.short)),
            askAside: v.optional(v.string().max(MAX_LENGTH.short)),
            audioRecord: v.optional(v.string().max(MAX_LENGTH.short)),
            commandPalette: v.optional(v.string().max(MAX_LENGTH.short)),
            copyLastCodeBlock: v.optional(v.string().max(MAX_LENGTH.short)),
            createBranch: v.optional(v.string().max(MAX_LENGTH.short)),
            decreaseEffort: v.optional(v.string().max(MAX_LENGTH.short)),
            deleteThread: v.optional(v.string().max(MAX_LENGTH.short)),
            escape: v.optional(v.string().max(MAX_LENGTH.short)),
            findInThread: v.optional(v.string().max(MAX_LENGTH.short)),
            firstItem: v.optional(v.string().max(MAX_LENGTH.short)),
            focusSearch: v.optional(v.string().max(MAX_LENGTH.short)),
            help: v.optional(v.string().max(MAX_LENGTH.short)),
            hideWhileSharing: v.optional(v.string().max(MAX_LENGTH.short)),
            increaseEffort: v.optional(v.string().max(MAX_LENGTH.short)),
            lastItem: v.optional(v.string().max(MAX_LENGTH.short)),
            listNext: v.optional(v.string().max(MAX_LENGTH.short)),
            listPrevious: v.optional(v.string().max(MAX_LENGTH.short)),
            newChat: v.optional(v.string().max(MAX_LENGTH.short)),
            newTemporaryChat: v.optional(v.string().max(MAX_LENGTH.short)),
            nextItem: v.optional(v.string().max(MAX_LENGTH.short)),
            nextTurn: v.optional(v.string().max(MAX_LENGTH.short)),
            nextWaitingChat: v.optional(v.string().max(MAX_LENGTH.short)),
            openModelPicker: v.optional(v.string().max(MAX_LENGTH.short)),
            pinThread: v.optional(v.string().max(MAX_LENGTH.short)),
            previousTurn: v.optional(v.string().max(MAX_LENGTH.short)),
            prevItem: v.optional(v.string().max(MAX_LENGTH.short)),
            readAloud: v.optional(v.string().max(MAX_LENGTH.short)),
            search: v.optional(v.string().max(MAX_LENGTH.short)),
            sendAndNextThread: v.optional(v.string().max(MAX_LENGTH.short)),
            sidebarLeft: v.optional(v.string().max(MAX_LENGTH.short)),
            sidebarRight: v.optional(v.string().max(MAX_LENGTH.short)),
            toggleThreadRead: v.optional(v.string().max(MAX_LENGTH.short)),
        }),
    ),
    language: v.optional(v.string().max(MAX_LENGTH.short)), // Default language for AI responses in new threads (BCP 47 code, e.g., "en-US", "es-ES")
    lastChatId: v.optional(v.string().max(MAX_LENGTH.id)),
    learnedSkillsEnabled: v.optional(v.boolean()), // The assistant saves procedures it worked out (`skills/learned.ts`). OPT-IN: absent means off.
    location: v.optional(v.string().max(MAX_LENGTH.short)), // User's location (e.g., "New York, USA", "Berlin, Germany")
    // Appearance: UI font family (`apps/web/src/features/appearance/lib/display-preferences.ts`). `inter` is the default sans; `roboto-slab` is legacy, no longer offered.
    mainFont: v.optional(
        v.union(v.literal("inter"), v.literal("system"), v.literal("serif"), v.literal("mono"), v.literal("roboto-slab"), v.literal("dyslexic")),
    ),
    memoryEnabled: v.optional(v.boolean()), // Automatic memory extraction and retrieval. OPT-IN: absent means off.
    // Appearance: Mermaid diagram theme.
    mermaidTheme: v.optional(v.union(v.literal("default"), v.literal("neutral"), v.literal("dark"), v.literal("forest"), v.literal("base"))),
    modelNicknames: v.optional(
        v
            .record(v.string().max(MAX_LENGTH.short), v.string().max(MAX_MODEL_NICKNAME_LENGTH))
            .check((value) => Object.keys(value).length <= MAX_MODEL_NICKNAMES, { message: "Too many model nicknames" }),
    ), // The user's own names for models, model id → nickname. Normalised server-side in `settingsUpsert`. Absent means none.
    newChatsTemporary: v.optional(v.boolean()), // New composer chats start temporary. OPT-IN: absent means off.
    nickname: v.optional(v.string().max(MAX_LENGTH.short)), // User's preferred name for the AI to call them (max 50 chars)
    onboardingCompleted: v.optional(v.boolean()),
    profession: v.optional(v.string().max(MAX_LENGTH.short)), // User's profession (e.g., "Product Designer", "Software Developer") (max 100 chars)
    // Which events push to the phone, the desktop shell and the browser (`notifications/push-events.ts`). Absent means ON.
    pushFailedEnabled: v.optional(v.boolean()),
    pushFinishedEnabled: v.optional(v.boolean()),
    pushInputEnabled: v.optional(v.boolean()),
    // What the web app calls a change on a Git host (`apps/web/src/features/develop/lib/use-request-noun.ts`). Absent or `host` = the host's own word.
    requestNoun: v.optional(v.union(v.literal("host"), v.literal("merge request"), v.literal("pull request"))),
    resumeAfterUsageLimit: v.optional(v.boolean()), // A reply paused by a provider's usage limit resumes when the limit resets. Absent means on (`chat/lib/usage-limit-settings.ts`).
    resumeInterruptedRuns: v.optional(v.boolean()), // A run whose worker died resumes from its last saved row (max 3 times). Absent means on.
    resumeLastChat: v.optional(v.boolean()), // Open /chat on the most recent thread instead of a blank one. OPT-IN: absent means off.
    scheduleIdeasEnabled: v.optional(v.boolean()), // Suggest scheduled tasks drawn from the user's own messages, to accept or dismiss. OPT-IN: absent means off.
    searchDomainBlocklist: v.optional(
        v.array(v.string().max(MAX_LENGTH.short)).check((value) => value.length <= MAX_SEARCH_DOMAIN_BLOCKLIST, {
            message: "Too many blocked domains",
        }),
    ), // Hostnames the web search tool never returns (subdomains too). Normalised server-side in `settingsUpsert`.
    sendBehavior: v.optional(v.union(v.literal("enter"), v.literal("shiftEnter"), v.literal("modEnter"), v.literal("button"))),
    // Idle chats move to the Settled group of the chat list after this many days (`@neore/client-runtime`, `thread-settle.ts`). 0 or absent = off.
    settleIdleChatsAfterDays: v.optional(
        v.number().check((value) => [0, 3, 7, 14, 30].includes(value), { message: "Settling must be off, or 3, 7, 14 or 30 days" }),
    ),
    snoozeUntilUsageLimitReset: v.optional(v.boolean()), // A chat whose reply is paused by a usage limit is snoozed until the reset. OPT-IN: absent means off.
    taskEmailEnabled: v.optional(v.boolean()), // Opt-in email when a task or trigger run finishes with a result. OPT-IN: absent means off.
    // Seconds a teammate's message into this person's running reply waits for their veto (`chat/lib/held-steer.ts`). Absent = 8,
    // 0 = never without their accept.
    teammateSteerWindowSeconds: v.optional(
        v.number().check((value) => Number.isSafeInteger(value) && value >= 0 && value <= 60, { message: "The wait must be 0 to 60 seconds" }),
    ),
    temporaryChatRetentionHours: v.optional(v.number()), // Default: 24 hours
    threadSummariesEnabled: v.optional(v.boolean()), // Summarise a long thread's older turns while it sits idle. OPT-IN: absent means off.
    threadTitleInstructions: v.optional(v.string().max(MAX_THREAD_TITLE_INSTRUCTIONS_LENGTH)), // How the user wants thread titles worded; appended to the title prompt. "" or absent = none.
    timezone: v.optional(v.string().max(MAX_LENGTH.short)), // IANA timezone identifier (e.g., "America/New_York", "Europe/Berlin")
    voiceModeVoice: v.optional(v.string().max(100)), // Default voice for spoken replies — a preset of the speech model; a skill's own voice wins
};

export const userSettingsFields = {
    ...userSettingsFieldsWithoutUserId,
    userId: v.string(),
};

export const userSettingsStandardSchema = v.object(userSettingsFields);
export type UserSettings = typeof userSettingsStandardSchema;

/*
 * BYOK keys below take `key` — plaintext to set (`""` clears), omitted keeps the
 * stored key. There is deliberately no `encryptedKey` input: `v.object` strips
 * it, so ciphertext echoed back from a read is ignored. Written inline, not via
 * a shared const: codegen degrades a bare const reference to `unknown`.
 * See `auth/lib/byok-keys.ts`.
 */
export const aiUserPreferencesFields = {
    autoDetectComplexity: v.optional(v.boolean()), // Automatically enable appropriate modules based on detected task complexity
    // `customAIProviders` is deliberately absent: only `chat/custom-providers.ts`
    // writes it, because saving an endpoint also validates its URL (SSRF) and
    // binds the stored key to that URL.
    customization: v.optional(
        v.object({
            additionalContext: v.optional(v.string().max(MAX_LENGTH.document)),
            aiPersonality: v.optional(v.string().max(MAX_LENGTH.long)),
            name: v.optional(v.string().max(MAX_LENGTH.short)),
            traits: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
        }),
    ),
    customModels: v.optional(
        v.record(
            v.string().max(MAX_LENGTH.short),
            v.object({
                abilities: v.array(
                    v.union(
                        v.literal("text"),
                        v.literal("image"),
                        v.literal("audio"),
                        v.literal("video"),
                        v.literal("document"),
                        v.literal("function_calling"),
                        v.literal("code"),
                        v.literal("reasoning"),
                    ),
                ),
                contextLength: v.number(),
                enabled: v.boolean(),
                maxTokens: v.number(),
                modelId: v.string().max(MAX_LENGTH.short),
                name: v.optional(v.string().max(MAX_LENGTH.short)),
                providerId: v.union(
                    ...["openai", "anthropic", "google", "groq", "fal"].map((p) => v.literal(p)),
                    v.literal("openrouter"),
                    v.string().max(MAX_LENGTH.short),
                ),
            }),
        ),
    ),
    defaultModels: v.optional(
        v.object({
            firstLastFrameToVideo: v.optional(v.string().max(MAX_LENGTH.short)),
            imagesToImage: v.optional(v.string().max(MAX_LENGTH.short)),
            imagesToVideo: v.optional(v.string().max(MAX_LENGTH.short)),
            imageToImage: v.optional(v.string().max(MAX_LENGTH.short)),
            imageToText: v.optional(v.string().max(MAX_LENGTH.short)),
            imageToVideo: v.optional(v.string().max(MAX_LENGTH.short)),
            mixedToVideo: v.optional(v.string().max(MAX_LENGTH.short)),
            // Image
            textToImage: v.optional(v.string().max(MAX_LENGTH.short)),
            // Text
            textToText: v.optional(v.string().max(MAX_LENGTH.short)),
            // Video
            textToVideo: v.optional(v.string().max(MAX_LENGTH.short)),
            videoToText: v.optional(v.string().max(MAX_LENGTH.short)),
            videoToVideo: v.optional(v.string().max(MAX_LENGTH.short)),
        }),
    ),
    enableDatasource: v.optional(v.boolean()), // Enable data source module: validates data quality and prioritizes authoritative sources
    enableKnowledge: v.optional(v.boolean()), // Enable knowledge module: applies best practices, patterns, and domain-specific guidelines
    // Agent module preferences
    // Agent loop is always enabled - these control additional specialized modules
    enablePlanner: v.optional(v.boolean()), // Enable task planning module: breaks complex tasks into numbered steps with progress tracking
    generalProviders: v.optional(
        v.object({
            brave: v.optional(
                v.object({
                    country: v.optional(v.string().max(MAX_LENGTH.short)),
                    enabled: v.boolean(),
                    key: v.optional(v.string().max(MAX_LENGTH.short)),
                    safesearch: v.optional(v.union(v.literal("off"), v.literal("moderate"), v.literal("strict"))),
                    searchLang: v.optional(v.string().max(MAX_LENGTH.short)),
                }),
            ),
            firecrawl: v.optional(v.object({ enabled: v.boolean(), key: v.optional(v.string().max(MAX_LENGTH.short)) })),
            serper: v.optional(
                v.object({
                    country: v.optional(v.string().max(MAX_LENGTH.short)),
                    enabled: v.boolean(),
                    key: v.optional(v.string().max(MAX_LENGTH.short)),
                    language: v.optional(v.string().max(MAX_LENGTH.short)),
                }),
            ),
            supermemory: v.optional(v.object({ enabled: v.boolean(), key: v.optional(v.string().max(MAX_LENGTH.short)) })),
            tavily: v.optional(v.object({ enabled: v.boolean(), key: v.optional(v.string().max(MAX_LENGTH.short)) })),
        }),
    ),
    mcpServers: v.optional(
        v.array(
            v.object({
                enabled: v.boolean(),
                headers: v.optional(
                    v.array(
                        v.object({
                            key: v.string().max(MAX_LENGTH.short),
                            value: v.string().max(MAX_LENGTH.long),
                        }),
                    ),
                ),
                icon: v.optional(v.string().max(MAX_LENGTH.url)),
                name: v.string().max(MAX_LENGTH.short),
                protocol: v.union(v.literal("sse"), v.literal("http")),
                url: v.string().max(MAX_LENGTH.url),
            }),
        ),
    ),
    // Messenger bot keys (BYOK — per-user bot tokens and webhook secrets for Telegram, Slack,
    // Discord, WhatsApp, LINE, Feishu/Lark, Teams and WeChat; ids are `<platform>_<name>`)
    // Same `{ enabled, key }` input as providerApiKeys; stored as `{ enabled, encryptedKey }`
    messengerKeys: v.optional(
        v.record(
            v.string().max(MAX_LENGTH.short), // "telegram_bot_token" | "telegram_webhook_secret" | "slack_bot_token" | "slack_signing_secret" | "discord_bot_token" | "discord_public_key"
            v.object({
                enabled: v.boolean(),
                key: v.optional(v.string().max(MAX_LENGTH.short)),
            }),
        ),
    ),
    // Model filter rules — geographic/compliance/privacy restrictions
    modelFilterRules: v.optional(
        v.object({
            allowedModels: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
            allowedProviders: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
            allowedRegions: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
            // Model picker only: hides a lab (creator slug, e.g. "meta"). The gateway ignores it.
            blockedCreators: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
            blockedModels: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
            blockedProviders: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
            blockedRegions: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
            denyDataCollection: v.optional(v.boolean()),
            requireZDR: v.optional(v.boolean()),
        }),
    ),

    modelOverrides: v.optional(v.record(v.string().max(MAX_LENGTH.short), v.boolean())),
    providerApiKeys: v.optional(
        v.record(
            v.string().max(MAX_LENGTH.short), // "openrouter" | "groq" | "xai" | "requesty"
            v.object({
                enabled: v.boolean(),
                key: v.optional(v.string().max(MAX_LENGTH.short)),
            }),
        ),
    ),
    searchIncludeSourcesByDefault: v.optional(v.boolean()),
    searchProvider: v.optional(v.union(v.literal("firecrawl"), v.literal("brave"), v.literal("tavily"), v.literal("serper"))),

    selectedModel: v.optional(v.string().max(MAX_LENGTH.short)),

    showTimestamps: v.optional(v.boolean()),

    // Per-tool permission overrides — see chat/lib/tool-permissions.ts.
    toolPermissions: v.optional(v.record(v.string().max(MAX_LENGTH.short), v.union(v.literal("auto"), v.literal("ask"), v.literal("off")))),
};
