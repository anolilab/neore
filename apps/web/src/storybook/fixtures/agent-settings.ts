import { api } from "@neore/backend/api";

import { ago, DAY, HOUR, MINUTE } from "../clock";
import type { LunoraFixture } from "../lunora";
import { lunora } from "../lunora";
import { COMPUTERS, LAPTOP, UNANSWERED } from "./computer-tasks";
import { userFixtures } from "./user";

/** The signed-in preferences row the agent group of settings tabs reads: keys, MCP servers, agent switches. */
const AGENT_PREFERENCES = {
    autoDetectComplexity: false,
    autoMediaEnrichment: false,
    browserClickMode: "page",
    codingAgentCommitIdentity: "agent",
    enableDatasource: false,
    enableKnowledge: true,
    enablePlanner: true,
    generalProviders: {
        tavily: { createdAt: ago(40 * DAY), enabled: true, hasKey: true, last4: "9f2c" },
    },
    mcpServers: [
        { enabled: true, name: "docs", protocol: "http", url: "https://docs.example.com/mcp" },
        {
            enabled: true,
            headers: [{ key: "Authorization", value: "Bearer ••••" }],
            name: "Linear",
            protocol: "sse",
            url: "https://mcp.linear.example/sse",
        },
        { enabled: false, name: "Local files", protocol: "http", url: "https://files.example.com/mcp" },
    ],
    messengerKeys: {
        telegram_bot_token: { createdAt: ago(12 * DAY), enabled: true, hasKey: true, last4: "Q7xA" },
    },
    providerApiKeys: {
        anthropic: { createdAt: ago(60 * DAY), enabled: true, hasKey: true, last4: "k3Zp", lastRotatedAt: ago(9 * DAY) },
        openrouter: { createdAt: ago(21 * DAY), enabled: true, hasKey: true, last4: "d81e" },
    },
} as const;

/** What the agent, MCP, tools, sub-agent roles and API keys tabs read, populated with a few real-looking rows. */
export const agentSettingsFixtures = (): LunoraFixture[] => [
    ...userFixtures({ preferences: AGENT_PREFERENCES as never }),
    lunora(api.chat.mcp_registry.listMcpRegistryServers, { error: "The MCP registry is currently unavailable.", ok: false }),
    lunora(api.connectors.mcp_servers.listMcpServerSignIns, [
        {
            accountLabel: "ada@example.com",
            hasRefreshToken: true,
            scopes: ["read", "write"],
            serverName: "Linear",
            serverUrl: "https://mcp.linear.example/sse",
            status: "connected",
            tokenExpiresAt: ago(-HOUR),
        },
    ]),
    lunora(api.connectors.mcp_oauth_clients.listMcpOAuthClients, {
        clients: [
            { clientId: "linear-desktop-client", hasSecret: true, serverName: "Linear", serverUrl: "https://mcp.linear.example/sse", updatedAt: ago(-HOUR) },
        ],
    }),
    lunora(api.chat.tool_permissions.getToolPermissionSettings, {
        autoApproveLowRisk: false,
        builtIn: [
            { available: true, category: "Search", defaultMode: "auto", key: "builtin:webSearch", name: "webSearch" },
            { available: true, category: "Search", defaultMode: "auto", key: "builtin:fetchUrl", name: "fetchUrl" },
            { available: true, category: "Files", defaultMode: "ask", key: "builtin:writeFile", name: "writeFile" },
            { available: false, category: "Files", defaultMode: "ask", key: "builtin:runShell", name: "runShell" },
        ],
        grants: { "mcp:docs@0a0da328d4337bea9167a774c3e2c297:search": ago(-3 * HOUR), "builtin:writeFile": ago(-30 * MINUTE) },
        lowRiskTrustedServers: ["docs"],
        overrides: { "builtin:fetchUrl": "ask", "builtin:writeFile": "off" },
    }),
    lunora(api.chat.tool_permissions.listMcpToolPermissions, {
        servers: [
            {
                error: null,
                name: "docs",
                tools: [
                    {
                        alwaysAsks: false,
                        defaultMode: "auto",
                        description: "Search the documentation.",
                        destructive: false,
                        key: "mcp:docs@0a0da328d4337bea9167a774c3e2c297:search",
                        name: "search",
                        readOnly: true,
                    },
                    {
                        alwaysAsks: false,
                        defaultMode: "ask",
                        description: "Delete a page.",
                        destructive: true,
                        key: "mcp:docs@0a0da328d4337bea9167a774c3e2c297:delete",
                        name: "delete",
                        readOnly: false,
                    },
                ],
            },
            { error: "Connection refused", name: "Linear", tools: [] },
        ],
    }),
    lunora(api.sub_agents.role_settings.getSubAgentRoles, {
        project: null,
        user: {
            implementation: { mode: "prefer", model: "anthropic/claude-sonnet-4.5" },
            review: { instructions: "Check every change against our style guide.", mode: "always", model: "anthropic/claude-sonnet-4.5" },
        },
    }),
];

