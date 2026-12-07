import { ListrEnquirerPromptAdapter } from "@listr2/prompt-adapter-enquirer";
import type { AwsEnvContext, ProjectContext } from "@soliantconsulting/starter-lib";
import type { ListrTask } from "listr2";
import type { JwtValidationContext } from "./jwt-validation.js";

export const allFeatures = ["postgres", "app-config", "scale-to-zero"] as const;

type Feature = (typeof allFeatures)[number];

export type FeaturesContext = {
    features: Feature[];
};

export const featuresTask: ListrTask<
    Partial<ProjectContext & AwsEnvContext & JwtValidationContext & FeaturesContext>
> = {
    title: "Select features",
    task: async (context, task): Promise<void> => {
        const prompt = task.prompt(ListrEnquirerPromptAdapter);
        context.features = await prompt.run<Feature[]>({
            type: "multiselect",
            message: "Features:",
            choices: [
                { message: "Postgres", name: "postgres" },
                { message: "AppConfig", name: "app-config" },
                // Needs the CDK stack, and JWT validation on the load balancer to keep scanners from
                // starting the service through the wake endpoint. Shown disabled without the latter, so
                // it's clear why it can't be picked.
                ...(context.awsEnv
                    ? [
                          {
                              message: "Scale staging to zero when idle",
                              name: "scale-to-zero",
                              ...(context.jwtValidation
                                  ? {}
                                  : { disabled: "(needs JWT validation on the load balancer)" }),
                          },
                      ]
                    : []),
            ],
        });
    },
};
