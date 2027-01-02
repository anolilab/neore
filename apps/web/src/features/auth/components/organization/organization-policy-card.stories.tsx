import type { OrganizationPolicy } from "@neore/ai/organization-policy";
import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { organizationPolicyFixtures } from "@/storybook/fixtures/organization-policy";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraAnswered, lunoraHandlers } from "@/storybook/lunora";
import { animationsEnded, exitAnimationEnded, pressable } from "@/storybook/play";

import OrganizationPolicyCard from "./organization-policy-card";

/** A policy that keeps search on vector search: the search models and `cloudflare` are listed beside the chat models. */
const CHAT_MODEL = "grok-4-1-fast";
const MODEL_IDS = ["mistralai/mistral-large-2512", CHAT_MODEL, "bge-m3", "bge-reranker-base"];

const POLICY: OrganizationPolicy = {
    maxThreadMode: "supervised",
    models: { allowed: MODEL_IDS },
    permissionCap: "ask",
    providers: { allowed: ["openrouter", "xai", "cloudflare"] },
    schemaVersion: 1,
    settings: { memoryEnabled: { locked: true, value: false }, threadSummariesEnabled: { locked: false, value: true } },
};

const handlersFor = (fixtures: ReturnType<typeof organizationPolicyFixtures>["fixtures"]) => {
    return { lunora: lunoraHandlers(...userFixtures(), ...fixtures) };
};

const meta = {
    component: OrganizationPolicyCard,
    decorators: [
        (Story) => (
            <div className="w-[44rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "padded", persona: "org-member" },
    title: "Settings/Organization policy",
} satisfies Meta<typeof OrganizationPolicyCard>;

export default meta;

type Story = StoryObj<typeof meta>;

const WAIT = { timeout: 15_000 } as const;

const loaded = async (canvasElement: HTMLElement) => {
    await lunoraAnswered(api.auth.organization_policy.getOrganizationPolicy);

    return within(canvasElement);
};

/** The toast is looked up on every poll: it can be drawn again while it fades in, which leaves the node found first detached. */
const savedToastShown = async () => {
    await lunoraAnswered(api.auth.organization_policy.setOrganizationPolicy);
    await waitFor(async () => await expect(screen.getByText("Organization policy saved")).toBeVisible(), WAIT);
};

/** An owner of an organization that has set no policy: every row is "not managed" and there is nothing to save yet. */
export const OwnerNoPolicy: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: true }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        // The title is drawn with the loading skeleton; the rows come a render after the answer.
        await expect(await canvas.findByRole("switch", { name: "Allowed models" }, WAIT)).not.toBeChecked();
        await expect(canvas.getByRole("button", { name: "Save policy" })).toBeDisabled();
    },
};

/** An owner editing a policy that lists the search models and `cloudflare`: no warning. */
export const OwnerWithPolicy: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: true, policy: POLICY }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await expect(await canvas.findByRole("switch", { name: "Allowed models" }, WAIT)).toBeChecked();
        await expect(canvas.getByRole("textbox", { name: "Allowed model ids, one per line" })).toHaveValue(MODEL_IDS.join("\n"));
        await expect(canvas.queryByText(/falls back to keywords/u, { selector: "p[role=status]" })).toBeNull();
        await expect(canvas.getByRole("button", { name: "Save policy" })).toBeDisabled();
    },
};

/** A member reads the policy: every control is off and there is no Save. */
export const MemberReadOnly: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: false, policy: POLICY }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await expect(await canvas.findByRole("switch", { name: "Allowed models" }, WAIT)).toHaveAttribute("aria-disabled", "true");
        await expect(canvas.getByRole("textbox", { name: "Allowed model ids, one per line" })).toHaveAttribute("readonly");
        await expect(canvas.queryByRole("button", { name: "Save policy" })).toBeNull();
        await expect(canvas.getByText(/Only an organization owner can change it/u)).toBeVisible();
    },
};

