import { readFile } from "node:fs/promises";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";

/**
 * Starts a scaled-to-zero environment after a deploy, so the new version comes up right away. Reads the outputs
 * file `cdk deploy --outputs-file` wrote and invokes the `WakeFunctionName` of each stack that has one. Stacks
 * without scale-to-zero have no such output and are skipped.
 *
 * Usage: node dist/wake-after-deploy.js <outputs-file>
 */

const outputsFile = process.argv[2];

if (!outputsFile) {
    throw new Error("Usage: node dist/wake-after-deploy.js <outputs-file>");
}

const outputs = JSON.parse(await readFile(outputsFile, "utf-8")) as Record<
    string,
    Record<string, string>
>;
const functionNames = Object.values(outputs).flatMap((stackOutputs) =>
    stackOutputs.WakeFunctionName ? [stackOutputs.WakeFunctionName] : [],
);

if (functionNames.length === 0) {
    process.stdout.write("No deployed stack scales to zero, nothing to wake\n");
}

const pipelineUuid = process.env.BITBUCKET_PIPELINE_UUID;
const payload = JSON.stringify({
    source: "deploy",
    requestedBy: pipelineUuid ? `bitbucket-pipeline:${pipelineUuid}` : undefined,
});
const lambda = new LambdaClient({});

for (const functionName of functionNames) {
    const result = await lambda.send(
        new InvokeCommand({ FunctionName: functionName, Payload: payload }),
    );
    const response = result.Payload ? new TextDecoder().decode(result.Payload) : "";

    if (result.FunctionError) {
        throw new Error(`Waking ${functionName} failed: ${response}`);
    }

    process.stdout.write(`Woke ${functionName}: ${response}\n`);
}
