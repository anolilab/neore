import z from "zod/v4";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";

/**
 * Create Document Tool
 * Creates a new document/artifact (text, code, sheet, or image) within the current thread.
 */
import type { ToolCtx as ToolContext } from "../../agent/client";
import { createTool } from "../../agent/client";
import { toolsLogger } from "../../lib/logger";

const createDocumentTool = createTool<
    {
        content: string;
        kind: "text" | "code" | "sheet" | "image";
        language?: string;
        title: string;
    },
    {
        documentId: string;
        kind: string;
        threadId: string;
        title: string;
        version: number;
    },
    ToolContext
>({
    description: `Create a new document/artifact in the current conversation. Use this when the user asks you to create, write, or generate a document, code file, spreadsheet, or image.

Document kinds:
- "text": Markdown documents (articles, reports, notes, plans)
- "code": Source code files (specify language parameter)
- "sheet": CSV spreadsheet data
- "image": SVG or description for image generation

Always provide a descriptive title. For code documents, always specify the programming language.

Code documents in "html", "svg", "jsx" or "tsx" get a live preview. For a React component the user should see rendered, use language "jsx" or "tsx": ONE self-contained file whose default export (or a component named App) is the component to render. It may import only react, react-dom, lucide-react, recharts, framer-motion and clsx — no relative imports, no CSS files; style with Tailwind utility classes, which work in the preview. A page can let the user answer from it: calling window.neore.reply(text) puts that text (up to 2000 characters, plain text) in the user's message box for them to read and send; it never sends it. Call it from a button's click handler, not a form's submit: the preview blocks form submission. The preview gives the page the app's own colors as CSS variables that follow the user's light or dark theme: --neore-background, --neore-foreground, --neore-card, --neore-card-foreground, --neore-muted, --neore-muted-foreground, --neore-border, --neore-primary, --neore-primary-foreground, --neore-destructive, --neore-chart-1 to --neore-chart-5, and --neore-radius. For an answer page such as a chart, a table or a set of options, use them for every color, with a fallback for outside the preview, and set color-scheme: var(--neore-color-scheme, light) on :root; for a page with its own design, such as a landing page, choose its colors yourself.`,
    execute: async (context, input) => {
        const { content, kind, language, title } = input;

        if (!context.threadId) {
            throw new Error("Cannot create document: no active thread");
        }

        if (!context.userId) {
            throw new Error("Cannot create document: no authenticated user");
        }

        toolsLogger.debug(`[createDocument] Creating ${kind} document: "${title}"`);

        const document = await context.runMutation(internal.agent.documents.createDocument, {
            content,
            kind,
            language,
            messageId: context.messageId,
            threadId: context.threadId as Id<"threads">,
            title,
            userId: context.userId,
        });

        toolsLogger.debug(`[createDocument] Created document ${document._id}`);

        return {
            documentId: document._id,
            kind: document.kind,
            threadId: context.threadId,
            title: document.title,
            version: document.version,
        };
    },
    inputSchema: z
        .object({
            content: z.string().meta({ description: "The full content of the document. Use markdown for text, source code for code, CSV for sheets." }),
            kind: z.enum(["text", "code", "sheet", "image"]).meta({ description: "The type of document to create" }),
            language: z.string().optional().meta({
                description:
                    "Programming language for code documents (e.g., 'typescript', 'python', 'rust'; 'jsx'/'tsx' for a previewable React component). Required when kind is 'code'.",
            }),
            title: z.string().min(1).max(200).meta({ description: "A descriptive title for the document" }),
        })
        .strict(),
    title: "Create Document",
});

export default createDocumentTool;
