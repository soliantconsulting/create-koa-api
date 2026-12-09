import path from "node:path";
import { Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import type { ICluster } from "aws-cdk-lib/aws-ecs";
import {
    ApplicationTargetGroup,
    type IApplicationTargetGroup,
} from "aws-cdk-lib/aws-elasticloadbalancingv2";
import { LambdaTarget } from "aws-cdk-lib/aws-elasticloadbalancingv2-targets";
import { Rule, Schedule } from "aws-cdk-lib/aws-events";
import { LambdaFunction } from "aws-cdk-lib/aws-events-targets";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Architecture, type IFunction, Runtime } from "aws-cdk-lib/aws-lambda";
import { NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import type { IBucket } from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";
import { repoRoot } from "./repo-root.js";

type ScaleToZeroProps = {
    /**
     * The cluster of the ECS service.
     */
    cluster: ICluster;
    /**
     * The target group of the ECS service. The functions find the service as the one forwarding from it.
     */
    targetGroup: IApplicationTargetGroup;
    accessLogBucket: IBucket;
    accessLogPrefix: string;
    /**
     * Origins the wake endpoint answers CORS requests for, or `["*"]` for any origin.
     */
    allowedOrigins: string[];
};

type FunctionProps = {
    timeout: Duration;
    environment: Record<string, string>;
};

/**
 * The only DynamoDB calls the functions make, see `createScaleStateStore` in the scale-to-zero package. The table is
 * kept as a record, so no deletes, batch writes or scans.
 */
const stateTableActions = ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:PutItem"];

/**
 * Lets the ECS service scale to zero: a wake function behind the ALB starts it on demand, and a daily function stops
 * it when the ALB access logs show no traffic for 24 hours. The caller routes `/wake` to `wakeTargetGroup`. The deploy
 * pipeline invokes `wakeFunction` directly after a deploy.
 *
 * The service's autoscaling minimum must be 0, otherwise Application Auto Scaling scales it right back up.
 */
export class ScaleToZero extends Construct {
    public readonly wakeTargetGroup: ApplicationTargetGroup;
    public readonly wakeFunction: IFunction;

    public constructor(scope: Construct, id: string, props: ScaleToZeroProps) {
        super(scope, id);

        // Holds the current scale state and a history of every scale-up and scale-down, see
        // `createScaleStateStore` in the scale-to-zero package. Retained so the history outlives the stack; history
        // items hold user IDs and expire after 28 days through `expiresAt`.
        const table = new Table(this, "StateTable", {
            partitionKey: { name: "pk", type: AttributeType.STRING },
            sortKey: { name: "sk", type: AttributeType.STRING },
            billingMode: BillingMode.PAY_PER_REQUEST,
            timeToLiveAttribute: "expiresAt",
            removalPolicy: RemovalPolicy.RETAIN,
        });

        // Nothing here may reference the ECS service itself: the service depends on every rule of its ALB listener,
        // including the one forwarding to the wake function, which would make a dependency cycle. The functions
        // find the service in the cluster by its target group instead.
        const commonEnvironment = {
            CLUSTER_NAME: props.cluster.clusterName,
            TARGET_GROUP_ARN: props.targetGroup.targetGroupArn,
            TABLE_NAME: table.tableName,
        };

        const serviceStatements = [
            new PolicyStatement({
                actions: ["ecs:ListServices"],
                resources: ["*"],
                conditions: { ArnEquals: { "ecs:cluster": props.cluster.clusterArn } },
            }),
            new PolicyStatement({
                actions: ["ecs:DescribeServices", "ecs:UpdateService"],
                resources: [
                    Stack.of(this).formatArn({
                        service: "ecs",
                        resource: "service",
                        resourceName: `${props.cluster.clusterName}/*`,
                    }),
                ],
            }),
        ];

        const wakeFunction = this.createFunction("WakeFunction", "wake-lambda.ts", {
            timeout: Duration.seconds(10),
            environment: {
                ...commonEnvironment,
                ALLOWED_ORIGINS: props.allowedOrigins.join(","),
            },
        });
        this.wakeFunction = wakeFunction;

        for (const statement of serviceStatements) {
            wakeFunction.addToRolePolicy(statement);
        }

        wakeFunction.addToRolePolicy(
            new PolicyStatement({
                // DescribeTargetHealth doesn't support resource-level permissions.
                actions: ["elasticloadbalancing:DescribeTargetHealth"],
                resources: ["*"],
            }),
        );
        table.grant(wakeFunction, ...stateTableActions);

        this.wakeTargetGroup = new ApplicationTargetGroup(this, "WakeTargetGroup", {
            targets: [new LambdaTarget(wakeFunction)],
        });

        const scaleDownFunction = this.createFunction("ScaleDownFunction", "scale-down-lambda.ts", {
            // Without traffic it reads every access log file of the last 24 hours, one after another.
            timeout: Duration.minutes(5),
            environment: {
                ...commonEnvironment,
                ACCESS_LOG_BUCKET: props.accessLogBucket.bucketName,
                ACCESS_LOG_PREFIX: props.accessLogPrefix,
                ACCOUNT_ID: Stack.of(this).account,
            },
        });

        for (const statement of serviceStatements) {
            scaleDownFunction.addToRolePolicy(statement);
        }

        table.grant(scaleDownFunction, ...stateTableActions);
        props.accessLogBucket.grantRead(scaleDownFunction);

        new Rule(this, "ScaleDownSchedule", {
            description:
                "Scales the API service to zero when it had no traffic in the last 24 hours",
            // 07:00 UTC: 2am Eastern standard time, 3am daylight saving time.
            schedule: Schedule.cron({ minute: "0", hour: "7" }),
            targets: [new LambdaFunction(scaleDownFunction)],
        });
    }

    private createFunction(id: string, entry: string, props: FunctionProps): NodejsFunction {
        return new NodejsFunction(this, id, {
            runtime: Runtime.NODEJS_24_X,
            architecture: Architecture.ARM_64,
            timeout: props.timeout,
            memorySize: 512,
            handler: "handler",
            projectRoot: repoRoot,
            depsLockFilePath: path.join(repoRoot, "pnpm-lock.yaml"),
            entry: path.join(repoRoot, "packages/scale-to-zero/src", entry),
            environment: {
                ...props.environment,
                NODE_OPTIONS: "--enable-source-maps",
            },
            logGroup: new LogGroup(this, `${id}Logs`, {
                retention: RetentionDays.ONE_MONTH,
                removalPolicy: RemovalPolicy.DESTROY,
            }),
            bundling: {
                minify: true,
                sourceMap: true,
                sourcesContent: false,
                target: "node24",
                format: OutputFormat.ESM,
                mainFields: ["module", "main"],
            },
        });
    }
}
