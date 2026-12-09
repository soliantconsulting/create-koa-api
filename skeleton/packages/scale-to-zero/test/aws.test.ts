import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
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
import {
    accessLogDayPrefixes,
    createAccessLogSource,
    createEcsService,
    createScaleStateStore,
    createTargetGroup,
} from "../src/aws.js";

const conditionFailed = () =>
    new ConditionalCheckFailedException({
        message: "The conditional request failed",
        $metadata: {},
    });

/**
 * A DynamoDB client that records every command and answers with `answer`.
 */
const fakeDynamoDb = (answer: (command: unknown) => unknown = () => ({})) => {
    const sent: unknown[] = [];
    const client = {
        send: async (command: unknown) => {
            sent.push(command);
            return answer(command);
        },
    } as unknown as DynamoDBClient;

    return { client, sent };
};

describe("createScaleStateStore claims", () => {
    const now = new Date("2026-11-20T15:00:00.000Z");
    const notBefore = new Date("2026-11-20T14:59:00.000Z");

    it("claims a scale-up only when none was recorded after notBefore", async () => {
        const { client, sent } = fakeDynamoDb();
        const store = createScaleStateStore(client, "table");

        assert.equal(await store.recordScaleUp(now, notBefore), true);

        assert.ok(sent[0] instanceof UpdateItemCommand);
        const { input } = sent[0];
        assert.deepEqual(input.Key, { pk: { S: "service" }, sk: { S: "state" } });
        assert.equal(input.UpdateExpression, "SET scaledUpAt = :now");
        assert.equal(
            input.ConditionExpression,
            "attribute_not_exists(scaledUpAt) OR scaledUpAt < :notBefore",
        );
        assert.deepEqual(input.ExpressionAttributeValues, {
            ":now": { S: "2026-11-20T15:00:00.000Z" },
            ":notBefore": { S: "2026-11-20T14:59:00.000Z" },
        });
    });

    it("reports a lost claim when the condition fails", async () => {
        const { client } = fakeDynamoDb(() => {
            throw conditionFailed();
        });
        const store = createScaleStateStore(client, "table");

        assert.equal(await store.recordScaleUp(now, notBefore), false);
    });

    it("rethrows other errors from the claim", async () => {
        const { client } = fakeDynamoDb(() => {
            throw new Error("ProvisionedThroughputExceededException");
        });
        const store = createScaleStateStore(client, "table");

        await assert.rejects(store.recordScaleUp(now, notBefore), /ProvisionedThroughput/);
    });

    it("releases only its own claim", async () => {
        const { client, sent } = fakeDynamoDb();
        const store = createScaleStateStore(client, "table");

        await store.clearScaleUp(now);

        assert.ok(sent[0] instanceof UpdateItemCommand);
        const { input } = sent[0];
        assert.equal(input.UpdateExpression, "REMOVE scaledUpAt");
        assert.equal(input.ConditionExpression, "scaledUpAt = :at");
        assert.deepEqual(input.ExpressionAttributeValues, {
            ":at": { S: "2026-11-20T15:00:00.000Z" },
        });
    });

    it("leaves a newer claim alone without failing", async () => {
        const { client } = fakeDynamoDb(() => {
            throw conditionFailed();
        });
        const store = createScaleStateStore(client, "table");

        await store.clearScaleUp(now);
    });

    it("rethrows other errors from releasing the claim", async () => {
        const { client } = fakeDynamoDb(() => {
            throw new Error("ProvisionedThroughputExceededException");
        });
        const store = createScaleStateStore(client, "table");

        await assert.rejects(store.clearScaleUp(now), /ProvisionedThroughput/);
    });
});

