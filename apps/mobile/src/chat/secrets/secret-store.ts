import { getRandomValues } from "expo-crypto";

import { createSecretStore } from "./held-secrets";

const random = (): number => (getRandomValues(new Uint32Array(1))[0] ?? 0) / 2 ** 32;

/** The app's one store; sign-out clears it. */
export const heldSecrets = createSecretStore(random);
