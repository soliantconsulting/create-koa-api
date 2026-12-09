/**
 * Writes one JSON line to stdout, which Lambda forwards to CloudWatch Logs.
 */
export const log = (message: string, fields: Record<string, unknown> = {}): void => {
    process.stdout.write(`${JSON.stringify({ message, ...fields })}\n`);
};
