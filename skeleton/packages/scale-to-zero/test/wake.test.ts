import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    createDeployWakeHandler,
    createWakeHandler,
    requestingUser,
    type WakeDeps,
} from "../src/wake.js";
import {
    albEvent,
    FakeEcsService,
    FakeScaleStateStore,
    FakeTargetGroup,
    fakeToken,
} from "./helpers.js";

const now = new Date("2026-11-20T15:00:00.000Z");
const secondsAgo = (seconds: number) => new Date(now.getTime() - seconds * 1000);
const appOrigin = "https://app.example.com";

const setup = (options: {
    healthy?: number;
    desiredCount?: number;
    scaledUpAt?: Date;
    deployedAt?: Date;
    allowedOrigins?: string[];
}) => {
    const service = new FakeEcsService({
        desiredCount: options.desiredCount ?? 0,
        deployedAt: options.deployedAt,
    });
    const state = new FakeScaleStateStore({ scaledUpAt: options.scaledUpAt });
    const deps: WakeDeps = {
        service,
        targetGroup: new FakeTargetGroup(options.healthy ?? 0),
        state,
        allowedOrigins: options.allowedOrigins ?? [appOrigin],
        now: () => now,
    };

    return {
        service,
        state,
        handler: createWakeHandler(deps),
        deployHandler: createDeployWakeHandler(deps),
    };
};

const parseBody = (body: string | undefined): unknown => JSON.parse(body ?? "");

