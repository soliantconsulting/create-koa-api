import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { ECSClient } from "@aws-sdk/client-ecs";
import { S3Client } from "@aws-sdk/client-s3";
import {
    createAccessLogSource,
    createEcsService,
    createScaleStateStore,
    requireEnv,
} from "./aws.js";
import { createScaleDownHandler } from "./scale-down.js";

export const handler = createScaleDownHandler({
    service: createEcsService(
        new ECSClient({}),
        requireEnv("CLUSTER_NAME"),
        requireEnv("TARGET_GROUP_ARN"),
    ),
    state: createScaleStateStore(new DynamoDBClient({}), requireEnv("TABLE_NAME")),
    accessLogs: createAccessLogSource(
        new S3Client({}),
        requireEnv("ACCESS_LOG_BUCKET"),
        requireEnv("ACCESS_LOG_PREFIX"),
        requireEnv("ACCOUNT_ID"),
        requireEnv("AWS_REGION"),
    ),
    targetGroupArn: requireEnv("TARGET_GROUP_ARN"),
});
