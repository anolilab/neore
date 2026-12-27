import { Platform } from "react-native";

import { COLORS } from "@/lib/colors";

export const CODE_FONT = Platform.select({ default: "monospace", ios: "Menlo" });

/** Shared by the pull request screens. Every control is at least 44 pt high. */
export const BUTTON = { alignItems: "center", backgroundColor: COLORS.ink, borderRadius: 8, justifyContent: "center", minHeight: 44, paddingHorizontal: 16 } as const;

export const QUIET_BUTTON = { alignItems: "center", borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, justifyContent: "center", minHeight: 44, paddingHorizontal: 16 } as const;

export const HEADING = { fontSize: 16, fontWeight: "600" } as const;

export const ERROR_TEXT = { color: COLORS.error } as const;

export const SMALL = { fontSize: 12 } as const;
