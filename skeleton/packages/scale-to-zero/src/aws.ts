import { gunzipSync } from "node:zlib";
import {
    type AttributeValue,
    ConditionalCheckFailedException,
    type DynamoDBClient,
    GetItemCommand,
    PutItemCommand,
    UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import {
    DescribeServicesCommand,
    type ECSClient,
    ListServicesCommand,
    type Service,
    UpdateServiceCommand,
} from "@aws-sdk/client-ecs";
import {
    DescribeTargetHealthCommand,
    type ElasticLoadBalancingV2Client,
} from "@aws-sdk/client-elastic-load-balancing-v2";
import { GetObjectCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import type {
    AccessLogSource,
    EcsService,
    HistoryEntry,
    ScaleStateStore,
    ServiceState,
    TargetGroup,
} from "./ports.js";

export const requireEnv = (name: string): string => {
    const value = process.env[name];

    if (!value) {
        throw new Error(`Environment variable ${name} is not set`);
    }

    return value;
};

/**
 * DescribeServices accepts at most this many services per call.
 */
const describeServicesBatchSize = 10;

const toServiceState = (service: Service): ServiceState => ({
    desiredCount: service.desiredCount ?? 0,
    deployedAt: service.deployments?.find((deployment) => deployment.status === "PRIMARY")
        ?.createdAt,
});

/**
 * The service is the active one in the cluster whose load balancer forwards to `targetGroupArn`. Passing the service
 * name in from CDK would create a dependency cycle: the ECS service depends on every rule of its ALB listener,
 * including the rule that forwards `/wake` to the wake function.
 *
 * The service's ARN is cached for the life of the Lambda container. Every call checks the cached service is still
 * active and looks it up again when it isn't, e.g. after it was replaced.
 */
export const createEcsService = (
    client: ECSClient,
    clusterName: string,
    targetGroupArn: string,
): EcsService => {
    let cachedServiceArn: string | undefined;

    const describeServices = async (serviceArns: string[]): Promise<Service[]> => {
        const result = await client.send(
            new DescribeServicesCommand({ cluster: clusterName, services: serviceArns }),
        );
        return result.services ?? [];
    };

    const listServiceArns = async (): Promise<string[]> => {
        const serviceArns: string[] = [];
        let nextToken: string | undefined;

        do {
            const page = await client.send(
                new ListServicesCommand({ cluster: clusterName, nextToken }),
            );
            serviceArns.push(...(page.serviceArns ?? []));
            nextToken = page.nextToken;
        } while (nextToken);

        return serviceArns;
    };

    const isTheService = (service: Service): boolean =>
        service.status === "ACTIVE" &&
        (service.loadBalancers ?? []).some((lb) => lb.targetGroupArn === targetGroupArn);

    const findService = async (): Promise<Service> => {
        const serviceArns = await listServiceArns();

        for (let start = 0; start < serviceArns.length; start += describeServicesBatchSize) {
            const services = await describeServices(
                serviceArns.slice(start, start + describeServicesBatchSize),
            );
            const service = services.find(isTheService);

            if (service) {
                return service;
            }
        }

        throw new Error(
            `No active service in cluster ${clusterName} forwards from target group ${targetGroupArn}`,
        );
    };

    const getService = async (): Promise<Service> => {
        if (cachedServiceArn) {
            const [cached] = await describeServices([cachedServiceArn]);

            if (cached && isTheService(cached)) {
                return cached;
            }

            cachedServiceArn = undefined;
        }

        const service = await findService();
        cachedServiceArn = service.serviceArn;
        return service;
    };

    return {
        async describe(): Promise<ServiceState> {
            return toServiceState(await getService());
        },

        async setDesiredCount(count: number): Promise<void> {
            await client.send(
                new UpdateServiceCommand({
                    cluster: clusterName,
                    service: (await getService()).serviceArn,
                    desiredCount: count,
                }),
            );
        },
    };
};

export const createTargetGroup = (
    client: ElasticLoadBalancingV2Client,
    targetGroupArn: string,
): TargetGroup => ({
    async healthyCount(): Promise<number> {
        const result = await client.send(
            new DescribeTargetHealthCommand({ TargetGroupArn: targetGroupArn }),
        );

        return (result.TargetHealthDescriptions ?? []).filter(
            (description) => description.TargetHealth?.State === "healthy",
        ).length;
    },
});

/**
 * The table holds the current state in one item, and one history item per scale event:
 *
 * - `pk = "service", sk = "state"`: `scaledUpAt`, `scaledDownAt`
 * - `pk = "history", sk = "<ISO time>#<action>"`: `action`, `trigger`, `at`, `expiresAt`, and `requestedBy` /
 *   `entriesChecked`
 *
 * Query `pk = "history"` to list the events in order.
 */
const stateKey = { pk: { S: "service" }, sk: { S: "state" } };

/**
 * History items hold user IDs, so DynamoDB deletes them after this long through the table's TTL attribute
 * `expiresAt`, like the access logs, which expire after 28 days.
 */
const historyRetentionMs = 28 * 24 * 60 * 60 * 1000;

const parseDate = (value: string | undefined): Date | undefined =>
    value === undefined ? undefined : new Date(value);

const historyItem = (entry: HistoryEntry): Record<string, AttributeValue> => {
    const at = entry.at.toISOString();

    return {
        pk: { S: "history" },
        sk: { S: `${at}#${entry.action}` },
        at: { S: at },
        action: { S: entry.action },
        trigger: { S: entry.trigger },
        // DynamoDB TTL takes the expiry in epoch seconds.
        expiresAt: { N: Math.floor((entry.at.getTime() + historyRetentionMs) / 1000).toString() },
        ...(entry.requestedBy ? { requestedBy: { S: entry.requestedBy } } : {}),
        ...(entry.entriesChecked === undefined
            ? {}
            : { entriesChecked: { N: entry.entriesChecked.toString() } }),
    };
};

export const createScaleStateStore = (
    client: DynamoDBClient,
    tableName: string,
): ScaleStateStore => ({
    async addHistory(entry: HistoryEntry): Promise<void> {
        await client.send(new PutItemCommand({ TableName: tableName, Item: historyItem(entry) }));
    },

    async get() {
        const result = await client.send(
            new GetItemCommand({ TableName: tableName, Key: stateKey, ConsistentRead: true }),
        );

        return {
            scaledUpAt: parseDate(result.Item?.scaledUpAt?.S),
        };
    },

    async recordScaleUp(now: Date, notBefore: Date): Promise<boolean> {
        try {
            await client.send(
                new UpdateItemCommand({
                    TableName: tableName,
                    Key: stateKey,
                    UpdateExpression: "SET scaledUpAt = :now",
                    // ISO 8601 timestamps in UTC compare correctly as strings.
                    ConditionExpression:
                        "attribute_not_exists(scaledUpAt) OR scaledUpAt < :notBefore",
                    ExpressionAttributeValues: {
                        ":now": { S: now.toISOString() },
                        ":notBefore": { S: notBefore.toISOString() },
                    },
                }),
            );
            return true;
        } catch (error) {
            if (error instanceof ConditionalCheckFailedException) {
                return false;
            }

            throw error;
        }
    },

    async clearScaleUp(at: Date): Promise<void> {
        try {
            await client.send(
                new UpdateItemCommand({
                    TableName: tableName,
                    Key: stateKey,
                    UpdateExpression: "REMOVE scaledUpAt",
                    // Leave a scale-up recorded by another wake in the meantime alone.
                    ConditionExpression: "scaledUpAt = :at",
                    ExpressionAttributeValues: { ":at": { S: at.toISOString() } },
                }),
            );
        } catch (error) {
            if (!(error instanceof ConditionalCheckFailedException)) {
                throw error;
            }
        }
    },

    async recordScaleDown(now: Date): Promise<void> {
        await client.send(
            new UpdateItemCommand({
                TableName: tableName,
                Key: stateKey,
                UpdateExpression: "SET scaledDownAt = :now",
                ExpressionAttributeValues: { ":now": { S: now.toISOString() } },
            }),
        );
    },
});

const utcDatePath = (date: Date): string =>
    [
        date.getUTCFullYear().toString(),
        (date.getUTCMonth() + 1).toString().padStart(2, "0"),
        date.getUTCDate().toString().padStart(2, "0"),
    ].join("/");

/**
 * Returns one prefix per UTC day from `since` to `now`, both inclusive.
 */
export const accessLogDayPrefixes = (basePrefix: string, since: Date, now: Date): string[] => {
    const prefixes: string[] = [];
    const day = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate()));

    while (day <= now) {
        prefixes.push(`${basePrefix}${utcDatePath(day)}/`);
        day.setUTCDate(day.getUTCDate() + 1);
    }

    return prefixes;
};

