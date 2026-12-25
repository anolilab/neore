/* eslint no-secrets/no-secrets: ["error", { ignoreContent: "Noise_NNpsk0" }] -- the name of the pattern, not a credential */

/**
 * The handshake of a direct connection between two computers of one person: `Noise_NNpsk0_25519_AESGCM_SHA256`, as the Noise Protocol Framework (revision 34)
 * writes it, with Node's own X25519, AES-256-GCM and SHA-256. Both sides hold a key of 32 bytes that the backend gave to them alone, for one share: whoever
 * does not know it gets no answer, and what was recorded cannot be read later with it, because each connection has keys of its own.
 *
 * Checked against the published test vectors (`noise.test.ts`). Change nothing here that they do not cover.
 */
import type { KeyObject } from "node:crypto";
import { createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync } from "node:crypto";

import { CipherState, TAG_BYTES } from "./cipher";

/** 32 bytes, so the first hash is the name itself. */
const PROTOCOL = Buffer.from("Noise_NNpsk0_25519_AESGCM_SHA256", "latin1");

export const KEY_BYTES = 32;
/** What the framework lets one message hold. */
export const MAX_MESSAGE = 65_535;

const sha256 = (...parts: Uint8Array[]): Buffer => {
    const hash = createHash("sha256");

    for (const part of parts) {
        hash.update(part);
    }

    return hash.digest();
};

const hmac = (key: Uint8Array, ...parts: Uint8Array[]): Buffer => {
    const mac = createHmac("sha256", key);

    for (const part of parts) {
        mac.update(part);
    }

    return mac.digest();
};

/** `HKDF` of the framework: as many keys as asked for, from the chaining key and what is mixed in. */
const derive = (chainingKey: Uint8Array, material: Uint8Array, count: 2 | 3): Buffer[] => {
    const secret = hmac(chainingKey, material);
    const keys: Buffer[] = [];

    for (let index = 1; index <= count; index += 1) {
        keys.push(hmac(secret, keys.at(-1) ?? new Uint8Array(), new Uint8Array([index])));
    }

    return keys;
};

/** What both sides have said and agreed on so far. */
class SymmetricState {
    public hash: Buffer = PROTOCOL;

    private chainingKey: Buffer = PROTOCOL;

    private cipher: CipherState | undefined;

    public mixHash(data: Uint8Array): void {
        this.hash = sha256(this.hash, data);
    }

    public mixKey(material: Uint8Array): void {
        const [chainingKey, key] = derive(this.chainingKey, material, 2) as [Buffer, Buffer];

        this.chainingKey = chainingKey;
        this.cipher = new CipherState(key);
    }

    public mixKeyAndHash(material: Uint8Array): void {
        const [chainingKey, forHash, key] = derive(this.chainingKey, material, 3) as [Buffer, Buffer, Buffer];

        this.chainingKey = chainingKey;
        this.mixHash(forHash);
        this.cipher = new CipherState(key);
    }

    public encryptAndHash(plaintext: Uint8Array): Buffer {
        const message = this.keyed().encrypt(plaintext, this.hash);

        this.mixHash(message);

        return message;
    }

    public decryptAndHash(message: Uint8Array): Buffer {
        const plaintext = this.keyed().decrypt(message, this.hash);

        this.mixHash(message);

        return plaintext;
    }

    /** The two directions: what the one who began sends, and what the other does. */
    public split(): [CipherState, CipherState] {
        const [first, second] = derive(this.chainingKey, new Uint8Array(), 2) as [Buffer, Buffer];

        return [new CipherState(first), new CipherState(second)];
    }

    /** In this pattern everything is encrypted from the first word on. */
    private keyed(): CipherState {
        if (this.cipher === undefined) {
            throw new Error("noise: no key yet");
        }

        return this.cipher;
    }
}

const rawOf = (key: KeyObject): Buffer => Buffer.from(key.export({ format: "jwk" }).x ?? "", "base64url");

const publicKeyOf = (raw: Uint8Array): KeyObject =>
    createPublicKey({ format: "jwk", key: { crv: "X25519", kty: "OKP", x: Buffer.from(raw).toString("base64url") } });

export interface Ephemeral {
    privateKey: KeyObject;
    publicKey: KeyObject;
}

const createEphemeral = (): Ephemeral => generateKeyPairSync("x25519");

const agree = (own: Ephemeral, raw: Uint8Array): Buffer => {
    const shared = diffieHellman({ privateKey: own.privateKey, publicKey: publicKeyOf(raw) });

    // A key chosen so that every agreement with it comes out the same.
    if (shared.every((byte) => byte === 0)) {
        throw new Error("noise: the other side's key is no key");
    }

    return shared;
};

export interface Channel {
    /** Names this connection and no other; the same on both sides. */
    hash: Buffer;
    receive: CipherState;
    send: CipherState;
}

const begin = (key: Uint8Array, prologue: Uint8Array): SymmetricState => {
    if (key.length !== KEY_BYTES) {
        throw new RangeError("noise: the key has 32 bytes");
    }

    const state = new SymmetricState();

    state.mixHash(prologue);

    return state;
};

const FIRST_BYTES = KEY_BYTES;

/** The side that connects. `-> psk, e` and then `<- e, ee`. */
export const initiate = (
    key: Uint8Array,
    prologue: Uint8Array,
    payload: Uint8Array = new Uint8Array(),
    own: Ephemeral = createEphemeral(),
): { finish: (answer: Uint8Array) => Channel & { payload: Buffer }; first: Buffer } => {
    const state = begin(key, prologue);
    const raw = rawOf(own.publicKey);

    state.mixKeyAndHash(key);
    state.mixHash(raw);
    state.mixKey(raw);

    return {
        finish: (answer) => {
            if (answer.length < FIRST_BYTES + TAG_BYTES) {
                throw new RangeError("noise: the answer is too short");
            }

            const theirs = answer.subarray(0, FIRST_BYTES);

            state.mixHash(theirs);
            state.mixKey(theirs);
            state.mixKey(agree(own, theirs));

            const said = state.decryptAndHash(answer.subarray(FIRST_BYTES));
            const [send, receive] = state.split();

            return { hash: state.hash, payload: said, receive, send };
        },
        first: Buffer.concat([raw, state.encryptAndHash(payload)]),
    };
};

/** The side that is connected to. Throws for a first message by somebody who does not hold the key. */
export const respond = (
    key: Uint8Array,
    prologue: Uint8Array,
    first: Uint8Array,
    payload: Uint8Array = new Uint8Array(),
    own: Ephemeral = createEphemeral(),
): Channel & { answer: Buffer; payload: Buffer } => {
    if (first.length < FIRST_BYTES + TAG_BYTES) {
        throw new RangeError("noise: the message is too short");
    }

    const state = begin(key, prologue);
    const theirs = first.subarray(0, FIRST_BYTES);

    state.mixKeyAndHash(key);
    state.mixHash(theirs);
    state.mixKey(theirs);

    const said = state.decryptAndHash(first.subarray(FIRST_BYTES));
    const raw = rawOf(own.publicKey);

    state.mixHash(raw);
    state.mixKey(raw);
    state.mixKey(agree(own, theirs));

    const answer = Buffer.concat([raw, state.encryptAndHash(payload)]);
    const [receive, send] = state.split();

    return { answer, hash: state.hash, payload: said, receive, send };
};
