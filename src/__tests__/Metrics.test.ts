import { describe, test, expect, afterEach } from "bun:test";

import {
	Counter,
	METRICS_CONTENT_TYPE,
	Registry,
	createLibroMetrics,
	escapeLabelValue,
	isLoopback,
	startMetricsServer,
	type MetricsServer,
} from "../lib/Metrics";

describe("Registry", () => {
	test("renders families sorted by name and series by label set", () => {
		const registry = new Registry();
		registry.gauge("b_gauge", "A gauge.").set(2.5);
		const counter = registry.counter("a_total", "A counter.", ["result"]);
		counter.inc({ result: "ok" });
		counter.inc({ result: "error" }, 2);

		expect(registry.render()).toBe(
			[
				"# HELP a_total A counter.",
				"# TYPE a_total counter",
				'a_total{result="error"} 2',
				'a_total{result="ok"} 1',
				"# HELP b_gauge A gauge.",
				"# TYPE b_gauge gauge",
				"b_gauge 2.5",
				"",
			].join("\n")
		);
	});

	test("a label value cannot break out of its line", () => {
		expect(escapeLabelValue('a"b\\c\nd')).toBe('a\\"b\\\\c\\nd');
		const registry = new Registry();
		registry
			.counter("x_total", "Line one\nline two.", ["v"])
			.inc({ v: '"}\nevil_metric 1' });
		const lines = registry.render().trimEnd().split("\n");
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe("# HELP x_total Line one\\nline two.");
		expect(lines[2]).toBe('x_total{v="\\"}\\nevil_metric 1"} 1');
	});

	test("rejects bad names, undeclared labels, duplicates and decreasing counters", () => {
		const registry = new Registry();
		expect(() => registry.counter("bad name", "x")).toThrow("Invalid metric name");
		expect(() => registry.counter("ok_total", "x", ["__reserved"])).toThrow(
			"Invalid label name"
		);
		const counter = registry.counter("c_total", "x", ["stage"]);
		expect(() => registry.gauge("c_total", "x")).toThrow("already registered");
		expect(() => counter.inc({ other: "x" })).toThrow("expects labels");
		expect(() => counter.inc({ stage: "a" }, -1)).toThrow(RangeError);
		expect(() => new Counter("n_total", "x").inc(undefined, NaN)).toThrow(
			RangeError
		);
	});
});

describe("createLibroMetrics", () => {
	test("every series exists at 0 from the start", () => {
		const { registry } = createLibroMetrics();
		const text = registry.render();
		for (const line of [
			"libro_last_successful_sync_timestamp_seconds 0",
			"libro_last_scan_timestamp_seconds 0",
			'libro_scans_total{result="success"} 0',
			'libro_scans_total{result="error"} 0',
			"libro_books_downloaded_total 0",
			'libro_errors_total{stage="scan"} 0',
			'libro_errors_total{stage="download"} 0',
		]) {
			expect(text).toContain(`${line}\n`);
		}
	});

	test("a check that returns is a success and moves both timestamps", async () => {
		const m = createLibroMetrics({ now: () => 1000 });
		expect(await m.trackScan(async () => "books")).toBe("books");
		const text = m.registry.render();
		expect(text).toContain("libro_last_successful_sync_timestamp_seconds 1000\n");
		expect(text).toContain("libro_last_scan_timestamp_seconds 1000\n");
		expect(text).toContain('libro_scans_total{result="success"} 1\n');
		expect(text).toContain('libro_scans_total{result="error"} 0\n');
	});

	test("a check that throws is an error, rethrown, and leaves the last success alone", async () => {
		let t = 1000;
		const m = createLibroMetrics({ now: () => t });
		await m.trackScan(async () => undefined);
		t = 2000;
		const failure = new Error("HTTP 503");
		await expect(
			m.trackScan(async () => {
				throw failure;
			})
		).rejects.toBe(failure);
		const text = m.registry.render();
		expect(text).toContain("libro_last_successful_sync_timestamp_seconds 1000\n");
		expect(text).toContain("libro_last_scan_timestamp_seconds 2000\n");
		expect(text).toContain('libro_scans_total{result="error"} 1\n');
		expect(text).toContain('libro_errors_total{stage="scan"} 1\n');
	});

	test("downloads and download errors are counted", () => {
		const m = createLibroMetrics();
		m.recordDownload();
		m.recordDownload();
		m.recordDownloadError();
		const text = m.registry.render();
		expect(text).toContain("libro_books_downloaded_total 2\n");
		expect(text).toContain('libro_errors_total{stage="download"} 1\n');
	});
});

describe("isLoopback", () => {
	test("loopback addresses only", () => {
		for (const host of ["127.0.0.1", "127.1.2.3", "localhost", "::1", "[::1]"]) {
			expect(isLoopback(host)).toBe(true);
		}
		for (const host of ["0.0.0.0", "::", "192.168.1.5", "127.0.0.1.example.com"]) {
			expect(isLoopback(host)).toBe(false);
		}
	});
});

describe("metrics endpoint", () => {
	let server: MetricsServer | undefined;
	afterEach(() => {
		server?.stop();
		server = undefined;
	});

	const start = () => {
		const m = createLibroMetrics({ now: () => 42 });
		m.recordScanSuccess();
		server = startMetricsServer({
			port: 0,
			hostname: "127.0.0.1",
			registry: m.registry,
		});
		if (!server) throw new Error("the endpoint did not start");
		return `http://127.0.0.1:${server.port}`;
	};

	test("GET /metrics serves the exposition, uncached", async () => {
		const response = await fetch(`${start()}/metrics`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe(METRICS_CONTENT_TYPE);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		const text = await response.text();
		expect(text).toContain("libro_last_successful_sync_timestamp_seconds 42\n");
		expect(text).toContain("# TYPE libro_scans_total counter\n");
	});

	test("serves nothing but metric families: no version, paths or account data", async () => {
		const text = await (await fetch(`${start()}/metrics`)).text();
		for (const line of text.trimEnd().split("\n")) {
			expect(line).toMatch(/^(# (HELP|TYPE) libro_\w+ .+|libro_\w+(\{\w+="\w+"\})? \d+)$/);
		}
	});

	test("any other path is a 404, also one that only starts with /metrics", async () => {
		const base = start();
		for (const path of ["/", "/metrics/", "/metricsx", "/metrics/../etc/passwd", "/favicon.ico"]) {
			const response = await fetch(`${base}${path}`);
			expect(response.status).toBe(404);
			expect(await response.text()).toBe("Not Found\n");
		}
	});

	test("only GET is allowed", async () => {
		const base = start();
		for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
			const response = await fetch(`${base}/metrics`, { method, body: "x" });
			expect(response.status).toBe(405);
			expect(response.headers.get("allow")).toBe("GET");
		}
	});

	test("a large request body is refused", async () => {
		const response = await fetch(`${start()}/metrics`, {
			method: "POST",
			body: "x".repeat(64 * 1024),
		}).catch(() => undefined);
		// Refused with 413, or the connection is dropped: never accepted.
		if (response) expect([405, 413]).toContain(response.status);
	});

	test("a port that is taken does not throw: no endpoint, the service carries on", () => {
		start();
		const second = startMetricsServer({
			port: server!.port,
			hostname: "127.0.0.1",
		});
		expect(second).toBeUndefined();
	});
});
