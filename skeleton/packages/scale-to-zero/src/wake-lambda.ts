import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { ECSClient } from "@aws-sdk/client-ecs";
import { ElasticLoadBalancingV2Client } from "@aws-sdk/client-elastic-load-balancing-v2";
import type { ALBEvent, ALBResult } from "aws-lambda";
import { createEcsService, createScaleStateStore, createTargetGroup, requireEnv } from "./aws.js";
import {
    createDeployWakeHandler,
    createWakeHandler,
    type DeployWakeEvent,
    type WakeDeps,
    type WakeResponseBody,
} from "./wake.js";

const deps: WakeDeps = {
    service: createEcsService(
        new ECSClient({}),
        requireEnv("CLUSTER_NAME"),
        requireEnv("TARGET_GROUP_ARN"),
    ),
    targetGroup: createTargetGroup(
        new ElasticLoadBalancingV2Client({}),
        requireEnv("TARGET_GROUP_ARN"),
    ),
    state: createScaleStateStore(new DynamoDBClient({}), requireEnv("TABLE_NAME")),
    allowedOrigins: requireEnv("ALLOWED_ORIGINS").split(","),
};

const wakeHandler = createWakeHandler(deps);
const deployWakeHandler = createDeployWakeHandler(deps);

/**
 * Invoked by the ALB for `/wake`, and directly by the deploy pipeline.
 */
export const handler = async (
    event: ALBEvent | DeployWakeEvent,
): Promise<ALBResult | WakeResponseBody> => {
    // A direct invocation can send any JSON, including null or a bare string.
    if (typeof event === "object" && event !== null) {
        if ("requestContext" in event) {
            return wakeHandler(event);
        }

        if (event.source === "deploy") {
            return deployWakeHandler(event);
        }
    }

    throw new Error("Unknown event: expected an ALB request or a deploy wake");
};
