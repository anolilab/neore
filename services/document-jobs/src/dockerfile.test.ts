import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const directory = join(import.meta.dirname, "../../document-parser");
const body = (name: string): string => readFileSync(join(directory, name), "utf8").slice(readFileSync(join(directory, name), "utf8").indexOf("FROM rust:"));

describe("the OCR Dockerfile", () => {
    it("is the plain Dockerfile with OCR on by default, and nothing else different", () => {
        // Alchemy builds a Dockerfile with no build arguments, so the image it deploys needs its own default.
        expect(body("Dockerfile.ocr").replaceAll("ARG OCR=1", "ARG OCR=0")).toBe(body("Dockerfile"));
        expect(body("Dockerfile.ocr").match(/^ARG OCR=1$/gmu)).toHaveLength(2);
    });
});
