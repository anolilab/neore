import { expect, test } from "@playwright/test";

import { dismissOverlays, isInviteOnly } from "./chat-helpers";
import { AUTH_PATHS, PROTECTED_PATHS, PUBLIC_PATHS } from "./fixtures";

const SIGN_IN_URL_RE = /\/auth\/sign-in/;
const ADMIN_URL_RE = /\/admin$/;

test.describe("Auth route navigation", () => {
    // The sign-in panel is centred, and the cookie banner and the dev-only devtools card can sit over its links.
    test.beforeEach(async ({ page }) => {
        await dismissOverlays(page);
    });

    // Registration is invite-only in this suite: sign-up is offered only on an invitation link (`?invite=`),
    // which the links between the two pages carry along. The token is checked only when the form is submitted.
    test("moves between sign-in and sign-up in both directions on an invitation link", async ({ page }) => {
        await page.goto(`${AUTH_PATHS.signIn}?invite=e2e-navigation`);

        await page.getByRole("link", { exact: true, name: "Sign up" }).click();
        await expect(page.getByRole("heading", { name: "Create account" })).toBeVisible();

        await page.getByRole("link", { exact: true, name: "Sign in" }).click();
        await expect(page.getByRole("heading", { exact: true, name: "Sign in" })).toBeVisible();
    });

    test("reaches forgot-password from sign-in", async ({ page }) => {
        await page.goto(AUTH_PATHS.signIn);

        await page.getByRole("link", { name: "Forgot password?" }).click();

        await expect(page.getByText("Enter your email to reset your password")).toBeVisible();
    });

    test("serves each auth page on direct navigation", async ({ page }) => {
        await page.goto(AUTH_PATHS.signUp);
        // Without an invitation, under invite-only the sign-up page says how to get in instead of offering a form.
        await expect(page.getByText((await isInviteOnly()) ? "Sign-up needs an invitation" : "Create account")).toBeVisible();

        await page.goto(AUTH_PATHS.forgotPassword);
        await expect(page.getByText("Enter your email to reset your password")).toBeVisible();

        await page.goto(AUTH_PATHS.signIn);
        await expect(page.getByRole("heading", { exact: true, name: "Sign in" })).toBeVisible();
    });
});

test.describe("Protected routes while signed out", () => {
    /**
     * The load-bearing half of routing. A gate that silently stops firing hands
     * anonymous callers a dashboard, and nothing else in the suite would notice.
     */
    test("sends /dashboard to sign-in", async ({ page }) => {
        await page.goto(PROTECTED_PATHS.dashboard);

        await expect(page).toHaveURL(new RegExp(String.raw`${AUTH_PATHS.signIn}(\?.*)?$`));
    });

    // An old settings URL is redirected to the chat with the settings modal open, but only after the session check.
    test("sends an old settings page URL to sign-in instead of opening the settings modal", async ({ page }) => {
        await page.goto(PROTECTED_PATHS.settings);

        await expect(page).toHaveURL(SIGN_IN_URL_RE);
        await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0);
    });

    test("does not leak the admin area", async ({ page }) => {
        await page.goto("/admin");

        await expect(page).not.toHaveURL(ADMIN_URL_RE);
    });
});

test.describe("Unknown routes", () => {
    test("does not 500 on a route that does not exist", async ({ page }) => {
        const response = await page.goto("/this-route-does-not-exist");

        // 404 or a redirect are both fine; a 5xx is a server bug.
        expect(response?.status()).toBeLessThan(500);
    });
});

test.describe("Public navigation", () => {
    test("keeps the navbar links working on the models page", async ({ page }) => {
        await page.goto(PUBLIC_PATHS.models);

        await expect(page.getByRole("navigation").first()).toBeVisible();
        await expect(page.getByRole("heading", { level: 1, name: "Every model" })).toBeVisible();
    });
});
