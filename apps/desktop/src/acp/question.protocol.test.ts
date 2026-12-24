/**
 * The names and shapes a form question rides on, read from the SDK's own published schema (ACP v1, stable): the methods, the capability and
 * the way an agent's request is withdrawn, so a rename or a move to the unstable schema fails here.
 */
import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import { JsonRpcConnection } from "./jsonrpc";
import { initialize, METHOD } from "./protocol";
import { memoryAgent } from "./testing/harness";

const requireFromHere = createRequire(import.meta.url);
const schema = requireFromHere("@agentclientprotocol/sdk/schema/v1/schema.json") as { $defs: Record<string, { properties?: object; "x-method"?: string; "x-side"?: string }> };

describe("the protocol of a form question", () => {
    it("uses the method names of the stable v1 schema", () => {
        expect(schema.$defs.CreateElicitationRequest).toMatchObject({ "x-method": METHOD.createElicitation, "x-side": "client" });
        expect(schema.$defs.CancelRequestNotification).toMatchObject({ "x-method": METHOD.cancelRequest, "x-side": "protocol" });
        expect(Object.keys(schema.$defs.ElicitationCapabilities?.properties ?? {})).toEqual(expect.arrayContaining(["form", "url"]));
    });

    it.each([
        ["a session", { elicitationForm: true }, { form: {} }],
        ["a connection that signs in", { elicitationUrl: true }, { url: {} }],
        ["neither", {}, undefined],
    ])("offers the capability of %s", async (_name, offers, expected) => {
        const agent = memoryAgent();
        const connection = new JsonRpcConnection(agent.process.stdout, agent.process.stdin, {
            notification: () => {},
            request: async () => {
                return {};
            },
        });
        const handshake = initialize(connection, "1.0.0", 2000, offers);

        await new Promise((resolve) => {
            setTimeout(resolve, 20);
        });

        const [frame] = agent.written;

        expect((frame?.params as { clientCapabilities: { elicitation?: unknown } }).clientCapabilities.elicitation).toEqual(expected);
        agent.say({ id: frame?.id, result: { protocolVersion: 1 } });
        await handshake;
        agent.end();
    });
});
