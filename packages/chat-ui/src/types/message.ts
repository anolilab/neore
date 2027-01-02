export interface TextPart {
    /**
     * Set by the backend; `neore.pageContext` marks an attached web page (see `utils/page-context.ts`), `neore.commandOutput`
     * the report of a command that woke the chat (`utils/command-report.ts`).
     */
    providerMetadata?: { [provider: string]: unknown; neore?: { commandOutput?: unknown; pageContext?: unknown } };
    text: string;
    type: "text";
}

export interface ReasoningPart {
    text: string;
    type: "reasoning";
}

export interface ImagePart {
    filename?: string;
    image: string;
    nsfwStatus?: string;
    prompt?: string;
    type: "image";
}

export interface FilePart {
    data?: string;
    filename?: string;
    mediaType?: string;
    nsfwStatus?: string;
    type: "file";
    url?: string;
}

export interface ToolPart {
    /** Present once the tool call went through human approval (`needsApproval`). */
    approval?: { approved?: boolean; id: string; reason?: string };

    /**
     * `neore` carries an MCP call's real server and tool names, when the backend labelled it, and `autoApproval` when the
     * user's quick check let the call run without asking (`utils/auto-approval.ts`).
     */
    callProviderMetadata?: { neore?: { autoApproval?: unknown; mcpServerName?: unknown; mcpServerRemoved?: unknown; mcpToolName?: unknown } };
    errorText?: string;
    input?: unknown;
    output?: unknown;
    /** Set when the page left a large output out: `output` is then absent until the view fetches it on expand. */
    outputRef?: ToolOutputRef;
    state?: "approval-requested" | "approval-responded" | "input-available" | "input-streaming" | "output-available" | "output-denied" | "output-error";
    toolCallId: string;
    /** "tool-{toolName}" */
    type: string;
}

/** Where a left-out tool output lives, so the view can fetch it back. */
export interface ToolOutputRef {
    messageId: string;
    threadId: string;
    toolCallId: string;
}

export interface SourceUrlPart {
    sourceId: string;
    title?: string;
    type: "source-url";
    url: string;
}

export interface SourceDocumentPart {
    filename?: string;
    mediaType?: string;
    sourceId: string;
    title?: string;
    type: "source-document";
}

export type MessagePart =
    | FilePart
    | ImagePart
    | ReasoningPart
    | SourceDocumentPart
    | SourceUrlPart
    | TextPart
    | ToolPart
    | { [key: string]: unknown; type: string };

export interface MessageUsage {
    completionTokens: number;
    durationMs?: number;
    promptTokens: number;
    totalTokens: number;
    /** Time-to-first-token in ms */
    ttftMs?: number;
}

export interface ChatMessage {
    _creationTime?: number;
    error?: string;
    /** Why a coding agent's turn left no whole answer; the thread words it beside the message. */
    hostStop?: string;
    id: string;
    /** The browser streamed this reply from the user's own model server; set by the backend's UI conversion. */
    localReply?: boolean;
    /** Free-form per-message metadata; `prompt` and `errorType` are the keys the UI reads. */
    metadata?: { [key: string]: unknown; errorType?: string; prompt?: string };
    model?: string;
    parts: MessagePart[];
    role: "assistant" | "system" | "tool" | "user";
    /** Group chat: the participant that wrote this reply, shown as a label above it. */
    speakerName?: string;
    /** Group chat: that participant's skill id. */
    speakerSkillId?: string;
    status?: "failed" | "pending" | "streaming" | "success" | string;
    text?: string;
    usage?: MessageUsage;
}
