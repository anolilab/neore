import { useColorScheme } from "react-native";

const LIGHT = { added: "#dcfce7", border: "#dcdcd9", edge: "#767676", error: "#b00020", muted: "#5c5d61", quiet: "#ebebe7", removed: "#fee2e2", surface: "#ffffff", text: "#0e0f11" };
const DARK = { added: "#12351f", border: "#3a3c41", edge: "#8a8c91", error: "#ff8a80", muted: "#a6a8ad", quiet: "#2a2c31", removed: "#451a1d", surface: "#1a1c20", text: "#f4f4f2" };

export const useChangesColors = (): typeof LIGHT => {
    const isDark = useColorScheme() === "dark";

    return isDark ? DARK : LIGHT;
};
