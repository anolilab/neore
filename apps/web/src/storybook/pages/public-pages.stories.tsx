import type { Meta, StoryObj } from "@storybook/react-vite";
import type { RouteComponent } from "@tanstack/react-router";
import { expect, userEvent, within } from "storybook/test";

import ContractEndPage from "@/features/billing/contract-end/contract-end-page";
import DownloadPage from "@/features/download/components/download-page";
import CodingAgentsPage from "@/features/marketing/coding-agents/coding-agents-page";
import DevelopersPage from "@/features/marketing/components/developers-page";
import ModelDetailPage from "@/features/marketing/components/model-detail-page";
import ModelsPage from "@/features/marketing/components/models-page";
import TutorialsPage from "@/features/marketing/components/tutorials-page";
import { TEXT_MODELS } from "@/features/marketing/data/models-data";
import AgbDe from "@/features/marketing/legal/texts/agb-de";
import AgbEn from "@/features/marketing/legal/texts/agb-en";
import AuftragsverarbeitungDe from "@/features/marketing/legal/texts/auftragsverarbeitung-de";
import DatenschutzDe from "@/features/marketing/legal/texts/datenschutz-de";
import DatenschutzEn from "@/features/marketing/legal/texts/datenschutz-en";
import ImpressumDe from "@/features/marketing/legal/texts/impressum-de";
import NutzungsrichtlinienDe from "@/features/marketing/legal/texts/nutzungsrichtlinien-de";
import UnterauftragnehmerDe from "@/features/marketing/legal/texts/unterauftragnehmer-de";
import WiderrufDe from "@/features/marketing/legal/texts/widerruf-de";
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
        await expect(await canvas.findByRole("link", { name: "Run until done" }, PAGE_WAIT)).toHaveAttribute("href", "/docs/chat#run-until-done-goals");
    },
};

export const Download: Story = {
    args: at(DownloadPage, "/download"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("link", { name: "Download macOS Apple Silicon (.dmg)" }, PAGE_WAIT)).toBeVisible();
    },
};

export const Developers: Story = {
    args: at(DevelopersPage, "/developers"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: "Neore in your own code" }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("link", { name: "Read the docs" })).toHaveAttribute("href", "/docs/api");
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

/** The list of sections is written apart from the text: every entry has to lead to a section, and every section has to have one. */
const expectContents = async (canvas: ReturnType<typeof within>, canvasElement: HTMLElement, language: "de" | "en") => {
    const name = language === "de" ? "Inhaltsübersicht" : "Contents";
    const contents = within(await canvas.findByRole("navigation", { name }, PAGE_WAIT));
    const links = contents.getAllByRole("link").map((link) => link.getAttribute("href"));
    const sections = [...canvasElement.querySelectorAll(":scope main section")].map(({ id }) => `#${id}`);

    await expect(links.length).toBeGreaterThan(3);
    await expect(links).toEqual(sections);
    await expect(canvas.getByRole("main")).toHaveAttribute("lang", language);
};

/** The legal pages stand on plain ground: the German text, which counts, and its English translation. */
export const Privacy: Story = {
    args: at(DatenschutzDe, "/datenschutz"),
    play: async ({ canvas, canvasElement }) => {
        await expectContents(canvas, canvasElement, "de");
    },
};

export const PrivacyInEnglish: Story = {
    args: at(DatenschutzEn, "/datenschutz"),
    play: async ({ canvas, canvasElement }) => {
        await expectContents(canvas, canvasElement, "en");
        await expect(canvas.getByRole("link", { name: "German version" })).toHaveAttribute("href", "/de/datenschutz");
    },
};

export const Terms: Story = {
    args: at(AgbDe, "/agb"),
    play: async ({ canvas, canvasElement }) => {
        await expectContents(canvas, canvasElement, "de");
    },
};

export const TermsInEnglish: Story = {
    args: at(AgbEn, "/agb"),
    play: async ({ canvas, canvasElement }) => {
        await expectContents(canvas, canvasElement, "en");
    },
};

export const RightOfWithdrawal: Story = {
    args: at(WiderrufDe, "/widerruf"),
    play: async ({ canvas, canvasElement }) => {
        await expectContents(canvas, canvasElement, "de");
    },
};

export const DataProcessing: Story = {
    args: at(AuftragsverarbeitungDe, "/auftragsverarbeitung"),
    play: async ({ canvas, canvasElement }) => {
        await expectContents(canvas, canvasElement, "de");
    },
};

export const AcceptableUse: Story = {
    args: at(NutzungsrichtlinienDe, "/nutzungsrichtlinien"),
    play: async ({ canvas, canvasElement }) => {
        await expectContents(canvas, canvasElement, "de");
    },
};

export const SubProcessors: Story = {
    args: at(UnterauftragnehmerDe, "/unterauftragnehmer"),
    play: async ({ canvas, canvasElement }) => {
        await expectContents(canvas, canvasElement, "de");
    },
};

export const Imprint: Story = {
    args: at(ImpressumDe, "/impressum"),
    play: async ({ canvas, canvasElement }) => {
        await expectContents(canvas, canvasElement, "de");

        const others = within(canvas.getByRole("navigation", { name: "Weitere rechtliche Seiten" }));

        await expect(others.getByRole("link", { name: "Datenschutzerklärung" })).toHaveAttribute("href", "/datenschutz");
    },
};

const CancelPage = () => <ContractEndPage purpose="cancel" />;
const WithdrawPage = () => <ContractEndPage purpose="withdraw" />;

/** Nothing but the fields the law lists, and the button. */
export const CancelContract: Story = {
    args: at(CancelPage, "/kuendigen"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Cancel now" }, PAGE_WAIT)).toBeVisible();
        await userEvent.click(canvas.getByRole("radio", { name: "Cancel for an important reason" }));
        await expect(canvas.getByRole("textbox", { name: "Reason" })).toBeVisible();
    },
};

export const WithdrawFromContract: Story = {
    args: at(WithdrawPage, "/widerrufen"),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Confirm withdrawal" }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.queryByRole("radio")).toBeNull();
    },
};
