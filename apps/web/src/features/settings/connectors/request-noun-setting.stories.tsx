import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers } from "@/storybook/lunora";

import RequestNounSetting from "./request-noun-setting";

/** The word for a change on a Git host, beside the Git servers in Settings: each host's own, or the person's for all of them. */
const meta = {
    component: RequestNounSetting,
    decorators: [
        (Story) => (
            <div className="max-w-xl p-6">
                <Story />
            </div>
        ),
    ],
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures()) } } },
    title: "Settings/Request noun",
} satisfies Meta<typeof RequestNounSetting>;

export default meta;

type Story = StoryObj<typeof meta>;

export const HostsOwnWord: Story = {
    play: async ({ canvas }) => {
        await waitFor(async () => await expect(canvas.getByRole("combobox")).toBeEnabled());
    },
};

export const Chosen: Story = {
    play: async ({ canvas }) => {
        const select = canvas.getByRole("combobox");

        await waitFor(async () => await expect(select).toBeEnabled());
        await userEvent.click(select);

        const options = await screen.findAllByRole("option");

        await expect(options).toHaveLength(3);

        // By place, not by text: the words follow the locale toolbar.
        const word = options[2]?.textContent ?? "";

        await userEvent.click(options[2] as HTMLElement);
        await waitFor(async () => await expect(select).toHaveTextContent(word));
    },
};
