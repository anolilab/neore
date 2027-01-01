import { useAuth } from "@/auth/auth-state";
import { DiagnosticsScreen } from "@/computers/diagnostics/diagnostics-screen";

/** Keyed by the signed-in account, so what one account's computers use never stays in screen state for the next. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function ComputerDiagnosticsRoute() {
    const { user } = useAuth();

    return <DiagnosticsScreen key={user?.id ?? "none"} />;
}
