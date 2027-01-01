import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src";

const MINUTE = 60_000;
const QUARTER = 15 * MINUTE;
const DAY = 24 * 60 * MINUTE;
/** A quarter hour, when the error watch runs. */
const Q = Date.UTC(2026, 10, 12, 14, 15);
const LAG = 2 * MINUTE;
const ENDPOINT = "https://track-issues.test/mcp";
const ANALYTICS = "https://api.cloudflare.com/client/v4/graphql";

const SETTINGS = {
	ALERT_TO: "owner@example.com",
	ANALYTICS_TOKEN: "analytics-token",
	TRACK_URL: "https://track-issues.test",
	TRACK_WORKSPACE: "example",
	TRACK_TEAM: "OPS",
	TRACK_KEY: `gwt_${"a".repeat(43)}`,
};

interface Issue {
	title: string;
	description: string;
	team: string;
}

let issues: Issue[];
let trackDown: boolean;
/** Track makes the issue, and its answer is lost. */
let loseAnswer: boolean;
/** What Email Service refuses with, or undefined while it takes mail. */
let refusal: unknown;
let mails: string[];
let logs: string[];

const control = (path: string, body?: unknown) =>
	fetch(`https://control.test${path}`, {
		method: body === undefined ? "GET" : "POST",
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});

const rows = async (sql: string) => (await env.DB.prepare(sql).all()).results;

/** Runs the cron for a minute, with every setting that a test doesn't change. */
const cron = (at: number, settings: object = {}) =>
	worker.scheduled(
		{ scheduledTime: at } as ScheduledController,
		{
			...env,
			...SETTINGS,
			EMAIL: {
				async send(message: { subject: string }) {
					if (refusal !== undefined) throw refusal;
					mails.push(message.subject);
					return { messageId: "test" };
				},
			} as unknown as SendEmail,
			...settings,
		} as typeof env,
	);

const refused = (code: string) => Object.assign(new Error("not owner@example.com"), { code });

/** Has the analytics answer that `host` failed 12 of 100 requests in the window before `at`. */
async function failing(host: string | undefined, at: number) {
	const datetimeMinute = new Date(at - LAG - MINUTE).toISOString();
	const dimensions = { clientRequestHTTPHost: host, datetimeMinute };
	const zone = host
		? {
				all: [{ count: 100, dimensions }],
				failed: [{ count: 12, dimensions: { ...dimensions, edgeResponseStatus: 500 } }],
			}
		: { all: [], failed: [] };
	const body = JSON.stringify({ data: { viewer: { accounts: [{}], zones: [zone] } } });
	await control("/__set", { [ANALYTICS]: { body } });
}

beforeEach(async () => {
	issues = [];
	trackDown = false;
	loseAnswer = false;
	refusal = undefined;
	mails = [];
	logs = [];
	await control("/__reset");
	await env.DB.batch(
		["check_result", "daily", "service_state", "incident", "error_alert", "error_watch_bucket"].map(
			(table) => env.DB.prepare(`DELETE FROM ${table}`),
		),
	);
	const through = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		if (String(input) !== ENDPOINT) return through(input, init);
		if (trackDown) return new Response("down", { status: 503 });
		const { params } = JSON.parse(String(init?.body));
		let structuredContent: object = {
			issues: issues.map(({ title }, i) => ({ key: `OPS-${i + 1}`, title })),
		};
		if (params.name === "create_issue") {
			issues.push(params.arguments);
			if (loseAnswer) return new Response("lost", { status: 502 });
			structuredContent = { key: `OPS-${issues.length}` };
		}
		return Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent } });
	});
	for (const level of ["log", "error"] as const) {
		vi.spyOn(console, level).mockImplementation((line) => void logs.push(String(line)));
	}
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a mail that Email Service refuses", () => {
	it("is logged with its code and the incident's row, and never with the error's text", async () => {
		refusal = refused("E_SENDER_NOT_VERIFIED");
		await env.DB.prepare(
			"INSERT INTO incident (id, service, started_at, error, kind) VALUES (7, 'site', ?1, 'Posted.', 'manual')",
		)
			.bind(Q)
			.run();
		await cron(Q + MINUTE);
		expect(logs).toContain(
			JSON.stringify({
				alertsFailed: 1,
				notSent: [{ incident: 7, code: "E_SENDER_NOT_VERIFIED" }],
			}),
		);
		expect(logs.join("\n")).not.toContain("owner@example.com");
	});

	it.each([
		[refused("E_RATE_LIMIT_EXCEEDED"), "E_RATE_LIMIT_EXCEEDED"],
		[refused("E_to owner@example.com"), "no-code"],
		[new Error("connection to owner@example.com lost"), "no-code"],
	])("is logged for the error watch by a fixed word only (%#)", async (error, code) => {
		refusal = error;
		await failing("track.test", Q);
		await cron(Q);
		const key = "http-visitor:track.test";
		expect(logs).toContain(
			JSON.stringify({ errorAlertsFailed: 1, code, notSent: [{ key, windowEnd: Q - LAG }] }),
		);
		expect(logs.join("\n") + JSON.stringify(issues)).not.toContain("owner@example.com");
	});
});

