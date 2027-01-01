/** Places the leak test (`storybook/hiding-leaks/`) does not reach, because their value comes with a press or goes under a harmless name. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import UserView from "@/features/auth/components/user-view";
import ChipsCombobox from "@/features/develop/components/chips-combobox";
import FilterCombobox from "@/features/develop/components/filter-combobox";
import MessengerPlatformCard from "@/features/settings/connectors/messenger/messenger-platform-card";

import { setHiding } from "./lib/hiding";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { _: String, locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/lib/env", () => {
    return { default: { VITE_LUNORA_URL: "https://backend.example.test" } };
});
vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: vi.fn() } };
});
vi.mock("@/features/layout/hooks/use-ui-state", () => {
    return {
        useUserPreferences: () => {
            return { hidePersonalInfo: false };
        },
    };
});
vi.mock("@/features/auth/components/anonymous/anonymous-user-indicator", () => {
    return { default: () => null };
});
vi.mock("@/features/settings/connectors/messenger/messenger-setup-dialog", () => {
    return { default: () => null, webhookHint: () => "" };
});
vi.mock("@/features/settings/connectors/messenger/hooks/use-messenger-connections", () => {
    const idle = () => {
        return { isPending: false, mutateAsync: vi.fn() };
    };

    return {
        useCreateMessengerConnection: idle,
        useDeleteMessengerConnection: idle,
        useRegeneratePairingCode: () => {
            return {
                isPending: false,
                mutateAsync: async () => {
                    return { pairingCode: "K7Q2M9", pairingCodeExpiresAt: 1 };
                },
            };
        },
        useUpdateMessengerConnectionStatus: idle,
    };
});

const DETAILS = /Details/u;
const OWN_NAME = /ada/iu;

const page = (): string => document.documentElement.outerHTML;
const PERSON = { email: "ada@example.test", image: "https://example.test/ada.png", name: "Ada Lovelace" } as never;

beforeEach(() => {
    setHiding(true);
});

afterEach(() => {
    setHiding(false);
});

describe("private details in places of their own", () => {
    it("covers a messenger's pairing code, and shows it on a press", async () => {
        const user = userEvent.setup();

        render(
            <MessengerPlatformCard
                connection={{ _id: "c1", connectedAt: 1, status: "active" }}
                description="Chat there"
                icon={() => null}
                iconColor=""
                name="Telegram"
                platform="telegram"
            />,
        );
        await user.click(screen.getByRole("button", { name: DETAILS }));
        await user.click(screen.getByRole("button", { name: "New pairing code" }));

        const cover = await screen.findByRole("button", { name: "Code, hidden. Show it for a moment" });

        expect(page()).not.toContain("K7Q2M9");
        await user.click(cover);
        expect(page()).toContain("K7Q2M9");
    });

    it("keeps the person's own name, address and picture out of the page", () => {
        render(<UserView user={PERSON} />);

        expect(page()).not.toMatch(OWN_NAME);
    });

    it("says whom a row of somebody else is about, with their address covered", async () => {
        render(<UserView isOther user={PERSON} />);

        expect(screen.getByText("Ada Lovelace")).toBeDefined();
        expect(await screen.findByRole("button", { name: "Email address, hidden. Show it for a moment" })).toBeDefined();
        expect(page()).not.toContain("ada@example.test");
    });

    it("gives a picker of people the words for each one, and keeps the real value for the save", async () => {
        const user = userEvent.setup();
        const onChange = vi.fn();

        render(
            <ChipsCombobox
                accepts={() => true}
                describe={(login) => (login.includes("@") ? "Hidden email address" : login)}
                emptyText=""
                label="Reviewers"
                onChange={onChange}
                onOpen={vi.fn()}
                options={["grace", "linus@example.test"]}
                value={["ada@example.test"]}
            />,
        );
        await user.click(screen.getByRole("combobox", { name: "Reviewers" }));
        await screen.findByRole("option", { name: "grace" });

        expect(page()).not.toContain("@example.test");
        await user.click(screen.getAllByRole("option", { name: "Hidden email address" }).at(-1) as HTMLElement);
        expect(onChange).toHaveBeenLastCalledWith(["ada@example.test", "linus@example.test"]);
    });

    it.each(["linus@example.test", "new@example.test"])("still takes a person by their typed address in a picker: %s", async (address) => {
        const user = userEvent.setup();
        const onChange = vi.fn();

        render(
            <ChipsCombobox
                accepts={() => true}
                describe={(login) => (login.includes("@") ? "Hidden email address" : login)}
                emptyText=""
                label="Reviewers"
                onChange={onChange}
                onOpen={vi.fn()}
                options={["grace", "linus@example.test"]}
                value={[]}
            />,
        );
        await user.type(screen.getByRole("combobox", { name: "Reviewers" }), address);
        await user.click(await screen.findByRole("option", { name: "Hidden email address" }));

        expect(onChange).toHaveBeenLastCalledWith([address]);
    });

    it("keeps the chosen person's address out of a filter, its own hidden field included", () => {
        render(
            <FilterCombobox
                accepts={() => true}
                describe={(login) => (login.includes("@") ? "Hidden email address" : login)}
                emptyText=""
                label="Author"
                onChange={vi.fn()}
                options={["grace"]}
                value="ada@example.test"
            />,
        );

        expect(screen.getByRole<HTMLInputElement>("combobox", { name: "Author" }).value).toBe("Hidden email address");
        expect(page()).not.toContain("ada@example.test");
    });

    it("finds a word of the app's own in a filter by what it reads, not by what it is stored as", async () => {
        const user = userEvent.setup();

        render(
            <FilterCombobox
                accepts={() => false}
                describe={(value) => (value === "@me" ? "Ich" : value)}
                emptyText=""
                label="Author"
                onChange={vi.fn()}
                options={["@me", "mehmet"]}
                value={undefined}
            />,
        );
        await user.type(screen.getByRole("combobox", { name: "Author" }), "me");

        expect(await screen.findByRole("option", { name: "mehmet" })).toBeDefined();
        expect(screen.queryByRole("option", { name: "Ich" })).toBeNull();
    });
});
