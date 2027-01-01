import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { sendAlerts } from "../src/alerts";
import { type MonitorEnv, tick } from "../src/monitor";
import { fileIncidents } from "../src/track";

const T0 = Date.UTC(2026, 10, 12, 14, 0);
const SITE = { id: "site", name: "Website", url: "https://site.test/" };
const TRACK = {
	TRACK_URL: "https://track-issues.test",
	TRACK_WORKSPACE: "gateweave",
	TRACK_TEAM: "OPS",
	TRACK_KEY: `gwt_${"k".repeat(43)}`,
	PAGE_URL: "https://status.test",
};

/** Notes the description of every issue asked for, and answers as Track does. */
function fakeTrack() {
	const issues: string[] = [];
	const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (!String(input).startsWith("https://track")) return fetch(input, init);
		const body = JSON.parse(String(init?.body)) as {
			params: { arguments: { description?: string } };
		};
		issues.push(body.params.arguments.description ?? "");
		const result = { key: "OPS-1" };
		const message = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			result: { structuredContent: result },
		});
		return new Response(`event: message\ndata: ${message}\n\n`, {
			headers: { "content-type": "text/event-stream" },
		});
	}) as typeof fetch;
	return { issues, send };
}

const outage = (service: string) =>
	env.DB.prepare(
		"INSERT INTO incident (service, started_at, error, kind) VALUES (?1, ?2, 'Answered 503, not 200.', 'down')",
	)
		.bind(service, T0)
		.run();

beforeEach(async () => {
	await env.DB.batch(
		["check_result", "daily", "service_state", "incident"].map((table) =>
			env.DB.prepare(`DELETE FROM ${table}`),
		),
	);
});

describe("filing when mail is set up wrongly", () => {
	it("files the incident, and the run still fails naming the setting", async () => {
		await outage("site");
		const track = fakeTrack();
		const on = {
			...env,
			...TRACK,
			SERVICES: [SITE],
			ALERT_TO: "not an address",
		} as unknown as MonitorEnv;
		await expect(tick(on, T0, { send: track.send, retryAfter: 0 })).rejects.toThrow("ALERT_TO");
		expect(track.issues).toHaveLength(1);
	});
});

describe("an incident of a service no longer in the settings", () => {
	it("is mailed and filed with no link to the page", async () => {
		await outage("gone");
		const mails: string[] = [];
		const on = {
			...env,
			...TRACK,
			EMAIL: { send: async (mail: { text: string }) => mails.push(mail.text) },
			ALERT_TO: "owner@example.com",
			ALERT_FROM: "status@example.com",
		} as unknown as MonitorEnv;
		await sendAlerts(on, [], T0);
		const track = fakeTrack();
		await fileIncidents(on, [], T0, track.send);
		expect([mails.length, track.issues.length]).toEqual([1, 1]);
		expect(mails[0]).not.toContain("status.test");
		expect(track.issues[0]).not.toContain("status.test");
	});
});
