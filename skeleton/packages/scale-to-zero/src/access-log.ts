/**
 * Parses ALB access log lines.
 *
 * @see https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-access-logs.html#access-log-entry-syntax
 */

export type AccessLogEntry = {
    time: Date;
    targetStatusCode: string;
    method: string;
    path: string;
    targetGroupArn: string;
};

const fieldIndex = {
    time: 1,
    targetStatusCode: 9,
    request: 12,
    targetGroupArn: 16,
} as const;

/**
 * Reads the quoted field starting at `start` (the opening quote), unescaping `\"`.
 *
 * @returns the value and the index after the closing quote.
 */
const readQuoted = (line: string, start: number): [string, number] => {
    let value = "";
    let index = start + 1;

    while (index < line.length && line[index] !== '"') {
        if (line[index] === "\\" && index + 1 < line.length) {
            index += 1;
        }

        value += line[index];
        index += 1;
    }

    return [value, index + 1];
};

/**
 * Reads the unquoted field starting at `start`.
 *
 * @returns the value and the index after it.
 */
const readUnquoted = (line: string, start: number): [string, number] => {
    const space = line.indexOf(" ", start);
    const end = space === -1 ? line.length : space;
    return [line.slice(start, end), end];
};

/**
 * Splits a log line on spaces, keeping double-quoted fields together and unquoting them.
 */
export const splitAccessLogLine = (line: string): string[] => {
    const fields: string[] = [];
    let index = 0;

    while (index < line.length) {
        if (line[index] === " ") {
            index += 1;
            continue;
        }

        const [value, next] =
            line[index] === '"' ? readQuoted(line, index) : readUnquoted(line, index);
        fields.push(value);
        index = next;
    }

    return fields;
};

const parsePath = (url: string): string => {
    try {
        return new URL(url).pathname;
    } catch {
        return url;
    }
};

export const parseAccessLogLine = (line: string): AccessLogEntry | undefined => {
    if (line.trim() === "") {
        return undefined;
    }

    const fields = splitAccessLogLine(line);

    if (fields.length <= fieldIndex.targetGroupArn) {
        return undefined;
    }

    const time = new Date(fields[fieldIndex.time] ?? "");

    if (Number.isNaN(time.getTime())) {
        return undefined;
    }

    // "GET https://api.example.com:443/me?x=1 HTTP/2.0", or "- - - " when the request couldn't be parsed.
    const [method = "-", url = "-"] = (fields[fieldIndex.request] ?? "").split(" ");

    return {
        time,
        targetStatusCode: fields[fieldIndex.targetStatusCode] ?? "-",
        method,
        path: parsePath(url),
        targetGroupArn: fields[fieldIndex.targetGroupArn] ?? "-",
    };
};

const ignoredPaths = new Set(["/health"]);

/**
 * Path prefixes the ALB forwards without JWT validation (`unauthenticatedPathPatterns` in the API stack), which
 * scanners probe daily, e.g. `/.well-known/security.txt`. Add a prefix here when you add a pattern there that only
 * scanners would hit; leave out paths like webhooks whose traffic should keep the service running.
 */
const ignoredPathPrefixes = ["/.well-known/"];

/**
 * Whether a request counts as someone using the app: it reached a container in the ECS target group, and it isn't
 * a CORS preflight, a health check or an unauthenticated path scanners probe. Requests the ALB rejected (failed
 * JWT validation) never reach a target, so scanners elsewhere don't count.
 */
export const isLegitRequest = (entry: AccessLogEntry, targetGroupArn: string): boolean =>
    entry.targetGroupArn === targetGroupArn &&
    entry.targetStatusCode !== "-" &&
    entry.method !== "OPTIONS" &&
    !ignoredPaths.has(entry.path) &&
    !ignoredPathPrefixes.some((prefix) => entry.path.startsWith(prefix));
