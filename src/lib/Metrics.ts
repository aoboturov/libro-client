/**
 * Prometheus metrics for the background service.
 *
 * A small registry of counters and gauges rendered as the text exposition
 * format 0.0.4, with no dependencies, and an HTTP endpoint that serves it.
 * Output is deterministic: families are sorted by name, series by label set.
 *
 * The endpoint has no authentication, so it is off unless
 * LIBROFM_METRICS_PORT is set and listens on 127.0.0.1 unless
 * LIBROFM_METRICS_HOST says otherwise. What it serves is counts and
 * timestamps only: no titles, ISBNs, account names, paths or versions. Keep
 * it that way: a label value must never come from the library or the config.
 */
import logger from "./Logger";

const fn = "metrics";

export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export type Labels = Readonly<Record<string, string>>;

/** Escape a label value: backslash, double quote and newline. */
export function escapeLabelValue(value: string): string {
	return value
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/\n/g, "\\n");
}

/** Escape HELP text: backslash and newline. */
function escapeHelp(help: string): string {
	return help.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function formatValue(value: number): string {
	if (Number.isNaN(value)) return "NaN";
	if (value === Infinity) return "+Inf";
	if (value === -Infinity) return "-Inf";
	return String(value);
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

abstract class Metric {
	/** Rendered label set (`{a="b"}` or empty) -> current value. */
	private readonly series = new Map<string, number>();

	protected constructor(
		readonly name: string,
		readonly help: string,
		readonly type: "counter" | "gauge",
		readonly labelNames: readonly string[]
	) {
		if (!METRIC_NAME_RE.test(name)) {
			throw new Error(`Invalid metric name: ${name}`);
		}
		for (const label of labelNames) {
			if (!LABEL_NAME_RE.test(label) || label.startsWith("__")) {
				throw new Error(`Invalid label name: ${label}`);
			}
		}
		// A metric without labels has exactly one series; expose it from the start.
		if (labelNames.length === 0) this.series.set("", 0);
	}

	/** Render a label set, validating it against the declared label names. */
	private key(labels: Labels = {}): string {
		const given = Object.keys(labels);
		if (
			given.length !== this.labelNames.length ||
			!this.labelNames.every((l) => Object.hasOwn(labels, l))
		) {
			throw new Error(
				`${this.name} expects labels [${this.labelNames.join(", ")}], got [${given.join(", ")}]`
			);
		}
		if (this.labelNames.length === 0) return "";
		const pairs = this.labelNames.map(
			(l) => `${l}="${escapeLabelValue(String(labels[l]))}"`
		);
		return `{${pairs.join(",")}}`;
	}

	/** Create the series at 0 if it does not exist yet. */
	init(labels?: Labels): this {
		const key = this.key(labels);
		if (!this.series.has(key)) this.series.set(key, 0);
		return this;
	}

	/** Current value of a series, or undefined if it does not exist. */
	get(labels?: Labels): number | undefined {
		return this.series.get(this.key(labels));
	}

	protected write(labels: Labels | undefined, value: number) {
		this.series.set(this.key(labels), value);
	}

	protected read(labels: Labels | undefined): number {
		return this.series.get(this.key(labels)) ?? 0;
	}

	render(): string {
		const lines = [
			`# HELP ${this.name} ${escapeHelp(this.help)}`,
			`# TYPE ${this.name} ${this.type}`,
		];
		for (const key of [...this.series.keys()].sort(byText)) {
			lines.push(`${this.name}${key} ${formatValue(this.series.get(key)!)}`);
		}
		return lines.join("\n");
	}
}

/** Monotonically increasing value. */
export class Counter extends Metric {
	constructor(name: string, help: string, labelNames: readonly string[] = []) {
		super(name, help, "counter", labelNames);
	}

	inc(labels?: Labels, by: number = 1): void {
		if (!Number.isFinite(by) || by < 0) {
			throw new RangeError(`${this.name}: counters can only increase`);
		}
		this.write(labels, this.read(labels) + by);
	}
}

/** Value that can go up and down. */
export class Gauge extends Metric {
	constructor(name: string, help: string, labelNames: readonly string[] = []) {
		super(name, help, "gauge", labelNames);
	}

	set(value: number, labels?: Labels): void {
		this.write(labels, value);
	}
}

export class Registry {
	private readonly metrics = new Map<string, Counter | Gauge>();

	private add<T extends Counter | Gauge>(metric: T): T {
		if (this.metrics.has(metric.name)) {
			throw new Error(`Metric already registered: ${metric.name}`);
		}
		this.metrics.set(metric.name, metric);
		return metric;
	}

	counter(name: string, help: string, labelNames: readonly string[] = []) {
		return this.add(new Counter(name, help, labelNames));
	}

	gauge(name: string, help: string, labelNames: readonly string[] = []) {
		return this.add(new Gauge(name, help, labelNames));
	}

	/** Prometheus text exposition, families sorted by name. */
	render(): string {
		const names = [...this.metrics.keys()].sort(byText);
		if (names.length === 0) return "";
		return names.map((n) => this.metrics.get(n)!.render()).join("\n") + "\n";
	}
}

export interface LibroMetricsOptions {
	registry?: Registry;
	/** Unix time in seconds; injectable for tests. */
	now?: () => number;
}

/**
 * The service's metrics. Each `record*` method is the single place that
 * decides which series move for an event, so it can be tested without
 * running the service.
 */
export function createLibroMetrics(options: LibroMetricsOptions = {}) {
	const registry = options.registry ?? new Registry();
	const now = options.now ?? (() => Date.now() / 1000);

	const lastSuccessfulSync = registry.gauge(
		"libro_last_successful_sync_timestamp_seconds",
		"Unix time a library check last completed with no error, whether or not it found new books. 0 until the first success."
	);
	const lastScan = registry.gauge(
		"libro_last_scan_timestamp_seconds",
		"Unix time the last library check finished, successful or not. 0 until the first check finishes."
	);
	const scans = registry.counter(
		"libro_scans_total",
		"Library checks finished, by result.",
		["result"]
	);
	const booksDownloaded = registry.counter(
		"libro_books_downloaded_total",
		"Books downloaded."
	);
	const errors = registry.counter(
		"libro_errors_total",
		"Errors, by stage (scan or download).",
		["stage"]
	);

	// Every series exists from the start, so a rate() never misses the first event.
	scans.init({ result: "success" }).init({ result: "error" });
	errors.init({ stage: "scan" }).init({ stage: "download" });

	function recordScanSuccess() {
		const t = now();
		scans.inc({ result: "success" });
		lastScan.set(t);
		lastSuccessfulSync.set(t);
	}

	function recordScanError() {
		scans.inc({ result: "error" });
		errors.inc({ stage: "scan" });
		lastScan.set(now());
	}

	return {
		registry,

		recordScanSuccess,
		recordScanError,

		/**
		 * Run one library check and record its outcome: an error if `scan`
		 * throws (getLibrary() never returns a partial library, so a check
		 * that returns saw the whole one), a success otherwise.
		 */
		async trackScan<T>(scan: () => Promise<T>): Promise<T> {
			let result: T;
			try {
				result = await scan();
			} catch (error) {
				recordScanError();
				throw error;
			}
			recordScanSuccess();
			return result;
		},

		recordDownload() {
			booksDownloaded.inc();
		},

		recordDownloadError() {
			errors.inc({ stage: "download" });
		},
	};
}

/** Shared instance used by the service. */
export const metrics = createLibroMetrics();

/** True for an address only this machine (or this container) can reach. */
export function isLoopback(hostname: string): boolean {
	return (
		hostname === "localhost" ||
		hostname === "::1" ||
		hostname === "[::1]" ||
		/^127(\.\d{1,3}){3}$/.test(hostname)
	);
}

export interface MetricsServerOptions {
	/** 0 picks a free port (tests). */
	port: number;
	hostname: string;
	registry?: Registry;
}

export interface MetricsServer {
	port: number;
	stop(): void;
}

const plain = (body: string, status: number, headers: Record<string, string> = {}) =>
	new Response(body, {
		status,
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			...headers,
		},
	});

/**
 * Serve `GET /metrics` and nothing else. Never throws: if the address cannot
 * be bound it logs a warning and returns undefined, and the service carries
 * on without metrics.
 */
export function startMetricsServer(
	options: MetricsServerOptions
): MetricsServer | undefined {
	const registry = options.registry ?? metrics.registry;
	const { port, hostname } = options;

	try {
		const server = Bun.serve({
			port,
			hostname,
			// Off: Bun's development mode answers an error with a page that
			// shows source code and a stack trace.
			development: false,
			// The endpoint takes no request body; refuse large ones outright.
			maxRequestBodySize: 1024,
			idleTimeout: 10,
			// Stated, not left to the default: a port that is taken must fail
			// here rather than be shared with whatever else listens on it.
			reusePort: false,
			fetch(req) {
				if (new URL(req.url).pathname !== "/metrics") {
					return plain("Not Found\n", 404);
				}
				if (req.method !== "GET") {
					return plain("Method Not Allowed\n", 405, { Allow: "GET" });
				}
				return plain(registry.render(), 200, {
					"Content-Type": METRICS_CONTENT_TYPE,
				});
			},
			// Nothing about the failure goes to the client.
			error(error) {
				logger.error("Could not answer a metrics request", { fn, error });
				return plain("Internal Server Error\n", 500);
			},
		});
		const bound = server.port ?? port;
		logger.info(`Metrics on http://${hostname}:${bound}/metrics`, { fn });
		if (!isLoopback(hostname)) {
			logger.warn(
				`The metrics endpoint has no authentication and listens on ${hostname}: anything that can reach port ${bound} can read it. Keep the port on a trusted network.`,
				{ fn }
			);
		}
		return { port: bound, stop: () => void server.stop(true) };
	} catch (error) {
		logger.warn(
			`Could not start the metrics endpoint on ${hostname}:${port}: ${(error as Error)?.message ?? error}. Continuing without it.`,
			{ fn }
		);
		return undefined;
	}
}
