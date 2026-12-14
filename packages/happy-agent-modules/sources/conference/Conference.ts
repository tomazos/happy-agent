import { createHash } from "node:crypto";
import { Value } from "@sinclair/typebox/value";
import { type Static, Type } from "@sinclair/typebox";

const identifier = Type.String({ minLength: 1, maxLength: 256, pattern: "^[^\\u0000\\r\\n]+$" });
const speaker = {
    providerId: identifier,
    modelId: identifier,
    effort: identifier,
};
const round = {
    version: Type.Literal(2),
    roundId: Type.String({ minLength: 2, maxLength: 96, pattern: "^[a-z][a-z0-9]+$" }),
    index: Type.Integer({ minimum: 0 }),
};
const strict = { additionalProperties: false } as const;

// The client chooses routes and order. Only the daemon supplies names and transcript text.
export const conferenceRequestSchema = Type.Object(
    {
        ...round,
        participants: Type.Array(Type.Object(speaker, strict), { minItems: 2 }),
    },
    strict,
);

export const conferenceEventSchema = Type.Object(
    {
        ...round,
        participants: Type.Array(Type.Object({ ...speaker, name: identifier }, strict), {
            minItems: 2,
        }),
        count: Type.Integer({ minimum: 2 }),
        modelName: identifier,
        effort: identifier,
    },
    strict,
);

export type ConferenceRequest = Static<typeof conferenceRequestSchema>;
export type ConferenceEvent = Static<typeof conferenceEventSchema>;

/** The owner scopes keys to a single chat. Distinguish repeated routes while allowing reorders. */
export function conferenceContextKey(event: ConferenceEvent): string {
    const { providerId, modelId, effort } = event.participants[event.index]!;
    const occurrence = event.participants
        .slice(0, event.index)
        .filter(
            (other) =>
                other.providerId === providerId &&
                other.modelId === modelId &&
                other.effort === effort,
        ).length;
    return (
        "conference:" +
        createHash("sha256")
            .update(JSON.stringify([providerId, modelId, effort, occurrence]))
            .digest("hex")
    );
}

export function conferenceCaption(event: ConferenceEvent): string {
    return `Speaker ${event.index + 1} of ${event.count} · ${event.modelName} · ${event.effort}`;
}

/**
 * Use the archive's existing JSON extension so an older build can still read
 * chats following a rollback. The send API reserves this key. Callers supply
 * only a typed route request, never authoritative metadata or quoted replies.
 */
export function conferenceEventOf(message: {
    clientMetadata?: Record<string, unknown> | undefined;
}): ConferenceEvent | undefined {
    const event = message.clientMetadata?.["happyConference"];
    if (
        !Value.Check(conferenceEventSchema, event) ||
        event.count !== event.participants.length ||
        event.index >= event.count
    )
        return undefined;
    return event;
}