describe("wake handler", () => {
    it("answers a CORS preflight without touching ECS", async () => {
        const { service, handler } = setup({});
        const result = await handler(
            albEvent("OPTIONS", {
                origin: appOrigin,
                "access-control-request-method": "GET",
                "access-control-request-headers": "authorization,sentry-trace,baggage",
            }),
        );

        assert.equal(result.statusCode, 204);
        assert.equal(result.headers?.["Access-Control-Allow-Origin"], appOrigin);
        assert.equal(
            result.headers?.["Access-Control-Allow-Headers"],
            "authorization,sentry-trace,baggage",
        );
        assert.deepEqual(service.desiredCountUpdates, []);
    });

    it("doesn't allow an unknown origin", async () => {
        const { handler } = setup({ healthy: 1 });
        const result = await handler(albEvent("GET", { Origin: "https://evil.example.com" }));

        assert.equal(result.headers?.["Access-Control-Allow-Origin"], undefined);
    });

    it("allows any origin when configured with *", async () => {
        const { handler } = setup({ healthy: 1, allowedOrigins: ["*"] });
        const result = await handler(albEvent("GET", { Origin: "https://app.example.org" }));

        assert.equal(result.headers?.["Access-Control-Allow-Origin"], "*");
        assert.equal(result.headers?.Vary, undefined);
    });

    it("reports ready when a target is healthy", async () => {
        const { service, handler } = setup({ healthy: 1, desiredCount: 1 });
        const result = await handler(albEvent("GET", { origin: appOrigin }));

        assert.equal(result.statusCode, 200);
        assert.equal(result.headers?.["Access-Control-Allow-Origin"], appOrigin);
        assert.equal(result.headers?.["Cache-Control"], "no-store");
        assert.deepEqual(parseBody(result.body), { status: "ready" });
        assert.deepEqual(service.desiredCountUpdates, []);
    });

    it("scales a stopped service up and records when and for whom", async () => {
        const { service, state, handler } = setup({ desiredCount: 0 });
        const result = await handler(
            albEvent("GET", { authorization: `Bearer ${fakeToken({ username: "kate" })}` }),
        );

        assert.equal(result.statusCode, 202);
        assert.deepEqual(parseBody(result.body), {
            status: "starting",
            startedAt: now.toISOString(),
        });
        assert.deepEqual(service.desiredCountUpdates, [1]);
        assert.deepEqual(state.state.scaledUpAt, now);
        assert.deepEqual(state.history, [
            { at: now, action: "scale-up", trigger: "wake", requestedBy: "kate" },
        ]);
    });

    it("starts the service again the day after the last wake", async () => {
        const { service, state, handler } = setup({
            desiredCount: 0,
            scaledUpAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
        });
        const result = await handler(albEvent("GET"));

        assert.equal(result.statusCode, 202);
        assert.deepEqual(parseBody(result.body), {
            status: "starting",
            startedAt: now.toISOString(),
        });
        assert.deepEqual(service.desiredCountUpdates, [1]);
        assert.deepEqual(state.state.scaledUpAt, now);
    });

    it("still answers 202 when recording the history fails after a real start", async () => {
        const { service, state, handler } = setup({ desiredCount: 0 });
        state.failHistory = true;
        const result = await handler(albEvent("GET"));

        assert.equal(result.statusCode, 202);
        assert.deepEqual(service.desiredCountUpdates, [1]);
        assert.deepEqual(state.state.scaledUpAt, now);
    });

    it("returns the stored start time while the service is starting", async () => {
        const scaledUpAt = new Date(now.getTime() - 30_000);
        const { service, state, handler } = setup({ desiredCount: 1, scaledUpAt });
        const result = await handler(albEvent("GET"));

        assert.equal(result.statusCode, 202);
        assert.deepEqual(parseBody(result.body), {
            status: "starting",
            startedAt: scaledUpAt.toISOString(),
        });
        assert.deepEqual(service.desiredCountUpdates, []);
        assert.deepEqual(state.history, []);
    });

    it("doesn't scale up twice when another wake just did", async () => {
        const scaledUpAt = new Date(now.getTime() - 5_000);
        // The other wake recorded the start but ECS doesn't report the new desired count yet.
        const { service, handler } = setup({ desiredCount: 0, scaledUpAt });
        const result = await handler(albEvent("GET"));

        assert.deepEqual(parseBody(result.body), {
            status: "starting",
            startedAt: scaledUpAt.toISOString(),
        });
        assert.deepEqual(service.desiredCountUpdates, []);
    });

    it("uses the deployment time when a deploy started the service", async () => {
        const deployedAt = new Date(now.getTime() - 120_000);
        const { handler } = setup({
            desiredCount: 1,
            scaledUpAt: new Date("2026-11-01T00:00:00.000Z"),
            deployedAt,
        });
        const result = await handler(albEvent("GET"));

        assert.deepEqual(parseBody(result.body), {
            status: "starting",
            startedAt: deployedAt.toISOString(),
        });
    });

    it("releases the start claim and answers 503 with CORS headers when ECS fails", async () => {
        const { service, state, handler } = setup({ desiredCount: 0 });
        service.failUpdates = true;
        const result = await handler(albEvent("GET", { origin: appOrigin }));

        assert.equal(result.statusCode, 503);
        assert.equal(result.headers?.["Access-Control-Allow-Origin"], appOrigin);
        assert.deepEqual(parseBody(result.body), { status: "error" });
        assert.equal(state.state.scaledUpAt, undefined);
        assert.deepEqual(state.history, []);

        // The next wake starts the service instead of reporting the failed start.
        service.failUpdates = false;
        const retry = await handler(albEvent("GET"));
        assert.equal(retry.statusCode, 202);
        assert.deepEqual(service.desiredCountUpdates, [1]);
    });

    it("returns a null start time when the last known start is too old to be this one", async () => {
        // E.g. the service was started by hand days after its last deploy and wake.
        const { handler } = setup({
            desiredCount: 1,
            scaledUpAt: new Date("2026-11-13T15:00:00.000Z"),
            deployedAt: new Date("2026-11-17T15:00:00.000Z"),
        });
        const result = await handler(albEvent("GET"));

        assert.deepEqual(parseBody(result.body), { status: "starting", startedAt: null });
    });

    it("reports a start less than 10 minutes old, and no older one", async () => {
        const startedAt = async (scaledUpAt: Date) => {
            const { handler } = setup({ desiredCount: 1, scaledUpAt });
            return parseBody((await handler(albEvent("GET"))).body);
        };

        assert.deepEqual(await startedAt(secondsAgo(9 * 60)), {
            status: "starting",
            startedAt: secondsAgo(9 * 60).toISOString(),
        });
        assert.deepEqual(await startedAt(secondsAgo(10 * 60)), {
            status: "starting",
            startedAt: null,
        });
        assert.deepEqual(await startedAt(secondsAgo(11 * 60)), {
            status: "starting",
            startedAt: null,
        });
    });

    it("leaves a start recorded within the last 60 seconds to the wake that recorded it", async () => {
        const { service, state, handler } = setup({ desiredCount: 0, scaledUpAt: secondsAgo(59) });
        await handler(albEvent("GET"));

        assert.deepEqual(service.desiredCountUpdates, []);
        assert.deepEqual(state.state.scaledUpAt, secondsAgo(59));
    });

    it("starts the service again when the recorded start is over 60 seconds old", async () => {
        // E.g. the scale-down stopped the service a minute after a wake.
        const { service, state, handler } = setup({ desiredCount: 0, scaledUpAt: secondsAgo(61) });
        await handler(albEvent("GET"));

        assert.deepEqual(service.desiredCountUpdates, [1]);
        assert.deepEqual(state.state.scaledUpAt, now);
    });

    it("returns a null start time when nothing is known", async () => {
        const { handler } = setup({ desiredCount: 1 });
        const result = await handler(albEvent("GET"));

        assert.deepEqual(parseBody(result.body), { status: "starting", startedAt: null });
    });
});

