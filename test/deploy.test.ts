import { describe, expect, it } from "vitest";
import {
	CLOUD_SECRETS,
	missingSecrets,
	OPTIONAL_CLOUD_SECRETS,
	WITHOUT_OPTIONAL,
} from "../scripts/secrets.mjs";
import { type BrandEnv, brandOf, userAgentOf } from "../src/brand";
import { servicesOf } from "../src/config";
import { errorWatchOf } from "../src/errors";
import wranglerText from "../wrangler.jsonc?raw";

/** Reads JSONC: drops comments and trailing commas outside strings. */
function jsonc(text: string): unknown {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') {
			let j = i + 1;
			while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
			out += text.slice(i, j + 1);
			i = j;
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else {
			out += c;
		}
	}
	return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

describe("wrangler.jsonc env.cloud", () => {
	const config = jsonc(wranglerText) as {
		name: string;
		routes: { pattern: string }[];
		observability: { enabled: boolean; traces?: { enabled: boolean } };
		services?: unknown[];
		env: {
			cloud: {
				name: string;
				routes: { pattern: string }[];
				vars: Record<string, unknown>;
				services?: { binding: string; service: string; entrypoint?: string }[];
				observability: {
					enabled: boolean;
					redact_query_string?: boolean;
					traces?: { enabled?: boolean; head_sampling_rate?: number; destinations?: string[] };
				};
			};
		};
	};
	const cloud = config.env.cloud;

	it("keeps its own Worker name and route, which Wrangler would otherwise derive or inherit", () => {
		expect(cloud.name).toBe("gateweave-status");
		expect(cloud.name).not.toBe(config.name);
		expect(cloud.routes[0]?.pattern).toBe("status.gateweave.com");
		expect(cloud.routes[0]?.pattern).not.toBe(config.routes[0]?.pattern);
	});

	it("keeps a small share of traces, without query strings, in Cloudflare alone", () => {
		const { observability } = cloud;
		expect(observability.enabled).toBe(true);
		expect(observability.redact_query_string).toBe(true);
		expect(observability.traces?.enabled).toBe(true);
		const rate = observability.traces?.head_sampling_rate ?? 1;
		expect(rate).toBeGreaterThan(0);
		expect(rate).toBeLessThanOrEqual(0.05);
		// Exporting traces sends them to another company: not from this file.
		expect(observability.traces?.destinations ?? []).toEqual([]);
		// The template a self-hoster deploys leaves traces off.
		expect(config.observability.traces?.enabled ?? false).toBe(false);
	});

	it("reaches Backup's job health over a binding, and the template a self-hoster deploys doesn't", () => {
		// Backup's own wrangler.jsonc names its Worker gateweave-backup, and JobHealth answers the binding.
		expect(cloud.services).toEqual([
			{ binding: "BACKUP_JOBS", service: "gateweave-backup", entrypoint: "JobHealth" },
		]);
		expect(config.services ?? []).toEqual([]);
	});

	it("has services the Worker accepts", () => {
		const services = servicesOf(cloud.vars.SERVICES);
		expect(services.length).toBeGreaterThan(0);
	});

	it("has an error watch the Worker accepts once the two secrets give it its ids", () => {
		const ids = { account: "a".repeat(32), zone: "b".repeat(32) };
		const watch = errorWatchOf(cloud.vars.ERROR_WATCH, ids);
		expect(watch?.hosts.length).toBeGreaterThan(0);
		expect(watch?.scripts.length).toBeGreaterThan(0);
		expect(watch?.account).toBe(ids.account);
		expect(watch?.zone).toBe(ids.zone);
		// The file itself names neither id.
		expect(() => errorWatchOf(cloud.vars.ERROR_WATCH)).toThrow("account");
	});

	it("has the page's name and addresses, which the brand and the user agent take", () => {
		const vars = cloud.vars as BrandEnv;
		expect(brandOf(vars).name).toBe("Gateweave Status");
		expect(userAgentOf(vars)).toBe("StatusMonitor/1 (+https://status.gateweave.com/)");
	});
});

describe("the cloud deploy's secrets preflight", () => {
	const list = (...names: string[]) =>
		JSON.stringify(names.map((name) => ({ name, type: "secret_text" })));

	it("needs the error watch's two ids, and ALERT_TO, without which an outage reaches nobody", () => {
		expect(CLOUD_SECRETS).toEqual(["ALERT_TO", "ERROR_WATCH_ACCOUNT", "ERROR_WATCH_ZONE"]);
	});

	it("passes when all three are listed, among others", () => {
		expect(
			missingSecrets(list("ALERT_TO", "ERROR_WATCH_ACCOUNT", "ERROR_WATCH_ZONE", "TRACK_KEY")),
		).toEqual([]);
	});

	it("names each one that is not listed", () => {
		expect(missingSecrets(list("ALERT_TO", "ANALYTICS_TOKEN", "TRACK_KEY"))).toEqual([
			"ERROR_WATCH_ACCOUNT",
			"ERROR_WATCH_ZONE",
		]);
		expect(missingSecrets(list("ERROR_WATCH_ACCOUNT", "ERROR_WATCH_ZONE"))).toEqual(["ALERT_TO"]);
		expect(missingSecrets(list("ERROR_WATCH_ACCOUNT"))).toEqual(["ALERT_TO", "ERROR_WATCH_ZONE"]);
		expect(missingSecrets("[]")).toEqual(CLOUD_SECRETS);
	});

	it("knows HIDDEN_SERVICES, TRACK_KEY and ANALYTICS_TOKEN as optional: their absence is said, with what goes missing, and stops nothing", () => {
		const without = list(...CLOUD_SECRETS);
		expect(missingSecrets(without)).toEqual([]);
		expect(missingSecrets(without, OPTIONAL_CLOUD_SECRETS)).toEqual([
			"HIDDEN_SERVICES",
			"TRACK_KEY",
			"ANALYTICS_TOKEN",
		]);
		for (const name of OPTIONAL_CLOUD_SECRETS) {
			expect(WITHOUT_OPTIONAL[name as keyof typeof WITHOUT_OPTIONAL], name).toBeTruthy();
		}
		expect(
			missingSecrets(list(...CLOUD_SECRETS, ...OPTIONAL_CLOUD_SECRETS), OPTIONAL_CLOUD_SECRETS),
		).toEqual([]);
	});

	it("reads a list that has log lines around it", () => {
		const output = ` ⛅️ wrangler 4.158.0\n${list("ALERT_TO", "ERROR_WATCH_ACCOUNT", "ERROR_WATCH_ZONE")}\n`;
		expect(missingSecrets(output)).toEqual([]);
	});

	it("never takes an answer it cannot read for 'present'", () => {
		for (const output of ["", "no list", "[not json]", '{"name":"ERROR_WATCH_ZONE"}']) {
			expect(() => missingSecrets(output), output).toThrow("no list of secrets");
		}
	});
});
