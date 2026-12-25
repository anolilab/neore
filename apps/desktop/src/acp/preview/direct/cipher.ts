/** AES-256-GCM as the handshake and the connection after it use it (`noise.ts`). */
import { createCipheriv, createDecipheriv } from "node:crypto";

export const TAG_BYTES = 16;

/** One direction of a connection: a key, and a number that no two messages share. */
export class CipherState {
    private count = 0;

    public constructor(private readonly key: Uint8Array) {}

    public encrypt(plaintext: Uint8Array, associated: Uint8Array = new Uint8Array()): Buffer {
        const cipher = createCipheriv("aes-256-gcm", this.key, this.nonce(), { authTagLength: TAG_BYTES });

        cipher.setAAD(associated);

        return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    }

    /** Throws for a message that is not the next one of the other side, unchanged. */
    public decrypt(message: Uint8Array, associated: Uint8Array = new Uint8Array()): Buffer {
        if (message.length < TAG_BYTES) {
            throw new RangeError("noise: the message is too short");
        }

        const at = message.length - TAG_BYTES;
        const decipher = createDecipheriv("aes-256-gcm", this.key, this.nonce(), { authTagLength: TAG_BYTES });

        decipher.setAAD(associated);
        decipher.setAuthTag(message.subarray(at));

        return Buffer.concat([decipher.update(message.subarray(0, at)), decipher.final()]);
    }

    private nonce(): Buffer {
        if (this.count >= Number.MAX_SAFE_INTEGER) {
            throw new RangeError("noise: too many messages");
        }

        const nonce = Buffer.alloc(12);

        nonce.writeBigUInt64BE(BigInt(this.count), 4);
        this.count += 1;

        return nonce;
    }
}
