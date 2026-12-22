import type { SECRET_PROVIDERS } from "@neore/backend/request-secret-limits";
import { SECRET_HEADER_VALUE_MAX } from "@neore/backend/request-secret-limits";

export type SecretProvider = (typeof SECRET_PROVIDERS)[number];

/** The destination a key's own prefix points at; only a hint the person confirms, and the specific prefixes come before the bare `sk-`. */
const PROVIDER_PREFIXES: ReadonlyArray<readonly [string, SecretProvider]> = [
    ["sk-ant-", "anthropic"],
    ["sk-or-", "openrouter"],
    ["gsk_", "groq"],
    ["xai-", "xai"],
    ["sk-", "openai"],
];

export const guessProvider = (value: string): SecretProvider | undefined => PROVIDER_PREFIXES.find(([prefix]) => value.startsWith(prefix))?.[1];

/**
 * The part of a flagged stretch to offer as the value: the first word that is a secret by itself (`password: hunter22secret` offers the
 * word, not the label), the whole stretch otherwise. Nothing too long to be stored is offered.
 */
const WHITESPACE = /\s+/u;
const ENDS_IN_SPACE = /\s$/u;

export const offeredSecret = (flagged: string, isSecret: (word: string) => boolean): string => {
    const piece = flagged.trim();
    const word = piece.split(WHITESPACE).find((candidate) => isSecret(candidate));
    const offered = word ?? piece;

    return offered.length > SECRET_HEADER_VALUE_MAX ? "" : offered;
};

/** `draft` with every copy of `secret` replaced by `chip`; with no copy left (or none named), the chip goes after the draft. */
export const withSecretChip = (draft: string, secret: string, chip: string): string => {
    if (secret.length > 0 && draft.includes(secret)) {
        return draft.split(secret).join(chip);
    }

    if (draft.length === 0) {
        return chip;
    }

    return `${draft}${ENDS_IN_SPACE.test(draft) ? "" : " "}${chip}`;
};