describe("alerts of the error watch that can't be mailed", () => {
	it("are told by one Track issue a day, which names the code and the rows", async () => {
		refusal = refused("E_SENDER_NOT_VERIFIED");
		await failing("track.test", Q);
		await cron(Q);
		expect(issues).toHaveLength(1);
		expect(issues[0]).toMatchObject({
			title: "Error alerts could not be mailed on 2026-11-12",
			team: "OPS",
		});
		expect(issues[0]?.description).toContain("E_SENDER_NOT_VERIFIED");
		expect(issues[0]?.description).toContain(
			`- http-visitor:track.test, ${Q - LAG} (2026-11-12 14:13 UTC): 12 of 100`,
		);

		// The same day: the same alert again, and one about another host.
		await cron(Q + QUARTER);
		await failing("site.test", Q + 2 * QUARTER);
		await cron(Q + 2 * QUARTER);
		expect(issues).toHaveLength(1);

		// Mail works again: both go by mail, and nothing more is filed.
		refusal = undefined;
		await failing(undefined, Q + 3 * QUARTER);
		await cron(Q + 3 * QUARTER);
		expect(mails).toEqual(["Errors on 2 services"]);
		expect(issues).toHaveLength(1);
	});

	it("are told again on a later day, when a new one can't go", async () => {
		refusal = refused("E_SENDER_NOT_VERIFIED");
		await failing("track.test", Q);
		await cron(Q);
		await failing(undefined, Q + DAY);
		await cron(Q + DAY);
		expect(issues).toHaveLength(1);
		await failing("site.test", Q + DAY + QUARTER);
		await cron(Q + DAY + QUARTER);
		expect(issues.map(({ title }) => title)).toEqual([
			"Error alerts could not be mailed on 2026-11-12",
			"Error alerts could not be mailed on 2026-11-13",
		]);
	});

	it("are filed by a later run when Track failed too, and once when its answer was lost", async () => {
		refusal = refused("E_SENDER_NOT_VERIFIED");
		trackDown = true;
		await failing("track.test", Q);
		await cron(Q);
		expect(issues).toHaveLength(0);
		expect(logs).toContain('{"errorAlertsInTrack":"failed"}');

		trackDown = false;
		loseAnswer = true;
		await cron(Q + QUARTER);
		loseAnswer = false;
		await cron(Q + 2 * QUARTER);
		await cron(Q + 3 * QUARTER);
		expect(issues).toHaveLength(1);
		expect(logs.filter((line) => line === '{"errorAlertsInTrack":"filed"}')).toHaveLength(1);
	});

	it("are not brought up when an earlier version left them unsent", async () => {
		await env.DB.prepare(
			`INSERT INTO error_alert (key, window_end, errors, total, text, retry_until)
				VALUES ('http-visitor:track.test', ?1, 12, 100, 'Earlier alert', ?2)`,
		)
			.bind(Q - LAG - QUARTER, Q - QUARTER + 3 * DAY)
			.run();
		refusal = refused("E_SENDER_NOT_VERIFIED");
		await cron(Q);
		expect(logs.join("\n")).toContain('"errorAlertsFailed":1');
		expect(issues).toHaveLength(0);
		expect(await rows("SELECT key FROM error_alert")).toHaveLength(1);

		// Nor beside a new one.
		await failing("site.test", Q + QUARTER);
		await cron(Q + QUARTER);
		expect(issues).toHaveLength(1);
		expect(issues[0]?.description).toContain("http-visitor:site.test");
		expect(issues[0]?.description).not.toContain("track.test");
	});

	it.each([
		["ALERT_TO", { ALERT_TO: "" }],
		["Track", { TRACK_URL: "", TRACK_WORKSPACE: "", TRACK_TEAM: "", TRACK_KEY: "" }],
	])("file nothing and keep no mark without %s", async (_, settings) => {
		refusal = refused("E_SENDER_NOT_VERIFIED");
		await failing("track.test", Q);
		await cron(Q, settings);
		expect(issues).toHaveLength(0);
		expect(await rows("SELECT key FROM error_alert")).toEqual([{ key: "http-visitor:track.test" }]);
	});
});