describe("createScaleStateStore state", () => {
    it("reads the recorded scale-up with a consistent read", async () => {
        const { client, sent } = fakeDynamoDb(() => ({
            Item: {
                pk: { S: "service" },
                sk: { S: "state" },
                scaledUpAt: { S: "2026-11-20T15:00:00.000Z" },
                scaledDownAt: { S: "2026-11-21T07:00:00.000Z" },
            },
        }));
        const store = createScaleStateStore(client, "table");

        assert.deepEqual(await store.get(), {
            scaledUpAt: new Date("2026-11-20T15:00:00.000Z"),
        });

        assert.ok(sent[0] instanceof GetItemCommand);
        const { input } = sent[0];
        assert.equal(input.TableName, "table");
        assert.deepEqual(input.Key, { pk: { S: "service" }, sk: { S: "state" } });
        assert.equal(input.ConsistentRead, true);
    });

    it("reads an empty state before the first scale event", async () => {
        const { client } = fakeDynamoDb(() => ({}));
        const store = createScaleStateStore(client, "table");

        assert.deepEqual(await store.get(), { scaledUpAt: undefined });
    });

    it("records a scale-down without touching the scale-up", async () => {
        const { client, sent } = fakeDynamoDb();
        const store = createScaleStateStore(client, "table");

        await store.recordScaleDown(new Date("2026-11-21T07:00:00.000Z"));

        assert.ok(sent[0] instanceof UpdateItemCommand);
        const { input } = sent[0];
        assert.deepEqual(input.Key, { pk: { S: "service" }, sk: { S: "state" } });
        assert.equal(input.UpdateExpression, "SET scaledDownAt = :now");
        assert.equal(input.ConditionExpression, undefined);
        assert.deepEqual(input.ExpressionAttributeValues, {
            ":now": { S: "2026-11-21T07:00:00.000Z" },
        });
    });
});

const apiTargetGroup = "arn:aws:elasticloadbalancing:us-east-1:1:targetgroup/api/1";

const service = (name: string, overrides: Partial<Service> = {}): Service => ({
    serviceArn: `arn:aws:ecs:us-east-1:1:service/cluster/${name}`,
    status: "ACTIVE",
    desiredCount: 1,
    runningCount: 1,
    loadBalancers: [{ targetGroupArn: apiTargetGroup }],
    deployments: [],
    ...overrides,
});

/**
 * An ECS client over a list of services: ListServices pages one ARN at a time, DescribeServices answers from the
 * list, and UpdateService is recorded.
 */
const fakeEcs = (services: Service[]) => {
    const updated: unknown[] = [];
    const described: string[][] = [];

    const send = async (command: unknown) => {
        if (command instanceof ListServicesCommand) {
            const index = Number(command.input.nextToken ?? "0");
            return {
                serviceArns: services[index] ? [services[index].serviceArn] : [],
                nextToken: index + 1 < services.length ? String(index + 1) : undefined,
            };
        }

        if (command instanceof DescribeServicesCommand) {
            const arns = command.input.services ?? [];
            described.push(arns);
            return { services: services.filter((s) => arns.includes(s.serviceArn ?? "")) };
        }

        if (command instanceof UpdateServiceCommand) {
            updated.push(command.input);
            return {};
        }

        throw new Error("Unexpected command");
    };

    return { client: { send } as unknown as ECSClient, updated, described, services };
};

