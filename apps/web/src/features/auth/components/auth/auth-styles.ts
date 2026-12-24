import type { AuthFormClassNames } from "./auth-form";

/** The heading of a page outside the app. */
export const AUTH_TITLE = "text-[clamp(2.5rem,8vw,3.25rem)] leading-none font-semibold tracking-[-0.055em] text-balance outline-none";

/** The controls of these pages: 44px high with 16px text, where the app's own are small. */
export const AUTH_FORM: AuthFormClassNames = {
    button: "h-11 gap-2 px-4 text-base [&_svg:not([class*='size-'])]:size-5",
    error: "text-base",
    forgotPasswordLink: "text-base underline underline-offset-4",
    input: "text-base sm:text-base [&_input]:h-10.5 [&_input]:leading-10.5",
    label: "text-base",
    otpInputContainer:
        "[&_[data-slot=input-otp-slot]]:size-11 [&_[data-slot=input-otp-slot]]:bg-background dark:[&_[data-slot=input-otp-slot]]:bg-input/30 [&_[data-slot=input-otp-slot]]:text-lg",
    outlineButton: "border-input dark:border-foreground/45",
};
