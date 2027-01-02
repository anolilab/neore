import { createFileRoute } from "@tanstack/react-router";

import ContractEndPage from "@/features/billing/contract-end/contract-end-page";
import { lazyHead } from "@/lib/lazy-head";

const CancelRoute = () => <ContractEndPage purpose="cancel" />;

export const Route = createFileRoute("/(public)/kuendigen")({
    component: CancelRoute,
    ...lazyHead("/kuendigen"),
});
