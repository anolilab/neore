import { createPrivateKey, createPublicKey } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { Ephemeral } from "./noise";
import { initiate, respond } from "./noise";

/** A published test vector for this protocol (the "cacophony" set, as the `snow` project ships it): hexadecimal, made with fixed keys. */
const VECTOR = {
    hash: "9f3b1f9afd7767767b5b9d1069844a6154fdbdcc36dfb3e31c0fffc5c973d530",
    initiator: "893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a",
    key: "54686973206973206d7920417573747269616e20706572737065637469766521",
    messages: [
        ["4c756477696720766f6e204d69736573", "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79447c37a89fc17813788d30df2d59501d6066f5f8aecc3406bbd9829f2d24a531b1"],
        ["4d757272617920526f746862617264", "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088432f29d79368ef9de4e1ae7a362fb05bf0ad668e026bf5714554497b3a720461"],
        ["462e20412e20486179656b", "7c01e898a6201f36aecee532e29cd0b7f8ffa29d3366ad0dce39a6"],
        ["4361726c204d656e676572", "a9ff535aace3db6a1da1a7fb00fe2de2622bb373abad9fb42c00e0"],
        ["4a65616e2d426170746973746520536179", "6cfc49a3e65472edc2d0152abe5ce950170a8a47c959f30bd48b5f0aacf29adbfd"],
        ["457567656e2042f6686d20766f6e2042617765726b", "9bc86e6d974ed21ba04604a94aa68de21677eb409ead070c0cd569b069ee19ba142aa4c1a9"],
    ],
    prologue: "4a6f686e2047616c74",
    responder: "bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b",
} as const;

const hex = (text: string): Buffer => Buffer.from(text, "hex");

/** An X25519 key pair from its private half: the bytes before it are how PKCS #8 writes one. */
const ephemeral = (raw: string): Ephemeral => {
    const privateKey = createPrivateKey({ format: "der", key: Buffer.concat([hex("302e020100300506032b656e04220420"), hex(raw)]), type: "pkcs8" });

    return { privateKey, publicKey: createPublicKey(privateKey) };
};

const [first, second, ...later] = VECTOR.messages;

describe("the handshake of a direct connection", () => {
    it("says word for word what the published vector does, on both sides", () => {
        const one = initiate(hex(VECTOR.key), hex(VECTOR.prologue), hex(first[0]), ephemeral(VECTOR.initiator));

        expect(one.first.toString("hex")).toBe(first[1]);

        const other = respond(hex(VECTOR.key), hex(VECTOR.prologue), one.first, hex(second[0]), ephemeral(VECTOR.responder));

        expect(other.payload.toString("hex")).toBe(first[0]);
        expect(other.answer.toString("hex")).toBe(second[1]);

        const connected = one.finish(other.answer);

        expect(connected.payload.toString("hex")).toBe(second[0]);
        expect([connected.hash.toString("hex"), other.hash.toString("hex")]).toEqual([VECTOR.hash, VECTOR.hash]);

        // The two sides take turns.
        for (const [index, [plaintext, ciphertext]] of later.entries()) {
            const [from, to] = index % 2 === 0 ? [connected.send, other.receive] : [other.send, connected.receive];

            expect(from.encrypt(hex(plaintext)).toString("hex")).toBe(ciphertext);
            expect(to.decrypt(hex(ciphertext)).toString("hex")).toBe(plaintext);
        }
    });

    const key = Buffer.alloc(32, 7);
    const about = Buffer.from("share");

    it("gets no answer without the key, or for another share", () => {
        const { first: message } = initiate(key, about);

        expect(() => respond(Buffer.alloc(32, 8), about, message)).toThrow();
        expect(() => respond(key, Buffer.from("other"), message)).toThrow();
        expect(() => respond(key, about, message.subarray(0, 40))).toThrow(RangeError);
        expect(() => respond(Buffer.alloc(16), about, message)).toThrow(RangeError);
    });

    it("takes no answer of somebody without the key, nor one that was changed", () => {
        const { finish, first: message } = initiate(key, about);
        const { answer } = respond(key, about, message);
        const changed = Buffer.from(answer);

        changed.writeUInt8((changed.readUInt8(40) + 1) % 256, 40);
        expect(() => finish(changed)).toThrow();
    });

    it("refuses a key that makes every agreement the same", () => {
        const { finish } = initiate(key, about);

        expect(() => finish(Buffer.alloc(48))).toThrow();
    });

    it("takes each message once and in its order", () => {
        const { finish, first: message } = initiate(key, about);
        const { answer, receive } = respond(key, about, message);
        const { send } = finish(answer);
        const [one, two] = [send.encrypt(Buffer.from("one")), send.encrypt(Buffer.from("two"))];

        expect(receive.decrypt(one).toString()).toBe("one");
        expect(() => receive.decrypt(one)).toThrow();
        // The count moved on with the failed one: a connection ends with the first message that is not right (`secure-link.ts`).
        expect(() => receive.decrypt(two)).toThrow();
    });

    it("has keys of its own for each connection", () => {
        const hashes = [1, 2].map(() => respond(key, about, initiate(key, about).first).hash.toString("hex"));

        expect(new Set(hashes).size).toBe(2);
    });
});
