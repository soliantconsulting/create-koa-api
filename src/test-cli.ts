#!/usr/bin/env node

import { fileURLToPath } from "node:url";
import {
    type AwsEnvContext,
    createPnpmVersionTask,
    type DeployRoleContext,
    type ProjectContext,
    runPipeline,
} from "@soliantconsulting/starter-lib";
import { allFeatures, type FeaturesContext } from "./tasks/features.js";
import type { JwtValidationContext } from "./tasks/jwt-validation.js";
import type { StagingDomainContext } from "./tasks/staging-domain.js";
import { synthTask } from "./tasks/synth.js";
import type { ZoomErrorNotificationsContext } from "./tasks/zoom-error-notifications.js";

type BaseContext = ProjectContext &
    AwsEnvContext &
    DeployRoleContext &
    FeaturesContext &
    JwtValidationContext &
    StagingDomainContext &
    ZoomErrorNotificationsContext;

/**
 * Set `TEST_SYNTH_JWT_VALIDATION=off` to render a project without JWT validation.
 */
const jwtValidation: JwtValidationContext["jwtValidation"] =
    process.env.TEST_SYNTH_JWT_VALIDATION === "off"
        ? null
        : {
              issuer: "https://example.auth0.com/",
              jwksEndpoint: "https://example.auth0.com/.well-known/jwks.json",
              audienceClaim: "aud",
              audienceFormat: "single-string",
              audiences: ["https://api.example.com"],
          };

/**
 * Every feature the CLI would offer by default. Set `TEST_SYNTH_FEATURES` to a comma-separated list
 * (empty for none) to render and synthesize another combination, e.g.
 * `TEST_SYNTH_FEATURES=scale-to-zero pnpm test-synth`.
 */
const parseFeatures = (): FeaturesContext["features"] => {
    const requested = process.env.TEST_SYNTH_FEATURES?.split(",").filter(Boolean);

    if (requested === undefined) {
        // Like the features prompt, scale-to-zero needs JWT validation.
        return allFeatures.filter((feature) => jwtValidation || feature !== "scale-to-zero");
    }

    const unknown = requested.filter(
        (feature) => !(allFeatures as readonly string[]).includes(feature),
    );

    if (unknown.length > 0) {
        throw new Error(`Unknown features in TEST_SYNTH_FEATURES: ${unknown.join(", ")}`);
    }

    if (!jwtValidation && requested.includes("scale-to-zero")) {
        throw new Error("scale-to-zero needs JWT validation, unset TEST_SYNTH_JWT_VALIDATION");
    }

    return requested as FeaturesContext["features"];
};

const features = parseFeatures();

await runPipeline({
    packageName: "@soliantconsulting/create-koa-api",
    tasks: [createPnpmVersionTask("10.0.0"), synthTask],
    baseContext: {
        project: {
            name: "test-synth",
            title: "Test Synth",
            path: fileURLToPath(new URL("../test-synth", import.meta.url)),
        },
        awsEnv: {
            accountId: "123456789",
            region: "us-east-1",
        },
        deployRole: {
            arn: "arn://unknown",
        },
        stagingDomain: {
            certificateArn: "arn://example",
        },
        features,
        jwtValidation,
        zoomErrorNotifications: {
            stagingSecretArn: "arn://unknown/staging",
            productionSecretArn: "arn://unknown/production",
        },
    } satisfies BaseContext,
});