describe("deploy wake handler", () => {
    it("scales a stopped service up and records it with the deploy trigger", async () => {
        const { service, state, deployHandler } = setup({ desiredCount: 0 });
        const result = await deployHandler({
            source: "deploy",
            requestedBy: "bitbucket-pipeline:{pipeline-1}",
        });

        assert.deepEqual(result, { status: "starting", startedAt: now.toISOString() });
        assert.deepEqual(service.desiredCountUpdates, [1]);
        assert.deepEqual(state.history, [
            {
                at: now,
                action: "scale-up",
                trigger: "deploy",
                requestedBy: "bitbucket-pipeline:{pipeline-1}",
            },
        ]);
    });

    it("reports ready without touching ECS when a target is healthy", async () => {
        const { service, deployHandler } = setup({ healthy: 1, desiredCount: 1 });

        assert.deepEqual(await deployHandler({ source: "deploy" }), { status: "ready" });
        assert.deepEqual(service.desiredCountUpdates, []);
    });

    it("throws and releases the start claim when ECS fails, so the deploy step fails", async () => {
        const { service, state, deployHandler } = setup({ desiredCount: 0 });
        service.failUpdates = true;

        await assert.rejects(deployHandler({ source: "deploy" }));
        assert.equal(state.state.scaledUpAt, undefined);
        assert.deepEqual(state.history, []);
    });
});

describe("requestingUser", () => {
    const withAuthorization = (authorization: string) =>
        requestingUser(albEvent("GET", { Authorization: authorization }));

    it("reads the Cognito username", () => {
        assert.equal(
            withAuthorization(`Bearer ${fakeToken({ username: "kate", sub: "uuid-1" })}`),
            "kate",
        );
    });

    it("falls back to sub", () => {
        assert.equal(withAuthorization(`Bearer ${fakeToken({ sub: "uuid-1" })}`), "uuid-1");
    });

    it("returns undefined without a usable token", () => {
        assert.equal(requestingUser(albEvent("GET")), undefined);
        assert.equal(withAuthorization("Basic abc"), undefined);
        assert.equal(withAuthorization("Bearer not-a-jwt"), undefined);
        assert.equal(withAuthorization("Bearer a.%%%.c"), undefined);
    });
});
