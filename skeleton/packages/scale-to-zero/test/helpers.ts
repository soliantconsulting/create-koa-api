import type { ALBEvent } from "aws-lambda";
import type {
    AccessLogSource,
    EcsService,
    HistoryEntry,
    ScaleState,
    ScaleStateStore,
    ServiceState,
    TargetGroup,
} from "../src/ports.js";

export const ecsTargetGroupArn =
    "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/api-ecs/0123456789abcdef";
export const wakeTargetGroupArn =
    "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/api-wake/fedcba9876543210";

type AccessLogLineOptions = {
    time: string;
    method?: string;
    path?: string;
    elbStatusCode?: string;
    targetStatusCode?: string;
    targetGroupArn?: string;
    userAgent?: string;
};

/**
 * Builds an ALB access log line in the documented field order.
 */
export const accessLogLine = ({
    time,
    method = "GET",
    path = "/me",
    elbStatusCode = "200",
    targetStatusCode = "200",
    targetGroupArn = ecsTargetGroupArn,
    userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
}: AccessLogLineOptions): string => {
    const target = targetStatusCode === "-" ? "-" : "10.0.0.5:80";

    return [
        "h2",
        time,
        "app/api-staging/50dc6c495c0c9188",
        "203.0.113.10:51234",
        target,
        "0.001",
        targetStatusCode === "-" ? "-1" : "0.020",
        "0.000",
        elbStatusCode,
        targetStatusCode,
        "512",
        "1024",
        `"${method} https://api.example.com:443${path} HTTP/2.0"`,
        `"${userAgent.replaceAll('"', '\\"')}"`,
        "TLS_AES_128_GCM_SHA256",
        "TLSv1.3",
        targetGroupArn,
        '"Root=1-58337262-36d228ad5d99923122bbe354"',
        '"api.example.com"',
        '"arn:aws:acm:us-east-1:123456789012:certificate/12345678-1234-1234-1234-123456789012"',
        "0",
        time,
        targetStatusCode === "-" ? '"jwt-validation"' : '"jwt-validation,forward"',
        '"-"',
        '"-"',
        `"${target}"`,
        `"${targetStatusCode}"`,
        '"-"',
        '"-"',
        "TID_1234",
    ].join(" ");
};

/**
 * Builds an unsigned JWT with the given claims. The wake handler only decodes tokens the ALB already validated.
 */
export const fakeToken = (claims: Record<string, unknown>): string =>
    [{ alg: "RS256" }, claims]
        .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
        .concat("signature")
        .join(".");

export const albEvent = (
    httpMethod: string,
    headers: Record<string, string> = {},
    path = "/wake",
): ALBEvent => ({
    requestContext: { elb: { targetGroupArn: wakeTargetGroupArn } },
    httpMethod,
    path,
    queryStringParameters: {},
    headers,
    body: "",
    isBase64Encoded: false,
});

export class FakeEcsService implements EcsService {
    public desiredCountUpdates: number[] = [];

    public constructor(public state: ServiceState) {}

    public async describe(): Promise<ServiceState> {
        return { ...this.state };
    }

    public failUpdates = false;

    public async setDesiredCount(count: number): Promise<void> {
        if (this.failUpdates) {
            throw new Error("ThrottlingException");
        }

        this.desiredCountUpdates.push(count);
        this.state.desiredCount = count;
    }
}

export class FakeTargetGroup implements TargetGroup {
    public constructor(public healthy: number) {}

    public async healthyCount(): Promise<number> {
        return this.healthy;
    }
}

export class FakeScaleStateStore implements ScaleStateStore {
    public history: HistoryEntry[] = [];
    public scaledDownAt: Date | undefined;
    public failHistory = false;
    public failScaleDown = false;

    public constructor(public state: ScaleState = {}) {}

    public async addHistory(entry: HistoryEntry): Promise<void> {
        if (this.failHistory) {
            throw new Error("ProvisionedThroughputExceededException");
        }

        this.history.push(entry);
    }

    public async get(): Promise<ScaleState> {
        return { ...this.state };
    }

    public async recordScaleUp(now: Date, notBefore: Date): Promise<boolean> {
        if (this.state.scaledUpAt && this.state.scaledUpAt >= notBefore) {
            return false;
        }

        this.state.scaledUpAt = now;
        return true;
    }

    public async clearScaleUp(at: Date): Promise<void> {
        if (this.state.scaledUpAt?.getTime() === at.getTime()) {
            this.state.scaledUpAt = undefined;
        }
    }

    public async recordScaleDown(now: Date): Promise<void> {
        if (this.failScaleDown) {
            throw new Error("ProvisionedThroughputExceededException");
        }

        this.scaledDownAt = now;
    }
}

export class FakeAccessLogSource implements AccessLogSource {
    public requestedSince: Date | undefined;
    public linesYielded = 0;

    public constructor(private readonly lines: string[]) {}

    public async *linesSince(since: Date): AsyncIterable<string> {
        this.requestedSince = since;

        for (const line of this.lines) {
            this.linesYielded += 1;
            yield line;
        }
    }
}
