import { MODEL_REGISTRY } from "@neore/ai/models";
import { describe, expect, it } from "vitest";

import { attachmentsIn, backupCanServe, eligibleBackupModel, storedBackupModels } from "./backup-model";

const textModels = MODEL_REGISTRY.filter((m) => m.enabled !== false && m.provider !== "external" && (m.mode ?? "text") === "text");
const [first, second] = textModels;

describe("storedBackupModels", () => {
    it("reads the single value saved before the list, until a list is saved", () => {
        expect(storedBackupModels({ backupModel: "a" })).toEqual(["a"]);
        expect(storedBackupModels({ backupModel: "a", backupModels: ["b", "c"] })).toEqual(["b", "c"]);
        expect(storedBackupModels({ backupModel: "a", backupModels: [] })).toEqual([]);
    });

    it("is empty for no settings or a blank single value", () => {
        expect(storedBackupModels(null)).toEqual([]);
        expect(storedBackupModels({ backupModel: "" })).toEqual([]);
    });
});

describe("eligibleBackupModel", () => {
    it("accepts an enabled text model that is not the primary", () => {
        expect(eligibleBackupModel(second!.id, first!.id)?.id).toBe(second!.id);
    });

    it("is none when unset or blank", () => {
        expect(eligibleBackupModel(undefined, first!.id)).toBeUndefined();
        expect(eligibleBackupModel("", first!.id)).toBeUndefined();
    });

    it("is none when it is the primary", () => {
        expect(eligibleBackupModel(first!.id, first!.id)).toBeUndefined();
    });

    it("is none for an id the registry does not know", () => {
        expect(eligibleBackupModel("no-such-model", first!.id)).toBeUndefined();
        expect(eligibleBackupModel("custom:abc/model", first!.id)).toBeUndefined();
    });

    it("is none for a listed-only, disabled or non-text model", () => {
        const external = MODEL_REGISTRY.find((m) => m.provider === "external");
        const disabled = MODEL_REGISTRY.find((m) => m.enabled === false);
        const image = MODEL_REGISTRY.find((m) => m.mode === "image");

        for (const model of [external, disabled, image]) {
            if (model) {
                expect(eligibleBackupModel(model.id, first!.id)).toBeUndefined();
            }
        }
    });
});

describe("backupCanServe", () => {
    const image = { content: [{ mediaType: "image/png", type: "file" }], role: "user" };
    const aiSdkImage = { content: [{ image: "x", type: "image" }], role: "user" };
    const pdf = { content: [{ mediaType: "application/pdf", type: "file" }], role: "user" };
    const all = { files: true, images: true, tools: true };

    it("takes any call when it supports everything", () => {
        expect(backupCanServe(all, { hasTools: true, messages: [image, pdf] })).toBe(true);
    });

    it("refuses tools, images (as file parts or image parts) and documents it does not support", () => {
        expect(backupCanServe({ ...all, tools: false }, { hasTools: true, messages: [] })).toBe(false);
        expect(backupCanServe({ ...all, images: false }, { hasTools: false, messages: [image] })).toBe(false);
        expect(backupCanServe({ ...all, images: false }, { hasTools: false, messages: [aiSdkImage] })).toBe(false);
        expect(backupCanServe({ ...all, files: false }, { hasTools: false, messages: [pdf] })).toBe(false);
    });

    it("takes a recording whatever it supports, since it is sent the transcript", () => {
        const note = { content: [{ mediaType: "audio/wav", type: "file" }], role: "user" };

        expect(backupCanServe({ files: false, images: false, tools: false }, { hasTools: false, messages: [note] })).toBe(true);
    });

    it("takes a plain-text, tool-free call whatever it supports", () => {
        expect(backupCanServe({ files: false, images: false, tools: false }, { hasTools: false, messages: [{ content: "hi", role: "user" }] })).toBe(true);
        expect(backupCanServe({ files: false, images: true, tools: true }, { hasTools: false, messages: [image] })).toBe(true);
    });

    it("refuses a tool-result image or PDF it does not support", () => {
        const toolImage = {
            content: [{ output: { type: "content", value: [{ data: "AAAA", mediaType: "image/png", type: "image-data" }] }, type: "tool-result" }],
            role: "tool",
        };
        const toolPdf = {
            content: [{ output: { type: "content", value: [{ data: "AAAA", mediaType: "application/pdf", type: "file-data" }] }, type: "tool-result" }],
            role: "tool",
        };

        expect(backupCanServe({ ...all, images: false }, { hasTools: false, messages: [toolImage] })).toBe(false);
        expect(backupCanServe({ ...all, files: false }, { hasTools: false, messages: [toolPdf] })).toBe(false);
    });
});

describe("attachmentsIn", () => {
    it("finds an image a tool result carries, so a text-only fallback is not chosen for it", () => {
        const messages = [
            {
                content: [
                    {
                        output: {
                            type: "content",
                            value: [
                                { text: "Answered", type: "text" },
                                { data: "AAAA", mediaType: "image/png", type: "image-data" },
                            ],
                        },
                        type: "tool-result",
                    },
                ],
                role: "tool",
            },
        ];

        expect(attachmentsIn(messages)).toEqual({ files: false, images: true });
    });

    it("finds a PDF a tool result carries as a file", () => {
        const messages = [
            {
                content: [{ output: { type: "content", value: [{ data: "AAAA", mediaType: "application/pdf", type: "file-data" }] }, type: "tool-result" }],
                role: "tool",
            },
        ];

        expect(attachmentsIn(messages)).toEqual({ files: true, images: false });
    });
});
