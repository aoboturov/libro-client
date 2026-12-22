import fs from "fs";
import os from "os";
import path from "path";
import { CONFIG_PATH } from "./Directories";
import { LogMethod } from "./Logger";
import { readJsonObject, registerSecret, writePrivateFile } from "./Security";

const scope = "Config";

/**
 * The fields written to config.json. The password is deliberately left out:
 * the cached authToken is enough to stay logged in, and a fresh login takes
 * the password from LIBROFM_PASSWORD or an interactive prompt.
 */
export function persistedConfig(config: Partial<Config>) {
	const { username, authToken, downloadDir } = config;
	return { username, authToken, downloadDir };
}

/** Minutes between library checks in the background service. */
export const DEFAULT_POLL_MINUTES = 15;
// setInterval fires immediately for delays above 2^31 - 1 ms (~24.8 days).
const MAX_POLL_MS = 2 ** 31 - 1;

/**
 * Milliseconds between the background service's library checks: the
 * LIBROFM_POLL_MINUTES env var (fractions allowed), or 15 minutes if unset.
 */
export function pollIntervalMs(
	minutes: string | undefined = process.env.LIBROFM_POLL_MINUTES
): number {
	if (minutes === undefined || minutes.trim() === "") {
		return DEFAULT_POLL_MINUTES * 60_000;
	}
	const ms = Number(minutes) * 60_000;
	if (!(ms > 0 && ms <= MAX_POLL_MS)) {
		throw new Error(
			`LIBROFM_POLL_MINUTES must be a number of minutes above 0 and at most ${Math.floor(MAX_POLL_MS / 60_000)}, got "${minutes}"`
		);
	}
	return ms;
}

/** New books downloaded at the same time (service, and `get` with several ISBNs). */
export const DEFAULT_PARALLEL_DOWNLOADS = 4;

/**
 * How many books are downloaded at once: the LIBROFM_PARALLEL_DOWNLOADS env
 * var (a whole number, 1 or more), or 4 if unset.
 */
export function parallelDownloads(
	value: string | undefined = process.env.LIBROFM_PARALLEL_DOWNLOADS
): number {
	if (value === undefined || value.trim() === "") {
		return DEFAULT_PARALLEL_DOWNLOADS;
	}
	const count = Number(value);
	if (!Number.isInteger(count) || count < 1) {
		throw new Error(
			`LIBROFM_PARALLEL_DOWNLOADS must be a whole number of 1 or more, got "${value}"`
		);
	}
	return count;
}

export const DEFAULT_FORMAT: BookFormat = "mp3";

/**
 * The format books are downloaded in: m4b when the LIBROFM_M4B env var is
 * true (also 1, yes, on), mp3 when it is false or unset. The Docker image
 * sets it to true. A title Libro.fm has no m4b of is downloaded as MP3
 * tracks either way.
 */
export function downloadFormat(
	value: string | undefined = process.env.LIBROFM_M4B
): BookFormat {
	if (value === undefined || value.trim() === "") return DEFAULT_FORMAT;
	const flag = value.trim().toLowerCase();
	if (["true", "1", "yes", "on"].includes(flag)) return "m4b";
	if (["false", "0", "no", "off"].includes(flag)) return "mp3";
	throw new Error(`LIBROFM_M4B must be true or false, got "${value}"`);
}

export type LogFormat = "text" | "json";

/**
 * How the background service writes its console log: the LIBROFM_LOG_FORMAT
 * env var, `text` (the default) or `json`, one object per line.
 */
export function logFormat(
	value: string | undefined = process.env.LIBROFM_LOG_FORMAT
): LogFormat {
	if (value === undefined || value.trim() === "") return "text";
	const name = value.trim().toLowerCase();
	if (name === "text" || name === "json") return name;
	throw new Error(`LIBROFM_LOG_FORMAT must be text or json, got "${value}"`);
}

/**
 * The port of the background service's Prometheus endpoint: the
 * LIBROFM_METRICS_PORT env var, or undefined (no endpoint) if unset. The
 * endpoint has no authentication, so it is never on by default.
 */
