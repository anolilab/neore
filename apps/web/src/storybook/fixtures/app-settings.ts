import { api } from "@neore/backend/api";

import { DAY, HOUR, STORY_NOW as NOW } from "../clock";
import type { LunoraFixture } from "../lunora";
import { lunora } from "../lunora";
import { OWNER } from "./owner";

/** A row id: fixtures carry plain strings where the generated types ask for a table's branded id. */
const rowId = (value: string): never => value as never;

const CREATED = NOW - 40 * DAY;

/** The system prompt presets the presets tab lists, newest first. */
export const PRESETS = [
    {
        _creationTime: CREATED,
        _id: rowId("preset_json"),
        createdAt: NOW - 20 * DAY,
        description: "Answers only in valid JSON that matches the schema it is given.",
        modelId: "openai/gpt-5",
        name: "Strict JSON coder",
        prompt: "You are a code generator. Reply with one JSON object and nothing else. Never add commentary.",
        updatedAt: NOW - 2 * DAY,
    },
    {
        _creationTime: CREATED,
        _id: rowId("preset_review"),
        createdAt: NOW - 30 * DAY,
        description: "A blunt reviewer that lists bugs first and style last.",
        modelId: null,
        name: "Code reviewer",
        prompt: "Review the change like a senior engineer. List correctness problems first, then risks, then style. Quote the line you mean.",
        updatedAt: NOW - 9 * DAY,
    },
    {
        _creationTime: CREATED,
        _id: rowId("preset_translate"),
        createdAt: NOW - 35 * DAY,
        description: null,
        modelId: null,
        name: "Translator",
        prompt: "Translate the user's text into the language they name. Keep names, numbers and formatting unchanged.",
        updatedAt: NOW - 20 * DAY,
    },
];

/** The knowledge base's collections and files. */
export const COLLECTIONS = [
    {
        _id: rowId("collection_product"),
        description: "Specs and release notes",
        createdAt: NOW - 30 * DAY,
        isOwner: true,
        name: "Product docs",
        shared: false,
        updatedAt: NOW - 3 * DAY,
    },
    { _id: rowId("collection_legal"), createdAt: NOW - 30 * DAY, isOwner: true, name: "Contracts", shared: false, updatedAt: NOW - 30 * DAY },
];

export const KNOWLEDGE_FILES = [
    {
        _creationTime: CREATED,
        _id: rowId("file_spec"),
        chunkCount: 42,
        collectionId: COLLECTIONS[0]?._id,
        createdAt: NOW - 3 * DAY,
        mimeType: "application/pdf",
        name: "Product spec v3.pdf",
        relativePath: undefined,
        size: 1_840_000,
        sourceUrl: undefined,
        status: "indexed",
        summary: "Scope, milestones and open questions for the v3 release.",
        userId: OWNER,
    },
    {
        _creationTime: CREATED,
        _id: rowId("file_notes"),
        chunkCount: 11,
        collectionId: COLLECTIONS[0]?._id,
        createdAt: NOW - 2 * DAY,
        mimeType: "text/markdown",
        name: "Release notes.md",
        relativePath: "docs/Release notes.md",
        size: 24_500,
        sourceUrl: undefined,
        status: "indexed",
        userId: OWNER,
    },
    {
        _creationTime: CREATED,
        _id: rowId("file_url"),
        chunkCount: undefined,
        collectionId: undefined,
        createdAt: NOW - HOUR,
        mimeType: "text/html",
        name: "Pricing page",
        size: 0,
        sourceUrl: "https://example.com/pricing",
        status: "processing",
        userId: OWNER,
    },
    {
        _creationTime: CREATED,
        _id: rowId("file_broken"),
        chunkCount: undefined,
        collectionId: undefined,
        createdAt: NOW - DAY,
        error: "The file is password protected.",
        mimeType: "application/pdf",
        name: "Signed contract.pdf",
        size: 310_000,
        status: "failed",
        userId: OWNER,
    },
];

interface ReaderFields {
    chunksDone?: number;
    error?: string;
    pagesDone?: number;
    pagesTotal?: number;
    phase: "clearing" | "indexing" | "reading";
    status?: string;
    stopped?: boolean;
}

