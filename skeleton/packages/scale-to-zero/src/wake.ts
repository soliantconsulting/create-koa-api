import type { ALBEvent, ALBResult } from "aws-lambda";
import { log } from "./log.js";
import type { EcsService, ScaleStateStore, TargetGroup } from "./ports.js";

export type WakeDeps = {
    service: EcsService;
    targetGroup: TargetGroup;
    state: ScaleStateStore;
    /**
     * Origins the CORS headers allow. `*` allows any origin, which is safe as long as the app authenticates with a
     * bearer token rather than cookies.
     */
    allowedOrigins: string[];
    now?: () => Date;
};

/**
 * What the deploy pipeline sends when it invokes the function directly, after `cdk deploy`. IAM decides who may
 * invoke it, so the event isn't authenticated here.
 */
export type DeployWakeEvent = {
    source: "deploy";
    requestedBy?: string;
};

export type WakeResponseBody =
    | { status: "ready" }
    | { status: "starting"; startedAt: string | null }
    | { status: "error" };

type WakeResult = {
    statusCode: 200 | 202;
    body: WakeResponseBody;
};

type Trigger = "wake" | "deploy";

/**
 * A second wake within this window doesn't record a new start time or call ECS again.
 */
const concurrentWakeWindowMs = 60_000;

/**
 * A start time older than this is not reported, since the app gives up waiting after it: the service was started
 * some other way (by hand, or a task replacing a crashed one), and the app counts from when it opened instead.
 */
const startTimeWindowMs = 10 * 60_000;

const statusDescriptions: Record<number, string> = {
    200: "200 OK",
    202: "202 Accepted",
    204: "204 No Content",
    503: "503 Service Unavailable",
};

const getHeader = (event: ALBEvent, name: string): string | undefined => {
    for (const [key, value] of Object.entries(event.headers ?? {})) {
        if (key.toLowerCase() === name) {
            return value;
        }
    }

    return undefined;
};

const corsHeaders = (event: ALBEvent, allowedOrigins: string[]): Record<string, string> => {
    if (allowedOrigins.includes("*")) {
        return { "Access-Control-Allow-Origin": "*" };
    }

    const origin = getHeader(event, "origin");

    if (!(origin && allowedOrigins.includes(origin))) {
        return { Vary: "Origin" };
    }

    return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
};

const respond = (
    event: ALBEvent,
    deps: WakeDeps,
    statusCode: number,
    body?: WakeResponseBody,
    extraHeaders: Record<string, string> = {},
): ALBResult => ({
    statusCode,
    statusDescription: statusDescriptions[statusCode],
    isBase64Encoded: false,
    headers: {
        "Cache-Control": "no-store",
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...corsHeaders(event, deps.allowedOrigins),
        ...extraHeaders,
    },
    body: body ? JSON.stringify(body) : "",
});

/**
 * Sits behind the ALB on `/wake`, which the app calls with its access token. Starts the ECS service when it is scaled
 * to zero and tells the caller whether the API is ready or still starting.
 */
export const createWakeHandler =
    (deps: WakeDeps) =>
    async (event: ALBEvent): Promise<ALBResult> => {
        if (event.httpMethod === "OPTIONS") {
            return respond(event, deps, 204, undefined, {
                "Access-Control-Allow-Methods": "GET, OPTIONS",
                "Access-Control-Allow-Headers":
                    getHeader(event, "access-control-request-headers") ?? "authorization",
                "Access-Control-Max-Age": "86400",
            });
        }

        try {
            const result = await wake(deps, "wake", requestingUser(event));
            return respond(event, deps, result.statusCode, result.body);
        } catch (error) {
            // Answer with CORS headers, otherwise the ALB's 502 reaches the browser as a bare network error.
            console.error("Wake failed", error);
            return respond(event, deps, 503, { status: "error" });
        }
    };

/**
 * Handles the deploy pipeline's direct invocation (see `wake-after-deploy.ts` in the CDK package). The ALB can't
 * validate Bitbucket's OIDC tokens, which are signed with 3072-bit keys, so the pipeline uses its AWS role instead.
 * Errors are thrown, so the invocation reports a function error and the deploy step fails.
 */
export const createDeployWakeHandler =
    (deps: WakeDeps) =>
    async (event: DeployWakeEvent): Promise<WakeResponseBody> =>
        (await wake(deps, "deploy", event.requestedBy)).body;

const wake = async (
    deps: WakeDeps,
    trigger: Trigger,
    requestedBy: string | undefined,
): Promise<WakeResult> => {
    if ((await deps.targetGroup.healthyCount()) > 0) {
        return { statusCode: 200, body: { status: "ready" } };
    }

    const now = deps.now?.() ?? new Date();
    const service = await deps.service.describe();

    if (
        service.desiredCount === 0 &&
        (await deps.state.recordScaleUp(now, new Date(now.getTime() - concurrentWakeWindowMs)))
    ) {
        await startService(deps, now, trigger, requestedBy);
        return { statusCode: 202, body: { status: "starting", startedAt: now.toISOString() } };
    }

    const { scaledUpAt } = await deps.state.get();
    const latestStart = latest(scaledUpAt, service.deployedAt);
    const startedAt =
        latestStart && latestStart.getTime() > now.getTime() - startTimeWindowMs
            ? latestStart
            : undefined;

    return {
        statusCode: 202,
        body: { status: "starting", startedAt: startedAt?.toISOString() ?? null },
    };
};

/**
 * Starts the service after `recordScaleUp` claimed the start at `now`. If ECS refuses, the claim is released, so
 * the next wake tries again instead of reporting a start that never happened.
 */
const startService = async (
    deps: WakeDeps,
    now: Date,
    trigger: Trigger,
    requestedBy: string | undefined,
): Promise<void> => {
    try {
        await deps.service.setDesiredCount(1);
    } catch (error) {
        await deps.state.clearScaleUp(now);
        throw error;
    }

    log("Scaled service up", { scaledUpAt: now.toISOString(), trigger, requestedBy });

    try {
        await deps.state.addHistory({ at: now, action: "scale-up", trigger, requestedBy });
    } catch (error) {
        // The service did start, so the answer stays 202: a 503 here would fail a deploy that worked.
        console.error("Recording the scale-up in the history failed", error);
    }
};

const decodeClaims = (event: ALBEvent): Record<string, unknown> | undefined => {
    const token = getHeader(event, "authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const payload = token?.split(".")[1];

    if (!payload) {
        return undefined;
    }

    try {
        return JSON.parse(Buffer.from(payload, "base64url").toString("utf-8")) as Record<
            string,
            unknown
        >;
    } catch {
        return undefined;
    }
};

const stringClaim = (claims: Record<string, unknown>, name: string): string | undefined => {
    const value = claims[name];
    return typeof value === "string" ? value : undefined;
};

/**
 * Reads who made the request from the bearer token's payload. The ALB already validated the token, so it isn't
 * verified here. Cognito access tokens carry the user name in `username`; other issuers, like Auth0, only have `sub`.
 */
export const requestingUser = (event: ALBEvent): string | undefined => {
    const claims = decodeClaims(event);

    if (!claims) {
        return undefined;
    }

    return stringClaim(claims, "username") ?? stringClaim(claims, "sub");
};

const latest = (...dates: (Date | undefined)[]): Date | undefined =>
    dates.reduce<Date | undefined>(
        (result, date) => (date && (!result || date > result) ? date : result),
        undefined,
    );
