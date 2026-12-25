import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";

interface Tutorial {
    description: MessageDescriptor;
    /** The page of the documentation that teaches it, and the heading there. */
    doc: string;
    hash?: string;
    title: MessageDescriptor;
}

export const TUTORIAL_GROUPS: { id: string; name: MessageDescriptor; tutorials: Tutorial[] }[] = [
    {
        id: "getting-started",
        name: msg`Getting started`,
        tutorials: [
            {
                description: msg`Create your account and send your first message. Learn about the chat interface, model selection, and basic settings.`,
                doc: "chat",
                title: msg`Your first chat`,
            },
            {
                description: msg`Explore search modes, deep research, web search, academic search, and how to get the best results from each.`,
                doc: "tools",
                hash: "web-search",
                title: msg`Using search modes`,
            },
            {
                description: msg`Learn how to organize your conversations with tags, projects, pinning, and the sidebar.`,
                doc: "chat",
                hash: "thread-management",
                title: msg`Organizing threads`,
            },
        ],
    },
    {
        id: "advanced",
        name: msg`Advanced features`,
        tutorials: [
            {
                description: msg`Enable Deep Work mode for complex multi-step tasks. The AI will iterate up to 25 times to complete your request.`,
                doc: "chat",
                hash: "deep-work-mode-auto-continue",
                title: msg`Deep Work mode`,
            },
            {
                description: msg`Create documents, presentations, spreadsheets, and code artifacts directly in the chat canvas.`,
                doc: "chat",
                hash: "canvas-document-artifacts",
                title: msg`Canvas and artifacts`,
            },
            {
                description: msg`Upload files to the knowledge base for AI-powered search and retrieval across your conversations.`,
                doc: "knowledge-base",
                title: msg`Knowledge base`,
            },
            {
                description: msg`Use the AI memory system to remember preferences, facts, and context across conversations.`,
                doc: "memory",
                title: msg`Memory`,
            },
        ],
    },
    {
        id: "integrations",
        name: msg`Integrations`,
        tutorials: [
            {
                description: msg`Connect Telegram, Slack, or Discord bots to chat with AI directly from your messaging apps.`,
                doc: "messenger",
                title: msg`Messenger bots`,
            },
            {
                description: msg`Set up triggers to automate tasks on a schedule, via webhooks, or in response to events.`,
                doc: "triggers",
                title: msg`Triggers and automation`,
            },
            { description: msg`Import your chat history from ChatGPT, Gemini, or Claude into Neore.`, doc: "chat-import", title: msg`Chat import` },
        ],
    },
    {
        id: "developer",
        name: msg`Developer`,
        tutorials: [
            {
                description: msg`Run code in a sandboxed environment with shell access, file operations, and persistent sessions.`,
                doc: "tools",
                hash: "code-execution",
                title: msg`Sandbox and code execution`,
            },
            {
                description: msg`Use browser automation to navigate websites, extract data, take screenshots, and interact with web pages.`,
                doc: "browser",
                title: msg`Browser automation`,
            },
            {
                description: msg`Bring your own API keys for AI providers and tools. Manage encrypted keys in settings.`,
                doc: "settings",
                hash: "api-keys",
                title: msg`Bring your own keys`,
            },
        ],
    },
];
