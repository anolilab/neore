/**
 * The person's own browser as a device (`transport: "extension"`): the Neore extension lets an agent use one site at a time in the browser they are signed
 * in with (`docs/agents/extension-agent-browser.md`). What such a device can be is decided here and not by what it signs: these three tools and nothing else.
 */
import type { Doc } from "../../_generated/dataModel";
import { isFeatureFlagEnabled } from "../../lib/feature-flag";
import type { DeviceManifestTool } from "./manifest";

/** Off for everybody until it is switched on for them. Without an answer it is off too. */
const OWN_BROWSER_FLAG = "agent-own-browser";

/** A network call: for an action. */
export const isOwnBrowserOn = async (userId: string): Promise<boolean> => await isFeatureFlagEnabled(OWN_BROWSER_FLAG, userId);

export const isOwnBrowser = (device: Pick<Doc<"devices">, "transport">): boolean => device.transport === "extension";

const OWN_BROWSER_TOOLS: ReadonlySet<string> = new Set(["browser_act", "browser_open", "browser_read"]);

export const ownBrowserTools = (tools: ReadonlyArray<DeviceManifestTool>): DeviceManifestTool[] =>
    tools.filter((tool) => tool.kind === "browser" && OWN_BROWSER_TOOLS.has(tool.name));
