import { type AccessLogEntry, isLegitRequest, parseAccessLogLine } from "./access-log.js";
import { log } from "./log.js";
import type { AccessLogSource, EcsService, ScaleStateStore } from "./ports.js";

export type ScaleDownDeps = {
    service: EcsService;
    state: ScaleStateStore;
    accessLogs: AccessLogSource;
    targetGroupArn: string;
    now?: () => Date;
};

export type ScaleDownResult =
    | { action: "none"; reason: "already-scaled-down" | "recently-started" | "has-traffic" }
    | { action: "scaled-down"; entriesChecked: number };

/**
 * Requests from the last few minutes may not be in a delivered access log file yet, since ALB delivers them every
 * 5 minutes. That is accepted: the scale-down runs at night, and a user it stops can wake the service again.
 */
const lookbackMs = 24 * 60 * 60 * 1000;

/**
 * A service started this recently is left alone, so the daily run doesn't stop a container someone just woke or
 * deployed before anyone could use it.
 */
const recentStartMs = 60 * 60 * 1000;

const isAfter = (date: Date | undefined, cutoff: Date): boolean =>
    date !== undefined && date > cutoff;

/**
 * The first legit request, or the number of entries checked when there was none.
 */
type TrafficScan = { found: AccessLogEntry } | { entriesChecked: number };

/**
 * Scans the access logs for a legit request since `since`.
 *
 * @returns the first legit request, or the number of entries checked when there was none.
 */
const findTraffic = async (deps: ScaleDownDeps, since: Date, now: Date): Promise<TrafficScan> => {
    let entriesChecked = 0;

    for await (const line of deps.accessLogs.linesSince(since, now)) {
        const entry = parseAccessLogLine(line);

        if (!entry) {
            continue;
        }

        entriesChecked += 1;

        if (entry.time >= since && isLegitRequest(entry, deps.targetGroupArn)) {
            return { found: entry };
        }
    }

    return { entriesChecked };
};

/**
 * Why the service must keep running regardless of traffic, if it must.
 */
const keepRunningReason = async (
    deps: ScaleDownDeps,
    recentStartCutoff: Date,
): Promise<"already-scaled-down" | "recently-started" | undefined> => {
    const service = await deps.service.describe();

    if (service.desiredCount === 0) {
        log("Service is already scaled down");
        return "already-scaled-down";
    }

    const { scaledUpAt } = await deps.state.get();

    if (isAfter(scaledUpAt, recentStartCutoff) || isAfter(service.deployedAt, recentStartCutoff)) {
        log("Service started less than an hour ago, leaving it running", {
            scaledUpAt: scaledUpAt?.toISOString(),
            deployedAt: service.deployedAt?.toISOString(),
        });
        return "recently-started";
    }

    return undefined;
};

/**
 * Runs daily. Scales the ECS service to zero when nothing but scanners, health checks and CORS preflights reached
 * it in the last 24 hours.
 */
export const createScaleDownHandler =
    (deps: ScaleDownDeps) => async (): Promise<ScaleDownResult> => {
        const now = deps.now?.() ?? new Date();
        const recentStartCutoff = new Date(now.getTime() - recentStartMs);
        const reason = await keepRunningReason(deps, recentStartCutoff);

        if (reason) {
            return { action: "none", reason };
        }

        const startedAt = Date.now();
        const traffic = await findTraffic(deps, new Date(now.getTime() - lookbackMs), now);
        const elapsedMs = Date.now() - startedAt;

        if ("found" in traffic) {
            log("Found traffic in the last 24 hours, leaving the service running", {
                method: traffic.found.method,
                path: traffic.found.path,
                time: traffic.found.time.toISOString(),
                elapsedMs,
            });
            return { action: "none", reason: "has-traffic" };
        }

        // Reading the logs can take minutes, in which a deploy may have started the service again. A wake while the
        // service runs writes nothing, so it isn't seen here: like a request too recent to be in the logs, that user
        // can wake the service again.
        const reasonAfterScan = await keepRunningReason(deps, recentStartCutoff);

        if (reasonAfterScan) {
            return { action: "none", reason: reasonAfterScan };
        }

        await deps.service.setDesiredCount(0);

        // The service did stop, so a failed write is only logged. Failing would make EventBridge retry, and the
        // retry would find the service already scaled down and record nothing either.
        try {
            await deps.state.recordScaleDown(now);
        } catch (error) {
            console.error("Recording the scale-down failed", error);
        }

        try {
            await deps.state.addHistory({
                at: now,
                action: "scale-down",
                trigger: "schedule",
                entriesChecked: traffic.entriesChecked,
            });
        } catch (error) {
            console.error("Recording the scale-down in the history failed", error);
        }

        log("No traffic in the last 24 hours, scaled service down", { ...traffic, elapsedMs });
        return { action: "scaled-down", entriesChecked: traffic.entriesChecked };
    };
