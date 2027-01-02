import { createFileRoute } from "@tanstack/react-router";

import ContractEndPage from "@/features/billing/contract-end/contract-end-page";
import { lazyHead } from "@/lib/lazy-head";

const WithdrawRoute = () => <ContractEndPage purpose="withdraw" />;

export const Route = createFileRoute("/(public)/widerrufen")({
    component: WithdrawRoute,
    ...lazyHead("/widerrufen"),
});