/** A member of an organization that has set no policy. */
export const MemberNoPolicy: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: false }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await expect(await canvas.findByText(/has set no policy/u, {}, WAIT)).toBeVisible();
        await expect(canvas.queryByRole("switch")).toBeNull();
    },
};

export const Loading: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: true, read: "pending" }).fixtures) } },
    play: async ({ canvasElement }) => {
        await expect(await within(canvasElement).findByText("Organization policy", {}, WAIT)).toBeVisible();
        await expect(canvasElement.querySelector("[aria-busy=true]")).not.toBeNull();
    },
};

export const LoadFailed: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: true, read: "error" }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByText("The policy could not be read.", {}, { timeout: 30_000 })).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Try again" })).toBeVisible();
    },
};

/** A model list that leaves out the search models: the warning is shown under it, and the save asks first. */
export const WarnsBeforeSaving: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: true }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await userEvent.click(await canvas.findByRole("switch", { name: "Allowed models" }, WAIT));
        await userEvent.type(await canvas.findByRole("textbox", { name: "Allowed model ids, one per line" }), CHAT_MODEL);

        await expect(await canvas.findByText(/does not include bge-m3/u)).toBeVisible();
        await expect(canvas.getByText(/does not include bge-reranker-base/u)).toBeVisible();

        // A person in the field hears the warnings as its description, though they are not live regions.
        await expect(canvas.getByRole("textbox", { name: "Allowed model ids, one per line" })).toHaveAccessibleDescription(
            expect.stringContaining("does not include bge-m3"),
        );

        await userEvent.click(await pressable(canvas, "Save policy"));

        const dialog = await screen.findByRole("alertdialog");

        await animationsEnded(dialog);
        await expect(within(dialog).getByText(/Search results are not reranked/u)).toBeVisible();
        await expect(within(dialog).getByRole("button", { name: "Save anyway" })).toBeVisible();
    },
};

/** The one-click fix beside the warning adds the search models, and the warning goes. */
export const AddSearchModels: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: true }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await userEvent.click(await canvas.findByRole("switch", { name: "Allowed models" }, WAIT));
        await userEvent.type(await canvas.findByRole("textbox", { name: "Allowed model ids, one per line" }), CHAT_MODEL);
        await userEvent.click(await canvas.findByRole("button", { name: "Add the search models" }));

        await expect(canvas.getByRole("textbox", { name: "Allowed model ids, one per line" })).toHaveValue(`${CHAT_MODEL}\nbge-m3\nbge-reranker-base`);
        await waitFor(() => expect(canvas.queryByText(/does not include/u)).toBeNull());
    },
};

/** A provider list without `cloudflare`. */
export const ProviderWarning: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: true }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await userEvent.click(await canvas.findByRole("switch", { name: "Allowed providers" }, WAIT));

        const group = canvas.getByRole("group", { name: "Allowed providers" });

        await userEvent.click(within(group).getByRole("checkbox", { name: "openrouter" }));
        await expect(await canvas.findByText(/does not include cloudflare/u)).toBeVisible();
        await expect(group).toHaveAccessibleDescription(expect.stringContaining("does not include cloudflare"));
    },
};

/** The server's own validation error is shown: an empty list is refused ("leave out models to lift the lock"). */
export const ServerRefusesTheDocument: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: true }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await userEvent.click(await canvas.findByRole("switch", { name: "Allowed models" }, WAIT));
        await userEvent.click(await pressable(canvas, "Save policy"));

        const dialog = await screen.findByRole("alertdialog");

        await animationsEnded(dialog);
        await userEvent.click(within(dialog).getByRole("button", { name: "Save anyway" }));

        const alert = await canvas.findByRole("alert");

        await expect(within(alert).getByText("The server did not accept this policy")).toBeVisible();
        await expect(within(alert).getByText(/models\.allowed must not be empty/u)).toBeVisible();
    },
};

