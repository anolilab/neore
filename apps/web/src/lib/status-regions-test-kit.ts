import { screen } from "@testing-library/react";

/**
 * The status regions that have something to say. A `StatusMessage` is on the page while it is empty, so `getByRole("status")` finds
 * every one of them, with or without words; this leaves out the empty ones.
 */
export const spokenRegions = (): HTMLElement[] => screen.queryAllByRole("status").filter((region) => region.textContent !== "");

/** What the status regions say now, one string each. */
export const said = (): string[] => spokenRegions().map((region) => region.textContent ?? "");
