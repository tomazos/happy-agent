import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRootContext } from "@steve.kite/stdlib";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { geminiUsage, parseAntigravityUsage } from "../../sources/config/impl/harnessUsage.js";
import { ProviderUsageModule, type ProviderUsageEntry } from "../../sources/providerUsage/index.js";
import { testConfigRootedAt } from "../support/configModule.js";

// Use the real configuration, process arguments, parser, cache and account queue. No installed
// CLI, account or network access is needed to exercise the usage command.
const { run } = vi.hoisted(() => ({
    run: vi.fn<
        (
            binary: string,
            args: string[],
            options: { env: NodeJS.ProcessEnv; signal: AbortSignal },
            done: (error: Error | null, output: string) => void,
        ) => object
    >(),
}));
vi.mock("../../sources/utils/hiddenChildProcess.js", async (original) => ({
    ...(await original<typeof import("../../sources/utils/hiddenChildProcess.js")>()),
    execFileHidden: run,
}));

const providerId = "antigravity";
const models = [
    { providerId, id: "antigravity/gemini-4-argon", name: "Gemini 4 Argon" },
    { providerId, id: "antigravity/claude-opus-5-5", name: "Claude" },
    { providerId, id: "antigravity/gpt-oss-120b", name: "GPT" },
    { providerId: "other", id: "antigravity/gemini-3.8-flash", name: "Gemini 3.8 Flash" },
];
const weekly = {
    id: "gemini-weekly",
    name: "Weekly Limit Remaining",
    window: "weekly",
    remaining_fraction: 0.9920823574066162,
    reset_time: "2099-12-21T08:02:52Z",
};
const short = {
    id: "gemini-5h",
    name: "Five Hour Limit Remaining",
    window: "5h",
    remaining_fraction: 0.25,
    reset_time: "2099-12-14T13:02:52Z",
};

function report(buckets: unknown[], group = "Gemini Models"): string {
    return JSON.stringify({
        status: "SUCCESS",
        command: {
            name: "usage",
            data: {
                groups: [
                    {
                        name: "Claude and GPT models",
                        buckets: [{ ...weekly, id: "3p-weekly", remaining_fraction: 1 }],
                    },
                    { name: group, buckets },
                ],
            },
        },
    });
}

function reading(output: string) {
    return geminiUsage(providerId, models, parseAntigravityUsage(output), Date.now());
}

