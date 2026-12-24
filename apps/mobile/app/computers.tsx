import { useAuth } from "@/auth/auth-state";
import { ComputersScreen } from "@/computers/computers-screen";

/** Keyed by the signed-in account, so one account's computers never stay in screen state for the next. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function ComputersRoute() {
    const { user } = useAuth();

    return <ComputersScreen key={user?.id ?? "none"} />;
}