type LogObject = {
    key: string;
    lastModified: Date;
};

/**
 * Reads ALB access logs from S3. ALB writes gzipped files under
 * `<prefix>/AWSLogs/<account>/elasticloadbalancing/<region>/YYYY/MM/DD/`, one every 5 minutes per node.
 */
export const createAccessLogSource = (
    client: S3Client,
    bucketName: string,
    logPrefix: string,
    accountId: string,
    region: string,
): AccessLogSource => {
    const basePrefix = `${logPrefix}/AWSLogs/${accountId}/elasticloadbalancing/${region}/`;

    /**
     * Lists the keys of one day's files written at or after `since`, newest first.
     */
    const keysModifiedSince = async (prefix: string, since: Date): Promise<string[]> => {
        const objects: LogObject[] = [];
        let continuationToken: string | undefined;

        do {
            const page = await client.send(
                new ListObjectsV2Command({
                    Bucket: bucketName,
                    Prefix: prefix,
                    ContinuationToken: continuationToken,
                }),
            );

            for (const object of page.Contents ?? []) {
                if (object.Key && object.LastModified && object.LastModified >= since) {
                    objects.push({ key: object.Key, lastModified: object.LastModified });
                }
            }

            continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (continuationToken);

        return objects
            .sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime())
            .map((object) => object.key);
    };

    const readLines = async (key: string): Promise<string[]> => {
        const result = await client.send(new GetObjectCommand({ Bucket: bucketName, Key: key }));

        if (!result.Body) {
            return [];
        }

        // Staging writes small files, so reading each one whole keeps this simple.
        const bytes = await result.Body.transformToByteArray();
        return gunzipSync(bytes).toString("utf-8").split("\n");
    };

    return {
        // Newest first, since recent traffic is the likeliest. The caller stops iterating at the first legit
        // request, and files are only downloaded when the iteration reaches them.
        async *linesSince(since: Date, now: Date) {
            for (const prefix of accessLogDayPrefixes(basePrefix, since, now).reverse()) {
                for (const key of await keysModifiedSince(prefix, since)) {
                    yield* await readLines(key);
                }
            }
        },
    };
};