async function harness() {
    const root = await mkdtemp(join(tmpdir(), "happy-gemini-usage-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const config = await testConfigRootedAt(
        root,
        '[harnesses.antigravity]\nenv = { AGY_BIN = "test-agy", AGY_PROFILE = "work" }',
    );
    const module = new ProviderUsageModule(config);
    const ctx = createRootContext().named("gemini-usage");
    run.mockReset();
    onTestFinished(async () => {
        await module.close();
        config.closeProviders();
    });
    return { module, ctx, config };
}

describe("Gemini quotas in Antigravity", () => {
    it("keeps precision and scope and leaves unreported periods unknown", () => {
        const usage = reading(report([weekly]));
        expect(usage?.modelIds).toEqual(["antigravity/gemini-4-argon"]);
        expect(usage?.windows.weekly?.usedPercent).toBeCloseTo(0.79176425933838, 10);
        expect(usage?.windows.weekly?.resetsAt).toBe(Date.parse(weekly.reset_time));
        expect(usage?.windows.fiveHour).toBeNull();
        expect(reading(report([short]))?.windows.weekly).toBeNull();
    });

    it("never substitutes other buckets, malformed data, ambiguous or expired windows", () => {
        for (const output of [
            report([]),
            report([weekly], "Some Other Models"),
            report([{ ...weekly, id: "3p-weekly" }]),
            report([{ ...weekly, window: "5h" }]),
            report([weekly, weekly]),
            report([{ ...weekly, reset_time: "2001-01-01T00:00:00Z" }]),
            report([{ ...weekly, remaining_fraction: undefined }]),
            report([{ ...weekly, remaining_fraction: -0.01 }]),
            report([{ ...weekly, remaining_fraction: 1.01 }]),
            report([weekly]).replace("SUCCESS", "FAILED"),
            "Gemini Models\tWeekly Limit Remaining\t100%\t2099-12-21T08:02:52Z",
            "{",
        ]) {
            expect(reading(output)).toBeNull();
        }
    });

    it("shares an in-flight command with agent options and ignores non-Gemini reports", async () => {
        const { module, config, ctx } = await harness();
        let complete: (() => void) | undefined;
        run.mockImplementationOnce((_file, _args, _options, done) => {
            complete = () => done(null, report([]));
            return {};
        });
        const options = config.harnessUsage(providerId);
        const refresh = config.readGeminiUsage(ctx, providerId);
        expect(run).toHaveBeenCalledTimes(1);
        complete!();
        expect(await options).toHaveLength(1);
        expect(await refresh).toBeNull();
        run.mockImplementationOnce((_file, _args, _options, done) => {
            done(null, report([]));
            return {};
        });
        const entry = await module.refresh(ctx, providerId);
        expect(entry?.geminiUsage).toBeNull();
        expect(entry?.refreshedAt).toBeNull();
        expect(entry?.error).toBeTruthy();
        expect(entry?.signIn).toBe("unknown");
    });

    it("publishes both windows and keeps the last reading when a new command fails", async () => {
        const { module, config, ctx } = await harness();
        const events: ProviderUsageEntry[] = [];
        module.onChanged((entry) => events.push(entry));
        run.mockImplementationOnce((_file, _args, _options, done) => {
            done(null, report([weekly, short]));
            return {};
        });
        const entry = await module.refresh(ctx, providerId);
        expect(run.mock.calls[0]?.[0]).toBe("test-agy");
        expect(run.mock.calls[0]?.[1]).toEqual(["usage", "--json"]);
        expect(run.mock.calls[0]?.[2].env.AGY_PROFILE).toBe("work");
        expect(events.map((event) => event.refreshing)).toEqual([true, false]);
        expect(events[0]?.geminiUsage).toBeNull();
        expect(entry?.usage).toBeNull();
        expect(entry?.geminiUsage?.windows.fiveHour?.usedPercent).toBe(75);
        expect(entry?.geminiUsage?.windows.weekly?.capturedAt).toBe(entry?.geminiUsage?.capturedAt);
        expect(entry?.geminiUsage?.modelIds).toContain("antigravity/gemini-3.8-flash");
        expect(
            entry?.geminiUsage?.modelIds.every((id) => id.startsWith("antigravity/gemini-")),
        ).toBe(true);
        expect(module.list().find((item) => item.providerId === providerId)).toEqual(events[1]);
        expect(module.requestRefresh(ctx, { providerIds: [providerId] }).skipped[0]?.reason).toBe(
            "fresh",
        );
        expect(await config.harnessUsage(providerId)).toHaveLength(3);
        expect(run).toHaveBeenCalledTimes(1);

        run.mockImplementationOnce((_file, _args, _options, done) => {
            done(new Error("private CLI output"), "");
            return {};
        });
        const failed = await module.refresh(ctx, providerId, { force: true });
        expect(run).toHaveBeenCalledTimes(2);
        expect(failed?.geminiUsage).toEqual(entry?.geminiUsage);
        expect(failed?.refreshedAt).toEqual(entry?.refreshedAt);
        expect(failed?.error).toBeNull();
        expect(failed?.refreshError).toBeTruthy();
        expect(failed?.refreshError).not.toContain("private CLI output");
    });

    it("respects a Gemini reset for refreshes without blocking other models on the account", async () => {
        const { module, ctx } = await harness();
        run.mockImplementationOnce((_file, _args, _options, done) => {
            done(null, report([{ ...weekly, remaining_fraction: 0 }]));
            return {};
        });
        const entry = await module.refresh(ctx, providerId);
        expect(entry?.geminiUsage?.exhausted).toBe(true);
        expect(module.spentAccount(providerId)).toBeUndefined();
        expect(module.firstBlockedReset([providerId])).toBeNull();
        expect(module.requestRefresh(ctx, { providerIds: [providerId], force: true })).toEqual({
            started: [],
            skipped: [
                { providerId, reason: "blocked_until_reset", until: Date.parse(weekly.reset_time) },
            ],
        });
    });
});
