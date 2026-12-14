import type { SessionMessage, SessionOptions } from "@slopus/happy-providers";
import { createId } from "@paralleldrive/cuid2";
import type { Context } from "@steve.kite/stdlib";

import type { AgentKV } from "./AgentKV.js";
import type { AgentPersistence, AgentRecord } from "./AgentPersistence.js";
import { contextFromRecords, storedContextToolIds } from "./AgentProviderContext.js";

/**
 * Provider sessions have their own stable cache identity. Account routing and usage
 * observation still belong to the agent that opened the session.
 */
export interface AgentProviderSessionOptions extends SessionOptions {
    readonly ownerAgentId?: string;
}

/** Persisted with the active selection, including when a queued message survives a restart. */
export interface AgentPrivateContext {
    readonly key: string;
    readonly slot: string;
    readonly sessionId: string;
    readonly lastMessageId: string;
}

interface SavedContext {
    readonly context: AgentPrivateContext;
    readonly record: Extract<AgentRecord, { type: "compaction" }>;
    readonly history: readonly { readonly key: string; readonly value: unknown }[];
    readonly tokens?: number;
}

/**
 * Move a context aside in the same transaction as the incoming message.
 * Only a settled conversation may be parked. The active store and the parked
 * record both use Base's canonical tool IDs, never a different provider's wire IDs.
 */
export async function parkPrivateContext(
    ctx: Context,
    persistence: AgentPersistence,
    history: AgentKV,
    context: AgentPrivateContext,
    records: readonly AgentRecord[],
    messages: readonly SessionMessage[],
    toolIds: ReadonlyMap<string, string>,
    tokens: number | undefined,
): Promise<void> {
    const saved: SavedContext = {
        context,
        record: {
            type: "compaction",
            contextToolIds: storedContextToolIds(toolIds),
            messages,
            messageIds: records.flatMap((record) =>
                record.type === "user"
                    ? [record.id]
                    : record.type === "compaction"
                      ? (record.messageIds ?? [])
                      : [],
            ),
        },
        history: await history.list(ctx),
        ...(tokens === undefined ? {} : { tokens }),
    };
    await persistence.writeValue(ctx, storageKey(context.slot), saved);
}

/** Restore one private context before any message hooks run, or start it empty. */
export async function openPrivateContext(
    ctx: Context,
    persistence: AgentPersistence,
    history: AgentKV,
    key: string,
    slot: string,
    lastMessageId: string,
) {
    const name = storageKey(slot);
    const saved = (await persistence.readValues(ctx, name)).find((entry) => entry.key === name)
        ?.value as SavedContext | undefined;
    if (saved !== undefined) {
        await persistence.append(ctx, saved.record);
        for (const entry of saved.history) await history.write(ctx, entry.key, entry.value);
        if (saved.tokens !== undefined)
            await persistence.writeValue(ctx, "context", { tokens: saved.tokens });
        await persistence.deleteValue(ctx, name);
    }
    return {
        context: { key, slot, sessionId: saved?.context.sessionId ?? createId(), lastMessageId },
        previousMessageId: saved?.context.lastMessageId,
        tokens: saved?.tokens,
        ...contextFromRecords(saved === undefined ? [] : [saved.record]),
    };
}

function storageKey(key: string): string {
    return "privateContext." + key;
}
