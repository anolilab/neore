import { createFileRoute } from "@tanstack/react-router";

import { legalRoute } from "@/lib/lazy-head";

export const Route = createFileRoute("/(public)/unterauftragnehmer")(legalRoute("/unterauftragnehmer", "Unterauftragnehmer"));
