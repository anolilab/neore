import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";

import type { SettingsTab } from "./settings-navigation";

/** One searchable setting inside a tab. */
export interface SettingsKeywordEntry {
    keywords: ReadonlyArray<MessageDescriptor>;
    label: MessageDescriptor;
    /** The heading the setting sits under in its tab. */
    section?: MessageDescriptor;
}

/**
 * What the settings search can find inside each tab, beyond the tab's own name. Kept apart from the tab
 * components, which are lazy-loaded: importing a list from one would load its chunk with the modal.
 *
 * A setting's `label` is the text its row shows (the same message as the tab's own label or heading), because opening a
 * result finds the row by that text. A label the tab does not show opens the tab at the top instead.
 *
 * Every tab needs a list; an empty one means "nothing beyond the tab's name". `settings-keywords.test.ts`
 * fails for a tab in the navigation without one.
 */
export const SETTINGS_KEYWORDS: Record<SettingsTab, ReadonlyArray<SettingsKeywordEntry>> = {
    "app-customization": [
        { keywords: [msg`privacy`, msg`name`, msg`email`, msg`mask`], label: msg`Hide personal information`, section: msg`Privacy` },
        { keywords: [msg`rtl`, msg`ltr`, msg`right to left`, msg`layout`], label: msg`Text direction`, section: msg`Appearance` },
        { keywords: [msg`oled`, msg`amoled`, msg`true black`, msg`theme`], label: msg`Dark mode background`, section: msg`Appearance` },
        { keywords: [msg`wide`, msg`column`, msg`line length`], label: msg`Chat width`, section: msg`Appearance` },
        { keywords: [msg`enter`, msg`submit`, msg`shift+enter`, msg`send button`], label: msg`Send message behavior`, section: msg`Behavior` },
        {
            keywords: [msg`tab`, msg`suggestion`, msg`suggested prompt`, msg`next prompt`, msg`ghost text`],
            label: msg`Accept the suggested next prompt with Tab`,
            section: msg`Behavior`,
        },
        { keywords: [msg`scroll`, msg`position`, msg`bottom`], label: msg`Open chats at the last message sent`, section: msg`Behavior` },
        {
            keywords: [msg`selection`, msg`toolbar`, msg`quote`, msg`pin`, msg`copy`],
            label: msg`Show actions for selected text`,
            section: msg`Behavior`,
        },
        {
            keywords: [msg`image`, msg`photo`, msg`compress`, msg`shrink`, msg`upload`],
            label: msg`Resize attached images`,
            section: msg`Behavior`,
        },
        { keywords: [msg`panes`, msg`side by side`, msg`columns`], label: msg`Split view`, section: msg`UI preferences` },
        { keywords: [msg`panes`, msg`side by side`, msg`experimental`, msg`overview`], label: msg`Scrolling panes`, section: msg`Labs` },
        { keywords: [msg`language`, msg`locale`, msg`translation`], label: msg`Default AI response language`, section: msg`Language & localization` },
        { keywords: [msg`voice`, msg`speech`, msg`microphone`], label: msg`Default dictation language`, section: msg`Language & localization` },
        { keywords: [msg`city`, msg`country`, msg`place`], label: msg`Location`, section: msg`Language & localization` },
        { keywords: [msg`time zone`, msg`clock`, msg`utc`], label: msg`Timezone`, section: msg`Language & localization` },
        { keywords: [msg`travel`, msg`time zone`], label: msg`Update my time zone automatically`, section: msg`Language & localization` },
        { keywords: [msg`suggestions`, msg`follow up`, msg`next question`], label: msg`Enable follow-up suggestions`, section: msg`Chat` },
    ],
    "app-keyboard": [
        { keywords: [msg`hotkey`, msg`shortcut`, msg`search`], label: msg`Command palette`, section: msg`Keyboard shortcuts` },
        { keywords: [msg`hotkey`, msg`shortcut`, msg`thread`], label: msg`New chat`, section: msg`Keyboard shortcuts` },
        { keywords: [msg`hotkey`, msg`shortcut`, msg`incognito`, msg`private`], label: msg`New temporary chat`, section: msg`Keyboard shortcuts` },
        { keywords: [msg`hotkey`, msg`shortcut`, msg`switch model`], label: msg`Open model picker`, section: msg`Keyboard shortcuts` },
        { keywords: [msg`hotkey`, msg`shortcut`], label: msg`Focus search`, section: msg`Keyboard shortcuts` },
        { keywords: [msg`hotkey`, msg`shortcut`, msg`clipboard`], label: msg`Copy last code block`, section: msg`Keyboard shortcuts` },
        { keywords: [msg`hotkey`, msg`shortcut`, msg`thinking`], label: msg`Increase reasoning effort`, section: msg`Keyboard shortcuts` },
        { keywords: [msg`hotkey`, msg`shortcut`, msg`thinking`], label: msg`Decrease reasoning effort`, section: msg`Keyboard shortcuts` },
        { keywords: [msg`hotkey`, msg`shortcut`, msg`toggle`], label: msg`Chat list or admin menu`, section: msg`Keyboard shortcuts` },
        { keywords: [msg`hotkey`, msg`shortcut`, msg`toggle`], label: msg`Chat details`, section: msg`Keyboard shortcuts` },
    ],
    "auth-account": [],
    "auth-api-keys": [
        {
            keywords: [msg`webhook`, msg`callback hosts`, msg`approved hosts`, msg`events`, msg`allowlist`],
            label: msg`Event webhook hosts`,
        },
    ],
    "auth-billing": [],
    "auth-members": [],
    "auth-organization": [{ keywords: [msg`retention`, msg`auto-delete`], label: msg`Delete old archived chats` }],
    "auth-organizations": [],
    "auth-security": [],
    "auth-teams": [],
    "chat-agent": [
        { keywords: [msg`task planning`, msg`planner`, msg`plan`, msg`steps`, msg`modules`], label: msg`Make a plan first`, section: msg`How the agent works` },
        { keywords: [msg`knowledge`, msg`guidelines`, msg`modules`], label: msg`Follow best practices`, section: msg`How the agent works` },
        {
            keywords: [msg`data source`, msg`datasource`, msg`research`, msg`fact check`, msg`modules`],
            label: msg`Check sources`,
            section: msg`How the agent works`,
        },
        { keywords: [msg`images`, msg`video`, msg`media enrichment`], label: msg`Add pictures and videos`, section: msg`How the agent works` },
        {
            keywords: [msg`auto-detect task complexity`, msg`automation`, msg`automatic`, msg`modules`],
            label: msg`Decide by itself`,
            section: msg`How the agent works`,
        },
    ],
    "chat-api-keys": [
        { keywords: [msg`API keys`, msg`byok`, msg`openai`, msg`anthropic`, msg`token`, msg`secret`], label: msg`AI provider keys` },
        { keywords: [msg`byok`, msg`search`, msg`token`, msg`secret`], label: msg`Tool provider keys` },
        { keywords: [msg`telegram`, msg`slack`, msg`discord`, msg`bot token`], label: msg`Messenger bot keys` },
        { keywords: [msg`openai compatible`, msg`base url`, msg`ollama`, msg`lm studio`, msg`local`], label: msg`Custom endpoints` },
        { keywords: [msg`azure`, msg`bedrock`, msg`vertex`, msg`aws`, msg`region`], label: msg`Cloud provider accounts` },
    ],
    "chat-default-models": [
        { keywords: [msg`chat model`, msg`default model`, msg`llm`], label: msg`Text to text`, section: msg`Text` },
        { keywords: [msg`vision`, msg`image understanding`], label: msg`Image to text`, section: msg`Text` },
        { keywords: [msg`transcription`, msg`video understanding`], label: msg`Video to text`, section: msg`Text` },
        { keywords: [msg`fallback`, msg`failover`, msg`retry`], label: msg`Backup model`, section: msg`Text` },
        { keywords: [msg`image generation`, msg`picture`], label: msg`Text to image`, section: msg`Image` },
        { keywords: [msg`edit image`, msg`transform`], label: msg`Image to image`, section: msg`Image` },
        { keywords: [msg`combine images`, msg`multiple images`, msg`references`], label: msg`Images to image`, section: msg`Image` },
        { keywords: [msg`video generation`, msg`clip`], label: msg`Text to video`, section: msg`Video` },
        { keywords: [msg`animate`, msg`animation`], label: msg`Image to video`, section: msg`Video` },
        { keywords: [msg`animate`, msg`multiple images`, msg`references`], label: msg`Images to video`, section: msg`Video` },
        { keywords: [msg`edit video`, msg`restyle`, msg`transform`], label: msg`Video to video`, section: msg`Video` },
        { keywords: [msg`mix`, msg`images and video`, msg`references`], label: msg`Mixed to video`, section: msg`Video` },
    ],
    "chat-archived": [
        {
            keywords: [msg`restore`, msg`unarchive`, msg`old chats`, msg`find chat`, msg`folder`, msg`computer`],
            label: msg`Search archived chats`,
            section: msg`Archived chats`,
        },
        { keywords: [msg`retention`, msg`auto-delete`, msg`keep`], label: msg`Delete old archived chats` },
    ],
    "chat-bots": [
        { keywords: [], label: msg`New bot` },
        { keywords: [], label: msg`Your bots` },
    ],
    // "Servers over SSH" is left out: its card shows only on a paired desktop, and the search cannot tell, so it would lead nowhere.
    "chat-devices": [{ keywords: [], label: msg`Device activity` }],
    "chat-diagnostics": [
        // The other tab of the page, "History", is no row of its own: its word leads to the page.
        { keywords: [msg`slow`, msg`memory`, msg`programs`, msg`History`], label: msg`Processor` },
    ],
    "chat-knowledge": [],
    "chat-mcp": [{ keywords: [msg`catalog`, msg`browse`, msg`install`, msg`connectors`, msg`integrations`], label: msg`MCP registry` }],
    "chat-model-filters": [
        { keywords: [msg`region restrictions`, msg`gdpr`], label: msg`Where models run` },
        { keywords: [msg`allowed regions`], label: msg`Only these regions`, section: msg`Where models run` },
        { keywords: [msg`blocked regions`], label: msg`Never these regions`, section: msg`Where models run` },
        { keywords: [msg`provider restrictions`], label: msg`Providers` },
        { keywords: [msg`allowed providers`], label: msg`Only these providers`, section: msg`Providers` },
        { keywords: [msg`blocked providers`], label: msg`Never these providers`, section: msg`Providers` },
        { keywords: [], label: msg`Blocked models` },
        { keywords: [msg`hidden labs`], label: msg`Hidden in the model picker` },
        { keywords: [msg`zero data retention`, msg`zdr`], label: msg`Never store my prompts`, section: msg`Privacy` },
        { keywords: [msg`deny data collection`, msg`training`], label: msg`Never train on my data`, section: msg`Privacy` },
    ],
    "chat-models": [{ keywords: [msg`pinned`, msg`starred`, msg`picker`], label: msg`Favorite models` }],
    "chat-personalization": [
        { keywords: [msg`name`, msg`call me`], label: msg`Nickname`, section: msg`About you` },
        { keywords: [msg`job`, msg`occupation`, msg`work`], label: msg`Profession`, section: msg`About you` },
        { keywords: [msg`bio`, msg`about me`, msg`background`], label: msg`More about you`, section: msg`About you` },
        {
            keywords: [msg`custom instructions`, msg`tone`, msg`style`, msg`system prompt`],
            label: msg`How would you like the AI to respond?`,
            section: msg`Custom instructions`,
        },
        { keywords: [msg`thread titles`, msg`naming`, msg`chat titles`], label: msg`How should titles be written?`, section: msg`Chat titles` },
        { keywords: [msg`remember`, msg`memories`, msg`forget`], label: msg`Memory` },
        { keywords: [msg`procedures`, msg`steps`, msg`skills`, msg`learned`], label: msg`Learned procedures` },
        { keywords: [msg`welcome tour`, msg`tutorial`, msg`intro`], label: msg`Onboarding` },
    ],
    "chat-sub-agent-roles": [
        { keywords: [msg`delegate`, msg`sub-agent`, msg`roles`, msg`code review`, msg`another model`, msg`ask first`], label: msg`Model per kind of work` },
    ],
    "chat-system-prompts": [{ keywords: [msg`instructions`, msg`persona`, msg`prompt`], label: msg`System prompt presets` }],
    "chat-tools": [
        { keywords: [msg`permissions`, msg`ask`, msg`auto`, msg`off`, msg`approval`], label: msg`Built-in tools` },
        { keywords: [msg`permissions`, msg`servers`, msg`approval`], label: msg`MCP tools` },
    ],
    "chat-triggers": [{ keywords: [], label: msg`How triggers work` }],
    "chat-usage": [
        { keywords: [], label: msg`Cost by model` },
        { keywords: [], label: msg`Daily cost trend` },
        { keywords: [], label: msg`Budget alerts` },
    ],
    connectors: [
        { keywords: [msg`access token`, msg`merge request`, msg`pull request`, msg`self-hosted`], label: msg`Git servers` },
        { keywords: [msg`merge request`, msg`pull request`], label: msg`What to call a change under review` },
    ],
    "connectors-messenger": [{ keywords: [], label: msg`Messenger integration` }],
    privacy: [
        { keywords: [msg`download`, msg`gdpr`, msg`backup`, msg`my data`], label: msg`Data export` },
        { keywords: [msg`chatgpt`, msg`claude`, msg`gemini`, msg`migrate`, msg`upload`], label: msg`Import conversations` },
        { keywords: [msg`gdpr`, msg`profile`, msg`what we store`], label: msg`Data access summary` },
        { keywords: [msg`cookies`, msg`tracking`, msg`analytics`], label: msg`Consent preferences` },
        { keywords: [msg`terms`, msg`legal`], label: msg`Privacy policy` },
    ],
    "privacy-shared": [
        {
            keywords: [msg`public link`, msg`share`, msg`revoke`, msg`invite`, msg`access`, msg`published`, msg`snapshot`],
            label: msg`Stop sharing`,
        },
    ],
};
