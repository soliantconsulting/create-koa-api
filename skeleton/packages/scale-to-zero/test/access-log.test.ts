import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isLegitRequest, parseAccessLogLine, splitAccessLogLine } from "../src/access-log.js";
import { accessLogLine, ecsTargetGroupArn, wakeTargetGroupArn } from "./helpers.js";

const time = "2026-11-19T15:04:05.123456Z";

describe("splitAccessLogLine", () => {
    it("keeps quoted fields together and unescapes quotes inside them", () => {
        assert.deepEqual(splitAccessLogLine('h2 "GET /a HTTP/2.0" "say \\"hi\\"" -'), [
            "h2",
            "GET /a HTTP/2.0",
            'say "hi"',
            "-",
        ]);
    });
});

describe("parseAccessLogLine", () => {
    it("reads time, method, path, target status and target group", () => {
        assert.deepEqual(parseAccessLogLine(accessLogLine({ time, path: "/calls?page=2" })), {
            time: new Date(time),
            targetStatusCode: "200",
            method: "GET",
            path: "/calls",
            targetGroupArn: ecsTargetGroupArn,
        });
    });

    it("parses a user agent that contains quotes", () => {
        const entry = parseAccessLogLine(accessLogLine({ time, userAgent: 'curl "evil" 1.0' }));
        assert.equal(entry?.targetGroupArn, ecsTargetGroupArn);
    });

    it("ignores blank and truncated lines", () => {
        assert.equal(parseAccessLogLine(""), undefined);
        assert.equal(parseAccessLogLine("h2 2026-11-19T15:04:05Z app/x"), undefined);
    });

    it("handles a request the ALB couldn't parse", () => {
        const line = accessLogLine({ time }).replace(
            '"GET https://api.example.com:443/me HTTP/2.0"',
            '"- - - "',
        );
        assert.equal(parseAccessLogLine(line)?.method, "-");
    });
});

describe("isLegitRequest", () => {
    const legit = (options: Parameters<typeof accessLogLine>[0]) => {
        const entry = parseAccessLogLine(accessLogLine(options));
        assert.ok(entry);
        return isLegitRequest(entry, ecsTargetGroupArn);
    };

    it("counts a request that reached the container", () => {
        assert.equal(legit({ time }), true);
    });

    it("counts an app error, since a person still made the request", () => {
        assert.equal(legit({ time, elbStatusCode: "500", targetStatusCode: "500" }), true);
    });

    it("ignores a scanner the ALB rejected with 401", () => {
        assert.equal(
            legit({
                time,
                path: "/wp-login.php",
                elbStatusCode: "401",
                targetStatusCode: "-",
                targetGroupArn: "-",
            }),
            false,
        );
    });

    it("ignores CORS preflights", () => {
        assert.equal(legit({ time, method: "OPTIONS", targetStatusCode: "204" }), false);
    });

    it("ignores health checks", () => {
        assert.equal(legit({ time, path: "/health" }), false);
    });

    it("ignores scanners probing /.well-known/, which the ALB forwards without a JWT", () => {
        assert.equal(
            legit({ time, path: "/.well-known/security.txt", targetStatusCode: "404" }),
            false,
        );
    });

    it("ignores wake calls, which go to the Lambda target group", () => {
        assert.equal(legit({ time, path: "/wake", targetGroupArn: wakeTargetGroupArn }), false);
    });

    it("ignores requests that got a 503 because no container was running", () => {
        assert.equal(legit({ time, elbStatusCode: "503", targetStatusCode: "-" }), false);
    });
});