const typeModels = async (canvas: ReturnType<typeof within>, lines: string[]) => {
    await userEvent.click(await canvas.findByRole("switch", { name: "Allowed models" }, WAIT));

    const textbox = await canvas.findByRole("textbox", { name: "Allowed model ids, one per line" });

    for (const [index, line] of lines.entries()) {
        if (index > 0) {
            await userEvent.keyboard("{Enter}");
        }

        await userEvent.type(textbox, line, { delay: 0 });
    }
};

/** A list of only the two search models: members could not chat. Said under the lists, and again before the save. */
export const NoUsableChatModel: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: true }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await typeModels(canvas, ["bge-m3", "bge-reranker-base"]);
        await expect(await canvas.findByText(/No chat model would be usable/u)).toBeVisible();

        await userEvent.click(await pressable(canvas, "Save policy"));

        const dialog = await screen.findByRole("alertdialog");

        await animationsEnded(dialog);
        await expect(within(dialog).getByText(/No chat model would be usable/u)).toBeVisible();
    },
};

/** Model and provider lists that each name something real but share nothing: no chat model is left. */
export const ListsThatDoNotOverlap: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: true }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await typeModels(canvas, [CHAT_MODEL]);
        await userEvent.click(await canvas.findByRole("switch", { name: "Allowed providers" }));
        await userEvent.click(within(canvas.getByRole("group", { name: "Allowed providers" })).getByRole("checkbox", { name: "cloudflare" }));

        await expect(await canvas.findByText(/No chat model would be usable/u)).toBeVisible();
    },
};

/** An id no model has is named, and the save asks first. */
export const UnknownModelId: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: true }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await typeModels(canvas, [CHAT_MODEL, "gpt-9-imaginary"]);
        await expect(await canvas.findByText(/Not a known model: gpt-9-imaginary/u)).toBeVisible();
        await expect(canvas.getByRole("textbox", { name: "Allowed model ids, one per line" })).toHaveAccessibleDescription(
            expect.stringContaining("Not a known model: gpt-9-imaginary"),
        );
        await expect(canvas.queryByText(/No chat model would be usable/u)).toBeNull();

        await userEvent.click(await pressable(canvas, "Save policy"));

        const dialog = await screen.findByRole("alertdialog");

        await animationsEnded(dialog);
        await expect(within(dialog).getByText(/Not a known model: gpt-9-imaginary/u)).toBeVisible();
    },
};

const unreadable = organizationPolicyFixtures({ canEdit: true, revision: 4, unreadable: true });

/** The stored policy no longer parses: the owner is told, starts a new one, and saves it over the revision that is there. */
export const UnreadableStoredPolicy: Story = {
    parameters: { msw: { handlers: handlersFor(unreadable.fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await expect(await canvas.findByText("The stored policy cannot be read", {}, WAIT)).toBeVisible();
        await expect(canvas.getByText(/Set the policy below and save to replace it/u)).toBeVisible();

        await userEvent.click(await canvas.findByRole("combobox", { name: "Tool permission cap" }));
        await userEvent.click(await screen.findByRole("option", { name: "Ask: a person approves each tool call" }));
        await userEvent.click(await pressable(canvas, "Save policy"));

        // Replacing what cannot be read is always asked, and a policy that sets something does not claim "no limits".
        const dialog = await screen.findByRole("alertdialog");

        await animationsEnded(dialog);
        await expect(within(dialog).getByText(/This replaces the whole stored policy/u)).toBeVisible();
        await expect(within(dialog).queryByText(/sets no limits/u)).toBeNull();
        await userEvent.click(within(dialog).getByRole("button", { name: "Save anyway" }));

        await savedToastShown();
        await waitFor(() => expect(canvas.queryByText("The stored policy cannot be read")).toBeNull(), WAIT);
    },
};

const unreadableOpen = organizationPolicyFixtures({ canEdit: true, revision: 4, unreadable: true });

/** One click on Save with nothing set would remove every limit: the dialog says what is replaced and that members will have none. */
export const ReplacingAnUnreadablePolicyWithNoLimits: Story = {
    parameters: { msw: { handlers: handlersFor(unreadableOpen.fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await userEvent.click(await pressable(canvas, "Save policy"));

        const dialog = await screen.findByRole("alertdialog");

        await animationsEnded(dialog);
        await expect(within(dialog).getByText(/This replaces the whole stored policy/u)).toBeVisible();
        await expect(within(dialog).getByText(/members will have no limits/u)).toBeVisible();

        // Cancelling saves nothing: a save would have replaced the policy, and the alert would be gone.
        await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        await exitAnimationEnded(dialog);
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull(), WAIT);
        await expect(canvas.getByText("The stored policy cannot be read")).toBeVisible();
    },
};

/** A member can only be told: there is nothing to edit, and runs are restricted until an owner replaces it. */
export const UnreadableStoredPolicyForAMember: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ canEdit: false, revision: 4, unreadable: true }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await expect(await canvas.findByText(/until an organization owner replaces it/u, {}, WAIT)).toBeVisible();
        await expect(canvas.queryByRole("button", { name: "Save policy" })).toBeNull();
        await expect(canvas.queryByRole("switch")).toBeNull();
    },
};

