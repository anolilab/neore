import { useAuth } from "@/auth/auth-state";
import { SignInScreen } from "@/computers/sign-in/sign-in-screen";
import { useSignInRelay } from "@/computers/sign-in/use-sign-in-relay";

/** Keyed by the signed-in account, so one account's agents, links and words never stay in screen state for the next. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function ComputerSignInRoute() {
    const { user } = useAuth();
    const { isChecking, isOn } = useSignInRelay();

    return <SignInScreen isChecking={isChecking} isEnabled={isOn} key={user?.id ?? "none"} />;
}
