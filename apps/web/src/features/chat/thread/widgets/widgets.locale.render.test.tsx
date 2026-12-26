import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import CryptoWidget from "./crypto-widget";
import { FindPlaceWidget, NearbyPlacesWidget } from "./places-widget";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children?: unknown }) => children,
        useLingui: () => {
            return { i18n: { locale: "de" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

describe("widgets that write decimals", () => {
    it("shows the change of a coin with the reader's decimal comma", () => {
        render(
            <CryptoWidget
                output={{
                    data: { id: "btc", marketData: { priceChangePercentage24h: -1.5, priceChangePercentage7d: 2.25 }, name: "Bitcoin", symbol: "btc" },
                    success: true,
                }}
            />,
        );

        // The badge in the header and the chip of the same period.
        expect(screen.getAllByText("1,50%")).toHaveLength(2);
        expect(screen.getByText("2,25%")).toBeTruthy();
    });

    it("shows a place's rating and distance with the reader's decimal comma, and its coordinates with a point", () => {
        render(
            <>
                <FindPlaceWidget
                    output={{ results: [{ coordinates: { lat: 52.52, lng: 13.405 }, formattedAddress: "Berlin", placeId: "a", types: [] }], success: true }}
                />
                <NearbyPlacesWidget
                    output={{
                        places: [{ address: "Street 1", coordinates: { lat: 1, lng: 2 }, distance: 1.25, name: "Cafe", placeId: "b", rating: 4.5, types: [] }],
                        success: true,
                    }}
                />
            </>,
        );

        expect(screen.getByText("52.5200, 13.4050")).toBeTruthy();
        expect(screen.getByText("4,5")).toBeTruthy();
        expect(screen.getByText("1,3km")).toBeTruthy();
    });
});
