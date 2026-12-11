import type { defineConfig } from "@lingui/cli";
import { formatter } from "@lingui/format-po";

type LinguiConfig = Parameters<typeof defineConfig>[0];

const config: LinguiConfig = {
    catalogs: [
        {
            include: ["src", "../../packages/ui/src", "../../packages/chat-ui/src"],
            path: "<rootDir>/src/locales/{locale}/messages",
        },
    ],
    // Entries name only their source file, so an edit that keeps a string in its file, even if it moves, leaves the catalogs alone.
    format: formatter({ lineNumbers: false }),
    locales: ["de", "en", "es", "fr", "it", "ja", "pl", "pt", "zh"],
    sourceLocale: "en",
};

export default config;
