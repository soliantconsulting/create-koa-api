import { fileURLToPath } from "node:url";
import {
    type AwsEnvContext,
    createSynthTask,
    type ProjectContext,
} from "@soliantconsulting/starter-lib";
import type { FeaturesContext } from "./features.js";
import type { JwtValidationContext } from "./jwt-validation.js";
import type { ZoomErrorNotificationsContext } from "./zoom-error-notifications.js";

export const synthTask = createSynthTask(
    fileURLToPath(new URL("../../skeleton", import.meta.url)),
    {
        ignoreList: (
            context: Partial<
                AwsEnvContext &
                    ProjectContext &
                    ZoomErrorNotificationsContext &
                    FeaturesContext &
                    JwtValidationContext
            >,
        ) => {
            const list: string[] = [];

            if (!context.awsEnv) {
                list.push("packages/cdk");
                list.push("bitbucket-pipelines.yml.liquid");
            }

            if (!context.jwtValidation) {
                list.push("packages/cdk/src/jwt-validation-action.ts");
            }

            if (!context.features?.includes("postgres")) {
                list.push("docker-compose.yml");
                list.push("packages/api/src/mikro-orm.config.ts.liquid");
                list.push("packages/api/src/util/mikro-orm.ts");
            }

            if (!context.features?.includes("app-config")) {
                list.push("packages/app-config");
                list.push("packages/cdk/src/app-config.ts");
                list.push("dev-app-config.toml.dist");
            }

            if (!context.features?.includes("scale-to-zero")) {
                list.push("packages/scale-to-zero");
                list.push("packages/cdk/src/repo-root.ts");
                list.push("packages/cdk/src/scale-to-zero.ts");
                list.push("packages/cdk/src/wake-after-deploy.ts");
            }

            return list;
        },
    },
);
