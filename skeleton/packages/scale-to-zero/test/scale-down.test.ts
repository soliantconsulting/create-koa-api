import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createScaleDownHandler } from "../src/scale-down.js";
import {
    accessLogLine,
    ecsTargetGroupArn,
    FakeAccessLogSource,
    FakeEcsService,
    FakeScaleStateStore,
    wakeTargetGroupArn,
} from "./helpers.js";

const now = new Date("2026-11-20T08:00:00.000Z");
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 60 * 60 * 1000);
const minutesAgo = (minutes: number) => hoursAgo(minutes / 60);

const setup = (options: {
    desiredCount?: number;
    scaledUpAt?: Date;
    deployedAt?: Date;
    lines?: string[];
}) => {
    const service = new FakeEcsService({
        desiredCount: options.desiredCount ?? 1,
        deployedAt: options.deployedAt ?? hoursAgo(72),
    });
    const state = new FakeScaleStateStore({ scaledUpAt: options.scaledUpAt });
    const accessLogs = new FakeAccessLogSource(options.lines ?? []);
    const handler = createScaleDownHandler({
        service,
        state,
        accessLogs,
        targetGroupArn: ecsTargetGroupArn,
        now: () => now,
    });

    return { service, state, accessLogs, handler };
};

describe("scale-down handler", () => {
    it("does nothing when the service is already at zero", async () => {
        const { service, accessLogs, handler } = setup({ desiredCount: 0 });

        assert.deepEqual(await handler(), { action: "none", reason: "already-scaled-down" });
        assert.deepEqual(service.desiredCountUpdates, []);
        assert.equal(accessLogs.requestedSince, undefined);
    });

    it("leaves a service that was woken less than an hour ago running", async () => {
        const { service, handler } = setup({ scaledUpAt: hoursAgo(0.5) });

        assert.deepEqual(await handler(), { action: "none", reason: "recently-started" });
        assert.deepEqual(service.desiredCountUpdates, []);
    });

    it("leaves a service that was deployed less than an hour ago running", async () => {
        const { service, handler } = setup({ deployedAt: hoursAgo(0.25) });

        assert.deepEqual(await handler(), { action: "none", reason: "recently-started" });
        assert.deepEqual(service.desiredCountUpdates, []);
    });

    it("leaves a service started 59 minutes ago running, and stops one started 61 minutes ago", async () => {
        assert.deepEqual(await setup({ scaledUpAt: minutesAgo(59) }).handler(), {
            action: "none",
            reason: "recently-started",
        });
        assert.deepEqual(await setup({ deployedAt: minutesAgo(59) }).handler(), {
            action: "none",
            reason: "recently-started",
        });
        assert.deepEqual(await setup({ scaledUpAt: minutesAgo(61) }).handler(), {
            action: "scaled-down",
            entriesChecked: 0,
        });
        assert.deepEqual(await setup({ deployedAt: minutesAgo(61) }).handler(), {
            action: "scaled-down",
            entriesChecked: 0,
        });
    });

    it("reports the scale-down when recording it fails after the service stopped", async () => {
        const { service, state, handler } = setup({});
        state.failHistory = true;

        assert.deepEqual(await handler(), { action: "scaled-down", entriesChecked: 0 });
        assert.deepEqual(service.desiredCountUpdates, [0]);
    });

    it("still writes the history when recording the scale-down state fails", async () => {
        const { state, handler } = setup({});
        state.failScaleDown = true;

        assert.deepEqual(await handler(), { action: "scaled-down", entriesChecked: 0 });
        assert.deepEqual(state.history, [
            { at: now, action: "scale-down", trigger: "schedule", entriesChecked: 0 },
        ]);
    });

    it("leaves the service running when someone used the app in the last 24 hours", async () => {
        const { service, state, accessLogs, handler } = setup({
            lines: [accessLogLine({ time: hoursAgo(3).toISOString() })],
        });

        assert.deepEqual(await handler(), { action: "none", reason: "has-traffic" });
        assert.deepEqual(service.desiredCountUpdates, []);
        assert.deepEqual(accessLogs.requestedSince, hoursAgo(24));
        assert.deepEqual(state.history, []);
    });

    it("stops reading the access logs at the first legit request", async () => {
        const { accessLogs, handler } = setup({
            lines: [
                accessLogLine({ time: hoursAgo(1).toISOString() }),
                accessLogLine({ time: hoursAgo(2).toISOString() }),
                accessLogLine({ time: hoursAgo(3).toISOString() }),
            ],
        });

        assert.deepEqual(await handler(), { action: "none", reason: "has-traffic" });
        assert.equal(accessLogs.linesYielded, 1);
    });

    it("scales down when only scanners, preflights, health checks and wakes came in", async () => {
        const time = hoursAgo(2).toISOString();
        const { service, state, handler } = setup({
            scaledUpAt: hoursAgo(30),
            lines: [
                accessLogLine({
                    time,
                    path: "/.env",
                    elbStatusCode: "401",
                    targetStatusCode: "-",
                    targetGroupArn: "-",
                }),
                accessLogLine({ time, method: "OPTIONS", targetStatusCode: "204" }),
                accessLogLine({ time, path: "/health" }),
                accessLogLine({ time, path: "/wake", targetGroupArn: wakeTargetGroupArn }),
                "",
            ],
        });

        assert.deepEqual(await handler(), { action: "scaled-down", entriesChecked: 4 });
        assert.deepEqual(service.desiredCountUpdates, [0]);
        assert.deepEqual(state.scaledDownAt, now);
        assert.deepEqual(state.history, [
            { at: now, action: "scale-down", trigger: "schedule", entriesChecked: 4 },
        ]);
    });

    it("leaves the service running when a deploy started it while the logs were read", async () => {
        const { service, accessLogs, handler } = setup({});
        const linesSince = accessLogs.linesSince.bind(accessLogs);
        accessLogs.linesSince = async function* (since: Date) {
            yield* linesSince(since);
            service.state.deployedAt = now;
        };

        assert.deepEqual(await handler(), { action: "none", reason: "recently-started" });
        assert.deepEqual(service.desiredCountUpdates, []);
    });

    it("ignores traffic older than 24 hours in a file that was still written within the window", async () => {
        const { service, handler } = setup({
            lines: [accessLogLine({ time: hoursAgo(25).toISOString() })],
        });

        assert.deepEqual(await handler(), { action: "scaled-down", entriesChecked: 1 });
        assert.deepEqual(service.desiredCountUpdates, [0]);
    });
});
