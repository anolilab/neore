import type { Meta, StoryObj } from "@storybook/react-vite";
import type { RouteComponent } from "@tanstack/react-router";
import { expect, userEvent, within } from "storybook/test";

import DownloadPage from "@/features/download/components/download-page";
import CodingAgentsPage from "@/features/marketing/coding-agents/coding-agents-page";
import GatewayLandingPage from "@/features/marketing/components/gateway-landing-page";
import ModelDetailPage from "@/features/marketing/components/model-detail-page";
import ModelsPage from "@/features/marketing/components/models-page";
import TutorialsPage from "@/features/marketing/components/tutorials-page";
import { TEXT_MODELS } from "@/features/marketing/data/models-data";
import DatenschutzPage from "@/features/marketing/pages/datenschutz-page";
import ImpressumPage from "@/features/marketing/pages/impressum-page";
import ComparePage from "@/features/marketing/search-pages/compare-page";
import PricingPage from "@/features/marketing/search-pages/pricing-page";
import SwitchPage from "@/features/marketing/search-pages/switch-page";
import { USE_CASES } from "@/features/marketing/use-cases/use-case-data";
import { UseCasePage } from "@/features/marketing/use-cases/use-case-page";
import { UseCasesIndexPage } from "@/features/marketing/use-cases/use-cases-index-page";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";

const PAGE_WAIT = { timeout: 15_000 } as const;

const at = (component: RouteComponent, path: string) => {
    return { levels: [{ component, path }], url: path };
};

const [firstModel] = TEXT_MODELS;
const [firstUseCase] = USE_CASES;

/** The public pages beside the main one: each kind has one colour of the spectrum behind its title. */
const meta = {
    args: at(ModelsPage, "/models"),
    component: StoryPage,
    parameters: { layout: "fullscreen", persona: "signed-out" },
    title: "Pages/Public",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A maker with many models shows its newest five, and the others on request. */
export const Models: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: "Every model" }, PAGE_WAIT)).toBeVisible();

        const text = within(canvas.getByRole("region", { name: "Text" }));
        const [olderModel] = text.getAllByRole("link", { name: "GPT-5 Nano" });

        await expect(olderModel).not.toBeVisible();

        const [more] = text.getAllByText(/^\d+ more$/u);

        if (!more) {
            throw new Error("No maker has more models than are shown.");
        }

        await userEvent.click(more);
        await expect(olderModel).toBeVisible();
    },
};

export const Model: Story = {
    args: at(() => (firstModel ? <ModelDetailPage model={firstModel} /> : null), "/models/one"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: firstModel?.name }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("link", { name: "All models" })).toHaveAttribute("href", "/models");
    },
};

export const UseCases: Story = {
    args: at(UseCasesIndexPage, "/use-cases"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: "Hand it over" }, PAGE_WAIT)).toBeVisible();
    },
};

export const UseCase: Story = {
    args: at(() => (firstUseCase ? <UseCasePage useCase={firstUseCase} /> : null), "/use-cases/one"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 2, name: "How it works" }, PAGE_WAIT)).toBeVisible();
    },
};

export const Compare: Story = {
    args: at(ComparePage, "/compare"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: /who disagrees/u }, PAGE_WAIT)).toBeVisible();
        // Comparing needs an account, and the visitor comes back to a chat.
        await expect(canvas.getByRole("link", { name: "Compare them" })).toHaveAttribute(
            "href",
            expect.stringMatching(/^\/auth\/sign-(?:in|up)\?redirectTo=%2Fchat$/u),
        );
    },
};

export const SwitchFromChatGpt: Story = {
    args: at(SwitchPage, "/chatgpt-alternative"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("link", { name: "Bring my chats" }, PAGE_WAIT)).toHaveAttribute(
            "href",
            expect.stringMatching(/redirectTo=%2Fdashboard%2Fsettings%2Fprivacy$/u),
        );
    },
};

export const Pricing: Story = {
    args: at(PricingPage, "/pricing"),
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures()) } } },
    play: async ({ canvas }) => {
        const row = await canvas.findByRole("row", { name: /^Messages/u }, PAGE_WAIT);

        await expect(
            within(row)
                .getAllByRole("cell")
                .map((cell) => cell.textContent),
        ).toEqual(["20", "1,000", "1,000 each"]);
    },
};

export const Tutorials: Story = {
    args: at(TutorialsPage, "/tutorials"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("link", { name: "Deep Work mode" }, PAGE_WAIT)).toHaveAttribute("href", "/docs/chat#deep-work-mode-auto-continue");
    },
};

export const Download: Story = {
    args: at(DownloadPage, "/download"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("link", { name: "Download macOS Apple Silicon (.dmg)" }, PAGE_WAIT)).toBeVisible();
    },
};

export const Gateway: Story = {
    args: at(GatewayLandingPage, "/gateway"),
    play: async ({ canvas }) => {
        const pricing = within(await canvas.findByRole("region", { name: "Pay for what you use" }, PAGE_WAIT));

        await expect(pricing.getByText(/\$29/u)).toBeVisible();
        await userEvent.click(pricing.getByRole("button", { name: "Monthly" }));
        await expect(pricing.getByText(/\$39/u)).toBeVisible();
    },
};

/** Signed out, a cloud run starts at sign-in or sign-up, and keeps the request for afterwards. */
export const CodingAgents: Story = {
    args: at(CodingAgentsPage, "/coding-agents"),
    play: async ({ canvas }) => {
        const start = await canvas.findByRole("link", { name: "Run one in the cloud" }, PAGE_WAIT);

        await expect(start.getAttribute("href")).toMatch(/^\/auth\/sign-(?:in|up)\?.*redirectTo=/u);
        await expect(canvas.getByRole("img", { name: /^The app with a list of chats/u })).toBeVisible();
    },
};

/** The legal pages stand on plain ground, in German whatever language the app is in. */
export const Privacy: Story = {
    args: at(DatenschutzPage, "/datenschutz"),
    play: async ({ canvas, canvasElement }) => {
        const contents = within(await canvas.findByRole("navigation", { name: "Inhaltsübersicht" }, PAGE_WAIT));
        const links = contents.getAllByRole("link");

        await expect(links).toHaveLength(16);

        // The list is written apart from the text: every entry has to lead to a section, and every section has to have one.
        const sections = [...canvasElement.querySelectorAll(":scope main section")].map(({ id }) => `#${id}`);

        await expect(links.map((link) => link.getAttribute("href"))).toEqual(sections);
        await expect(canvas.getByRole("main")).toHaveAttribute("lang", "de");
    },
};

export const Imprint: Story = {
    args: at(ImpressumPage, "/impressum"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: "Impressum" }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("link", { name: "Datenschutzerklärung ansehen" })).toHaveAttribute("href", "/datenschutz");
    },
};
