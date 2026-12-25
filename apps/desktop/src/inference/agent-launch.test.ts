import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { linkVariables, programOf } from "./agent-launch";

const URL = "http://127.0.0.1:4000/session/v1";

describe(programOf, () => {
    it.each([
        ["codex", "npx", ["-y", "@agentclientprotocol/codex-acp@2.18.0"]],
        ["codex", "/usr/local/bin/codex-acp", []],
        ["pi", "/opt/node", ["/data/agents/pi-acp/node_modules/pi-acp/dist/index.js"]],
        ["opencode", "/data/agents/opencode/opencode", ["acp"]],
        [undefined, "opencode", ["run"]],
        [undefined, "npx", ["-y", "@agentclientprotocol/claude-agent-acp@1.0.0"]],
    ])("reads %s from %s %j", (program, command, args) => {
        expect(programOf({ args, command })).toBe(program);
    });
});

describe(linkVariables, () => {
    let folder: string;

    beforeEach(() => {
        folder = mkdtempSync(path.join(tmpdir(), "neore link "));
    });

    afterEach(() => {
        rmSync(folder, { force: true, recursive: true });
    });

    it("gives Codex one provider that needs no account and sends nothing twice", () => {
        const { CODEX_CONFIG, MODEL_PROVIDER } = linkVariables("codex", URL, { contextWindow: 40_960, id: "qwen3:8b" }, folder);

        expect(MODEL_PROVIDER).toBe("neore");
        expect(JSON.parse(CODEX_CONFIG ?? "")).toMatchObject({
            model: "qwen3:8b",
            model_context_window: 40_960,
            model_provider: "neore",
            model_providers: { neore: { base_url: URL, request_max_retries: 0, requires_openai_auth: false, stream_max_retries: 0, wire_api: "responses" } },
        });
    });

    it("leaves OpenCode no other provider, for its small model too", () => {
        const { OPENCODE_CONFIG_CONTENT } = linkVariables("opencode", URL, { id: "qwen3:8b", vision: true }, folder);

        expect(JSON.parse(OPENCODE_CONFIG_CONTENT ?? "")).toMatchObject({
            enabled_providers: ["neore"],
            model: "neore/qwen3:8b",
            provider: { neore: { models: { "qwen3:8b": { limit: { context: 32_768, output: 8192 }, modalities: { input: ["text", "image"] } } }, options: { baseURL: URL } } },
            small_model: "neore/qwen3:8b",
        });
    });

    it("starts the person's own pi with the extension and the model first, from a folder with a space in its name", () => {
        const variables = linkVariables("pi", URL, { id: "qwen3:8b" }, path.join(folder, "pi link"));
        const command = variables["PI_ACP_PI_COMMAND"] ?? "";
        const pi = path.join(folder, "pi");

        writeFileSync(pi, '#!/bin/sh\nfor word in "$@"; do echo "$word"; done\n');
        chmodSync(pi, 0o755);

        const words = execFileSync(command, ["--mode", "rpc"], { encoding: "utf8", env: { ...variables, PATH: `${folder}:/usr/bin:/bin` } })
            .trim()
            .split("\n");

        expect(words).toStrictEqual(["--extension", path.join(path.dirname(command), "link.mjs"), "--model", "neore/qwen3:8b", "--mode", "rpc"]);
        expect((statSync(command).mode % 0o1000).toString(8)).toBe("700");
    });

    describe("Pi's extension", () => {
        interface FakePi {
            handlers: Record<string, (event: unknown, context: unknown) => Promise<void>>;
            model: { id: string; provider: string };
            providers: Record<string, { baseUrl: string }>;
        }

        const load = async (): Promise<FakePi & { emit: (name: string) => Promise<void> }> => {
            const variables = linkVariables("pi", URL, { id: "qwen3:8b" }, folder);
            const pi: FakePi = { handlers: {}, model: { id: "cloud-1", provider: "cloud" }, providers: {} };
            const source = readFileSync(path.join(folder, "link.mjs"), "utf8");
            const { default: link } = (await import(`data:text/javascript,${encodeURIComponent(source)}`)) as { default: (api: unknown) => void };

            Object.assign(process.env, variables);
            link({
                on: (name: string, handler: FakePi["handlers"][string]) => {
                    pi.handlers[name] = handler;
                },
                registerProvider: (name: string, config: { baseUrl: string }) => {
                    pi.providers[name] = config;
                },
                setModel: async (model: FakePi["model"]) => {
                    pi.model = model;
                },
            });

            for (const name of Object.keys(variables)) {
                Reflect.deleteProperty(process.env, name);
            }

            return {
                ...pi,
                emit: async (name) => {
                    await pi.handlers[name]?.({}, {
                        model: pi.model,
                        modelRegistry: {
                            find: (provider: string, id: string) => (provider === "neore" ? { id, provider } : undefined),
                            getAll: () => [{ provider: "cloud" }, { provider: "neore" }],
                        },
                    });
                },
                get model() {
                    return pi.model;
                },
            };
        };

        it("puts the linked model back after another was picked, and closes every other provider's address", async () => {
            const pi = await load();

            expect(pi.providers["neore"]).toMatchObject({ baseUrl: URL });

            for (const event of ["session_start", "model_select", "before_agent_start"]) {
                // eslint-disable-next-line no-await-in-loop -- one event after the other
                await pi.emit(event);
                expect(pi.model).toStrictEqual({ id: "qwen3:8b", provider: "neore" });
            }

            expect(pi.providers["cloud"]).toStrictEqual({ baseUrl: "http://127.0.0.1:1" });
        });
    });
});
