/** The same accept and refuse cases as the computer's parser (`packages/device-core/src/acp_clone.rs`), so the two cannot drift. */
import { describe, expect, it } from "vitest";

import { CLONE_URL_MAX_BYTES, fitsCloneUrlBytes, parseCloneRepo } from "./clone-repo";

describe("parseCloneRepo", () => {
    it.each(["https://github.com/anolilab/neore", "https://github.com/anolilab/neore.git", "https://github.com/anolilab/neore/"])(
        "gives the clone url and the folder name for %s",
        (address) => {
            expect(parseCloneRepo(address)).toEqual({ directory: "neore", url: "https://github.com/anolilab/neore.git" });
        },
    );

    it.each(["bitbucket.org", "codeberg.org", "github.com", "gitlab.com"])("accepts %s", (host) => {
        expect(parseCloneRepo(`https://${host}/a/b`)?.url).toBe(`https://${host}/a/b.git`);
    });

    it.each([
        // eslint-disable-next-line unicorn/prefer-https -- the refusal of a plain-http address is the case
        "http://github.com/a/b",
        "git@github.com:a/b.git",
        "ssh://github.com/a/b",
        "file:///etc",
        "/etc/passwd",
        "https://someone@github.com/a/b",
        "https://github.com:8443/a/b",
        "https://github.com.evil.example/a/b",
        "https://example.com/a/b",
        "https://github.com/a",
        "https://github.com/a/b/c",
        "https://github.com/a/b?x=1",
        "https://github.com/a/b#frag",
        "https://github.com/../b",
        "https://github.com/a/..",
        "https://github.com/a/.hidden",
        "https://github.com/a/b c",
        "https://github.com/a/b\n",
        "https://github.com/a/%2e%2e",
        "https://github.com//b",
        "https://github.com/a/.git",
        String.raw`https://github.com/a/b\c`,
        "HTTPS://github.com/a/b",
        "",
    ])("refuses %j", (address) => {
        expect(parseCloneRepo(address)).toBeUndefined();
    });

    it("keeps the folder name inside the shared folder", () => {
        const repo = parseCloneRepo("https://gitlab.com/group/some-repo_2.x");

        expect(repo?.directory).toBe("some-repo_2.x");
        expect(repo?.directory).not.toContain("/");
    });

    it("refuses a segment over 100 bytes and takes one of exactly 100", () => {
        expect(parseCloneRepo(`https://github.com/a/${"b".repeat(100)}`)?.directory).toBe("b".repeat(100));
        expect(parseCloneRepo(`https://github.com/a/${"b".repeat(101)}`)).toBeUndefined();
    });

    it("refuses an address over 300 bytes, counted in bytes", () => {
        expect(fitsCloneUrlBytes("é".repeat(150))).toBe(true);
        expect(fitsCloneUrlBytes("é".repeat(151))).toBe(false);
        expect(parseCloneRepo(`https://github.com/${"a".repeat(100)}/${"b".repeat(100)}${"/".repeat(CLONE_URL_MAX_BYTES)}`)).toBeUndefined();
    });
});
