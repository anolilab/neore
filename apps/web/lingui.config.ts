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
    // Without line numbers an edit that only moves a string leaves the catalogs alone, so a rebase no longer conflicts on them.
    format: formatter({ lineNumbers: false }),
    locales: ["de", "en", "es", "fr", "it", "ja", "pl", "pt", "zh"],
    sourceLocale: "en",
};

export default config;
