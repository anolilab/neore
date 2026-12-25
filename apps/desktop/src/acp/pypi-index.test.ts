import { describe, expect, it, vi } from "vitest";

import { lookupPypiWheel } from "./pypi-index";

const SHA = "0a".repeat(32);
const URL_BASE = "https://files.pythonhosted.org/packages/aa/bb/";
const FILE = "acme_agent-1.2.3-py3-none-any.whl";

/** The shape of `GET /pypi/<package>/<version>/json`, reduced to what is read. */
const metadata = (info: Record<string, unknown> = {}, wheel: Record<string, unknown> = {}) => {
    return {
        info: { name: "Acme.Agent", requires_python: "<3.16,>=3.12", version: "1.2.3", yanked: false, ...info },
        urls: [
            { digests: { sha256: "f".repeat(64) }, filename: "acme_agent-1.2.3.tar.gz", packagetype: "sdist", url: `${URL_BASE}acme_agent-1.2.3.tar.gz` },
            { digests: { sha256: SHA }, filename: FILE, packagetype: "bdist_wheel", url: URL_BASE + FILE, ...wheel },
        ],
    };
};

const lookup = (body: unknown, init: ResponseInit = {}) => {
    const fetchSpy = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(body, init));

    return { fetchSpy, result: lookupPypiWheel(fetchSpy as unknown as typeof fetch, "acme-agent", "1.2.3") };
};

describe("lookupPypiWheel", () => {
    it("reads the wheel, its SHA-256 and the Pythons of that exact version, with a deadline", async () => {
        const { fetchSpy, result } = lookup(metadata());

        await expect(result).resolves.toEqual({ fileName: FILE, requiresPython: "<3.16,>=3.12", sha256: SHA, url: URL_BASE + FILE });
        expect(fetchSpy.mock.calls[0][0]).toBe("https://pypi.org/pypi/acme-agent/1.2.3/json");
        expect(fetchSpy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    });

    it("asks for the Python the launcher needs when the package names none", async () => {
        await expect(lookup(metadata({ requires_python: null })).result).resolves.toMatchObject({ requiresPython: ">=3.9" });
    });

    it.each([
        ["another version", metadata({ version: "1.2.4" }), "different package or version"],
        ["another package", metadata({ name: "acme-agents" }), "different package or version"],
        ["a withdrawn version", metadata({ yanked: true }), "withdrew"],
        ["a wheel for one kind of computer", metadata({}, { filename: "acme_agent-1.2.3-cp313-cp313-macosx_11_0_arm64.whl" }), "no ready-to-run package"],
        ["no hash", metadata({}, { digests: {} }), "no SHA-256"],
        ["another host", metadata({}, { url: "https://evil.example/a.whl" }), "somewhere other than its own file host"],
        ["plain http", metadata({}, { url: ["http", `://files.pythonhosted.org/${FILE}`].join("") }), "somewhere other than its own file host"],
        ["no address", metadata({}, { url: undefined }), "not a valid URL"],
        ["an address the core would not record", metadata({}, { url: `${URL_BASE}${"a".repeat(1000)}` }), "longer than Neore records"],
        ["a Python requirement that is an option", metadata({ requires_python: "--directory=/tmp" }), "in a form Neore does not know"],
    ])("refuses %s", async (_name, body, message) => {
        await expect(lookup(body).result).rejects.toThrow(message);
    });

    it("says so when the version does not exist, and refuses an error status and a redirect to another host", async () => {
        await expect(lookup({}, { status: 404 }).result).rejects.toThrow("does not list acme-agent 1.2.3");
        await expect(lookup({}, { status: 503 }).result).rejects.toThrow("answered 503");

        const elsewhere = (async () => new Response(null, { headers: { location: "https://evil.example/x" }, status: 302 })) as unknown as typeof fetch;

        await expect(lookupPypiWheel(elsewhere, "acme-agent", "1.2.3")).rejects.toThrow("redirected away");
    });
});
