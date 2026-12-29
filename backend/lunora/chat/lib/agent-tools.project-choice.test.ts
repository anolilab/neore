/**
 * A person's own choice of servers for a project narrows every run's tools where they are built, before anything is connected: a left-out
 * server gets no connection and no sign-in, a left-out connector no token. It only narrows (a composer pick never widens it), a
 * server added later is left out, a rename keeps matching, and a choice that cannot be read leaves no external server.
 */
import type { ToolSet } from "ai";
import { jsonSchema } from "ai";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mappedReferences } from "../../../test/registered-api";
import { connectorServerKey, mcpServerKey } from "../../bots/tool-selectors";

vi.mock("../../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));

const bigTool = (name: string) =>
    ({
        description: `${name} ${"does a great many things for the person, and so says so at length. ".repeat(40)}`,
        execute: async () => name,
        inputSchema: jsonSchema({ type: "object" }),
    }) as unknown as ToolSet[string];

const fakeTool = (name: string) => ({ description: name, execute: async () => name, inputSchema: {} }) as unknown as ToolSet[string];

vi.mock("./tool-builder", () => {
    return {
        getToolsForModelAndMode: () => {
            return { dateTime: fakeTool("dateTime"), webSearch: fakeTool("webSearch") };
        },
        listBuiltInTools: () => [],
        PULL_REQUEST_TOOLS: [],
    };
});

const DOCS_URL = "https://docs.example/mcp";
const MAIL_URL = "https://mail.example/mcp";
const NEW_URL = "https://new.example/mcp";
const DOCS = mcpServerKey(DOCS_URL) ?? "";
const MAIL = mcpServerKey(MAIL_URL) ?? "";
const GMAIL = connectorServerKey("gmail") ?? "";

const connected = vi.hoisted(() => [] as string[][]);
const connectorsSetUp = vi.hoisted(() => [] as (string[] | null)[]);
const signInsUsed = vi.hoisted(() => [] as string[][]);
/** Whether each server lists ten large tools, enough for the run to hold them back until `findTools` finds them. */
const bigToolSets = vi.hoisted(() => {
    return { on: false };
});

vi.mock("./mcp-tools", () => {
    return {
        closeMCPClients: async () => {},
        getMCPTools: async (servers: { name: string; url: string }[]) => {
            connected.push(servers.map((server) => server.name));

            const all: [string, { endpoint: string; protocol: string; serverName: string; toolName: string; url: string }][] = [
                [
                    "mcp_docs__read",
                    {
                        endpoint: DOCS_URL,
                        protocol: "http",
                        serverName: "Docs (renamed)",
                        toolName: "read",
                        url: DOCS_URL,
                    },
                ],
                [
                    "mcp_mail__send",
                    {
                        endpoint: MAIL_URL,
                        protocol: "http",
                        serverName: "mail",
                        toolName: "send",
                        url: MAIL_URL,
                    },
                ],
                [
                    "mcp_new__ping",
                    {
                        endpoint: NEW_URL,
                        protocol: "http",
                        serverName: "new",
                        toolName: "ping",
                        url: NEW_URL,
                    },
                ],
            ];
            const small = all.filter(([, source]) => servers.some((server) => server.url === source.url));
            // Ten tools a server, each with a long description: together over what a request carries up front.
            const big = small.flatMap(([, source]) =>
                Array.from(
                    { length: 10 },
                    (_, index) =>
                        [
                            `mcp_${source.serverName
                                .toLowerCase()
                                .replaceAll(/[^a-z0-9]+/gu, "_")
                                .replaceAll(/^_|_$/gu, "")}__tool${String(index)}`,
                            { ...source, toolName: `tool${String(index)}` },
                        ] as const,
                ),
            );
            const descriptors = new Map(
                (bigToolSets.on ? big : small).map(([name, source]) => [name, { ...source, ...descriptorsOf.get(source.url)?.(source.toolName) }]),
            );

            return {
                clients: servers.map((server) => `client:${server.name}`),
                descriptors,
                errors: [],
                tools: Object.fromEntries([...descriptors.keys()].map((name) => [name, bigToolSets.on ? bigTool(name) : fakeTool(name)])),
            };
        },
    };
});

vi.mock("../../connectors/lib/grant-runtime", () => {
    return {
        getConnectorMcpServers: async (_ctx: unknown, _userId: string, keep?: (slug: string) => boolean) => {
            connectorsSetUp.push(keep ? ["gmail", "slack"].filter((slug) => keep(slug)) : null);

            return [];
        },
        withMcpServerGrants: async (
            _ctx: unknown,
            _userId: string,
            servers: { name: string }[],
            options: { keep?: (server: { name: string }) => boolean } = {},
        ) => {
            signInsUsed.push(servers.filter((server) => options.keep?.(server) !== false).map((server) => server.name));

            return servers;
        },
    };
});

const { buildAgentTools } = await import("./agent-tools");
const { serverToolDescriptors } = await import("./tool-permissions");

/** By the server's address, as each is listed. */
const descriptorsOf = new Map([
    [DOCS_URL, await serverToolDescriptors({ name: "Docs (renamed)", url: DOCS_URL })],
    [MAIL_URL, await serverToolDescriptors({ name: "mail", url: MAIL_URL })],
    [NEW_URL, await serverToolDescriptors({ name: "new", url: NEW_URL })],
]);

/** Project of each chat (`getRunProjectId`); `"fail"` throws, `null` is no project. */
let chatProject: Record<string, "fail" | string | null>;
/** The caller's choice per project (`getProjectToolKeys`); `"fail"` throws, absent = no choice. */
let choices: Record<string, "fail" | string[]>;
/** Projects that no longer exist: a read that asks for existence (`mustExist`) answers no external server for them, as the query does. */
let deletedProjects: Set<string>;
/** The project each task names (`getTaskToolProject`); `"fail"` throws (a task that is gone), `null` is no project. */
let taskProject: Record<string, "fail" | string | null>;
let taskReads: unknown[];
/** What the task allows its runs (`getTaskRunLimits`); `"fail"` throws. */
let taskLimits: "fail" | { skillIds?: string[]; tools?: string[]; withheld?: string[] };
/** The entries turned off for each chat (`getRunOffServers`); `"fail"` throws, absent = nothing off. */
let threadOff: Record<string, "fail" | string[]>;
let offReads: unknown[];
let projectReads: unknown[];
let settingsReads: unknown[];
let includeNewServer: boolean;
let includeDuplicate: boolean;

const ctx = () =>
    ({
        runQuery: vi.fn(async (reference: string, args: { mustExist?: boolean; projectId?: string; taskId?: string; threadId?: string }) => {
            switch (reference) {
                case "auth_functions:getMCPServersQuery": {
                    return [
                        { enabled: true, name: "Docs (renamed)", protocol: "http", url: DOCS_URL },
                        { enabled: true, name: "mail", protocol: "http", url: MAIL_URL },
                        ...(includeNewServer ? [{ enabled: true, name: "new", protocol: "http", url: NEW_URL }] : []),
                        // A second saved server at the address of the first.
                        ...(includeDuplicate ? [{ enabled: true, name: "Docs (copy)", protocol: "http", url: DOCS_URL }] : []),
                    ];
                }
                case "auth_organization_policy:getPermissionCapQuery": {
                    return "auto";
                }
                case "bots_functions:getBotToolSelectionForRun": {
                    return null;
                }
                case "chat_thread_servers:getRunOffServers": {
                    offReads.push(args);

                    const found = threadOff[args.threadId ?? ""] ?? [];

                    if (found === "fail") {
                        throw new Error("read failed");
                    }

                    return found;
                }
                case "chat_tool_permissions:getLowRiskApprovalContext": {
                    return false;
                }
                case "chat_tool_permissions:getThreadPermissionMode": {
                    return null;
                }
                case "chat_tool_permissions:getToolPermissionsQuery": {
                    return Object.fromEntries(
                        [[DOCS_URL, "read"] as const, [MAIL_URL, "send"] as const, [NEW_URL, "ping"] as const].map(([url, tool]) => [
                            descriptorsOf.get(url)?.(tool).key,
                            "auto",
                        ]),
                    );
                }
                case "projects_tool_choice:getProjectToolKeys": {
                    settingsReads.push(args);

                    if (args.mustExist === true && deletedProjects.has(args.projectId ?? "")) {
                        return [];
                    }

                    const found = choices[args.projectId ?? ""];

                    if (found === "fail") {
                        throw new Error("read failed");
                    }

                    return found ?? null;
                }
                case "projects_tool_choice:getRunProjectId": {
                    projectReads.push(args);

                    const found = chatProject[args.threadId ?? ""] ?? null;

                    if (found === "fail") {
                        throw new Error("read failed");
                    }

                    return found;
                }
                case "source_control_pr_agent:linkedPullRequestsOfThread": {
                    return { complete: true, links: [] };
                }
                case "tasks_internal:getTaskToolProject": {
                    taskReads.push(args);

                    const found = taskProject[args.taskId ?? ""] ?? null;

                    if (found === "fail") {
                        throw new Error("task gone");
                    }

                    return found;
                }
                case "tasks_scope:getTaskRunLimits": {
                    if (taskLimits === "fail") {
                        throw new Error("task gone");
                    }

                    return taskLimits;
                }
                default: {
                    return {};
                }
            }
        }),
    }) as never;

const names = (tools: ToolSet): string[] => Object.keys(tools).toSorted((a, b) => a.localeCompare(b));

const chat = async (extra: Partial<Parameters<typeof buildAgentTools>[1]> = {}) =>
    await buildAgentTools(ctx(), { model: "m", organizationId: null, searchMode: "web", threadId: "thread-1", userId: "person", ...extra });

const toolNames = async (extra: Partial<Parameters<typeof buildAgentTools>[1]> = {}): Promise<string[]> => {
    const { tools } = await chat(extra);

    return names(tools);
};

const EVERYTHING = ["dateTime", "mcp_docs__read", "mcp_mail__send", "webSearch"];

beforeEach(() => {
    connected.length = 0;
    connectorsSetUp.length = 0;
    signInsUsed.length = 0;
    projectReads = [];
    settingsReads = [];
    threadOff = {};
    offReads = [];
    includeNewServer = false;
    includeDuplicate = false;
    bigToolSets.on = false;
    chatProject = { "thread-1": "project-1" };
    choices = {};
    deletedProjects = new Set();
    taskProject = {};
    taskReads = [];
    taskLimits = {};
});

describe("buildAgentTools with a person's choice of servers for the project", () => {
    it("keeps every server when the person made no choice", async () => {
        expect(await toolNames()).toStrictEqual(EVERYTHING);
        expect(connectorsSetUp).toStrictEqual([null]);
    });

    it("keeps only the listed servers, and never connects to or signs in to the others", async () => {
        choices = { "project-1": [DOCS] };

        const { mcpServerNames, tools } = await chat();

        expect(names(tools)).toStrictEqual(["dateTime", "mcp_docs__read", "webSearch"]);
        expect(connected).toStrictEqual([["Docs (renamed)"]]);
        expect(signInsUsed).toStrictEqual([["Docs (renamed)"]]);
        expect(mcpServerNames).toStrictEqual(["Docs (renamed)"]);
    });

    it("gives an empty list as no external server, with the built-ins kept", async () => {
        choices = { "project-1": [] };

        expect(await toolNames()).toStrictEqual(["dateTime", "webSearch"]);
        expect(connected).toStrictEqual([[]]);
        expect(signInsUsed).toStrictEqual([[]]);
        expect(connectorsSetUp).toStrictEqual([[]]);
    });

    it("keeps a renamed server: the choice names it by address", async () => {
        choices = { "project-1": [MAIL] };

        expect(await toolNames()).toStrictEqual(["dateTime", "mcp_mail__send", "webSearch"]);
    });

    it("leaves out a server added after the choice was made", async () => {
        choices = { "project-1": [DOCS, MAIL] };
        includeNewServer = true;

        expect(await toolNames()).toStrictEqual(EVERYTHING);
        expect(connected).toStrictEqual([["Docs (renamed)", "mail"]]);
    });

    it("is never widened by the composer's pick: the pick narrows further", async () => {
        choices = { "project-1": [DOCS] };

        expect(await toolNames({ mcpServerNames: ["mail"] })).toStrictEqual(["dateTime", "webSearch"]);
        expect(await toolNames({ mcpServerNames: ["Docs (renamed)", "mail"] })).toStrictEqual(["dateTime", "mcp_docs__read", "webSearch"]);
    });

    it("sets up no token for a connector the choice leaves out", async () => {
        choices = { "project-1": [DOCS, GMAIL] };

        await chat();

        expect(connectorsSetUp).toStrictEqual([["gmail"]]);
    });

    it("keeps a connected app only when its key is listed, and none under an empty list", async () => {
        choices = { "project-1": [DOCS] };
        await chat();
        choices = { "project-1": [] };
        await chat();

        expect(connectorsSetUp).toStrictEqual([[], []]);
    });

    it("offers no external server when the project's chat cannot be read", async () => {
        chatProject = { "thread-1": "fail" };

        const { tools } = await chat();

        expect(names(tools)).toStrictEqual(["dateTime", "webSearch"]);
        expect(connected).toStrictEqual([[]]);
        expect(connectorsSetUp).toStrictEqual([[]]);
    });

    it("offers no external server when the choice itself cannot be read", async () => {
        choices = { "project-1": "fail" };

        expect(await toolNames()).toStrictEqual(["dateTime", "webSearch"]);
        expect(signInsUsed).toStrictEqual([[]]);
    });

    it("makes no read of the person's settings for a chat with no project", async () => {
        chatProject = { "thread-1": null };
        choices = { "project-1": [] };

        expect(await toolNames()).toStrictEqual(EVERYTHING);
        expect(settingsReads).toStrictEqual([]);
    });

    it("reads the chat's project server-side, from the thread", async () => {
        await chat();

        expect(projectReads).toStrictEqual([{ threadId: "thread-1" }]);
        expect(settingsReads).toStrictEqual([{ projectId: "project-1", userId: "person" }]);
    });

    it("narrows a headless task by the project its row names, before its chat exists", async () => {
        choices = { "project-1": [DOCS] };

        const { tools } = await buildAgentTools(ctx(), {
            headless: true,
            model: "m",
            organizationId: null,
            projectId: "project-1",
            searchMode: "web",
            userId: "person",
        });

        expect(names(tools)).toStrictEqual(["dateTime", "mcp_docs__read", "webSearch"]);
        expect(projectReads).toStrictEqual([]);
    });

    it("offers no external server to a task whose project no longer exists, even though its choice went with the project", async () => {
        deletedProjects = new Set(["project-1"]);

        const { tools } = await buildAgentTools(ctx(), {
            headless: true,
            model: "m",
            organizationId: null,
            projectId: "project-1",
            searchMode: "web",
            userId: "person",
        });

        expect(names(tools)).toStrictEqual(["dateTime", "webSearch"]);
        expect(connected).toStrictEqual([[]]);
        expect(connectorsSetUp).toStrictEqual([[]]);
        expect(signInsUsed).toStrictEqual([[]]);
    });

    it("asks for the existence of a task's own project, never of the chat's", async () => {
        await chat({ projectId: "project-2" });

        expect(settingsReads).toStrictEqual([
            { mustExist: true, projectId: "project-2", userId: "person" },
            { projectId: "project-1", userId: "person" },
        ]);
    });

    it("applies a chat's own project's choice without asking whether it exists", async () => {
        deletedProjects = new Set(["project-1"]);
        choices = { "project-1": [DOCS] };

        expect(await toolNames()).toStrictEqual(["dateTime", "mcp_docs__read", "webSearch"]);
    });

    describe("a sub-agent of a task", () => {
        const subAgent = async (chainSource = "task:task-1") =>
            await toolNames({ chainSource, headless: true, headlessCanAsk: true, threadId: "child-thread" });

        beforeEach(() => {
            chatProject = { "child-thread": null };
            taskProject = { "task-1": "project-1" };
        });

        it("gets no external server when the task's project no longer exists", async () => {
            deletedProjects = new Set(["project-1"]);

            expect(await subAgent()).toStrictEqual(["dateTime", "webSearch"]);
            expect(connected).toStrictEqual([[]]);
            expect(signInsUsed).toStrictEqual([[]]);
        });

        it("is narrowed by the task's project's choice while the project lives", async () => {
            choices = { "project-1": [DOCS] };

            expect(await subAgent()).toStrictEqual(["dateTime", "mcp_docs__read", "webSearch"]);
            expect(taskReads).toStrictEqual([{ taskId: "task-1", userId: "person" }]);
        });

        it("keeps every server when the task's project is live and no choice was made", async () => {
            expect(await subAgent()).toStrictEqual(EVERYTHING);
        });

        it("keeps every server for a task that names no project", async () => {
            taskProject = { "task-1": null };

            expect(await subAgent()).toStrictEqual(EVERYTHING);
        });

        it("gets no external server when the task cannot be read", async () => {
            taskProject = { "task-1": "fail" };

            expect(await subAgent()).toStrictEqual(["dateTime", "webSearch"]);
        });

        it("reads no task for a chain a trigger or an eval started", async () => {
            expect(await subAgent("trigger:trigger-1")).toStrictEqual(EVERYTHING);
            expect(await subAgent("eval:run-1")).toStrictEqual(EVERYTHING);
            expect(taskReads).toStrictEqual([]);
        });
    });

    it("narrows a headless run that continues a chat by that chat's project", async () => {
        choices = { "project-1": [DOCS] };

        const { tools } = await buildAgentTools(ctx(), {
            botLookup: { threadId: "thread-1" },
            headless: true,
            model: "m",
            organizationId: null,
            searchMode: "web",
            userId: "person",
        });

        expect(names(tools)).toStrictEqual(["dateTime", "mcp_docs__read", "webSearch"]);
    });

    it("applies the choice of both the task's project and its chat's, when they differ", async () => {
        choices = { "project-1": [DOCS, MAIL], "project-2": [MAIL] };
        chatProject = { "thread-1": "project-2" };

        expect(await toolNames({ projectId: "project-1" })).toStrictEqual(["dateTime", "mcp_mail__send", "webSearch"]);
    });

    it("narrows a group turn by the group thread's project, for the person whose servers it loads", async () => {
        choices = { "project-1": [DOCS] };

        const { tools } = await buildAgentTools(ctx(), {
            model: "m",
            organizationId: null,
            permissionModeThreadId: "thread-1",
            searchMode: "web",
            userId: "person",
        });

        expect(names(tools)).toStrictEqual(["dateTime", "mcp_docs__read", "webSearch"]);
    });

    it("narrows an approval continuation again by the choice as it stands now", async () => {
        const snapshot = { mcpServerNames: ["Docs (renamed)", "mail"], toolNames: ["dateTime", "webSearch", "mcp_docs__read", "mcp_mail__send"] };

        choices = { "project-1": [DOCS] };

        expect(await toolNames({ snapshot })).toStrictEqual(["dateTime", "mcp_docs__read", "webSearch"]);

        choices = { "project-1": [] };

        expect(await toolNames({ snapshot })).toStrictEqual(["dateTime", "webSearch"]);
    });

    it("keeps neither of two saved servers at one address when the choice names it, and connects to and signs in to neither", async () => {
        choices = { "project-1": [DOCS, MAIL] };
        includeDuplicate = true;

        const { mcpServerNames, tools } = await chat();

        expect(names(tools)).toStrictEqual(["dateTime", "mcp_mail__send", "webSearch"]);
        expect(connected).toStrictEqual([["mail"]]);
        expect(signInsUsed).toStrictEqual([["mail"]]);
        expect(mcpServerNames).toStrictEqual(["mail"]);
    });

    it("still keeps both of them when there is no choice", async () => {
        includeDuplicate = true;

        const { mcpServerNames } = await chat();

        expect(mcpServerNames).toStrictEqual(["Docs (renamed)", "mail", "Docs (copy)"]);
    });

    describe("with a server set large enough to be found on demand", () => {
        const found = async (query: string) => {
            const { tools } = await chat();
            const search = tools["findTools"] as unknown as {
                execute: (input: { query: string }, options: object) => Promise<{ found: boolean; names?: string[]; tools?: { name: string }[] }>;
            };

            return await search.execute({ query }, {});
        };

        it("lists, searches and offers only the tools of the servers the choice keeps", async () => {
            bigToolSets.on = true;
            choices = { "project-1": [DOCS] };

            const { deferred, tools } = await chat();

            expect(Object.keys(tools).filter((name) => name.startsWith("mcp_"))).toHaveLength(10);
            expect(Object.keys(tools).every((name) => !name.startsWith("mcp_mail"))).toBe(true);
            expect(deferred?.map((tool) => tool.name).every((name) => name.startsWith("mcp_docs_renamed__"))).toBe(true);
            expect((tools["findTools"] as { description?: string }).description).toContain("Docs (renamed)");
            expect((tools["findTools"] as { description?: string }).description).not.toContain("mail");
            expect(connected).toStrictEqual([["Docs (renamed)"]]);
        });

        it("finds nothing of a server left out, whatever is asked, and names only what it keeps", async () => {
            bigToolSets.on = true;
            choices = { "project-1": [DOCS] };

            const result = await found("mail send message");

            expect(result.found).toBe(false);
            expect(result.names?.every((name) => !name.startsWith("mcp_mail"))).toBe(true);
            expect(result.names).toHaveLength(10);
        });

        it("offers no tool and no search of any server under an empty list", async () => {
            bigToolSets.on = true;
            choices = { "project-1": [] };

            const { deferred, tools } = await chat();

            expect(Object.keys(tools).filter((name) => name.startsWith("mcp_") || name === "findTools")).toStrictEqual([]);
            expect(deferred).toStrictEqual([]);
        });
    });
});

describe("buildAgentTools with servers the owner turned off for the chat", () => {
    it("keeps every server when nothing is turned off", async () => {
        expect(await toolNames()).toStrictEqual(EVERYTHING);
        expect(connectorsSetUp).toStrictEqual([null]);
    });

    it("leaves out a saved server by its name, and connects to and signs in to the others only", async () => {
        threadOff = { "thread-1": ["server:mail"] };

        const { mcpServerNames, tools } = await chat();

        expect(names(tools)).toStrictEqual(["dateTime", "mcp_docs__read", "webSearch"]);
        expect(connected).toStrictEqual([["Docs (renamed)"]]);
        expect(signInsUsed).toStrictEqual([["Docs (renamed)"]]);
        expect(mcpServerNames).toStrictEqual(["Docs (renamed)"]);
    });

    it("sets up no token for a connected app turned off, and only for the others", async () => {
        threadOff = { "thread-1": ["connector:gmail"] };

        await chat();

        expect(connectorsSetUp).toStrictEqual([["slack"]]);
    });

    it("does not let an app's slug switch off a saved server of the same name, nor the reverse", async () => {
        threadOff = { "thread-1": ["connector:mail", "server:gmail"] };

        expect(await toolNames()).toStrictEqual(EVERYTHING);
        expect(connectorsSetUp).toStrictEqual([["gmail", "slack"]]);
    });

    it("narrows together with the project's choice, and never widens it", async () => {
        choices = { "project-1": [DOCS, GMAIL] };
        threadOff = { "thread-1": ["server:Docs (renamed)"] };

        expect(await toolNames()).toStrictEqual(["dateTime", "webSearch"]);
        expect(connectorsSetUp).toStrictEqual([["gmail"]]);
    });

    it("leaves another chat of the same person alone", async () => {
        threadOff = { "thread-1": ["server:mail", "connector:gmail"] };

        const { tools } = await chat({ threadId: "thread-2" });

        expect(names(tools)).toStrictEqual(EVERYTHING);
        expect(connectorsSetUp).toStrictEqual([null]);
        expect(offReads).toStrictEqual([{ threadId: "thread-2" }]);
    });

    it("narrows a snapshot rebuild too", async () => {
        threadOff = { "thread-1": ["server:mail"] };

        const { tools } = await chat({ snapshot: { mcpServerNames: ["Docs (renamed)", "mail"], toolNames: ["dateTime", "mcp_docs__read", "mcp_mail__send"] } });

        expect(names(tools)).toStrictEqual(["dateTime", "mcp_docs__read"]);
    });

    it("offers no external server when the list cannot be read", async () => {
        threadOff = { "thread-1": "fail" };

        expect(await toolNames()).toStrictEqual(["dateTime", "webSearch"]);
        expect(connected).toStrictEqual([[]]);
        expect(connectorsSetUp).toStrictEqual([[]]);
    });

    it("reads the list server-side for the run's chat, and makes no read for a run in no chat", async () => {
        await chat();
        await buildAgentTools(ctx(), { model: "m", organizationId: null, searchMode: "web", userId: "person" });

        expect(offReads).toStrictEqual([{ threadId: "thread-1" }]);
    });
});

describe("buildAgentTools with the tools a task allows its runs", () => {
    const ofTask = async (extra: Partial<Parameters<typeof buildAgentTools>[1]> = {}) =>
        await toolNames({ chainSource: "task:task-1", headless: true, threadId: "child-thread", ...extra });

    it("offers a task's run, and a sub-agent of it, only what the task names, and connects to no other server", async () => {
        taskLimits = { tools: ["webSearch", `${DOCS}:read`] };

        expect(await ofTask()).toStrictEqual(["mcp_docs__read", "webSearch"]);
        expect(connected).toStrictEqual([["Docs (renamed)"]]);
        expect(signInsUsed).toStrictEqual([["Docs (renamed)"]]);
        expect(connectorsSetUp).toStrictEqual([[]]);
        taskLimits = { tools: [`${MAIL}:*`] };
        expect(await ofTask()).toStrictEqual([]);
        // A person's own chat is no task's run.
        expect(await toolNames()).toStrictEqual(EVERYTHING);
    });

    it("never widens: a tool the run would not get stays away, and a list whose tools are all gone leaves none", async () => {
        choices = { "project-1": [MAIL] };
        taskLimits = { tools: [`${DOCS}:*`, "webSearch"] };
        expect(await ofTask({ projectId: "project-1" })).toStrictEqual(["webSearch"]);

        taskLimits = { tools: ["aToolThatWasRemoved"] };
        expect(await ofTask()).toStrictEqual([]);

        taskLimits = { tools: [] };
        expect(await ofTask()).toStrictEqual([]);
    });

    it("keeps back a tool the task's runs never get, whether or not its list names it", async () => {
        taskLimits = { withheld: ["webSearch"] };
        expect(await ofTask()).toStrictEqual(["dateTime", "mcp_docs__read"]);

        taskLimits = { tools: ["dateTime", "webSearch"], withheld: ["webSearch"] };
        expect(await ofTask()).toStrictEqual(["dateTime"]);
    });

    it("lets a run read the project's listed files only when the task names that tool", async () => {
        const instructions = [{ content: "c", description: "", id: "r1", title: "Rules" }];

        taskLimits = { tools: ["webSearch"] };
        expect(await ofTask({ instructions })).toStrictEqual(["webSearch"]);

        taskLimits = { tools: ["instruction_read", "webSearch"] };
        expect(await ofTask({ instructions })).toStrictEqual(["instruction_read", "webSearch"]);
    });

    it("offers no tools when the task cannot be read, and every one when it names none", async () => {
        taskLimits = "fail";
        expect(await ofTask()).toStrictEqual([]);

        taskLimits = {};
        // Without the mail tool, which sends: nobody is there to approve it, whatever the task allows.
        expect(await ofTask()).toStrictEqual(["dateTime", "mcp_docs__read", "webSearch"]);
    });
});
