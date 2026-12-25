import { forgetAllUnlockProofs, rememberUnlockProof } from "@neore/client-runtime";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import useComparisonParentSubmit from "./use-comparison-parent-submit";

const harness = vi.hoisted(() => {
    return { showError: vi.fn() };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { message: strings.join("") };
        },
        plural: () => "",
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { message?: string }) => descriptor.message, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: undefined };
        },
    };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { modelNicknames: { "model-b": "Bee" } } };
        },
    };
});

vi.mock("@/hooks/use-gateway-models", () => {
    return { useGatewayModels: () => [{ filterCapabilities: ["text"], id: "model-a", name: "Model A" }] };
});

vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [{ filterCapabilities: ["text"], id: "model-a", name: "Model A" }] };
});

vi.mock("@/lib/env", () => {
    return { default: { VITE_LLM_GATEWAY_URL: "https://gateway.test" } };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            const mutationOptions = () => {
                return {};
            };

            return {
                chat: {
                    functions: {
                        createThread: { mutationOptions },
                        createThreadRelationshipPublic: { mutationOptions },
                        softDeleteThread: { mutationOptions },
                    },
                },
            };
        },
        useLunora: () => {
            return { getAuthToken: () => "token" };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { mutateAsync: vi.fn() };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => vi.fn() };
});

vi.mock("@/lib/toast", () => {
    return { showError: harness.showError };
});

const CHILDREN = [
    { model: "model-a", threadId: "child-a" },
    { model: "model-b", threadId: "child-b" },
];

/** Answers each child's request by its thread id; a child with no answer here is accepted. */
const answer = (answers: Record<string, () => Response>) => {
    vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
            const { threadId } = JSON.parse(String(init.body)) as { threadId: string };

            return answers[threadId]?.() ?? Response.json({ streamId: "stream" });
        }),
    );
};

const send = async (children = CHILDREN): Promise<boolean | undefined> => {
    const { result } = renderHook(() => useComparisonParentSubmit("jwt", children));
    let delivered: boolean | undefined;

    await act(async () => {
        delivered = await result.current("compare these", []);
    });

    return delivered;
};

const shownError = (): string => String(harness.showError.mock.calls[0]?.[0]);

describe("useComparisonParentSubmit", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("answers delivered, with no error, when every child accepts", async () => {
        answer({});

        await expect(send()).resolves.toBe(true);
        expect(harness.showError).not.toHaveBeenCalled();
    });

    it("names only the model that refused, in the words a plain send shows, and sends nothing again", async () => {
        answer({ "child-b": () => Response.json({ error: "Upstream service error" }, { status: 502 }) });

        await expect(send()).resolves.toBe(false);
        expect(harness.showError).toHaveBeenCalledOnce();
        expect(shownError()).toBe(
            "Not sent to Bee. Something went wrong on our end. Please try again later. Sending again also repeats the message for the models that already got it.",
        );
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("words banned content as a plain send does", async () => {
        answer({ "child-a": () => Response.json({ bannedWords: ["x"], error: "BANNED_CONTENT", message: "server words" }, { status: 400 }) });

        await expect(send()).resolves.toBe(false);
        expect(shownError()).toContain("Your message contains inappropriate content that cannot be sent.");
        expect(shownError()).not.toContain("server words");
    });

    it("names every model in one error when all refuse, in the words a plain send uses for a known code", async () => {
        const paused = () => Response.json({ error: "PAUSED" }, { status: 409 });

        answer({ "child-a": paused, "child-b": paused });

        await expect(send()).resolves.toBe(false);
        expect(harness.showError).toHaveBeenCalledOnce();
        expect(shownError()).toBe("Not sent to Model A and Bee. This is paused, so nothing new starts. Your message is still in the composer.");
    });

    it("words an open owner request as a plain send does", async () => {
        answer({ "child-a": () => Response.json({ error: "OWNER_REQUEST_OPEN", message: "server words" }, { status: 409 }) });

        await expect(send()).resolves.toBe(false);
        expect(shownError()).toContain("The owner has a request open in this chat that only they can answer.");
        expect(shownError()).not.toContain("server words");
    });

    it("counts a request that throws as refused, and still sends the other children theirs", async () => {
        rememberUnlockProof("child-b", "proof-b", Date.now() + 60_000);
        answer({
            "child-a": () => {
                throw new TypeError("Failed to fetch");
            },
        });

        await expect(send()).resolves.toBe(false);
        expect(shownError()).toContain("Not sent to Model A. Connection error.");
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>)).toContainEqual(
            expect.objectContaining({ threadId: "child-b", unlockProof: "proof-b" }),
        );

        forgetAllUnlockProofs();
    });

    it("keeps the draft and says so while there is no child to send to", async () => {
        answer({});

        await expect(send([])).resolves.toBe(false);
        expect(fetch).not.toHaveBeenCalled();
        expect(shownError()).toBe("The models of this comparison are still loading. Try again in a moment.");
    });
});