/** The session's active organization was switched in another tab: a message, not a skeleton that never ends. */
export const OrganizationSwitchedElsewhere: Story = {
    parameters: { msw: { handlers: handlersFor(organizationPolicyFixtures({ answersForAnother: true, canEdit: true, policy: POLICY }).fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await expect(await canvas.findByText(/was changed in another tab/u, {}, WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Check again" })).toBeVisible();
        await expect(canvasElement.querySelector("[aria-busy=true]")).toBeNull();
    },
};

const owned = organizationPolicyFixtures({ canEdit: true, policy: POLICY });

/** A saved change: the toast, and the form is clean again against the new revision. */
export const SavesAChange: Story = {
    parameters: { msw: { handlers: handlersFor(owned.fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);
        const cap = await canvas.findByRole("combobox", { name: "Tool permission cap" }, WAIT);

        await userEvent.click(cap);
        await userEvent.click(await screen.findByRole("option", { name: "Off: no tool calls" }));
        await userEvent.click(await pressable(canvas, "Save policy"));

        await savedToastShown();
        await waitFor(() => expect(canvas.getByRole("button", { name: "Save policy" })).toBeDisabled(), WAIT);
    },
};

const telemetry = organizationPolicyFixtures({ canEdit: true, policy: POLICY });

/** The telemetry switch is part of the policy: it is saved with it and stays on. */
export const TurnsTelemetryOff: Story = {
    parameters: { msw: { handlers: handlersFor(telemetry.fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);
        const name = { name: "Turn telemetry off for members" };

        await userEvent.click(await canvas.findByRole("switch", name, WAIT));
        await userEvent.click(await pressable(canvas, "Save policy"));
        await screen.findByText("Organization policy saved", {}, WAIT);

        await waitFor(() => expect(canvas.getByRole("button", { name: "Save policy" })).toBeDisabled(), WAIT);
        await expect(canvas.getByRole("switch", name)).toBeChecked();
    },
};

const openDocument = async (canvas: ReturnType<typeof within>) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Edit as JSON" }, WAIT));

    const dialog = await screen.findByRole("dialog");

    // It is in the page a frame before its fade starts, when there is no animation to wait for yet.
    await waitFor(() => expect(dialog).toBeVisible(), WAIT);
    await animationsEnded(dialog);

    return within(dialog);
};

const documented = organizationPolicyFixtures({ canEdit: true, policy: POLICY });

/** A document fills the form and is saved from there; one the server would refuse cannot be used. */
export const EditsAsJson: Story = {
    parameters: { msw: { handlers: handlersFor(documented.fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);
        const dialog = await openDocument(canvas);
        const text = dialog.getByRole("textbox", { name: "Policy document" });

        await expect(JSON.parse((text as HTMLTextAreaElement).value)).toEqual(POLICY);

        await userEvent.clear(text);
        await userEvent.paste('{"schemaVersion":1,"permissionCap":"never"}');
        await expect(await dialog.findByText(/permissionCap must be one of/u)).toBeVisible();
        await expect(dialog.getByRole("button", { name: "Use this document" })).toBeDisabled();

        // A setting that was removed is named, not dropped without a word.
        await userEvent.clear(text);
        await userEvent.paste('{"schemaVersion":1,"settings":{"dailyBriefEnabled":{"locked":true,"value":false}}}');
        await expect(await dialog.findByText(/left out of the policy: dailyBriefEnabled/u)).toBeVisible();

        await userEvent.clear(text);
        await userEvent.paste('{"schemaVersion":1,"permissionCap":"off","telemetry":"off"}');
        await userEvent.click(dialog.getByRole("button", { name: "Use this document" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), WAIT);

        // The whole policy was replaced in the form, and nothing is saved yet.
        await expect(canvas.getByRole("combobox", { name: "Tool permission cap" })).toHaveTextContent("Off: no tool calls");
        await expect(canvas.getByRole("switch", { name: "Allowed models" })).not.toBeChecked();
        await expect(canvas.getByText("You have unsaved changes.")).toBeVisible();

        await userEvent.click(await pressable(canvas, "Save policy"));
        await screen.findByText("Organization policy saved", {}, WAIT);
    },
};

const editedElsewhere = organizationPolicyFixtures({ canEdit: true, policy: POLICY });

/** Another owner saves while the document is open: what is typed stays, and the form says the policy changed. */
export const KeepsAnOpenDocument: Story = {
    parameters: { msw: { handlers: handlersFor(editedElsewhere.fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);
        const dialog = await openDocument(canvas);
        const text = dialog.getByRole("textbox", { name: "Policy document" });

        await userEvent.clear(text);
        await userEvent.paste('{"schemaVersion":1,"permissionCap":"off"}');
        editedElsewhere.writeElsewhere({ ...POLICY, permissionCap: "auto" });
        // The page reads the policy again when it gets the focus back.
        globalThis.dispatchEvent(new Event("visibilitychange"));
        await lunoraAnswered(api.auth.organization_policy.getOrganizationPolicy);

        await userEvent.click(dialog.getByRole("button", { name: "Use this document" }));

        await expect(await canvas.findByText("The policy changed since you opened it", {}, WAIT)).toBeVisible();
        await expect(canvas.getByRole("combobox", { name: "Tool permission cap" })).toHaveTextContent("Off: no tool calls");
    },
};

const fromFile = organizationPolicyFixtures({ canEdit: true });

/** A file from disk, checked before it can be used. */
export const LoadsAPolicyFile: Story = {
    parameters: { msw: { handlers: handlersFor(fromFile.fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);
        const dialog = await openDocument(canvas);

        await userEvent.upload(
            dialog.getByLabelText("Load from a file"),
            new File(['{"schemaVersion":1,"maxThreadMode":"supervised"}'], "policy.json", { type: "application/json" }),
        );
        await waitFor(() => expect(dialog.getByRole("textbox", { name: "Policy document" })).toHaveValue('{"schemaVersion":1,"maxThreadMode":"supervised"}'));
        await userEvent.click(dialog.getByRole("button", { name: "Use this document" }));

        await expect(await canvas.findByRole("combobox", { name: "Chat mode ceiling" })).toHaveTextContent("Supervised");
    },
};

/** Opens the policy, edits the cap and lets `elsewhere` change the stored policy before the save, which is then refused. */
const refusedSave = async (canvasElement: HTMLElement, elsewhere: () => void) => {
    const canvas = await loaded(canvasElement);
    const cap = await canvas.findByRole("combobox", { name: "Tool permission cap" }, WAIT);

    await userEvent.click(cap);
    await userEvent.click(await screen.findByRole("option", { name: "Off: no tool calls" }));

    elsewhere();

    await userEvent.click(await pressable(canvas, "Save policy"));

    await expect(await canvas.findByText("The policy changed since you opened it")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Load the current policy" })).toBeVisible();
    // The person's edit is still there, as the text says.
    await expect(canvas.getByRole("combobox", { name: "Tool permission cap" })).toHaveTextContent("Off: no tool calls");

    return canvas;
};

const conflicting = organizationPolicyFixtures({ canEdit: true, policy: POLICY });

/** Another owner saved first: the save is refused, nothing is overwritten, and the edits stay with an offer to load the current policy. */
export const SaveConflicts: Story = {
    parameters: { msw: { handlers: handlersFor(conflicting.fixtures) } },
    play: async ({ canvasElement }) => {
        await refusedSave(canvasElement, () => {
            conflicting.writeElsewhere({ ...POLICY, permissionCap: "auto" });
        });
    },
};

const reloading = organizationPolicyFixtures({ canEdit: true, policy: POLICY });

/** Loading the current policy replaces the edits with what the other owner saved, and the banner goes. */
export const LoadsTheCurrentPolicy: Story = {
    parameters: { msw: { handlers: handlersFor(reloading.fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await refusedSave(canvasElement, () => {
            reloading.writeElsewhere({ ...POLICY, permissionCap: "auto" });
        });

        await userEvent.click(canvas.getByRole("button", { name: "Load the current policy" }));
        await waitFor(
            () => expect(canvas.getByRole("combobox", { name: "Tool permission cap" })).toHaveTextContent("Auto: tools may run without asking"),
            WAIT,
        );
        await expect(canvas.queryByText("The policy changed since you opened it")).toBeNull();
    },
};

const failing = organizationPolicyFixtures({ canEdit: true, policy: POLICY });

/** The current policy cannot be read: the reload is reported as failed and nothing the person typed is replaced. */
export const FailedReloadKeepsTheEdits: Story = {
    parameters: { msw: { handlers: handlersFor(failing.fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await refusedSave(canvasElement, () => {
            failing.writeElsewhere({ ...POLICY, permissionCap: "auto" });
            failing.failReads();
        });

        await userEvent.click(canvas.getByRole("button", { name: "Load the current policy" }));
        await expect(await canvas.findByText(/could not be loaded\. Your edits are still here/u, {}, WAIT)).toBeVisible();
        await expect(canvas.getByText("The policy changed since you opened it")).toBeVisible();
        await expect(canvas.getByRole("combobox", { name: "Tool permission cap" })).toHaveTextContent("Off: no tool calls");
    },
};

const slowSave = organizationPolicyFixtures({ canEdit: true, policy: POLICY, saveDelayMs: 1500 });

/** While a save is on its way nothing can be edited: an edit made then would be dropped when the answer installs what was saved. */
export const FormIsLockedWhileSaving: Story = {
    parameters: { msw: { handlers: handlersFor(slowSave.fixtures) } },
    play: async ({ canvasElement }) => {
        const canvas = await loaded(canvasElement);

        await userEvent.click(await canvas.findByRole("combobox", { name: "Tool permission cap" }, WAIT));
        await userEvent.click(await screen.findByRole("option", { name: "Off: no tool calls" }));
        await userEvent.click(await pressable(canvas, "Save policy"));

        await waitFor(() => expect(canvas.getByRole("combobox", { name: "Tool permission cap" })).toBeDisabled());
        await expect(canvas.getByRole("switch", { name: "Allowed models" })).toHaveAttribute("aria-disabled", "true");
        await expect(canvas.getByRole("textbox", { name: "Allowed model ids, one per line" })).toHaveAttribute("readonly");

        await savedToastShown();
        await waitFor(() => expect(canvas.getByRole("combobox", { name: "Tool permission cap" })).toBeEnabled(), WAIT);
    },
};

const removed = organizationPolicyFixtures({ canEdit: true, policy: POLICY, revision: 3 });

/** The policy was removed meanwhile, so the stored revision is LOWER than the one this page built on: that is a change too. */
export const SaveConflictsWhenThePolicyWasRemoved: Story = {
    parameters: { msw: { handlers: handlersFor(removed.fixtures) } },
    play: async ({ canvasElement }) => {
        await refusedSave(canvasElement, () => {
            removed.setElsewhere(null, 0);
        });
    },
};