const TRIGGER_BASE = {
    botComputer: false,
    botId: null,
    computerAgent: null,
    createdBy: null,
    deliverTo: null,
    sourceThreadId: null,
    workflow: null,
    description: null,
    eventSource: null,
    eventStatus: null,
    filters: [],
    inputTemplate: "Summarize my inbox and highlight urgent items.",
    lastError: null,
    nextTriggerAt: null,
    precheck: null,
    quietWhenEmpty: false,
    searchMode: null,
    systemPrompt: null,
    timezone: null,
    updatedAt: ago(DAY),
    webhookPreviousSecretExpiresAt: null,
    webhookSignatureScheme: null,
} as const;

/** The triggers tab: one schedule, one webhook and one that failed last time. */
export const triggerFixtures = (): LunoraFixture[] => [
    ...userFixtures(),
    lunora(api.chat.pause_scope.getPauseState, {}),
    lunora(api.bots.functions.listBots, []),
    lunora(api.bots.computers.listBotComputers, []),
    lunora(api.triggers.functions.getTriggers, [
        {
            ...TRIGGER_BASE,
            _creationTime: ago(14 * DAY),
            _id: "trigger-daily",
            createdAt: ago(14 * DAY),
            cronExpression: "0 8 * * *",
            description: "Summarize my email inbox every morning",
            enabled: true,
            lastTriggeredAt: ago(4 * HOUR),
            model: "anthropic/claude-sonnet-4.5",
            name: "Daily inbox summary",
            timezone: "Europe/Berlin",
            triggerCount: 14,
            type: "schedule",
        },
        {
            ...TRIGGER_BASE,
            _creationTime: ago(6 * DAY),
            _id: "trigger-deploys",
            createdAt: ago(6 * DAY),
            cronExpression: null,
            enabled: true,
            lastError: "The model refused the request.",
            lastTriggeredAt: ago(2 * DAY),
            model: "anthropic/claude-sonnet-4.5",
            name: "Deploy notifications",
            triggerCount: 3,
            type: "webhook",
            webhookSignatureScheme: "timestamped",
        },
        {
            ...TRIGGER_BASE,
            _creationTime: ago(3 * DAY),
            _id: "trigger-weekly",
            createdAt: ago(3 * DAY),
            cronExpression: "0 9 * * 1",
            enabled: false,
            lastTriggeredAt: null,
            model: "anthropic/claude-sonnet-4.5",
            name: "Weekly planning",
            triggerCount: 0,
            type: "schedule",
        },
    ] as never),
    lunora(api.triggers.functions.getTriggerExecutions, []),
    lunora(api.workflow.functions.listStartableWorkflows, { continueCursor: null, isDone: true, workflows: [] }),
];

const ISSUES = {
    ...TRIGGER_BASE,
    _creationTime: ago(9 * DAY),
    _id: "trigger-issues",
    computerAgent: LAPTOP,
    createdAt: ago(9 * DAY),
    cronExpression: null,
    description: "New issues of the shop",
    enabled: true,
    inputTemplate: "Look into the reported issue. When it is a fault of ours, fix it and add a test. Do not commit.",
    lastTriggeredAt: ago(3 * MINUTE),
    model: "anthropic/claude-sonnet-4.5",
    name: "Shop issues",
    triggerCount: 6,
    type: "webhook",
    webhookSignatureScheme: "native",
};

const at = (more: object) => {
    return { agentLabel: LAPTOP.agentLabel, deviceName: LAPTOP.deviceName, folderLabel: LAPTOP.folderLabel, run: null, ...more };
};

const delivery = (id: string, startedAt: number, more: object) => {
    return {
        _id: id,
        completedAt: startedAt + 7 * MINUTE,
        computer: at({}),
        error: null,
        prompt: null,
        startedAt,
        status: "completed",
        threadId: "thread_1",
        workflowExecutionId: null,
        ...more,
    };
};

/** A webhook whose deliveries an agent on the person's computer works on, in every state a delivery can be in. */
export const computerTriggerFixtures = (): LunoraFixture[] => [
    ...triggerFixtures(),
    lunora(api.devices.functions.listDevices, COMPUTERS),
    lunora(api.triggers.functions.getTriggers, [ISSUES] as never),
    lunora(api.triggers.functions.getTriggerExecutions, [
        delivery("run-waits", ago(MINUTE), {
            completedAt: null,
            computer: at({ run: { reason: "computer_busy", state: "waiting_for_computer", until: ago(-14 * MINUTE) } }),
            status: "running",
            threadId: null,
        }),
        delivery("run-asks", ago(3 * MINUTE), {
            completedAt: null,
            computer: at({ run: { answerIn: "window", state: "waiting_for_person", threadId: "thread_1", until: ago(-27 * MINUTE) } }),
            status: "running",
        }),
        delivery("run-done", ago(5 * HOUR), {}),
        delivery("run-stopped", ago(8 * HOUR), {
            error: UNANSWERED,
            status: "stopped",
        }),
        delivery("run-failed", ago(DAY), { error: "The agent is signed out on the computer. Sign it in there, then run it again.", status: "failed" }),
        delivery("run-skipped", ago(2 * DAY), {
            completedAt: ago(2 * DAY),
            computer: null,
            error: "The computer was off or not connected for 15 minutes.",
            status: "filtered",
            threadId: null,
        }),
    ] as never),
];