/** A file over 5 MB, which the document reader reads: `documentJob` is what says so. */
const readerFile = (id: string, name: string, fields: ReaderFields) => {
    const { chunksDone = 0, error, pagesDone = 0, pagesTotal = 0, phase, status = "processing", stopped } = fields;

    return {
        _creationTime: CREATED,
        _id: rowId(id),
        chunkCount: undefined,
        collectionId: undefined,
        createdAt: NOW - HOUR,
        documentJob: true,
        error,
        ingestProgress: { chunksDone, pagesDone, pagesTotal, phase, ...(stopped && { stopped }) },
        mimeType: "application/pdf",
        name,
        size: 48_000_000,
        status,
        userId: OWNER,
    };
};

/** Large files on their way: read with and without a page count or a first page, indexed, and cleared before a new try. */
export const KNOWLEDGE_READING_FILES = [
    readerFile("file_reading", "Service manual.pdf", { pagesDone: 1240, pagesTotal: 4397, phase: "reading" }),
    readerFile("file_counting", "Field reports.pdf", { pagesDone: 12, phase: "reading" }),
    readerFile("file_indexing", "Parts catalogue.pdf", { chunksDone: 2816, pagesDone: 900, pagesTotal: 900, phase: "indexing" }),
    readerFile("file_clearing", "Wiring diagrams.pdf", { phase: "clearing" }),
    readerFile("file_opening", "Annual report.pdf", { pagesTotal: 800, phase: "reading" }),
];

/** Large files that ended: stopped by their owner, failed in the reader, and a small one failed in the parser, which has no new try. */
export const KNOWLEDGE_ENDED_FILES = [
    readerFile("file_stopped", "Service manual.pdf", {
        error: "Stopped.",
        pagesDone: 1240,
        pagesTotal: 4397,
        phase: "reading",
        status: "failed",
        stopped: true,
    }),
    readerFile("file_unread", "Archive scan.pdf", { error: "The file is password protected.", phase: "reading", status: "failed" }),
    ...KNOWLEDGE_FILES.filter((file) => file.status === "failed"),
];

/** The owner's learned procedures, in their own scope: an unlocked one, one they edited, and an archived one. */
const LEARNED = [
    {
        _id: rowId("learned_docs"),
        createdAt: NOW - 20 * DAY,
        lastUsedAt: NOW - 2 * DAY,
        status: "active" as const,
        steps: "1. Build the docs site.\n2. Check the links.\n3. Publish the preview.",
        title: "Preview the docs site",
        updatedAt: NOW - 2 * DAY,
        useCount: 3,
        whenToUse: "When asked to publish or preview documentation.",
    },
    {
        _id: rowId("learned_release"),
        createdAt: NOW - 30 * DAY,
        lastUsedAt: NOW - 9 * DAY,
        lockedAt: NOW - 8 * DAY,
        status: "active" as const,
        steps: "1. Bump the version.\n2. Write the changelog.\n3. Tag the release.",
        title: "Cut a release",
        updatedAt: NOW - 8 * DAY,
        useCount: 5,
        whenToUse: "When asked to ship a new version.",
    },
    {
        _id: rowId("learned_old"),
        archivedReason: "evicted" as const,
        createdAt: NOW - 60 * DAY,
        lastUsedAt: NOW - 40 * DAY,
        status: "archived" as const,
        steps: "1. Export the report.\n2. Email it.",
        title: "Send the weekly report",
        updatedAt: NOW - 35 * DAY,
        useCount: 1,
        whenToUse: "Every Friday afternoon.",
    },
];