export function metricsPort(
	value: string | undefined = process.env.LIBROFM_METRICS_PORT
): number | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const port = Number(value);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(
			`LIBROFM_METRICS_PORT must be a port number from 1 to 65535, got "${value}"`
		);
	}
	return port;
}

/** Only this machine (inside a container: only the container) can connect. */
export const DEFAULT_METRICS_HOST = "127.0.0.1";

/**
 * The address the metrics endpoint listens on: the LIBROFM_METRICS_HOST env
 * var, or 127.0.0.1 if unset. A container needs 0.0.0.0 for the port to be
 * reachable from outside it.
 */
export function metricsHost(
	value: string | undefined = process.env.LIBROFM_METRICS_HOST
): string {
	if (value === undefined || value.trim() === "") return DEFAULT_METRICS_HOST;
	const host = value.trim();
	if (!/^[A-Za-z0-9.:_[\]-]+$/.test(host)) {
		throw new Error(
			`LIBROFM_METRICS_HOST must be an IP address or host name, got "${value}"`
		);
	}
	return host;
}

/**
 * A directory as the user typed it (`~/Books`, `../books`) made absolute, so
 * it means the same folder whatever the working directory is later.
 */
export function resolveDir(dir: string): string {
	const expanded =
		dir === "~" || dir.startsWith("~/")
			? path.join(os.homedir(), dir.slice(1))
			: dir;
	return path.resolve(expanded);
}

/** Configuration for the app */
export default class Config {
	username: string | undefined;
	password: string | undefined;
	authToken: string | undefined;
	downloadDir: string | undefined;

	/** `configPath` and `env` default to data/config/config.json and process.env; tests pass their own. */
	constructor(
		config?: Partial<Config>,
		private readonly configPath: string = CONFIG_PATH,
		env: NodeJS.ProcessEnv = process.env
	) {
		this.load(env);
		Object.assign(this, config);
		this.registerSecrets();
	}

	/** Changes the config */
	@LogMethod({ scope })
	change(config: Partial<Config>): void {
		Object.assign(this, config);
		if (this.downloadDir) this.downloadDir = resolveDir(this.downloadDir);
		this.registerSecrets();
		this.save();
	}

	/**
	 * Loads the config: the saved file first, then the environment, which
	 * takes precedence (LIBROFM_USERNAME, LIBROFM_PASSWORD, LIBROFM_DOWNLOAD_DIR).
	 */
	@LogMethod({ scope })
	private load(env: NodeJS.ProcessEnv): void {
		const saved: Partial<Config> = fs.existsSync(this.configPath)
			? readJsonObject(this.configPath)
			: {};
		this.username = saved.username;
		this.authToken = saved.authToken;
		this.downloadDir = saved.downloadDir;

		if (env.LIBROFM_USERNAME) this.username = env.LIBROFM_USERNAME;
		if (env.LIBROFM_PASSWORD) this.password = env.LIBROFM_PASSWORD;
		if (env.LIBROFM_DOWNLOAD_DIR) this.downloadDir = env.LIBROFM_DOWNLOAD_DIR;
		if (this.downloadDir) this.downloadDir = resolveDir(this.downloadDir);

		// The saved token belongs to the saved username. After a switch of
		// accounts it must not be reused: it would open the old library.
		if (saved.username && this.username && saved.username !== this.username) {
			this.authToken = undefined;
		}

		// Write the file when it is missing, still holds a password (older
		// versions saved it) or no longer matches what is in effect.
		const current = JSON.stringify(persistedConfig(this));
		if ("password" in saved || current !== JSON.stringify(persistedConfig(saved))) {
			this.save();
		}
	}

	/** Keep credentials out of the logs wherever they appear. */
	private registerSecrets(): void {
		registerSecret(this.username);
		registerSecret(this.password);
		registerSecret(this.authToken);
	}

	/** Saves the config to the file system */
	@LogMethod({ scope })
	private save(): void {
		writePrivateFile(
			this.configPath,
			JSON.stringify(persistedConfig(this), null, 2)
		);
	}
}
