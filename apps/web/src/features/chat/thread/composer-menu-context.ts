import type { RefObject } from "react";
import { createContext } from "react";

/** The composer's More menu, for a row that opens something else: it closes the menu, and focus comes back to the menu's button. */
export const ComposerMenuContext = createContext<{ close: () => void; trigger: RefObject<HTMLButtonElement | null> } | undefined>(undefined);
