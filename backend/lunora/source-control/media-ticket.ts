/**
 * The ticket an image or video of a pull request is loaded with. A browser loads one with a plain GET that carries no `Authorization`
 * header, so the request names no person; the ticket stands in for one. It is a keyed hash (the backend's signing secret) over the
 * account, the pull request and its end, and opens nothing but the uploads of that one pull request.
 */
import { bytesToHex, hmacSha256Hex, timingSafeEqual } from "../lib/crypto";

const VERSION = "m1";
const HEX = /^(?:[\da-f]{2})+$/u;
const HEX_BYTE = /../gu;

export const MEDIA_TICKET_TTL_MS = 60 * 60 * 1000;

export interface MediaTicket {
    expiresAt: number;
    number: number;
    repository: string;
    userId: string;
}

const signingSecret = (): string => process.env.STORAGE_SIGNING_SECRET ?? "";

const mac = async (secret: string, payload: string): Promise<string> => await hmacSha256Hex(secret, `source-control-media\n${payload}`);

/** `undefined` on a deploy without the signing secret: uploads then stay the text they are. */
export const signMediaTicket = async ({ expiresAt, number, repository, userId }: MediaTicket): Promise<string | undefined> => {
    const secret = signingSecret();

    if (secret === "") {
        return undefined;
    }

    const payload = bytesToHex(new TextEncoder().encode(JSON.stringify([userId, repository, number, expiresAt])));

    return `${VERSION}.${payload}.${await mac(secret, payload)}`;
};

/** What a ticket opens, or `undefined` for one this backend did not sign or whose time is up. */
export const readMediaTicket = async (ticket: string, now: number): Promise<MediaTicket | undefined> => {
    const secret = signingSecret();
    const [version, payload = "", signature = "", ...rest] = ticket.split(".");

    if (secret === "" || version !== VERSION || rest.length > 0 || !HEX.test(payload) || !timingSafeEqual(await mac(secret, payload), signature)) {
        return undefined;
    }

    const bytes = Uint8Array.from(payload.match(HEX_BYTE) ?? [], (byte: string) => Number.parseInt(byte, 16));
    const [userId, address, number, expiresAt] = JSON.parse(new TextDecoder().decode(bytes)) as [string, string, number, number];

    return expiresAt > now ? { expiresAt, number, repository: address, userId } : undefined;
};
