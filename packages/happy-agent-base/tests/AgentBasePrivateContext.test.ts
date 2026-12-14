import { createRootContext } from "@steve.kite/stdlib";
import { describe, expect, it } from "vitest";

import {
    AgentBase,
    AgentProviders,
    agentHistoryKV,
    type AgentBaseHooks,
    type AgentModuleAction,
} from "../sources/index.js";
import { providersOf, system, textTurn, user } from "./gym/fixtures.js";
import { InMemoryPersistence } from "./gym/InMemoryPersistence.js";
import { ScriptedProvider } from "./gym/ScriptedProvider.js";

const ctx = createRootContext().named("private-context-test");

describe("private provider contexts", () => {
    it("isolates two speakers on the same model and restores their own sessions and cursors", async () => {
        const provider = new ScriptedProvider(["A1", "B1", "A2", "B2", "A3"].map(textTurn));
        const cursors: unknown[] = [];
        const options = {
            id: "conversation",
            provider: "scripted",
            model: "shared-model",
            providers: providersOf(provider),
            persistence: new InMemoryPersistence(),
            hooks: {
                systemNotificationsTransact: async (hookCtx, boundary) => {
                    if (boundary.type !== "message") return;
                    const history = agentHistoryKV(hookCtx)!;
                    cursors.push([
                        boundary.contextKey,
                        boundary.previousMessageId,
                        await history.read(hookCtx, "last"),
                    ]);
                    await history.write(hookCtx, "last", boundary.accepted.id);
                },
            } satisfies AgentBaseHooks,
        };
        let agent = await AgentBase.create(ctx, options);
        const ask = async (contextKey: string, id: string) => {
            await agent.send(ctx, user(id), { id, metadata: { contextKey } });
            await agent.waitForIdle();
        };
        try {
            await ask("a", "a1");
            await ask("b", "b1");
            await ask("a", "a2");
            const [first, second] = provider.sessions;
            expect(provider.sessions).toHaveLength(2);
            expect(first?.id).not.toBe(second?.id);
            expect(first?.options).toMatchObject({ ownerAgentId: options.id });
            expect(first?.requests).toHaveLength(2);
            expect(second?.requests[0]?.context.messages).toEqual([user("b1")]);

            await agent.close();
            agent = await AgentBase.load(ctx, options);
            await ask("b", "b2");
            await ask("a", "a3");
            expect(provider.sessions.map(({ id }) => id)).toEqual([
                first?.id,
                second?.id,
                second?.id,
                first?.id,
            ]);
            expect(provider.sessions[2]?.requests[0]?.context.messages).toEqual([
                user("b1"),
                { role: "assistant", content: [{ type: "text", text: "B1" }] },
                user("b2"),
            ]);
            expect(provider.sessions[3]?.requests[0]?.context.messages).toEqual([
                user("a1"),
                { role: "assistant", content: [{ type: "text", text: "A1" }] },
                user("a2"),
                { role: "assistant", content: [{ type: "text", text: "A2" }] },
                user("a3"),
            ]);
            expect(cursors).toEqual([
                ["a", undefined, undefined],
                ["b", undefined, undefined],
                ["a", "a1", "a1"],
                ["b", "b1", "b1"],
                ["a", "a2", "a2"],
            ]);
        } finally {
            await agent.close();
        }
        expect(provider.sessions.map((session) => session.destroyCalls)).toEqual([1, 1, 1, 1]);
    });

    it.each(["send", "steer"] as const)(
        "attaches a hidden startup notice to the keyed %s without waking the previous speaker",
        async (delivery) => {
            const previous = new ScriptedProvider([textTurn("First answer")]);
            const next = new ScriptedProvider([textTurn("Next answer")]);
            const providers = new AgentProviders();
            providers.add("first", previous, "claude");
            providers.add("next", next, "codex");
            const notices: AgentModuleAction[] = [];
            const accepted: string[] = [];
            const options = {
                id: "conversation",
                provider: "first",
                model: "first-model",
                providers,
                persistence: new InMemoryPersistence(),
                hooks: {
                    beforeTurn: () => notices.splice(0),
                    messageAcceptedTransact: (_ctx, message) => {
                        accepted.push(message.id);
                    },
                } satisfies AgentBaseHooks,
            };
            let agent = await AgentBase.create(ctx, options);
            try {
                await agent.send(ctx, user("First question"), {
                    id: "question1",
                    metadata: { contextKey: "a" },
                });
                await agent.waitForIdle();
                await agent.close();
                agent = await AgentBase.load(ctx, options);
                const notice = system("Available tools changed");
                notices.push({
                    type: "steer",
                    id: "update",
                    message: notice,
                    metadata: { hideFromUser: true },
                });
                await agent[delivery](ctx, user("Next question"), {
                    id: "question2",
                    provider: "next",
                    model: "next-model",
                    metadata: { contextKey: "b" },
                });
                await agent.waitForIdle();

                expect(accepted).toEqual(["question1", "question2", "update"]);
                expect(previous.sessions).toHaveLength(1);
                expect(previous.sessions[0]?.requests).toHaveLength(1);
                expect(next.sessions).toHaveLength(1);
                expect(next.sessions[0]?.requests).toHaveLength(1);
                expect(next.sessions[0]?.requests[0]?.context.messages).toEqual([
                    notice,
                    user("Next question"),
                ]);
            } finally {
                await agent.close();
            }
        },
    );
});
