import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import type { ALBResult } from "aws-lambda";
import { albEvent } from "./helpers.js";

type Handler = typeof import("../src/wake-lambda.js")["handler"];

describe("wake lambda", () => {
    let handler: Handler;

    before(async () => {
        // The module reads its configuration when it loads. None of the events below reach AWS.
        process.env.AWS_REGION = "us-east-1";
        process.env.CLUSTER_NAME = "cluster";
        process.env.TARGET_GROUP_ARN =
            "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/api-ecs/0123456789abcdef";
        process.env.TABLE_NAME = "table";
        process.env.ALLOWED_ORIGINS = "https://app.example.com";
        ({ handler } = await import("../src/wake-lambda.js"));
    });

    it("passes an ALB request to the wake handler", async () => {
        const result = (await handler(
            albEvent("OPTIONS", { origin: "https://app.example.com" }),
        )) as ALBResult;

        assert.equal(result.statusCode, 204);
        assert.equal(result.headers?.["Access-Control-Allow-Origin"], "https://app.example.com");
    });

    it("rejects an event that is neither an ALB request nor a deploy wake", async () => {
        for (const event of [null, "deploy", {}, { source: "schedule" }]) {
            await assert.rejects(
                handler(event as unknown as Parameters<Handler>[0]),
                /Unknown event/,
            );
        }
    });
});
