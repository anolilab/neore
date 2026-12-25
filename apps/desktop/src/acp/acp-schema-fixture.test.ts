import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

// `packages/device-core/tests/fixtures/acp_agent_frames.json` is the schema the Rust conformance client
// (`agent_conformance.rs`) holds the first-party agent to: a SUBSET of ACP v1 that the agent writes today. This pins it to
// the SDK's published schema from this side, so a field the protocol does not have, one it requires that the fixture
// leaves optional, or an enum value it lacks fails here (the Rust job reads the file unchanged).

type Json = Record<string, unknown>;
type Fixture = { defs: Record<string, Json>; params: Record<string, Json>; results: Record<string, Json> };

const requireFromHere = createRequire(import.meta.url);
const published = requireFromHere("@agentclientprotocol/sdk/schema/v1/schema.json") as { $defs: Record<string, Json> };
const fixture = JSON.parse(readFileSync(new URL("../../../../packages/device-core/tests/fixtures/acp_agent_frames.json", import.meta.url), "utf8")) as Fixture;

const OPTIONAL_MARK = /\?$/;

/** The properties and required names of a published definition, following `$ref` and `allOf`. */
const shapeOf = (node: Json): { props: Set<string>; required: Set<string> } => {
    const found = { props: new Set<string>(), required: new Set<string>() };
    const walk = (current: Json) => {
        const ref = current.$ref as string | undefined;

        if (ref) {
            walk(published.$defs[ref.replace("#/$defs/", "")] as Json);
        }

        const properties = Object.keys((current.properties as Json | undefined) ?? {});
        const required = (current.required as string[] | undefined) ?? [];
        const parts = (current.allOf as Json[] | undefined) ?? [];

        for (const name of properties) {
            found.props.add(name);
        }

        for (const name of required) {
            found.required.add(name);
        }

        for (const part of parts) {
            walk(part);
        }
    };

    walk(node);

    return found;
};

/** The fields of a fixture type: an `obj`, a def's name, or the fields themselves. */
const fieldsOf = (spec: unknown): Record<string, unknown> => {
    if (typeof spec === "string") {
        return fieldsOf(fixture.defs[spec.slice(1)]);
    }

    const object = spec as Json;

    return (object.obj ? fieldsOf(object.obj) : object) as Record<string, unknown>;
};

/** Every field is in the protocol's definition, and every field the protocol requires is required here too. */
const pinned = (label: string, spec: unknown, node: Json | string, tag?: string) => {
    const sdk = shapeOf(typeof node === "string" ? (published.$defs[node] as Json) : node);
    const fields = Object.keys(fieldsOf(spec));
    const names = new Set(fields.map((field) => field.replace(OPTIONAL_MARK, "")));
    const required = new Set(fields.filter((field) => !field.endsWith("?")));

    expect([label, ...[...names].filter((name) => name !== tag && !sdk.props.has(name))]).toEqual([label]);
    expect([label, ...[...sdk.required].filter((name) => name !== tag && !required.has(name))]).toEqual([label]);
};

/** The values of a published string enum (`oneOf` of `const`s). */
const values = (definition: string) => ((published.$defs[definition] as { oneOf: { const: string }[] }).oneOf).map((one) => one.const);

describe("the conformance fixture and the published ACP v1 schema", () => {
    it("holds only fields the protocol has, and requires what it requires", () => {
        const updates = (published.$defs.SessionUpdate as { oneOf: Json[] }).oneOf;
        const update = fixture.defs.update as { variants: Record<string, unknown> };

        for (const [name, spec] of Object.entries(update.variants)) {
            const variant = updates.find((one) => ((one.properties as Json).sessionUpdate as { const: string }).const === name);

            expect(variant, `session update ${name}`).toBeDefined();
            pinned(name, spec, variant as Json, "sessionUpdate");
        }

        pinned("toolUpdate", "$toolUpdate", "ToolCallUpdate");
        pinned("text", (fixture.defs.text as { variants: Json }).variants.text, "TextContent");
        pinned("session/update", fixture.params["session/update"], "SessionNotification");
        pinned("session/request_permission", fixture.params["session/request_permission"], "RequestPermissionRequest");
        pinned("initialize", fixture.results.initialize, "InitializeResponse");
        pinned("session/new", fixture.results["session/new"], "NewSessionResponse");
        pinned("session/prompt", fixture.results["session/prompt"], "PromptResponse");
    });

    it("lists only values the protocol has", () => {
        const options = fieldsOf((fieldsOf(fixture.params["session/request_permission"]).options as { list: unknown }).list) as Record<string, string[]>;

        expect(fixture.defs.kind).toEqual(values("ToolKind"));
        expect(fixture.defs.status).toEqual(values("ToolCallStatus"));
        expect(options.kind).toEqual(values("PermissionOptionKind"));
        expect(fieldsOf(fixture.results["session/prompt"]).stopReason).toEqual(values("StopReason"));
    });
});
