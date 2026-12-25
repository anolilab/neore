import { useAuth } from "@/auth/auth-state";
import { ChatSearchScreen } from "@/chat/search/chat-search-screen";

/** Keyed by the signed-in account, so one account's query and answers never stay in screen state for the next. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function SearchScreen() {
    const { user } = useAuth();

    return <ChatSearchScreen key={user?.id ?? "none"} />;
}
