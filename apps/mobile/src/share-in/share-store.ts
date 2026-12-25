import { createIncomingShares } from "./incoming-shares";
import { discardFile } from "./kept-files";

/** The app's one store: a share is put in here (`collect-shares.ts`), and the new chat's screen takes it. */
export const incomingShares = createIncomingShares(discardFile);
