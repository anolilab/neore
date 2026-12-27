import type { SavedHostSteer } from "@neore/backend/acp/host-steers";
import { splitAtSteers } from "@neore/backend/acp/host-steers";
import { Text, View } from "react-native";

import { COLORS } from "@/lib/colors";

import { hostRunText } from "./text";

/**
 * A coding agent's reply text, cut where the person added words to its turn, with a divider holding their words at each place: the person's words are plain text, set
 * apart from the agent's own, never read as Markdown (the phone draws no Markdown here). The same pieces the web draws (`splitAtSteers`).
 */
export const HostSteeredText = ({ steers, text }: { steers: ReadonlyArray<SavedHostSteer>; text: string }) => {
    const words = hostRunText();

    return (
        <>
            {splitAtSteers(text, steers).map((piece, index) => {
                if (piece.kind === "text") {
                    return (
                        <Text key={`text-${String(index)}`} selectable>
                            {piece.text}
                        </Text>
                    );
                }

                return (
                    <View
                        accessibilityLabel={`${words.youAdded}: ${piece.words}`}
                        accessible
                        key={`steer-${String(index)}`}
                        style={{ borderColor: COLORS.edge, borderStartWidth: 2, gap: 2, marginVertical: 8, paddingStart: 8 }}
                    >
                        <Text style={{ color: COLORS.quiet, fontSize: 12, fontWeight: "600" }}>{words.youAdded}</Text>
                        <Text selectable>{piece.words}</Text>
                    </View>
                );
            })}
        </>
    );
};
