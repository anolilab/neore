/* eslint-disable sonarjs/no-clear-text-protocols, sonarjs/no-hardcoded-ip -- addresses on a private network are what is under test */
import { describe, expect, it } from "vitest";

import { isPrivateAddress, lanLookup, NOT_LAN, parseServerAddress } from "./address";
import { lanRequest } from "./client";

describe(isPrivateAddress, () => {
    it.each([
        "10.0.0.5",
        "172.16.0.1",
        "172.31.255.254",
        "192.168.1.20",
        "100.101.102.103",
        "127.0.0.1",
        "::1",
        "fd12::1",
        "fe80::1%en0",
        "::ffff:192.168.1.2",
    ])("takes %s", (address) => {
        expect(isPrivateAddress(address)).toBe(true);
    });

    it.each(["8.8.8.8", "172.32.0.1", "100.128.0.1", "169.254.169.254", "0.0.0.0", "2001:4860:4860::8888", "::ffff:8.8.8.8", "gpu-box", ""])(
        "refuses %s",
        (address) => {
            expect(isPrivateAddress(address)).toBe(false);
        },
    );
});

describe(parseServerAddress, () => {
    it.each([
        ["192.168.1.20:11434", "http://192.168.1.20:11434/v1"],
        [" https://gpu-box.local:8000/v1/ ", "https://gpu-box.local:8000/v1"],
        ["https://10.0.0.5/openai/v1?x=1#y", "https://10.0.0.5/openai/v1"],
        ["[fd12::1]:8080", "http://[fd12::1]:8080/v1"],
    ])("reads %j", (typed, baseUrl) => {
        expect(parseServerAddress(typed)).toBe(baseUrl);
    });

    it.each([
        "http://8.8.8.8:11434",
        "http://169.254.169.254/latest",
        "http://2852039166/",
        "http://me:secret@192.168.1.2",
        "ftp://192.168.1.2",
        "http://[2001:db8::1]:1",
        "",
    ])("refuses %j", (typed) => {
        expect(() => parseServerAddress(typed)).toThrow();
    });
});

describe("a stored address", () => {
    it("is checked again at the request, for a file somebody edited", async () => {
        await expect(lanRequest({ key: "k" }, "http://8.8.8.8:11434/v1/models")).rejects.toMatchObject({ code: NOT_LAN });
        await expect(lanRequest({ key: "k" }, "http://[2001:db8::1]/v1/models")).rejects.toMatchObject({ code: NOT_LAN });
    });
});

describe(lanLookup, () => {
    it("resolves a name of this computer, and refuses an address outside private networks when it connects", async () => {
        const refusalOf = async (host: string): Promise<string | undefined> =>
            await new Promise((resolve) => {
                lanLookup(host, { all: true }, (error) => {
                    resolve(error?.code);
                });
            });

        await expect(refusalOf("localhost")).resolves.toBeUndefined();
        await expect(refusalOf("8.8.8.8")).resolves.toBe(NOT_LAN);
    });
});