/** What the memory section lists: one of every kind of row it draws. */
export const MEMORIES = [
    {
        _creationTime: CREATED,
        _id: rowId("memory_name"),
        createdAt: NOW - 30 * DAY,
        fromBot: false,
        hasEvidence: true,
        lastConfirmedAt: NOW - 2 * DAY,
        memory: "Works as a product designer in Berlin and prefers metric units.",
        pinned: true,
        source: "auto",
        status: "stated" as const,
        threadId: undefined,
        type: "identity" as const,
    },
    {
        _creationTime: CREATED,
        _id: rowId("memory_trip"),
        createdAt: NOW - 6 * DAY,
        eventEnd: "2026-11-14",
        eventStart: "2026-11-10",
        fromBot: false,
        hasEvidence: false,
        lastConfirmedAt: NOW - 6 * DAY,
        memory: "Travels to Lisbon for a design conference.",
        pinned: false,
        source: "reflection",
        status: "confirmed" as const,
        type: "activity" as const,
    },
    {
        _creationTime: CREATED,
        _id: rowId("memory_style"),
        createdAt: NOW - 12 * DAY,
        fromBot: false,
        hasEvidence: false,
        lastConfirmedAt: NOW - 5 * HOUR,
        memory: "Likes short answers with the conclusion first.",
        pinned: false,
        source: "manual",
        status: "stated" as const,
        type: "preference" as const,
    },
    {
        _creationTime: CREATED,
        _id: rowId("memory_import"),
        createdAt: NOW - 20 * DAY,
        fromBot: false,
        hasEvidence: false,
        importedFrom: "chatgpt" as const,
        lastConfirmedAt: NOW - 20 * DAY,
        memory: "Writes TypeScript with React and runs everything on Cloudflare.",
        pinned: false,
        source: "imported",
        status: "mentionedOnce" as const,
        type: "context" as const,
    },
];

/** The notification push endpoints: configured, with nothing subscribed here. */
const pushFixtures = (): LunoraFixture[] => [
    lunora(api.notifications.push.getPushConfig, {
        publicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
        subscriptionCount: 0,
    }),
    lunora(api.notifications.push.getPushSubscriptionStatus, { current: false, subscribed: false }),
];

/**
 * What the app group's tabs read beyond the user rows: presets, the knowledge base, memories and push. Spread after
 * `userFixtures()`.
 */
export const appSettingsFixtures = (options: { memories?: typeof MEMORIES } = {}): LunoraFixture[] => {
    const memories = options.memories ?? MEMORIES;

    return [
        lunora(api.system_prompts.functions.listPresets, PRESETS),
        lunora(api.knowledge.functions.listFiles, KNOWLEDGE_FILES),
        lunora(api.knowledge.collections.listCollections, COLLECTIONS),
        lunora(api.memory.functions.listUserMemories, memories),
        lunora(api.skills.learned_functions.listLearnedSkills, ({ status }) => LEARNED.filter((row) => row.status === status)),
        lunora(api.memory.functions.getMemoryStats, () => {
            const byType: Record<string, number> = {};

            for (const memory of memories) {
                byType[memory.type] = (byType[memory.type] ?? 0) + 1;
            }

            // These fixtures hold current memories only: no retired history. The latest digest below is stored.
            return {
                byType,
                capped: false,
                hasDigests: true,
                pinned: memories.filter((memory) => memory.pinned).length,
                retired: 0,
                retiredCapped: false,
                total: memories.length,
            };
        }),
        lunora(api.memory.reflection.getLatestMemoryDigest, {
            _id: rowId("digest_today"),
            createdAt: NOW - 8 * HOUR,
            learned: [{ memory: "Likes short answers with the conclusion first.", memoryId: rowId("memory_style"), type: "preference" }],
            localDay: "2026-11-05",
            stats: { contradictionsResolved: 0, decayed: 1, merged: 2, newMemories: 3, promoted: 1, retired: 0 },
            summary: "You asked for shorter answers twice, so that preference is now pinned in your notes.",
        }),
        // No memory import has run.
        lunora(api.memory.import_job.getMemoryImportProgress, null),
        ...pushFixtures(),
    ];
};

/** The tab's own user settings: memory on, a few favourites with nicknames, one retired nickname. */
export const APP_SETTINGS = {
    favoriteModels: ["anthropic/claude-sonnet-4.5", "google/gemini-3-flash-preview", "openai/gpt-5"],
    memoryEnabled: true,
    modelNicknames: { "anthropic/claude-sonnet-4.5": "Sonnet", "cf-llama-4-scout": "Scout", "retired/old-model": "Old reliable" },
    nickname: "Dani",
    profession: "Product designer",
    aboutMe: "I design interfaces for developer tools and work from Berlin.",
    customInstructions: "Answer in short paragraphs and put the conclusion first.",
    threadTitleInstructions: "Keep titles under four words.",
};