describe("createEcsService", () => {
    it("finds the service forwarding from the target group among several", async () => {
        const ecs = fakeEcs([
            service("worker", { loadBalancers: [] }),
            service("old-api", { status: "INACTIVE" }),
            service("api", { desiredCount: 0 }),
        ]);
        const ecsService = createEcsService(ecs.client, "cluster", apiTargetGroup);

        assert.equal((await ecsService.describe()).desiredCount, 0);

        await ecsService.setDesiredCount(1);
        assert.deepEqual(ecs.updated, [
            {
                cluster: "cluster",
                service: "arn:aws:ecs:us-east-1:1:service/cluster/api",
                desiredCount: 1,
            },
        ]);
    });

    it("reads the deployment time from the PRIMARY deployment", async () => {
        const primaryAt = new Date("2026-11-20T14:00:00.000Z");
        const ecs = fakeEcs([
            service("api", {
                deployments: [
                    { status: "ACTIVE", createdAt: new Date("2026-11-19T10:00:00.000Z") },
                    { status: "PRIMARY", createdAt: primaryAt },
                ],
            }),
        ]);

        const state = await createEcsService(ecs.client, "cluster", apiTargetGroup).describe();

        assert.deepEqual(state.deployedAt, primaryAt);
    });

    it("caches the service and looks it up again once it is no longer active", async () => {
        const ecs = fakeEcs([service("api")]);
        const ecsService = createEcsService(ecs.client, "cluster", apiTargetGroup);

        await ecsService.describe();
        await ecsService.describe();
        // One lookup describing the listed services, then one describe of the cached ARN.
        assert.equal(ecs.described.length, 2);

        // The service is replaced: the cached one goes inactive and a new one takes the target group.
        ecs.services[0] = service("api", { status: "INACTIVE" });
        ecs.services.push(service("api-2"));

        // Setting the count without describing first still checks the cached service is active.
        await ecsService.setDesiredCount(0);
        await ecsService.setDesiredCount(1);

        assert.deepEqual(ecs.updated, [
            {
                cluster: "cluster",
                service: "arn:aws:ecs:us-east-1:1:service/cluster/api-2",
                desiredCount: 0,
            },
            {
                cluster: "cluster",
                service: "arn:aws:ecs:us-east-1:1:service/cluster/api-2",
                desiredCount: 1,
            },
        ]);
    });

    it("fails clearly when no active service uses the target group", async () => {
        const ecs = fakeEcs([service("worker", { loadBalancers: [] })]);

        await assert.rejects(
            createEcsService(ecs.client, "cluster", apiTargetGroup).describe(),
            /No active service in cluster cluster forwards from target group/,
        );
    });
});

describe("createTargetGroup", () => {
    it("counts only healthy targets", async () => {
        const sent: unknown[] = [];
        const client = {
            send: async (command: unknown) => {
                sent.push(command);
                return {
                    TargetHealthDescriptions: [
                        { TargetHealth: { State: "healthy" } },
                        { TargetHealth: { State: "initial" } },
                        { TargetHealth: { State: "draining" } },
                        { TargetHealth: { State: "unhealthy" } },
                    ],
                };
            },
        } as unknown as ElasticLoadBalancingV2Client;

        assert.equal(await createTargetGroup(client, apiTargetGroup).healthyCount(), 1);
        assert.ok(sent[0] instanceof DescribeTargetHealthCommand);
        assert.equal(sent[0].input.TargetGroupArn, apiTargetGroup);
    });
});

describe("accessLogDayPrefixes", () => {
    it("lists every UTC day from since to now", () => {
        assert.deepEqual(
            accessLogDayPrefixes(
                "api/AWSLogs/1/elasticloadbalancing/us-east-1/",
                new Date("2026-11-19T08:00:00.000Z"),
                new Date("2026-11-20T08:00:00.000Z"),
            ),
            [
                "api/AWSLogs/1/elasticloadbalancing/us-east-1/2026/11/19/",
                "api/AWSLogs/1/elasticloadbalancing/us-east-1/2026/11/20/",
            ],
        );
    });

    it("crosses month and year boundaries", () => {
        assert.deepEqual(
            accessLogDayPrefixes(
                "p/",
                new Date("2026-12-31T23:00:00.000Z"),
                new Date("2027-01-01T01:00:00.000Z"),
            ),
            ["p/2026/12/31/", "p/2027/01/01/"],
        );
    });
});

type FakeObject = { key: string; lastModified: string; lines: string[] };

/**
 * Answers ListObjectsV2 (one object per page, to exercise pagination) and GetObject, and records the downloads.
 */
const fakeS3 = (objects: FakeObject[]) => {
    const downloaded: string[] = [];

    const send = async (command: unknown) => {
        if (command instanceof ListObjectsV2Command) {
            const matching = objects.filter((object) =>
                object.key.startsWith(command.input.Prefix ?? ""),
            );
            const index = Number(command.input.ContinuationToken ?? "0");
            const object = matching[index];

            return {
                Contents: object
                    ? [{ Key: object.key, LastModified: new Date(object.lastModified) }]
                    : [],
                IsTruncated: index + 1 < matching.length,
                NextContinuationToken: (index + 1).toString(),
            };
        }

        if (command instanceof GetObjectCommand) {
            const object = objects.find((candidate) => candidate.key === command.input.Key);
            assert.ok(object);
            downloaded.push(object.key);

            return {
                Body: {
                    transformToByteArray: async () => gzipSync(object.lines.join("\n")),
                },
            };
        }

        throw new Error("Unexpected command");
    };

    return { client: { send } as unknown as S3Client, downloaded };
};

