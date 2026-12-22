/**
 * One JSON object per line, for a log shipper (LIBROFM_LOG_FORMAT=json).
 *
 * Side-effect free, like Security.ts. Everything written goes through the same
 * `redact()` / `scrubString()` as the text format: a JSON line never holds a
 * credential the text line would have hidden.
 */
import { REDACTED, redact, scrubString } from "./Security";

export const DEFAULT_LOGGER = "libro";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function stringify(value: unknown): string {
	try {
		return (
			JSON.stringify(value, (_key, item) =>
				typeof item === "bigint" ? item.toString() : item
			) ?? String(value)
		);
	} catch {
		return String(value);
	}
}

/** `error` (the message) and `stack` of a logged error, already redacted. */
function errorText(error: unknown): { error: string; stack?: string } {
	// redact() turns an Error into { name, message, stack }.
	if (isRecord(error) && typeof error.message === "string") {
		return {
			error: error.message || String(error.name ?? "Error"),
			...(typeof error.stack === "string" ? { stack: error.stack } : {}),
		};
	}
	return { error: typeof error === "string" ? error : stringify(error) };
}

/**
 * Render one winston `info` as a single line of JSON: `ts` (RFC 3339),
 * `level`, `logger` (the scope, from `fn`), `msg`, for an error `error` and
 * `stack` (one string), then the remaining fields. Line breaks in a message
 * are escaped by JSON, so one event is always one line.
 *
 * Handles the call shapes used here: `(msg, meta)`, `({ error, fn })`, where
 * winston hands the object over as `message`, and LogMethod's
 * `(level, { args, message, fn })`.
 */
export function jsonLogLine(info: Record<string, unknown>): string {
	const { level, message, timestamp, ...rest } = info;
	const fields = redact({
		...(isRecord(message) ? message : {}),
		...rest,
	}) as Record<string, unknown>;
	const { fn, error, stack, message: inner, ...extra } = fields;

	let msg = "";
	if (typeof message === "string") msg = scrubString(message);
	else if (typeof inner === "string") msg = inner;
	else if (message !== undefined && message !== null && !isRecord(message)) {
		msg = scrubString(stringify(message));
	}
	const scope = typeof fn === "string" && fn ? fn : undefined;
	// Never an empty message: fall back to the call site.
	if (!msg.trim()) msg = scope ?? "(no message)";

	const head = {
		ts: typeof timestamp === "string" ? timestamp : new Date().toISOString(),
		level: String(level),
		logger: scope ? scope.split(".")[0] : DEFAULT_LOGGER,
	};
	const out: Record<string, unknown> = { ...head, msg };

	// `format.errors({ stack: true })` turns a logged Error into message + stack.
	const failure =
		error !== undefined && error !== null
			? errorText(error)
			: typeof stack === "string"
				? { error: msg, stack }
				: undefined;
	if (failure) {
		// A shipper may keep only `msg`: make sure it says what went wrong.
		if (!msg.includes(failure.error)) out.msg = `${msg}: ${failure.error}`;
		out.error = failure.error;
		if (failure.stack) out.stack = failure.stack;
	}
	if (scope) out.fn = scope;
	for (const [key, value] of Object.entries(extra)) {
		if (!(key in out)) out[key] = value;
	}

	const line = stringify(out);
	// Every value was scrubbed above. This catches what is left (a secret in
	// an object key): scrub the line, and if that broke the JSON, say only
	// that something was logged.
	const scrubbed = scrubString(line);
	if (scrubbed === line) return line;
	try {
		JSON.parse(scrubbed);
		return scrubbed;
	} catch {
		return JSON.stringify({ ...head, msg: REDACTED });
	}
}
