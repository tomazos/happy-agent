import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { ProviderUsageWindow } from "@slopus/happy-providers";
import { execFileHidden } from "../../utils/hiddenChildProcess.js";

/** Share of one quota window a foreign agent says is left. */
export interface HarnessUsageWindow {
    /** Stable bucket identity and period, when supplied by the CLI. */
    readonly bucketId?: string;
    readonly period?: string;
    /** Which models the window covers, in the agent's words, such as "Gemini Models". */
    readonly scope: string;
    /** The window, in the agent's words, such as "Weekly Limit Remaining". */
    readonly window: string;
    readonly remainingPercent: number;
    /** ISO time the window resets, or null when unreported. */
    readonly resetsAt: string | null;
}

const USAGE_TIMEOUT_MS = 60_000;

/**
 * The usage subcommand reads the signed-in account without running a model.
 * Never send a prompt as a fallback when the CLI cannot read its quota.
 */
export async function readAntigravityUsage(
    environment: NodeJS.ProcessEnv,
    signal?: AbortSignal,
): Promise<readonly HarnessUsageWindow[]> {
    const binary = environment["AGY_BIN"] ?? (process.platform === "win32" ? "agy.exe" : "agy");
    const stdout = await new Promise<string>((resolve, reject) => {
        const child = execFileHidden(
            binary,
            ["usage", "--json"],
            {
                env: environment,
                signal,
                timeout: USAGE_TIMEOUT_MS,
                maxBuffer: 1024 * 1024,
            },
            (error, out) => (error === null ? resolve(out) : reject(error)),
        );
        child.stdin?.end();
    });
    return parseAntigravityUsage(stdout);
}

const usageSchema = Type.Object({
    status: Type.Literal("SUCCESS"),
    command: Type.Object({
        name: Type.Literal("usage"),
        data: Type.Object({ groups: Type.Array(Type.Unknown()) }),
    }),
});
const groupSchema = Type.Object({
    name: Type.String({ minLength: 1 }),
    buckets: Type.Array(Type.Unknown()),
});
const bucketSchema = Type.Object({
    id: Type.String({ minLength: 1 }),
    name: Type.String({ minLength: 1 }),
    window: Type.String({ minLength: 1 }),
    remaining_fraction: Type.Number({ minimum: 0, maximum: 1 }),
    reset_time: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

export function parseAntigravityUsage(output: string): readonly HarnessUsageWindow[] {
    // Older adapters may still return the textual report. Its labels are for
    // display only and cannot identify a Gemini quota bucket.
    if (!output.trimStart().startsWith("{")) return parseUsageTable(output);
    let report: unknown;
    try {
        report = JSON.parse(output);
    } catch {
        return [];
    }
    if (!Value.Check(usageSchema, report)) return [];
    const windows: HarnessUsageWindow[] = [];
    for (const group of report.command.data.groups) {
        if (!Value.Check(groupSchema, group)) continue;
        for (const bucket of group.buckets) {
            if (!Value.Check(bucketSchema, bucket)) continue;
            const reset = bucket.reset_time;
            windows.push({
                scope: group.name,
                window: bucket.name,
                bucketId: bucket.id,
                period: bucket.window,
                remainingPercent: bucket.remaining_fraction * 100,
                resetsAt: reset && Number.isFinite(Date.parse(reset)) ? reset : null,
            });
        }
    }
    return windows;
}

function parseUsageTable(output: string): readonly HarnessUsageWindow[] {
    const windows: HarnessUsageWindow[] = [];
    for (const line of output.split("\n")) {
        const columns = line.split("\t").map((column) => column.trim());
        if (columns.length !== 4) continue;
        const [scope, window, remaining, resetsAt] = columns as [string, string, string, string];
        const percent = Number.parseFloat(remaining);
        if (scope === "" || window === "" || !Number.isFinite(percent)) continue;
        windows.push({
            scope,
            window,
            remainingPercent: percent,
            resetsAt: Number.isNaN(Date.parse(resetsAt)) ? null : resetsAt,
        });
    }
    return windows;
}

/** Account-wide usage is undefined for Antigravity. Only its Gemini models share these limits. */
export interface GeminiUsage {
    readonly providerId: string;
    readonly vendor: "antigravity";
    readonly modelIds: string[];
    readonly capturedAt: number;
    readonly planName: null;
    readonly exhausted: boolean;
    readonly windows: {
        fiveHour: ProviderUsageWindow | null;
        weekly: ProviderUsageWindow | null;
        monthly: null;
    };
    readonly credits: null;
}

export function geminiUsage(
    providerId: string,
    models: readonly { providerId: string; id: string; name: string }[],
    readings: readonly HarnessUsageWindow[],
    capturedAt: number,
): GeminiUsage | null {
    function window(period: "weekly" | "5h"): ProviderUsageWindow | null {
        const matches = readings.filter(
            (item) =>
                item.scope === "Gemini Models" &&
                item.bucketId === `gemini-${period}` &&
                item.period === period,
        );
        if (matches.length !== 1) return null;
        const bucket = matches[0]!;
        const resetsAt = bucket.resetsAt === null ? null : Date.parse(bucket.resetsAt);
        if (resetsAt !== null && resetsAt <= capturedAt) return null;
        return {
            usedPercent: 100 - bucket.remainingPercent,
            resetsAt,
            startsAt: null,
            durationMs: (period === "weekly" ? 7 * 24 : 5) * 3_600_000,
            capturedAt,
        };
    }
    const fiveHour = window("5h");
    const weekly = window("weekly");
    if (fiveHour === null && weekly === null) return null;
    const modelIds = models
        .filter(
            (model) =>
                model.providerId === providerId &&
                model.id.startsWith("antigravity/gemini-") &&
                !readings.some((reading) => reading.scope === model.name),
        )
        .map((model) => model.id);
    if (modelIds.length === 0) return null;
    return {
        providerId,
        vendor: "antigravity",
        modelIds,
        capturedAt,
        planName: null,
        exhausted: fiveHour?.usedPercent === 100 || weekly?.usedPercent === 100,
        windows: { fiveHour, weekly, monthly: null },
        credits: null,
    };
}
