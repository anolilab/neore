import { describe, expect, it } from "vitest";

import { isOwnComputer, pagePort, parsePageAddress, parsePageRequest } from "./page-request";

/* eslint-disable sonarjs/no-clear-text-protocols -- the addresses dev servers print */

describe("a page a terminal asks for", () => {
    it("is a page of the web, asked for in our own sequence, and nothing else", () => {
        expect(parsePageRequest("open;http://localhost:5173/a?b=1")?.href).toBe("http://localhost:5173/a?b=1");
        expect(parsePageRequest("http://localhost:5173/")).toBeUndefined();

        for (const other of ["file:///etc/passwd", "data:text/html,x", "neore://auth/callback", "ssh://host", Object.assign(new URL("https://evil.example/"), { username: "example.com" }).href, "https://", "", 5, `https://a.example/${"x".repeat(2048)}`]) {
            expect(parsePageAddress(other), String(other).slice(0, 40)).toBeUndefined();
        }
    });

    it("knows the addresses of the computer they are used on, and the port of one that names none", () => {
        for (const own of ["http://localhost:1/", "https://app.localhost/", "http://127.0.0.1/", "http://127.9.9.9/", "http://[::1]:3/", "http://0.0.0.0:3/", "http://localhost.:3/", "http://[::ffff:127.0.0.1]:3/"]) {
            expect(isOwnComputer(new URL(own)), own).toBe(true);
        }

        for (const other of ["https://localhost.evil.example/", "https://127.0.0.1.evil.example/", "http://10.0.0.1/", "https://example.com/"]) {
            expect(isOwnComputer(new URL(other)), other).toBe(false);
        }

        expect([pagePort(new URL("http://localhost/")), pagePort(new URL("https://a.example/")), pagePort(new URL("https://a.example:8443/"))]).toEqual([80, 443, 8443]);
    });
});
