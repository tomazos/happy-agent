import type { Static } from "@sinclair/typebox";
import type { AgentModel } from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";

import {
    conferenceEventOf,
    type ConferenceEvent,
    type ConferenceRequest,
} from "../conference/Conference.js";
import type { HistoryMessage, HistoryModule } from "../history/index.js";
import { invalidRequest } from "./ApiError.js";
import type { messageSendBodySchema } from "./ApiSchemas.js";

type Route = ConferenceRequest["participants"][number];
type Send = Static<typeof messageSendBodySchema>;

function matches(a: Route, b: Route): boolean {
    return a.providerId === b.providerId && a.modelId === b.modelId && a.effort === b.effort;
}

/** Resolve the roster once. Later calls may only select the next speaker in the same round. */
export async function conferenceResolve(
    ctx: Context,
    history: HistoryModule,
    agentId: string,
    id: string,
    userId: string | undefined,
    body: Send,
    models: readonly AgentModel[],
): Promise<{ event: ConferenceEvent; original?: HistoryMessage } | undefined> {
    const request = body.happyConference;
    if (request === undefined) {
        if (conferenceEventOf(body))
            throw invalidRequest("Send the conference request in happyConference.");
        if (!body.text.length) throw invalidRequest("A message needs text.");
        return undefined;
    }
    const { index, roundId, participants } = request;
    const speaker = participants[index];
    if (
        !speaker ||
        !matches(speaker, body.mode) ||
        body.delivery === "steer" ||
        body.content?.some((block) => block.type === "tool_call_request") ||
        body.clientMetadata?.["happyConference"] !== undefined
    ) {
        throw invalidRequest("Invalid conference speaker or delivery.");
    }

    if (index === 0) {
        if (roundId !== id || !body.text.length)
            throw invalidRequest("A round needs its own opening message.");
        const roster = participants.map((item) => {
            const model = models.find(
                (m) => m.providerId === item.providerId && m.id === item.modelId,
            );
            if (!model?.effortLevels.some((effort) => effort === item.effort))
                throw invalidRequest("A conference participant is unavailable.");
            return { ...item, name: model.name };
        });
        return {
            event: {
                version: 2,
                roundId,
                index,
                participants: roster,
                count: roster.length,
                modelName: roster[0]!.name,
                effort: speaker.effort,
            },
        };
    }
    if (body.text || body.content?.length || body.clientMetadata || id === roundId)
        throw invalidRequest("Only the original author supplies input to a conference round.");
    const original = await history.message(ctx, agentId, roundId);
    const opening = original && conferenceEventOf(original);
    if (
        !original ||
        original.role !== "user" ||
        original.userId !== userId ||
        !opening ||
        opening.index !== 0 ||
        opening.roundId !== roundId ||
        opening.count !== participants.length ||
        !opening.participants.every((route, i) => matches(route, participants[i]!)) ||
        (body.mode.permissionMode === "full_access" &&
            original.mode?.permissionMode !== "full_access")
    )
        throw invalidRequest("Conference order, sender or permissions changed.");
    return {
        original,
        event: {
            ...opening,
            index,
            modelName: opening.participants[index]!.name,
            effort: speaker.effort,
        },
    };
}

/** Called inside the transaction admitting this message, including when two devices race. */
export async function conferenceCheckTurn(
    ctx: Context,
    history: HistoryModule,
    agentId: string,
    event: ConferenceEvent,
): Promise<void> {
    const { runs, pending } = await history.runs(ctx, agentId, { limit: 1, omitToolData: true });
    const latest = runs.at(-1);
    if (pending.length || latest?.status === "running" || (await history.runningRun(ctx, agentId)))
        throw invalidRequest("Wait for the current turn to finish.");
    if (event.index === 0) return;
    const previous = latest?.messages.map(conferenceEventOf).find((event) => event !== undefined);
    if (
        !latest ||
        latest.status !== "completed" ||
        (latest.reason !== "completed" && latest.reason !== null) ||
        !previous ||
        previous.roundId !== event.roundId ||
        previous.index !== event.index - 1 ||
        latest.messages.some((m) => m.role === "user" && m.recordId !== event.roundId) ||
        !latest.messages.some(
            (m) =>
                m.role === "assistant" && m.blocks.some((b) => b.type === "text" && b.text.trim()),
        )
    )
        throw invalidRequest("The previous conference speaker has not completed this round.");
}

/** Replay only material from the original stored input, never a tool invocation. */
export function conferenceInput(original: HistoryMessage): NonNullable<Send["content"]>[number][] {
    const input: NonNullable<Send["content"]>[number][] = [];
    for (const block of original.blocks) {
        switch (block.type) {
            case "text":
                input.push({ type: "text", text: block.text });
                break;
            case "image":
                if (block.data === undefined)
                    throw invalidRequest("The original image is no longer available.");
                input.push({ type: "image", mimeType: block.mediaType, data: block.data });
                break;
            case "file":
                input.push({ type: "file", attachment: block.attachment, name: block.name });
                break;
            default:
                throw invalidRequest("The original question contains unsupported input.");
        }
    }
    return input;
}