describe("createAccessLogSource", () => {
    const base = "api/AWSLogs/123/elasticloadbalancing/us-east-1/";
    const since = new Date("2026-11-19T08:00:00.000Z");
    const now = new Date("2026-11-20T08:00:00.000Z");
    const objects: FakeObject[] = [
        { key: `${base}2026/11/19/a.log.gz`, lastModified: "2026-11-19T07:55:00Z", lines: ["old"] },
        { key: `${base}2026/11/19/b.log.gz`, lastModified: "2026-11-19T12:00:00Z", lines: ["b"] },
        { key: `${base}2026/11/20/c.log.gz`, lastModified: "2026-11-20T01:00:00Z", lines: ["c"] },
        {
            key: `${base}2026/11/20/d.log.gz`,
            lastModified: "2026-11-20T07:00:00Z",
            lines: ["d1", "d2"],
        },
    ];

    it("reads files written since `since`, newest first", async () => {
        const { client, downloaded } = fakeS3(objects);
        const source = createAccessLogSource(client, "bucket", "api", "123", "us-east-1");
        const lines: string[] = [];

        for await (const line of source.linesSince(since, now)) {
            lines.push(line);
        }

        assert.deepEqual(lines, ["d1", "d2", "c", "b"]);
        assert.deepEqual(downloaded, [
            `${base}2026/11/20/d.log.gz`,
            `${base}2026/11/20/c.log.gz`,
            `${base}2026/11/19/b.log.gz`,
        ]);
    });

    it("downloads no further files once the caller stops", async () => {
        const { client, downloaded } = fakeS3(objects);
        const source = createAccessLogSource(client, "bucket", "api", "123", "us-east-1");

        for await (const line of source.linesSince(since, now)) {
            if (line === "d1") {
                break;
            }
        }

        assert.deepEqual(downloaded, [`${base}2026/11/20/d.log.gz`]);
    });
});

describe("createScaleStateStore", () => {
    it("writes history items under one partition, sorted by time, expiring after 28 days", async () => {
        const sent: unknown[] = [];
        const client = {
            send: async (command: unknown) => {
                sent.push(command);
                return {};
            },
        } as unknown as DynamoDBClient;
        const store = createScaleStateStore(client, "table");

        await store.addHistory({
            at: new Date("2026-11-20T15:00:00.000Z"),
            action: "scale-up",
            trigger: "wake",
            requestedBy: "kate",
        });
        await store.addHistory({
            at: new Date("2026-11-21T08:00:00.000Z"),
            action: "scale-down",
            trigger: "schedule",
            entriesChecked: 12,
        });

        assert.ok(sent.every((command) => command instanceof PutItemCommand));
        assert.deepEqual(
            sent.map((command) => (command as PutItemCommand).input.Item),
            [
                {
                    pk: { S: "history" },
                    sk: { S: "2026-11-20T15:00:00.000Z#scale-up" },
                    at: { S: "2026-11-20T15:00:00.000Z" },
                    action: { S: "scale-up" },
                    trigger: { S: "wake" },
                    expiresAt: { N: "1797606000" },
                    requestedBy: { S: "kate" },
                },
                {
                    pk: { S: "history" },
                    sk: { S: "2026-11-21T08:00:00.000Z#scale-down" },
                    at: { S: "2026-11-21T08:00:00.000Z" },
                    action: { S: "scale-down" },
                    trigger: { S: "schedule" },
                    expiresAt: { N: "1797667200" },
                    entriesChecked: { N: "12" },
                },
            ],
        );
    });
});
