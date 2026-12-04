import { ListrEnquirerPromptAdapter } from "@listr2/prompt-adapter-enquirer";
import type { AwsEnvContext, ProjectContext } from "@soliantconsulting/starter-lib";
import type { ListrTask } from "listr2";

type Feature = "postgres" | "app-config" | "scale-to-zero";

export type FeaturesContext = {
    features: Feature[];
};

export const featuresTask: ListrTask<Partial<ProjectContext & AwsEnvContext & FeaturesContext>> = {
    title: "Select features",
    task: async (context, task): Promise<void> => {
        const prompt = task.prompt(ListrEnquirerPromptAdapter);
        context.features = await prompt.run<Feature[]>({
            type: "multiselect",
            message: "Features:",
            choices: [
                { message: "Postgres", name: "postgres" },
                { message: "AppConfig", name: "app-config" },
                // Needs the CDK stack, so only offered with an AWS environment.
                ...(context.awsEnv
                    ? [{ message: "Scale staging to zero when idle", name: "scale-to-zero" }]
                    : []),
            ],
        });
    },
};
