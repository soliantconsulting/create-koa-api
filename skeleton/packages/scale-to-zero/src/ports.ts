/**
 * The AWS calls the handlers need, kept behind small interfaces so the handlers can be tested without AWS.
 * The real implementations live in `aws.ts`.
 */

export type ServiceState = {
    desiredCount: number;
    /**
     * When the service's primary deployment was created. Used as the start time when the service was scaled up
     * by something other than the wake function, e.g. a CloudFormation deploy.
     */
    deployedAt: Date | undefined;
};

export type EcsService = {
    describe(): Promise<ServiceState>;
    setDesiredCount(count: number): Promise<void>;
};

export type TargetGroup = {
    healthyCount(): Promise<number>;
};

export type ScaleState = {
    scaledUpAt?: Date;
};

export type HistoryEntry = {
    at: Date;
    action: "scale-up" | "scale-down";
    /**
     * `wake`: the app's wake endpoint, `deploy`: the deploy pipeline, `schedule`: the daily scale-down.
     */
    trigger: "wake" | "deploy" | "schedule";
    /**
     * The user or pipeline whose wake request started the service.
     */
    requestedBy?: string;
    /**
     * The number of access log entries the scale-down checked.
     */
    entriesChecked?: number;
};

export type ScaleStateStore = {
    get(): Promise<ScaleState>;
    addHistory(entry: HistoryEntry): Promise<void>;
    /**
     * Records a scale-up at `now`, unless another scale-up was recorded after `notBefore`.
     *
     * @returns `false` when a concurrent wake already recorded a scale-up.
     */
    recordScaleUp(now: Date, notBefore: Date): Promise<boolean>;
    /**
     * Removes the scale-up recorded at `at`, after starting the service failed, so the next wake tries again.
     */
    clearScaleUp(at: Date): Promise<void>;
    recordScaleDown(now: Date): Promise<void>;
};

export type AccessLogSource = {
    /**
     * Yields the lines of every access log file written at or after `since`.
     */
    linesSince(since: Date, now: Date): AsyncIterable<string>;
};
