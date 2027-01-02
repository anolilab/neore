import { describe, expect, it } from "vitest";

import { formatCommandReport, readCommandReport } from "./command-report-text";

describe("a command's report", () => {
    it("is read back as it was written, whatever the command and its output hold", () => {
        const command = 'echo "Output: no"\nCommand: other';
        const output = 'line one\nOutput: "fake"\nCommand: "fake"\n';

        for (const truncated of [false, true]) {
            const text = formatCommandReport({ command, deviceName: "Laptop", exitCode: 1, output, truncated });

            expect(readCommandReport(text)).toStrictEqual({ command, output });
        }
    });

    it("says how the command ended", () => {
        const base = { command: "make", deviceName: "Laptop", output: "", truncated: false };

        expect(formatCommandReport({ ...base, exitCode: 0 })).toContain("exit code 0.");
        expect(formatCommandReport(base)).toContain("a signal ended it.");
        expect(formatCommandReport({ ...base, reason: "the person stopped it" })).toContain('stopped, "the person stopped it".');
    });

    it("reads nothing from text that is no report", () => {
        expect(readCommandReport("something else")).toStrictEqual({ command: "", output: "" });
    });
});
