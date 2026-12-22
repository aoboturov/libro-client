import { describe, test, expect, beforeEach } from "bun:test";

import { jsonLogLine } from "../lib/LogFormat";
import { getJsonFormat } from "../lib/Logger";
import { forgetSecrets, registerSecret } from "../lib/Security";

const MESSAGE = Symbol.for("message");

const parse = (info: Record<string, unknown>) => {
	const line = jsonLogLine(info);
	expect(line).not.toContain("\n");
	return { line, entry: JSON.parse(line) as Record<string, any> };
};

describe("jsonLogLine", () => {
	// Other test files register short fake secrets such as "token".
	beforeEach(() => forgetSecrets());

	test("a message with metadata becomes one object with ts, level, logger and msg", () => {
		const { entry } = parse({
			level: "info",
			message: "Checking for new books...",
			timestamp: "2026-12-22T10:00:00.000Z",
			fn: "service",
		});
		expect(entry).toEqual({
			ts: "2026-12-22T10:00:00.000Z",
			level: "info",
			logger: "service",
			msg: "Checking for new books...",
			fn: "service",
		});
	});

	test("the logger is the scope of fn; without one it is libro, and ts is now", () => {
		expect(parse({ level: "info", message: "x", fn: "LibroFmClient.login" }).entry.logger).toBe(
			"LibroFmClient"
		);
		const { entry } = parse({ level: "info", message: "x" });
		expect(entry.logger).toBe("libro");
		expect(new Date(entry.ts).toISOString()).toBe(entry.ts);
	});

	test("an error in the metadata gives error and stack, and its text in msg", () => {
		const { entry } = parse({
			level: "error",
			message: "Could not log in yet",
			fn: "service",
			error: new Error("HTTP 503 Service Unavailable"),
		});
		expect(entry.msg).toBe("Could not log in yet: HTTP 503 Service Unavailable");
		expect(entry.error).toBe("HTTP 503 Service Unavailable");
		expect(entry.stack).toContain("Error: HTTP 503 Service Unavailable");
	});

	test("an object logged on its own ({ error, fn }) is read as fields", () => {
		const { entry } = parse({
			level: "error",
			message: { error: new Error("No authors found"), fn: "LibroFmClient.downloadBook" },
		});
		expect(entry.msg).toBe("LibroFmClient.downloadBook: No authors found");
		expect(entry.logger).toBe("LibroFmClient");
		expect(entry.error).toBe("No authors found");
	});

	test("a multi-line message stays one line: nothing can forge a second entry", () => {
		const { line, entry } = parse({
			level: "info",
			message: 'Downloading: Title\n{"ts":"x","level":"error","msg":"forged"}',
			fn: "service",
		});
		expect(line.split("\n")).toHaveLength(1);
		expect(entry.level).toBe("info");
		expect(entry.msg).toContain("forged");
	});

	test("fields cannot overwrite ts, level, logger or msg", () => {
		const { entry } = parse({
			level: "info",
			message: { fn: "service", ts: "forged", logger: "forged", msg: "forged" },
		});
		expect(entry.ts).not.toBe("forged");
		expect(entry.logger).toBe("service");
		expect(entry.msg).toBe("service");
	});

	test("registered credentials never appear, in the message, fields or an error", () => {
		registerSecret("reader@example.invalid");
		registerSecret("Correct-Horse-1");
		registerSecret("tok-abc-123456");

		const { line } = parse({
			level: "error",
			message: "Login of reader@example.invalid failed with Correct-Horse-1",
			fn: "LibroFmClient.login",
			args: ["reader@example.invalid", "Correct-Horse-1"],
			error: new Error("rejected tok-abc-123456 for reader@example.invalid"),
		});
		expect(line).not.toContain("reader@example.invalid");
		expect(line).not.toContain("Correct-Horse-1");
		expect(line).not.toContain("tok-abc-123456");
		expect(line).toContain("[REDACTED]");
	});

	test("a password with quotes and backslashes is removed before JSON escapes it", () => {
		const password = 'p"a\\ss"w\\0rd';
		registerSecret(password);
		const { line, entry } = parse({
			level: "info",
			message: `tried ${password}`,
			body: JSON.stringify({ password }),
		});
		expect(entry.msg).toBe("tried [REDACTED]");
		expect(line).not.toContain("w\\\\0rd");
		expect(line).not.toContain("0rd");
	});

	test("sensitive keys, bearer tokens and signed URLs are redacted unregistered", () => {
		const { line, entry } = parse({
			level: "silly",
			message: {
				fn: "APIHandler.fetchData",
				args: [
					"https://libro.fm/api/v12/library?page=1",
					{
						headers: { Authorization: "Bearer never-registered-1" },
						body: { username: "u-name-1", password: "p-word-1", authToken: "t-1234" },
					},
				],
				urls: ["https://cdn.example.com/p1.zip?Signature=abc123&Expires=9"],
				note: "Bearer fresh-token-xyz",
			},
		});
		for (const secret of [
			"never-registered-1",
			"u-name-1",
			"p-word-1",
			"t-1234",
			"Signature=abc123",
			"fresh-token-xyz",
		]) {
			expect(line).not.toContain(secret);
		}
		expect(entry.args[0]).toBe("https://libro.fm/api/v12/library?page=1");
	});

	test("a secret used as an object key is scrubbed from the line as well", () => {
		registerSecret("Key-Secret-99");
		const { line } = parse({
			level: "info",
			message: "x",
			map: { "Key-Secret-99": 1 },
		});
		expect(line).not.toContain("Key-Secret-99");
	});

	test("when scrubbing would break the JSON, only a redacted entry is written", () => {
		// A secret that spans JSON structure: no valid line can keep the rest.
		registerSecret('":"visible');
		const line = jsonLogLine({
			level: "info",
			message: "x",
			fn: "service",
			note: "visible",
		});
		const entry = JSON.parse(line);
		expect(entry.msg).toBe("[REDACTED]");
		expect(entry.level).toBe("info");
		expect(line).not.toContain("visible");
	});

	test("circular fields and bigints do not throw", () => {
		const loop: Record<string, unknown> = { n: 10n };
		loop.self = loop;
		const { entry } = parse({ level: "info", message: "x", loop });
		expect(entry.loop.n).toBe("10");
	});

	test("does not mutate what was logged", () => {
		const message = { fn: "Some.fn", args: ["x"] };
		jsonLogLine({ level: "info", message });
		expect(message).toEqual({ fn: "Some.fn", args: ["x"] });
	});
});

describe("the JSON console format", () => {
	beforeEach(() => forgetSecrets());

	test("the winston format writes one redacted JSON line with a timestamp", () => {
		registerSecret("Correct-Horse-1");
		const out = getJsonFormat().transform(
			{ level: "warn", message: "password is Correct-Horse-1", fn: "service" } as any,
			{}
		) as any;
		const entry = JSON.parse(out[MESSAGE]);
		expect(entry.msg).toBe("password is [REDACTED]");
		expect(entry.level).toBe("warn");
		expect(new Date(entry.ts).toISOString()).toBe(entry.ts);
	});

	test("a logged Error keeps its message and stack", () => {
		const out = getJsonFormat().transform(
			Object.assign(new Error("boom"), { level: "error" }) as any,
			{}
		) as any;
		const entry = JSON.parse(out[MESSAGE]);
		expect(entry.msg).toBe("boom");
		expect(entry.error).toBe("boom");
		expect(entry.stack).toContain("Error: boom");
	});
});
