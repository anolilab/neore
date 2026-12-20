import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";

/** The import of MCP servers from other agents is behind the `mcp-import` flag, off until it is on; development always has it. */
export const useMcpImportEnabled = (): boolean => {
    const flag = useFeatureFlagEnabled("mcp-import");

    return import.meta.env.DEV ? true : flag === true;
};
