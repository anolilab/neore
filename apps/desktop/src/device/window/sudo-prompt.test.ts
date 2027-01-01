import { describe, expect, it } from "vitest";

import { sudoDetail } from "./sudo-prompt";

const body = { command: "sudo /usr/bin/apt install jq", edits: false, folder: "/work", shell: null };

describe(sudoDetail, () => {
    it("puts the command last, after all there is to know about it", () => {
        expect(sudoDetail(body)).toBe("Folder: /work\n\nsudo /usr/bin/apt install jq");
        expect(sudoDetail({ ...body, command: "sudo -s", shell: "/bin/zsh" })).toBe("Folder: /work\nShell: /bin/zsh\n\nsudo -s");
        expect(sudoDetail({ ...body, command: "sudo -e /etc/hosts", edits: true })).toBe(
            "Folder: /work\nThe agent chooses the editor, so it decides what is written to these files.\n\nsudo -e /etc/hosts",
        );
    });

    it("says that a long command goes on", () => {
        const command = `sudo /bin/echo ${"x".repeat(700)}`;
        const detail = sudoDetail({ ...body, command });

        expect(detail).toContain("Read it to its end");
        expect(detail.endsWith(command)).toBe(true);
        // A long folder moves the command out of view as well.
        expect(sudoDetail({ ...body, folder: `/${"x".repeat(700)}` })).toContain("Read it to its end");
    });
});
