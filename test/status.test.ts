import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src";
import { ALERT_CLAIM_MS, ALERT_RETRY_MS, messageFor, sendAlerts } from "../src/alerts";
import { brandOf, userAgentOf } from "../src/brand";
import { checkOnce, check as checkService, SLOW_MS } from "../src/check";
import { ConfigError, type Service, servicesOf } from "../src/config";
import {
	errorWatchOf,
	fetchFailureKind,
	LAG_MS,
	QUIET_MS,
	WINDOW_MS,
	watchErrors,
} from "../src/errors";
import { type MonitorEnv, nextSlowness, QUICK_AFTER, SLOW_AFTER, tick } from "../src/monitor";
import { percent, renderPage } from "../src/page";
import { type Health, statusData } from "../src/status";
import { clearStatusCache } from "../src/status-cache";
import { clock, duration } from "../src/time";

const SITE = "https://site.test/";
const TRACK = "https://track.test/api/auth/ok";
const MINUTE = 60_000;
/** A minute on the hour, so the tests know when the old checks are cleared. */
const T0 = Date.UTC(2026, 10, 12, 14, 0);

beforeEach(async () => {
	await control("/__reset");
	await clearStatusCache("status.test");
	await env.DB.batch(
		["check_result", "daily", "service_state", "incident", "error_alert", "error_watch_bucket"].map(
			(table) => env.DB.prepare(`DELETE FROM ${table}`),
		),
	);
});

/** Drives the stand-in for the checked services (test/target-worker.js). */
async function control(path: string, body?: unknown) {
	const response = await fetch(`https://control.test${path}`, {
		method: body === undefined ? "GET" : "POST",
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	return response;
}

async function answer(
	url: string,
	how: { status?: number; body?: string; hang?: boolean; delay?: number; times?: number },
) {
	await control("/__set", { [url]: how });
}

/** An EMAIL binding that keeps what it was given, or fails while `failing` says so. */
function mailbox() {
	const sent: { subject: string; text: string; to: string[] }[] = [];
	const box = {
		failing: false,
		sent,
		binding: {
			async send(message: { subject: string; text: string; to: string[] }) {
				if (box.failing)
					throw Object.assign(new Error("refused"), { code: "E_SENDER_NOT_VERIFIED" });
				sent.push(message);
				return { messageId: "test" };
			},
		} as unknown as SendEmail,
	};
	return box;
}

function monitorEnv(box?: ReturnType<typeof mailbox>): MonitorEnv {
	return {
		...env,
		...(box ? { EMAIL: box.binding, ALERT_TO: "owner@example.com" } : {}),
	};
}

/** The line for slow in these tests, well under the stand-in's delay and well over its answers. */
const SLOW = 150;

const run = (at: number, box?: ReturnType<typeof mailbox>) =>
	tick(monitorEnv(box), at, { retryAfter: 0, slowMs: SLOW });

/** Runs the minutes from `from`, one check each. */
async function runs(from: number, count: number, box?: ReturnType<typeof mailbox>) {
	const reports = [];
	for (let i = 0; i < count; i++) reports.push(await run(from + i * MINUTE, box));
	return reports;
}

async function rows(sql: string) {
	return (await env.DB.prepare(sql).all()).results;
}

describe("services", () => {
	it("are read from SERVICES, with 200 expected unless it says", () => {
		expect(
			servicesOf([
				{ id: "site", name: " Website ", url: "https://gateweave.com" },
				{
					id: "track",
					name: "Track",
					url: "https://track.gateweave.com/x",
					expect: 204,
					contains: "ok",
				},
			]),
		).toEqual([
			{ id: "site", name: "Website", url: "https://gateweave.com/", expect: 200 },
			{
				id: "track",
				name: "Track",
				url: "https://track.gateweave.com/x",
				expect: 204,
				contains: "ok",
			},
		]);
	});

	it("may come as JSON text, as the dashboard sets them", () => {
		expect(servicesOf('[{"id":"a","name":"A","url":"https://a.test/"}]')).toEqual([
			{ id: "a", name: "A", url: "https://a.test/", expect: 200 },
		]);
		expect(() => servicesOf("[{")).toThrow("SERVICES is a list of services to check, as JSON.");
	});

	it("refuse a setting they can't check as written", () => {
		const good = { id: "a", name: "A", url: "https://a.test/" };
		const wrong: [unknown, string][] = [
			[[], "SERVICES is a list"],
			["{}", "SERVICES is a list"],
			[[{ ...good, id: "Big" }], "id is lower-case"],
			[[good, good], 'id "a" is there twice'],
			[[{ ...good, name: "" }], "name is a name"],
			[[{ ...good, url: "a.test" }], "url isn't a URL"],
			[[{ ...good, url: "http://a.test/" }], "url is an https URL"],
			[[{ ...good, expect: 99 }], "expect is an HTTP status"],
			[[{ ...good, contains: "" }], "contains is text"],
		];
		for (const [value, message] of wrong) {
			expect(() => servicesOf(value), message).toThrow(ConfigError);
			expect(() => servicesOf(value), message).toThrow(message);
		}
	});
});

describe("a check", () => {
	const track: Service = {
		id: "track",
		name: "Track",
		url: TRACK,
		expect: 200,
		contains: '"ok":true',
	};

	it("passes on the status and text it expects", async () => {
		expect(await checkOnce(track)).toMatchObject({
			service: "track",
			ok: true,
			status: 200,
			error: null,
		});
	});

	it("fails on another status, a redirect included, without following it", async () => {
		await answer(TRACK, { status: 307 });
		expect(await checkOnce(track)).toMatchObject({
			ok: false,
			status: 307,
			error: "Answered 307, not 200.",
		});
	});

	it("fails when the body lacks the text, and never says what the body held", async () => {
		await answer(TRACK, { body: "<h1>Maintenance: secret plans</h1>" });
		const result = await checkOnce(track);
		expect(result).toMatchObject({
			ok: false,
			status: 200,
			error: "The answer isn't the one expected.",
		});
		expect(JSON.stringify(result)).not.toContain("secret");
	});

	it("fails when no answer comes in time", async () => {
		await answer(TRACK, { hang: true });
		expect(await checkOnce(track, fetch, 50)).toMatchObject({
			ok: false,
			status: null,
			error: "No answer in 0.05 s.",
		});
	});

	it("is tried once more, so one dropped request isn't a failure", async () => {
		await answer(TRACK, { status: 502, times: 1 });
		expect(await checkService(track, fetch, { retryAfter: 0 })).toMatchObject({ ok: true });
		expect(await (await control("/__hits")).json()).toEqual({ [TRACK]: 2 });
	});
});

describe("the monitor", () => {
	it("keeps each check, counts the day, and opens no incident while services work", async () => {
		const report = await run(T0);
		expect(report).toMatchObject({ skipped: false, changes: [], alerts: { sent: 0, failed: 0 } });
		expect(report.results.map((r) => [r.service, r.ok])).toEqual([
			["site", true],
			["track", true],
		]);
		expect(
			await rows("SELECT service, at, ok, status, error FROM check_result ORDER BY service"),
		).toEqual([
			{ service: "site", at: T0, ok: 1, status: 200, error: null },
			{ service: "track", at: T0, ok: 1, status: 200, error: null },
		]);
		await run(T0 + MINUTE);
		expect(await rows("SELECT service, day, checks, failures FROM daily ORDER BY service")).toEqual(
			[
				{ service: "site", day: "2026-11-12", checks: 2, failures: 0 },
				{ service: "track", day: "2026-11-12", checks: 2, failures: 0 },
			],
		);
		expect(await rows("SELECT * FROM incident")).toEqual([]);
	});

	it("takes a service down after two failed checks, alerts once, and brings it back", async () => {
		const box = mailbox();
		await run(T0, box);
		await answer(TRACK, { status: 503 });

		// One failed check is not an incident.
		expect((await run(T0 + MINUTE, box)).changes).toEqual([]);
		expect(await rows("SELECT * FROM incident")).toEqual([]);

		const down = await run(T0 + 2 * MINUTE, box);
		expect(down.changes).toEqual([{ service: "track", to: "down", at: T0 + MINUTE }]);
		expect(await rows("SELECT service, started_at, ended_at, error FROM incident")).toEqual([
			{
				service: "track",
				started_at: T0 + MINUTE,
				ended_at: null,
				error: "Answered 503, not 200.",
			},
		]);
		expect(box.sent.map((m) => m.subject)).toEqual(["Track is down"]);
		expect(box.sent[0]?.to).toEqual(["owner@example.com"]);
		expect(box.sent[0]?.text).toContain(
			"Track has failed every check since 14:01 UTC on 12 Nov 2026.",
		);

		// Still down: nothing more is sent.
		await run(T0 + 3 * MINUTE, box);
		expect(box.sent).toHaveLength(1);

		await control("/__reset");
		// One passing check does not end it.
		expect((await run(T0 + 4 * MINUTE, box)).changes).toEqual([]);
		expect(box.sent).toHaveLength(1);
		const back = await run(T0 + 5 * MINUTE, box);
		expect(back.changes).toEqual([{ service: "track", to: "up", at: T0 + 4 * MINUTE }]);
		expect(await rows("SELECT ended_at FROM incident")).toEqual([{ ended_at: T0 + 4 * MINUTE }]);
		expect(box.sent.map((m) => m.subject)).toEqual(["Track is down", "Track is back up"]);
		expect(box.sent[1]?.text).toContain("Track works again since 14:04 UTC, after 3 min down");
		expect(await rows("SELECT service, failures FROM daily ORDER BY service")).toEqual([
			{ service: "site", failures: 0 },
			{ service: "track", failures: 3 },
		]);
		await run(T0 + 6 * MINUTE, box);
		expect(box.sent).toHaveLength(2);
	});

	it("keeps one outage open while checks fail and pass in turn", async () => {
		const box = mailbox();
		await answer(TRACK, { status: 503 });
		await runs(T0, 2, box);
		for (let i = 2; i < 11; i += 3) {
			await control("/__reset");
			await run(T0 + i * MINUTE, box);
			await answer(TRACK, { status: 503 });
			await runs(T0 + (i + 1) * MINUTE, 2, box);
		}
		expect(box.sent.map((m) => m.subject)).toEqual(["Track is down"]);
		expect(await rows("SELECT ended_at FROM incident")).toEqual([{ ended_at: null }]);
	});

	it("sends one summary of the outages that ended while ALERT_TO was not set", async () => {
		await answer(TRACK, { status: 503 });
		await answer(SITE, { status: 503 });
		await runs(T0, 2);
		await control("/__reset");
		await runs(T0 + 2 * MINUTE, 2);

		const box = mailbox();
		expect((await run(T0 + 4 * MINUTE, box)).alerts).toEqual({ sent: 1, failed: 0 });
		expect(box.sent.map((m) => m.subject)).toEqual([
			"2 incidents ended before they could be mailed",
		]);
		expect(box.sent[0]?.text).toContain("down from 14:00 UTC on 12 Nov 2026, for 2 min");
		await run(T0 + 5 * MINUTE, box);
		expect(box.sent).toHaveLength(1);
	});

	it("tries an alert that couldn't go again, and tells an outage that ended before it went once", async () => {
		const box = mailbox();
		box.failing = true;
		await answer(TRACK, { status: 500 });
		await run(T0, box);
		expect((await run(T0 + MINUTE, box)).alerts).toMatchObject({ sent: 0, failed: 1 });

		await control("/__reset");
		await run(T0 + 2 * MINUTE);
		box.failing = false;
		expect((await run(T0 + 3 * MINUTE, box)).alerts).toEqual({ sent: 1, failed: 0 });
		expect(box.sent.map((m) => m.subject)).toEqual(["Track was down for 2 min"]);
		expect(await rows("SELECT alerted_at, resolved_alerted_at FROM incident")).toEqual([
			{ alerted_at: T0 + 3 * MINUTE, resolved_alerted_at: T0 + 3 * MINUTE },
		]);
		await run(T0 + 4 * MINUTE, box);
		expect(box.sent).toHaveLength(1);
	});

	it("sends nothing, and keeps the incidents, without ALERT_TO", async () => {
		await answer(SITE, { status: 500 });
		await run(T0);
		expect((await run(T0 + MINUTE)).alerts).toEqual({ sent: 0, failed: 0 });
		expect(await rows("SELECT service, alerted_at FROM incident")).toEqual([
			{ service: "site", alerted_at: null },
		]);
	});

	it("calls a service slow after five slow answers in a row, alerts once, and when it is quick again", async () => {
		const box = mailbox();
		await answer(TRACK, { delay: SLOW + 150 });

		// Four slow answers are not a spell yet.
		const first = await runs(T0, 4, box);
		expect(first.flatMap((r) => r.changes)).toEqual([]);
		expect(await rows("SELECT * FROM incident")).toEqual([]);

		const slow = await run(T0 + 4 * MINUTE, box);
		expect(slow.changes).toEqual([{ service: "track", to: "slow", at: T0 }]);
		expect(await rows("SELECT service, kind, started_at, ended_at FROM incident")).toEqual([
			{ service: "track", kind: "slow", started_at: T0, ended_at: null },
		]);
		const [spell] = await rows("SELECT error FROM incident");
		expect(spell?.error).toMatch(/^Answered in \d+\.\d s\.$/);
		expect(box.sent.map((m) => m.subject)).toEqual(["Track is slow"]);
		expect(box.sent[0]?.text).toContain(
			"Track has taken more than 3 s to answer every check since 14:00 UTC on 12 Nov 2026.",
		);
		// It still works: no check failed, and the page says slow, not down.
		expect(await rows("SELECT failures FROM daily WHERE service = 'track'")).toEqual([
			{ failures: 0 },
		]);
		expect((await statusData(env, T0 + 4 * MINUTE + 1000)).status).toBe("slow");

		// Two answers in time aren't enough to end it; the third is.
		await control("/__reset");
		expect((await runs(T0 + 5 * MINUTE, 2, box)).flatMap((r) => r.changes)).toEqual([]);
		const quick = await run(T0 + 7 * MINUTE, box);
		expect(quick.changes).toEqual([{ service: "track", to: "quick", at: T0 + 5 * MINUTE }]);
		expect(await rows("SELECT ended_at FROM incident")).toEqual([{ ended_at: T0 + 5 * MINUTE }]);
		expect(box.sent.map((m) => m.subject)).toEqual([
			"Track is slow",
			"Track answers quickly again",
		]);
		expect(box.sent[1]?.text).toContain(
			"Track answers in time again since 14:05 UTC, after 5 min slow (from 14:00 UTC on 12 Nov 2026).",
		);
		expect((await statusData(env, T0 + 7 * MINUTE + 1000)).status).toBe("up");
	});

	it("ends a slow spell when the service goes down, and leaves the telling to the outage", async () => {
		const box = mailbox();
		await answer(TRACK, { delay: SLOW + 150 });
		await runs(T0, 5, box);
		await answer(TRACK, { status: 503 });
		const reports = await runs(T0 + 5 * MINUTE, 2, box);
		expect(reports.flatMap((r) => r.changes)).toEqual([
			{ service: "track", to: "down", at: T0 + 5 * MINUTE },
		]);
		expect(
			await rows("SELECT kind, started_at, ended_at FROM incident ORDER BY started_at"),
		).toEqual([
			{ kind: "slow", started_at: T0, ended_at: T0 + 5 * MINUTE },
			{ kind: "down", started_at: T0 + 5 * MINUTE, ended_at: null },
		]);
		expect(box.sent.map((m) => m.subject)).toEqual(["Track is slow", "Track is down"]);

		// Back up and quick: only the outage's end is told.
		await control("/__reset");
		await runs(T0 + 7 * MINUTE, 3, box);
		expect(box.sent.map((m) => m.subject)).toEqual([
			"Track is slow",
			"Track is down",
			"Track is back up",
		]);
		expect(await rows("SELECT * FROM incident WHERE ended_at IS NULL")).toEqual([]);
	});

	it("checks a minute once, however often the cron fires for it", async () => {
		await run(T0 + 5_000);
		expect((await run(T0 + 30_000)).skipped).toBe(true);
		expect(await rows("SELECT checks FROM daily")).toEqual([{ checks: 1 }, { checks: 1 }]);
	});

	it("counts a minute once, and opens one outage, when two runs of it overlap", async () => {
		const box = mailbox();
		await run(T0, box);
		await answer(TRACK, { status: 503 });
		await run(T0 + MINUTE, box);
		// Both look before either keeps anything, as two runs do when one takes over a minute.
		const [first, second] = await Promise.all([
			run(T0 + 2 * MINUTE, box),
			run(T0 + 2 * MINUTE + 30_000, box),
		]);
		expect([first.skipped, second.skipped].sort()).toEqual([false, true]);
		expect(await rows("SELECT service, checks FROM daily ORDER BY service")).toEqual([
			{ service: "site", checks: 3 },
			{ service: "track", checks: 3 },
		]);
		expect(await rows("SELECT service, kind FROM incident WHERE ended_at IS NULL")).toEqual([
			{ service: "track", kind: "down" },
		]);
		expect(box.sent.map((m) => m.subject)).toEqual(["Track is down"]);
	});

	it("opens no second outage or slow spell beside one still open", async () => {
		await run(T0);
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO incident (service, started_at, error) VALUES ('track', ?1, 'Left open')",
			).bind(T0 - MINUTE),
			env.DB.prepare(
				"INSERT INTO incident (service, started_at, error, kind) VALUES ('track', ?1, 'Left open', 'slow')",
			).bind(T0 - MINUTE),
		]);
		await answer(TRACK, { status: 503 });
		await runs(T0 + MINUTE, 2);
		expect(
			await rows(
				"SELECT kind, error FROM incident WHERE service = 'track' AND ended_at IS NULL ORDER BY kind",
			),
		).toEqual([{ kind: "down", error: "Left open" }]);
	});

	it("clears checks older than a week on the hour, and keeps the days", async () => {
		const old = T0 - 8 * 24 * 60 * MINUTE;
		await run(old);
		await run(T0 + MINUTE);
		expect(await rows("SELECT COUNT(*) AS n FROM check_result")).toEqual([{ n: 4 }]);
		await run(T0 + 60 * MINUTE);
		expect(await rows("SELECT DISTINCT at FROM check_result ORDER BY at")).toEqual([
			{ at: T0 + MINUTE },
			{ at: T0 + 60 * MINUTE },
		]);
		expect(await rows("SELECT COUNT(DISTINCT day) AS n FROM daily")).toEqual([{ n: 2 }]);
	});
});

describe("many services at once", () => {
	/**
	 * A stand-in for the Worker runtime: six requests wait for their answer at once, and any more
	 * wait for a free place, with their time limits running. A hung address answers never; the
	 * others after 20 ms, as a healthy service does.
	 */
	function runtime() {
		let open = 0;
		let most = 0;
		let sent = 0;
		const asked = new Map<string, number>();
		const queue: (() => void)[] = [];
		const free = () => {
			open--;
			queue.shift()?.();
		};
		const send = ((input: RequestInfo | URL, init?: RequestInit) =>
			new Promise<Response>((answer, fail) => {
				asked.set(String(input), (asked.get(String(input)) ?? 0) + 1);
				const signal = init?.signal;
				const go = () => {
					if (signal?.aborted) return fail(signal.reason);
					open++;
					sent++;
					most = Math.max(most, open);
					if (!String(input).includes("hung")) {
						const later = setTimeout(() => {
							free();
							answer(new Response("ok"));
						}, 20);
						signal?.addEventListener("abort", () => {
							clearTimeout(later);
							free();
							fail(signal.reason);
						});
						return;
					}
					signal?.addEventListener("abort", () => {
						free();
						fail(signal.reason);
					});
				};
				if (open < 6) go();
				else {
					queue.push(go);
					// Waiting in the runtime, the time limit runs all the same.
					signal?.addEventListener("abort", () => {
						const at = queue.indexOf(go);
						if (at >= 0) {
							queue.splice(at, 1);
							fail(signal.reason);
						}
					});
				}
			})) as typeof fetch;
		return { send, most: () => most, sent: () => sent, asked };
	}

	function many(hung: number, fine: number) {
		return [
			...Array.from({ length: hung }, (_, i) => ({
				id: `hung${i}`,
				name: `Hung ${i}`,
				url: `https://hung.test/${i}`,
			})),
			...Array.from({ length: fine }, (_, i) => ({
				id: `fine${i}`,
				name: `Fine ${i}`,
				url: `https://fine.test/${i}`,
			})),
		];
	}

	it.each([
		{ hung: 2, fine: 2 },
		{ hung: 12, fine: 4 },
		{ hung: 30, fine: 10 },
	])(
		"never counts a service that answers as down because $hung others hang",
		async ({ hung, fine }) => {
			const { send, most, sent, asked } = runtime();
			const report = await tick(
				{ ...monitorEnv(), SERVICES: many(hung, fine) } as MonitorEnv,
				Date.now() - MINUTE,
				{
					send,
					retryAfter: 0,
					slowMs: SLOW,
					timeout: 100,
				},
			);
			const fineResults = report.results.filter((result) => result.service.startsWith("fine"));
			expect(fineResults).toHaveLength(fine);
			for (const result of fineResults) {
				expect(result).toMatchObject({ ok: true });
				expect(result.ms).toBeLessThan(SLOW);
			}
			// A service that hangs is still seen down in the same run, after its second try.
			const hungResults = report.results.filter((result) => result.service.startsWith("hung"));
			expect(hungResults.every((result) => !result.ok)).toBe(true);
			expect(most()).toBeLessThanOrEqual(6);
			expect(sent()).toBe(hung * 2 + fine);
			// Each one that answers was asked once: its first try never ran out of time while waiting.
			for (let i = 0; i < fine; i++) expect(asked.get(`https://fine.test/${i}`)).toBe(1);
		},
	);
});

describe("a service that is no longer set up", () => {
	const without = (hidden?: string): MonitorEnv => {
		const services = servicesOf(env.SERVICES).filter((service) => service.id !== "track");
		return {
			...env,
			SERVICES: services,
			...(hidden === undefined ? {} : { HIDDEN_SERVICES: hidden }),
		} as MonitorEnv;
	};
	const incidents = () =>
		rows("SELECT ended_at, resolved_alerted_at, track_gave_up_at FROM incident");

	it("has its open outage ended with one mail, and starts as up when it is put back", async () => {
		const box = mailbox();
		const now = Date.now() - (Date.now() % MINUTE) - 10 * MINUTE;
		await answer(TRACK, { status: 503 });
		await runs(now, 2, box);
		const mails = box.sent.length;

		const later = now + 2 * MINUTE;
		await tick({ ...without(), EMAIL: box.binding, ALERT_TO: "owner@example.com" }, later, {
			retryAfter: 0,
		});
		expect(await incidents()).toEqual([
			{ ended_at: later, resolved_alerted_at: later, track_gave_up_at: later },
		]);
		expect(box.sent).toHaveLength(mails + 1);
		expect(box.sent.at(-1)?.subject).toBe("track is no longer checked");

		await runs(later + MINUTE, 2, box);
		expect(await incidents()).toHaveLength(2);
	});

	it("ends quietly when it was last checked long ago", async () => {
		const box = mailbox();
		const now = Date.now() - (Date.now() % MINUTE) - 10 * MINUTE;
		await answer(TRACK, { status: 503 });
		await runs(now, 2, box);
		const mails = box.sent.length;
		await tick(
			{ ...without(), EMAIL: box.binding, ALERT_TO: "owner@example.com" },
			now + 2 * 24 * 60 * MINUTE,
			{ retryAfter: 0 },
		);
		expect(box.sent).toHaveLength(mails);
	});

	it("is left open while a list of services cannot be read", async () => {
		const now = Date.now() - (Date.now() % MINUTE) - 10 * MINUTE;
		await answer(TRACK, { status: 503 });
		await runs(now, 2);
		await tick(without("[{"), now + 2 * MINUTE, { retryAfter: 0 });
		expect(await incidents()).toMatchObject([{ ended_at: null }]);
	});

	it("is left open while an entry of the hidden list cannot be read: it may be that service", async () => {
		const now = Date.now() - (Date.now() % MINUTE) - 10 * MINUTE;
		await answer(TRACK, { status: 503 });
		await runs(now, 2);
		const unreadable = JSON.stringify([{ id: "track", name: "Track", binding: "TRACK", url: "x" }]);
		const report = await tick(without(unreadable), now + 2 * MINUTE, { retryAfter: 0 });
		expect(report.hiddenEntryErrors).toEqual([
			"HIDDEN_SERVICES[0] names a url or a binding, not both.",
		]);
		expect(await incidents()).toMatchObject([{ ended_at: null }]);
	});
});

describe("the slow line", () => {
	/** `count` passing checks a minute apart, each taking `ms`, newest first as `tick` reads them. */
	const answers = (count: number, ms: number) =>
		Array.from({ length: count }, (_, i) => ({ at: T0 + (count - 1 - i) * MINUTE, ok: true, ms }));

	it("starts a spell only for answers that take more than three seconds", () => {
		expect(SLOW_MS).toBe(3000);
		expect(nextSlowness(answers(SLOW_AFTER, 3000), false)).toBeUndefined();
		expect(nextSlowness(answers(SLOW_AFTER, 3001), false)).toEqual({ to: "slow", at: T0 });
	});

	it("counts an answer of exactly three seconds as in time, so it ends a spell", () => {
		expect(nextSlowness(answers(QUICK_AFTER, 3000), true)).toEqual({ to: "quick", at: T0 });
		expect(nextSlowness(answers(QUICK_AFTER, 3001), true)).toBeUndefined();
	});
});

describe("the error watch", () => {
	const GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";
	/** A quarter hour, when the watch runs. */
	const Q = Date.UTC(2026, 10, 12, 14, 15);

	/**
	 * What the analytics answer: requests and 5xx per host, and invocations and errors per Worker
	 * and per Worker's Durable Objects.
	 */
	async function analytics({
		hosts = {},
		failed = {},
		workers = {},
		objects = {},
		at = Q,
		minute: minuteAt,
	}: {
		hosts?: Record<string, number>;
		failed?: Record<string, Record<number, number>>;
		workers?: Record<string, Record<string, [number, number]>>;
		objects?: Record<string, Record<string, [number, number]>>;
		/** The watch time this answer belongs to; rows land in the last minute of its window. */
		at?: number;
		/** Exact minute the rows count, when a test needs one outside the answer's own window. */
		minute?: number;
	}) {
		const minute = new Date(minuteAt ?? at - LAG_MS - MINUTE).toISOString();
		const rows = (byScript: Record<string, Record<string, [number, number]>>) =>
			Object.entries(byScript).flatMap(([scriptName, statuses]) =>
				Object.entries(statuses).map(([status, [requests, errors]]) => ({
					dimensions: { scriptName, status, datetimeMinute: minute },
					sum: { requests, errors },
				})),
			);
		const data = {
			viewer: {
				accounts: [
					{
						workersInvocationsAdaptive: rows(workers),
						durableObjectsInvocationsAdaptiveGroups: rows(objects),
					},
				],
				zones: [
					{
						all: Object.entries(hosts).map(([host, count]) => ({
							count,
							dimensions: { clientRequestHTTPHost: host, datetimeMinute: minute },
						})),
						failed: Object.entries(failed).flatMap(([host, statuses]) =>
							Object.entries(statuses).map(([status, count]) => ({
								count,
								dimensions: {
									clientRequestHTTPHost: host,
									edgeResponseStatus: Number(status),
									datetimeMinute: minute,
								},
							})),
						),
					},
				],
			},
		};
		await answer(GRAPHQL, { body: JSON.stringify({ data, errors: null }) });
	}

	function watchEnv() {
		return { ...env, ANALYTICS_TOKEN: "analytics-token" };
	}

	/** Runs the watch, sending alerts into `sent`, or failing to while `refuse` is set. */
	function watcher() {
		const sent: { subject: string; text: string }[] = [];
		const state = { refuse: false };
		const watch = (at: number) =>
			watchErrors(watchEnv(), at, async (subject, text) => {
				if (state.refuse) throw new Error("refused");
				sent.push({ subject, text });
			});
		return { sent, state, watch };
	}

	it("reads the settings, and refuses ones it can't use", () => {
		expect(errorWatchOf(undefined)).toBeUndefined();
		expect(errorWatchOf("")).toBeUndefined();
		const account = "0".repeat(32);
		expect(errorWatchOf(JSON.stringify({ account, zone: account, hosts: ["a.test"] }))).toEqual({
			account,
			zone: account,
			hosts: ["a.test"],
			scripts: [],
			minErrors: 10,
			minShare: 0.05,
		});
		const good = { account, zone: account, hosts: ["a.test"] };
		// The ids may come from secrets instead, and the setting's own win.
		const other = "1".repeat(32);
		const bare = JSON.stringify({ hosts: ["a.test"] });
		expect(errorWatchOf(bare, { account, zone: other })).toMatchObject({ account, zone: other });
		expect(errorWatchOf(JSON.stringify(good), { account: other, zone: other })).toMatchObject({
			account,
			zone: account,
		});
		expect(() => errorWatchOf(bare)).toThrow("account is the account's id");
		expect(() => errorWatchOf(bare, { account })).toThrow("zone is the zone's id");
		const wrong: [unknown, string][] = [
			["{", "ERROR_WATCH is an object, as JSON."],
			[[], "ERROR_WATCH is an object."],
			[{ ...good, account: "acct" }, "account is the account's id"],
			[{ ...good, zone: 1 }, "zone is the zone's id"],
			[{ ...good, hosts: ["A Host"] }, "hosts is a list of names"],
			[{ account, zone: account }, "names no host and no script"],
			[{ ...good, minErrors: 0 }, "minErrors is a whole number"],
			[{ ...good, minShare: 2 }, "minShare is a share"],
		];
		for (const [value, message] of wrong) {
			expect(() => errorWatchOf(value), message).toThrow(ConfigError);
			expect(() => errorWatchOf(value), message).toThrow(message);
		}
	});

	it("runs on the quarter hours only, and asks about the 15 minutes that ended two minutes ago", async () => {
		const { watch } = watcher();
		await analytics({});
		expect((await watch(Q + MINUTE)).ran).toBe(false);
		expect(await watch(Q)).toEqual({ ran: true, findings: [], alerted: [] });
		const last = await (await control(`/__last?url=${encodeURIComponent(GRAPHQL)}`)).json<{
			authorization: string;
			body: { query: string; variables: Record<string, unknown> };
		}>();
		expect(last.authorization).toBe("Bearer analytics-token");
		expect(last.body.variables).toEqual({
			account: "00000000000000000000000000000001",
			zone: "00000000000000000000000000000002",
			start: new Date(Q - LAG_MS - 2 * WINDOW_MS).toISOString(),
			end: new Date(Q - LAG_MS).toISOString(),
			hosts: [
				"track.test",
				"track.test:80",
				"track.test:443",
				"site.test",
				"site.test:80",
				"site.test:443",
			],
			scripts: ["track-worker"],
		});
		expect(last.body.query).toContain("scriptName_in: $scripts");
		expect(last.body.query).toContain("clientRequestHTTPHost_in: $hosts");
		for (const group of ["all", "failed"]) {
			const filter = new RegExp(
				`${group}: httpRequestsAdaptiveGroups\\([\\s\\S]*?filter: \\{([^}]*)\\}`,
			).exec(last.body.query)?.[1];
			expect(filter).toContain('requestSource: "eyeball"');
		}
	});

	it("omits the host or script analytics query when that half is not configured", async () => {
		const readLast = async () =>
			(await control(`/__last?url=${encodeURIComponent(GRAPHQL)}`)).json<{
				body: { query: string; variables: Record<string, unknown> };
			}>();
		const account = "0".repeat(32);
		const zone = "1".repeat(32);

		await analytics({});
		expect(
			await watchErrors(
				{
					...watchEnv(),
					ERROR_WATCH: JSON.stringify({ account, zone, hosts: ["track.test"] }),
				},
				Q,
				async () => {},
			),
		).toMatchObject({ ran: true });
		let last = await readLast();
		expect(last.body.query).toContain("clientRequestHTTPHost_in: $hosts");
		expect(last.body.query).not.toContain("scriptName_in");
		expect(last.body.query).not.toContain("$account");
		expect(last.body.variables).not.toHaveProperty("account");
		expect(last.body.variables).not.toHaveProperty("scripts");
		expect(last.body.variables.hosts).toEqual(["track.test", "track.test:80", "track.test:443"]);

		await analytics({});
		expect(
			await watchErrors(
				{
					...watchEnv(),
					ERROR_WATCH: JSON.stringify({ account, zone, scripts: ["track-worker"] }),
				},
				Q,
				async () => {},
			),
		).toMatchObject({ ran: true });
		last = await readLast();
		expect(last.body.query).toContain("scriptName_in: $scripts");
		expect(last.body.query).not.toContain("clientRequestHTTPHost_in");
		expect(last.body.query).not.toContain("$zone");
		expect(last.body.variables).not.toHaveProperty("zone");
		expect(last.body.variables).not.toHaveProperty("hosts");
		expect(last.body.variables.scripts).toEqual(["track-worker"]);
	});

	it("doesn't run without its token", async () => {
		expect((await watchErrors(env, Q, async () => {})).ran).toBe(false);
	});

	it("starts visitor alerts from filtered counts while keeping legacy HTTP history", async () => {
		const { sent, watch } = watcher();
		const minute = Q - LAG_MS - MINUTE;
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO error_watch_bucket (bucket_start, kind, name, status, requests, errors)
					VALUES (?1, 'http-all', 'track.test', 'all', 15, 0),
						(?1, 'http-failed', 'track.test', '504', 0, 12)`,
			).bind(minute),
			env.DB.prepare(
				`INSERT INTO error_alert (key, window_end, errors, total, text, sent_at, retry_until)
					VALUES ('http:track.test', ?1, 12, 15, 'Legacy HTTP finding', ?2, NULL),
						('http:track.test', ?3, 12, 15, 'Legacy HTTP retry', NULL, ?4)`,
			).bind(minute - MINUTE, Q - MINUTE, minute, Q + 2 * WINDOW_MS),
		]);
		await analytics({ hosts: { "track.test": 100 } });
		expect(await watch(Q)).toEqual({ ran: true, findings: [], alerted: [] });
		expect(sent).toHaveLength(0);

		await analytics({
			at: Q + WINDOW_MS,
			hosts: { "track.test": 100 },
			failed: { "track.test": { 504: 12 } },
		});
		const newReport = await watch(Q + WINDOW_MS);
		expect(newReport.findings).toEqual([
			expect.objectContaining({ key: "http-visitor:track.test", errors: 12, total: 100 }),
		]);
		expect(newReport.alerted).toEqual(["http-visitor:track.test"]);
		expect(sent).toEqual([
			{ subject: "Errors on track.test", text: expect.stringContaining("504 ×12") },
		]);
		expect(
			await rows("SELECT text FROM error_alert WHERE key='http:track.test' ORDER BY window_end"),
		).toEqual([{ text: "Legacy HTTP finding" }, { text: "Legacy HTTP retry" }]);
	});

	it("alerts when a host's 5xx cross both lines, ports and all, and not again for six hours", async () => {
		const { sent, watch } = watcher();
		await analytics({
			hosts: { "track.test": 150, "track.test:443": 50, "site.test": 400, "other.test": 999 },
			// site.test: 12 errors but 3%; other.test isn't watched.
			failed: {
				"track.test": { 500: 9 },
				"track.test:443": { 503: 3 },
				"site.test": { 502: 12 },
				"other.test": { 500: 500 },
			},
		});
		const report = await watch(Q);
		expect(report.findings.map((f) => f.key)).toEqual(["http-visitor:track.test"]);
		expect(await rows("SELECT DISTINCT name FROM error_watch_bucket ORDER BY name")).toEqual([
			{ name: "site.test" },
			{ name: "track.test" },
		]);
		expect(sent).toEqual([
			{
				subject: "Errors on track.test",
				text: expect.stringContaining(
					"track.test answered 12 of 200 requests with a 5xx (6%) between 13:58 and 14:13 UTC: 500 ×9, 503 ×3.",
				),
			},
		]);
		expect(await watch(Q + WINDOW_MS)).toMatchObject({ alerted: [] });
		expect(sent).toHaveLength(1);
		await analytics({
			at: Q + QUIET_MS,
			hosts: { "track.test": 150, "track.test:443": 50 },
			failed: { "track.test": { 500: 9 }, "track.test:443": { 503: 3 } },
		});
		expect((await watch(Q + QUIET_MS)).alerted).toEqual(["http-visitor:track.test"]);
		expect(
			await rows("SELECT key, errors, total, sent_at FROM error_alert ORDER BY window_end"),
		).toEqual([
			{ key: "http-visitor:track.test", errors: 12, total: 200, sent_at: Q },
			{ key: "http-visitor:track.test", errors: 12, total: 200, sent_at: Q + QUIET_MS },
		]);
	});

	it("alerts when a Worker's failures cross the lines, by what failed", async () => {
		const { sent, watch } = watcher();
		await analytics({
			hosts: { "track.test": 1000 },
			failed: { "track.test": { 500: 60 } },
			workers: {
				"track-worker": {
					success: [180, 0],
					scriptThrewException: [15, 15],
					exceededResources: [5, 5],
				},
			},
		});
		await watch(Q);
		expect(sent.map((m) => m.subject)).toEqual(["Errors on 2 services"]);
		expect(sent[0]?.text).toContain(
			"The Worker track-worker failed 20 of 200 invocations (10%) between 13:58 and 14:13 UTC: scriptThrewException ×15, exceededResources ×5.",
		);
	});

	it("counts a Durable Object's failures, but not clients that went away", async () => {
		const { sent, watch } = watcher();
		await analytics({
			objects: {
				"track-worker": {
					success: [100, 0],
					clientDisconnected: [400, 400],
					exceededCpu: [30, 30],
				},
			},
		});
		const report = await watch(Q);
		expect(report.findings.map((f) => [f.key, f.errors, f.total])).toEqual([
			["objects-errors:track-worker", 30, 530],
		]);
		expect(sent[0]).toEqual({
			subject: "Errors on track-worker",
			text: expect.stringContaining(
				"The Durable Objects of track-worker failed 30 of 530 invocations (6%)",
			),
		});
	});

	it("doesn't count a Durable Object's response stream disconnects, but counts its errors", async () => {
		const { sent, watch } = watcher();
		// Growth's MCP object between 07:43 and 07:58 UTC on 2026-11-21: one disconnect for each
		// request it answered, one session's cleanup and one alarm reset by a deploy.
		await analytics({
			objects: {
				"track-worker": {
					success: [98, 0],
					responseStreamDisconnected: [17, 17],
					internalError: [1, 1],
					scriptThrewException: [1, 1],
				},
			},
		});
		const report = await watch(Q);
		expect(report.findings).toEqual([]);
		expect(sent).toEqual([]);

		await analytics({
			at: Q + WINDOW_MS,
			objects: {
				"track-worker": {
					success: [100, 0],
					responseStreamDisconnected: [20, 20],
					internalError: [12, 12],
				},
			},
		});
		expect((await watch(Q + WINDOW_MS)).alerted).toEqual(["objects-errors:track-worker"]);
		expect(sent[0]?.subject).toBe("Errors on track-worker");
		expect(sent[0]?.text).toContain(
			"The Durable Objects of track-worker failed 12 of 132 invocations (9%)",
		);
		expect(sent[0]?.text).not.toContain("disconnect");
	});

	it("alerts for stream disconnects without starting the Worker's error quiet time", async () => {
		const { sent, watch } = watcher();
		await env.DB.prepare(
			"INSERT INTO error_alert (key, window_end, errors, total, text, sent_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
		)
			.bind("worker:track-worker", Q - WINDOW_MS - LAG_MS, 22, 122, "Combined alert", Q - WINDOW_MS)
			.run();
		await analytics({
			workers: {
				"track-worker": {
					success: [100, 0],
					responseStreamDisconnected: [20, 20],
					internalError: [2, 2],
				},
			},
		});
		const report = await watch(Q);
		expect(report.alerted).toEqual(["worker-streams:track-worker"]);
		expect(report.findings.map(({ key, errors, total }) => [key, errors, total])).toEqual([
			["worker-streams:track-worker", 20, 122],
		]);
		expect(sent[0]?.subject).toBe("Response stream disconnects on track-worker");
		expect(sent[0]?.text).toContain("20 response stream disconnects in 122 invocations (16%)");
		expect(sent[0]?.text).toContain("Other errors in this window: internalError ×2.");

		await analytics({
			at: Q + WINDOW_MS,
			workers: {
				"track-worker": {
					success: [100, 0],
					responseStreamDisconnected: [20, 20],
					internalError: [12, 12],
				},
			},
		});
		expect((await watch(Q + WINDOW_MS)).alerted).toEqual(["worker-errors:track-worker"]);
		expect(sent[1]?.subject).toBe("Errors on track-worker");
		expect(sent[1]?.text).toContain("failed 12 of 132 invocations (9%)");
		expect(sent[1]?.text).not.toContain("responseStreamDisconnected");
		expect((await watch(Q + 2 * WINDOW_MS)).alerted).toEqual([]);
		await analytics({
			at: Q + QUIET_MS,
			workers: {
				"track-worker": {
					success: [100, 0],
					responseStreamDisconnected: [20, 20],
					internalError: [2, 2],
				},
			},
		});
		expect((await watch(Q + QUIET_MS)).alerted).toEqual(["worker-streams:track-worker"]);
	});

	it("keeps alerting for a combined Worker spike when both categories are below the threshold", async () => {
		const { sent, watch } = watcher();
		await analytics({
			workers: {
				"track-worker": {
					success: [88, 0],
					responseStreamDisconnected: [6, 6],
					internalError: [6, 6],
				},
			},
		});
		expect((await watch(Q)).alerted).toEqual(["worker-mixed:track-worker"]);
		expect(sent[0]?.subject).toBe("Errors and response stream disconnects on track-worker");
		expect(sent[0]?.text).toContain(
			"6 errors and 6 response stream disconnects in 100 invocations",
		);

		await analytics({
			at: Q + WINDOW_MS,
			workers: {
				"track-worker": {
					success: [80, 0],
					responseStreamDisconnected: [10, 10],
					internalError: [10, 10],
				},
			},
		});
		expect((await watch(Q + WINDOW_MS)).alerted).toEqual([
			"worker-errors:track-worker",
			"worker-streams:track-worker",
		]);
		expect(sent[1]?.subject).toBe("Status alerts");
		expect(sent[1]?.text).toContain("failed 10 of 100 invocations");
		expect(sent[1]?.text).toContain("10 response stream disconnects in 100 invocations");
	});

	it("says when it can't read the analytics, once in six hours", async () => {
		const { sent, watch } = watcher();
		await answer(GRAPHQL, { status: 403, body: "{}" });
		expect((await watch(Q)).alerted).toEqual(["watch"]);
		expect(sent[0]).toEqual({
			subject: "The error watch couldn't run",
			text: expect.stringContaining(
				"The error watch couldn't run: The analytics API answered 403.",
			),
		});
		await answer(GRAPHQL, {
			body: JSON.stringify({
				data: null,
				errors: [{ message: "not authorized for that account" }],
			}),
		});
		await watch(Q + WINDOW_MS);
		expect(sent).toHaveLength(1);
		expect(await rows("SELECT text FROM error_alert ORDER BY window_end")).toEqual([
			{ text: "The error watch couldn't run: The analytics API answered 403." },
			{
				text: "The error watch couldn't run: The analytics API refused the query: not authorized for that account",
			},
		]);
	});

	it("retries a transient analytics failure instead of failing the watch", async () => {
		const { sent, watch } = watcher();
		// One unreadable answer, then a healthy one: the retry reads the window and nothing alerts.
		await answer(GRAPHQL, { body: "not json", times: 1 });
		expect(await watch(Q)).toEqual({ ran: true, findings: [], alerted: [] });
		expect(sent).toEqual([]);
		expect(await (await control("/__hits")).json()).toEqual({ [GRAPHQL]: 2 });
	});

	it("gives up after three attempts when the analytics stay unreadable", async () => {
		const { sent, watch } = watcher();
		await answer(GRAPHQL, { body: "not json" });
		expect((await watch(Q)).alerted).toEqual(["watch"]);
		// An answer that isn't JSON is named as such, not as a connection that couldn't be made.
		expect(sent[0]?.text).toEqual(
			expect.stringContaining(
				"The error watch couldn't run: The analytics API answered with data it couldn't read.",
			),
		);
		expect(await (await control("/__hits")).json()).toEqual({ [GRAPHQL]: 3 });
	});

	it("logs a thrown fetch as fixed labels and never its text", async () => {
		const logged: string[] = [];
		const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
			logged.push(String(line));
		});
		const secret = "Bearer tok-ABCDEF0123456789";
		const send = (async () => {
			throw new Error(`Too many subrequests while sending ${secret}`);
		}) as unknown as typeof fetch;
		try {
			const report = await watchErrors(watchEnv(), Q, async () => {}, send);
			expect(report.alerted).toEqual(["watch"]);
		} finally {
			spy.mockRestore();
		}
		const lines = logged.filter((line) => line.includes("errorWatchFetch"));
		expect(lines).toHaveLength(3);
		expect(JSON.parse(lines[0] ?? "{}")).toEqual({
			errorWatchFetch: { name: "Error", kind: "too-many-subrequests" },
		});
		expect(logged.join("\n")).not.toContain("tok-ABCDEF");
		expect(await rows("SELECT text FROM error_alert")).toEqual([
			{
				text: "The error watch couldn't run: The analytics API couldn't be reached (too-many-subrequests).",
			},
		]);
	});

	it("names an unknown failure as unknown", () => {
		const odd = new Error("something else entirely");
		odd.name = "WeirdError";
		expect(fetchFailureKind(odd)).toEqual({ name: "other", kind: "unknown" });
		expect(fetchFailureKind("text")).toEqual({ name: "other", kind: "unknown" });
		expect(fetchFailureKind(new TypeError("Network connection lost."))).toEqual({
			name: "TypeError",
			kind: "connection",
		});
	});

	it("does not retry a failure the next attempt cannot fix", async () => {
		const { watch } = watcher();
		// A wrong token or a bad query answers the same way every time: no retry is spent on it.
		await answer(GRAPHQL, { status: 403, body: "{}" });
		expect((await watch(Q)).alerted).toEqual(["watch"]);
		expect(await (await control("/__hits")).json()).toEqual({ [GRAPHQL]: 1 });
	});

	it("retries an answer of the API's own making", async () => {
		const { sent, watch } = watcher();
		// A 5xx of the analytics API itself is as transient as a dropped connection.
		await answer(GRAPHQL, { status: 520, body: "error", times: 1 });
		expect(await watch(Q)).toEqual({ ran: true, findings: [], alerted: [] });
		expect(sent).toEqual([]);
		expect(await (await control("/__hits")).json()).toEqual({ [GRAPHQL]: 2 });
	});

	it("waits a moment before retrying throttling, then recovers", async () => {
		const { sent, watch } = watcher();
		// A 429 retried the very next moment would ask for the same answer: the retry waits
		// about a second first, inside the run's budget, and the healthy answer is still read.
		await answer(GRAPHQL, { status: 429, body: "error", times: 1 });
		const started = Date.now();
		expect(await watch(Q)).toEqual({ ran: true, findings: [], alerted: [] });
		expect(Date.now() - started).toBeGreaterThanOrEqual(900);
		expect(sent).toEqual([]);
		expect(await (await control("/__hits")).json()).toEqual({ [GRAPHQL]: 2 });
	});

	it("does not wait for a failure that is not throttling", async () => {
		const { watch } = watcher();
		// The pause is for throttling only: a 5xx retry runs right away.
		await answer(GRAPHQL, { status: 520, body: "error", times: 1 });
		const started = Date.now();
		expect(await watch(Q)).toEqual({ ran: true, findings: [], alerted: [] });
		expect(Date.now() - started).toBeLessThan(900);
	});

	it("counts a minute bucket that arrives on the next read once, and alerts once", async () => {
		const { sent, watch } = watcher();
		const lateMinute = Q - LAG_MS - 2 * MINUTE;
		await analytics({
			minute: lateMinute,
			workers: { "track-worker": { success: [100, 0] } },
		});
		expect((await watch(Q)).alerted).toEqual([]);
		expect(sent).toEqual([]);

		await analytics({
			minute: lateMinute,
			workers: {
				"track-worker": {
					success: [100, 0],
					scriptThrewException: [12, 12],
				},
			},
		});
		const late = await watch(Q + WINDOW_MS);
		expect(late.alerted).toEqual(["worker-errors:track-worker"]);
		expect(late.findings.map(({ key, errors, total }) => [key, errors, total])).toEqual([
			["worker-errors:track-worker", 12, 112],
		]);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.text).toContain("between 13:58 and 14:13 UTC");

		const reread = await watch(Q + WINDOW_MS);
		expect(reread.alerted).toEqual([]);
		expect(reread.findings.map(({ key, errors, total }) => [key, errors, total])).toEqual([
			["worker-errors:track-worker", 12, 112],
		]);
		expect(sent).toHaveLength(1);
	});

	it("dedupes one key when late and current windows both cross the line", async () => {
		const { sent, watch } = watcher();
		const row = (minute: number) => ({
			dimensions: {
				scriptName: "track-worker",
				status: "scriptThrewException",
				datetimeMinute: new Date(minute).toISOString(),
			},
			sum: { requests: 12, errors: 12 },
		});
		const data = {
			viewer: {
				accounts: [
					{
						workersInvocationsAdaptive: [
							row(Q - LAG_MS - MINUTE),
							row(Q + WINDOW_MS - LAG_MS - MINUTE),
						],
						durableObjectsInvocationsAdaptiveGroups: [],
					},
				],
				zones: [{ all: [], failed: [] }],
			},
		};
		await answer(GRAPHQL, { body: JSON.stringify({ data, errors: null }) });
		const report = await watch(Q + WINDOW_MS);
		expect(report.findings.map((finding) => finding.key)).toEqual([
			"worker-errors:track-worker",
			"worker-errors:track-worker",
		]);
		expect(report.alerted).toEqual(["worker-errors:track-worker"]);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.subject).toBe("Errors on track-worker");
		expect(sent[0]?.text.match(/scriptThrewException ×12/g)).toHaveLength(1);
		expect(await rows("SELECT key, sent_at FROM error_alert ORDER BY window_end")).toEqual([
			{ key: "worker-errors:track-worker", sent_at: Q + WINDOW_MS },
			{ key: "worker-errors:track-worker", sent_at: null },
		]);
	});

	it("keeps complete services when another service's analytics cannot be split further", async () => {
		const { sent, watch } = watcher();
		const minute = new Date(Q - LAG_MS - MINUTE).toISOString();
		const full = Array.from({ length: 1000 }, () => ({
			dimensions: {
				scriptName: "track-worker",
				status: "success",
				datetimeMinute: minute,
			},
			sum: { requests: 1, errors: 0 },
		}));
		const data = {
			viewer: {
				accounts: [
					{
						workersInvocationsAdaptive: full,
						durableObjectsInvocationsAdaptiveGroups: [],
					},
				],
				zones: [
					{
						all: [
							{
								count: 100,
								dimensions: { clientRequestHTTPHost: "track.test", datetimeMinute: minute },
							},
						],
						failed: [
							{
								count: 12,
								dimensions: {
									clientRequestHTTPHost: "track.test",
									edgeResponseStatus: 500,
									datetimeMinute: minute,
								},
							},
						],
					},
				],
			},
		};
		await answer(GRAPHQL, { body: JSON.stringify({ data, errors: null }) });
		const report = await watch(Q);
		expect(report.findings.map(({ key, errors, total }) => [key, errors, total])).toEqual([
			["http-visitor:track.test", 12, 100],
			["watch", 0, 0],
		]);
		expect(report.alerted).toEqual(["http-visitor:track.test", "watch"]);
		expect(sent[0]?.text).toContain("1000-row limit");
		expect(await rows("SELECT DISTINCT name FROM error_watch_bucket")).toEqual([
			{ name: "track.test" },
		]);
	});

	it("replaces a full service page with disjoint minute ranges", async () => {
		const middle = Q - LAG_MS - WINDOW_MS;
		const start = middle - WINDOW_MS;
		const end = middle + WINDOW_MS;
		const ranges: [number, number][] = [];
		const send: typeof fetch = async (_url, init) => {
			const request = JSON.parse(String(init?.body)) as {
				variables: { start: string; end: string };
			};
			const from = Date.parse(request.variables.start);
			const to = Date.parse(request.variables.end);
			ranges.push([from, to]);
			const matches = [middle - MINUTE, middle].filter((minute) => minute >= from && minute < to);
			const invocations = matches.map((minute) => ({
				dimensions: {
					scriptName: "track-worker",
					status: "internalError",
					datetimeMinute: new Date(minute).toISOString(),
				},
				sum: { requests: 12, errors: 12 },
			}));
			return Response.json({
				data: {
					viewer: {
						accounts: [
							{
								workersInvocationsAdaptive:
									matches.length > 1
										? Array.from({ length: 1_000 }, () => invocations[0])
										: invocations,
							},
						],
					},
				},
			});
		};
		const report = await watchErrors(
			{
				...watchEnv(),
				ERROR_WATCH: { account: "0".repeat(32), zone: "1".repeat(32), scripts: ["track-worker"] },
			},
			Q,
			async () => {},
			send,
		);
		expect(ranges).toEqual([
			[start, end],
			[start, middle],
			[middle, end],
		]);
		expect(report.findings.map(({ key, windowEnd, errors }) => [key, windowEnd, errors])).toEqual([
			["worker-errors:track-worker", middle, 12],
			["worker-errors:track-worker", end, 12],
		]);
		expect(report.alerted).toEqual(["worker-errors:track-worker"]);
	});

	it("takes the larger stored bucket counts even when they change before the batch", async () => {
		const minute = Q - LAG_MS - MINUTE;
		await analytics({ workers: { "track-worker": { internalError: [100, 20] } } });
		const originalBatch = env.DB.batch.bind(env.DB);
		const batch = vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
			await env.DB.prepare(
				`INSERT INTO error_watch_bucket (bucket_start, kind, name, status, requests, errors)
					VALUES (?1, 'worker', 'track-worker', 'internalError', 140, 15)`,
			)
				.bind(minute)
				.run();
			return originalBatch(statements);
		});
		const report = await watchErrors(watchEnv(), Q, async () => {}).finally(() =>
			batch.mockRestore(),
		);
		expect(report.alerted).toEqual(["worker-errors:track-worker"]);
		expect(await rows("SELECT requests, errors FROM error_watch_bucket")).toEqual([
			{ requests: 140, errors: 20 },
		]);
	});

	it("tries again on the next quarter hour when the alert couldn't go", async () => {
		const { sent, state, watch } = watcher();
		await analytics({ hosts: { "track.test": 20 }, failed: { "track.test": { 500: 20 } } });
		state.refuse = true;
		expect(await watch(Q)).toMatchObject({ alerted: [], failed: 1 });
		state.refuse = false;
		expect((await watch(Q + WINDOW_MS)).alerted).toEqual(["http-visitor:track.test"]);
		expect(sent).toHaveLength(1);
		expect(await rows("SELECT key, sent_at FROM error_alert")).toEqual([
			{ key: "http-visitor:track.test", sent_at: Q + WINDOW_MS },
		]);
	});

	it("retries an unsent alert after its original window leaves the analytics read", async () => {
		const { sent, state, watch } = watcher();
		await analytics({ hosts: { "track.test": 100 }, failed: { "track.test": { 500: 12 } } });
		state.refuse = true;
		expect((await watch(Q)).alerted).toEqual([]);
		const next = Q + 3 * WINDOW_MS;
		await analytics({ at: next });
		state.refuse = false;
		const report = await watch(next);
		expect(report.findings).toEqual([]);
		expect(report.alerted).toEqual(["http-visitor:track.test"]);
		expect(sent[0]?.text).toContain("12 of 100 requests");
		expect(await rows("SELECT window_end, sent_at FROM error_alert")).toEqual([
			{ window_end: Q - LAG_MS, sent_at: next },
		]);
		expect((await watch(next)).alerted).toEqual([]);
	});

	it("does not queue a window again after that window was suppressed", async () => {
		const { sent, watch } = watcher();
		const finding = { hosts: { "track.test": 100 }, failed: { "track.test": { 500: 12 } } };
		await analytics(finding);
		expect((await watch(Q)).alerted).toEqual(["http-visitor:track.test"]);
		const next = Q + QUIET_MS - WINDOW_MS;
		await analytics({ ...finding, at: next });
		expect((await watch(next)).alerted).toEqual([]);

		const expired = next + WINDOW_MS;
		await analytics({ at: expired });
		const reread = await watch(expired);
		expect(reread.findings).toHaveLength(1);
		expect(reread.alerted).toEqual([]);
		expect(sent).toHaveLength(1);

		await analytics({ ...finding, at: expired });
		expect((await watch(expired)).alerted).toEqual(["http-visitor:track.test"]);
		expect(sent).toHaveLength(2);
	});

	it("records the count and text of the alert that eventually goes", async () => {
		const { sent, state, watch } = watcher();
		await analytics({ hosts: { "track.test": 100 }, failed: { "track.test": { 500: 12 } } });
		state.refuse = true;
		expect((await watch(Q)).alerted).toEqual([]);
		await analytics({ hosts: { "track.test": 130 }, failed: { "track.test": { 500: 24 } } });
		state.refuse = false;
		expect((await watch(Q + WINDOW_MS)).alerted).toEqual(["http-visitor:track.test"]);
		expect(sent[0]?.text).toContain("24 of 130 requests");
		expect(await rows("SELECT errors, total, text, sent_at FROM error_alert")).toEqual([
			{
				errors: 24,
				total: 130,
				text: expect.stringContaining("24 of 130 requests"),
				sent_at: Q + WINDOW_MS,
			},
		]);
	});

	it("reserves a queued alert while a concurrent watch still sees it", async () => {
		await analytics({ hosts: { "track.test": 100 }, failed: { "track.test": { 500: 12 } } });
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const first = watchErrors(watchEnv(), Q, async () => {
			started.resolve();
			await finish.promise;
		});
		try {
			await Promise.race([
				started.promise,
				first.then(() => {
					throw new Error("The first watch never started its email.");
				}),
			]);
			const secondSend = vi.fn(async () => {});
			const second = await watchErrors(watchEnv(), Q, secondSend);
			expect(second.alerted).toEqual([]);
			expect(secondSend).not.toHaveBeenCalled();
		} finally {
			finish.resolve();
			await first;
		}
		expect((await first).alerted).toEqual(["http-visitor:track.test"]);
	});

	/** A watch whose run is cut off while its mail is under way, so nothing is noted after it. */
	async function cutOff(at: number) {
		const started = Promise.withResolvers<void>();
		void watchErrors(watchEnv(), at, () => {
			started.resolve();
			return new Promise(() => {});
		});
		await started.promise;
	}

	it("counts an alert given up after three days of failed sends, once", async () => {
		const { state, watch } = watcher();
		await analytics({ hosts: { "track.test": 100 }, failed: { "track.test": { 500: 12 } } });
		state.refuse = true;
		await watch(Q);
		const later = Q + ALERT_RETRY_MS + WINDOW_MS;
		await analytics({ at: later });
		expect((await watch(later)).gaveUp).toBe(1);
		expect((await watch(later + WINDOW_MS)).gaveUp).toBeUndefined();
	});

	it("sends an alert again when the run sending it was cut off", async () => {
		await analytics({ hosts: { "track.test": 100 }, failed: { "track.test": { 500: 12 } } });
		await cutOff(Q);
		const { sent, watch } = watcher();
		expect((await watch(Q + WINDOW_MS)).alerted).toEqual(["http-visitor:track.test"]);
		expect(sent).toHaveLength(1);
		expect(await rows("SELECT sent_at, send_claim FROM error_alert")).toEqual([
			{ sent_at: Q + WINDOW_MS, send_claim: null },
		]);
	});

	it("gives an alert up after two cut-off runs, says so, and mails the key's next one", async () => {
		await analytics({ hosts: { "track.test": 100 }, failed: { "track.test": { 500: 12 } } });
		await cutOff(Q);
		await cutOff(Q + WINDOW_MS);
		const at = Q + 2 * WINDOW_MS;
		await analytics({ hosts: { "track.test": 90 }, failed: { "track.test": { 500: 30 } }, at });
		const { sent, watch } = watcher();
		const report = await watch(at);
		expect(report).toMatchObject({ alerted: ["http-visitor:track.test"], unconfirmed: 1 });
		expect(sent.map(({ text }) => text.split("\n")[0])).toEqual([
			expect.stringContaining("30 of 90 requests"),
		]);
		expect((await watch(at + WINDOW_MS)).unconfirmed).toBeUndefined();
		expect(sent).toHaveLength(1);
	});

	it("sends an alert held by a claim from before claims carried their time", async () => {
		await env.DB.prepare(
			`INSERT INTO error_alert (key, window_end, errors, total, text, retry_until, send_claim)
				VALUES ('http-visitor:track.test', ?1, 12, 100, 'Earlier alert', ?2, ?3)`,
		)
			.bind(Q - LAG_MS - WINDOW_MS, Q + ALERT_RETRY_MS, crypto.randomUUID())
			.run();
		await analytics({});
		const { sent, watch } = watcher();
		expect((await watch(Q)).alerted).toEqual(["http-visitor:track.test"]);
		expect(sent[0]?.text).toContain("Earlier alert");
	});

	it.each([
		["no viewer", {}],
		["no account", { viewer: { accounts: [], zones: [{ all: [], failed: [] }] } }],
		["no zone", { viewer: { accounts: [{}], zones: [] } }],
	])("takes an analytics answer with %s for a failed read, not for no errors", async (_, data) => {
		await answer(GRAPHQL, { body: JSON.stringify({ data, errors: null }) });
		const { sent, watch } = watcher();
		expect((await watch(Q)).alerted).toEqual(["watch"]);
		expect(sent[0]?.text).toContain("answered without the account or the zone");
	});
});

describe("the page", () => {
	const page = async (path = "/") => worker.fetch(new Request(`https://status.test${path}`), env);
	const cacheKey = (kind: string, minute: number) =>
		new Request(`https://status.test/__status-cache/${kind}/${minute}`);

	it("reloads by default and offers a pause link, while paused pages offer a resume link", async () => {
		const normal = await (await page()).text();
		expect(normal).toContain('<meta http-equiv="refresh" content="60">');
		expect(normal).toContain(
			'<a class="refresh-control" href="/?refresh=off">Pause auto-refresh</a>',
		);

		const paused = await (await page("/?refresh=off")).text();
		expect(paused).not.toContain('http-equiv="refresh"');
		expect(paused).toContain(
			'<a class="refresh-control" href="/?refresh=on">Resume auto-refresh</a>',
		);
	});

	it("remembers the pause until the person resumes", async () => {
		const pressed = await page("/?refresh=off");
		const kept = pressed.headers.get("set-cookie") ?? "";
		expect(kept).toContain("refresh=off; Max-Age=31536000; Path=/");
		expect(pressed.headers.get("cache-control")).toBe("private, no-cache");

		const again = await worker.fetch(
			new Request("https://status.test/", { headers: { cookie: "a=1; refresh=off" } }),
			env,
		);
		expect(await again.text()).not.toContain('http-equiv="refresh"');
		expect(again.headers.get("vary")).toBe("cookie");
		expect(again.headers.get("set-cookie")).toBeNull();

		const resumed = await worker.fetch(
			new Request("https://status.test/?refresh=on", { headers: { cookie: "refresh=off" } }),
			env,
		);
		expect(await resumed.text()).toContain('http-equiv="refresh"');
		expect(resumed.headers.get("set-cookie")).toContain("refresh=; Max-Age=0");
	});

	it("gives the pause link a target of 24 pixels", async () => {
		expect(await (await page()).text()).toMatch(/\.refresh-control \{[^}]*min-height: 24px/);
	});

	it("lists the days with a failed check in words, and only those", () => {
		const day = (failures: number) => ({ day: "", checks: 1440, failures });
		const render = (days: ReturnType<typeof day>[]) =>
			renderPage({
				now: T0,
				status: "up",
				services: [
					{
						id: "track",
						name: "Track",
						status: "up",
						since: T0,
						checkedAt: T0,
						ms: 100,
						uptime: 0.99,
						days,
					},
				],
				incidents: [],
				incidentTotal: 0,
			});
		const html = render([day(6), day(0), day(2)]);
		expect(html).toContain("<summary>Days with failed checks: 2</summary>");
		expect(html.match(/<li>[^<]*checks failed[^<]*<\/li>/g)).toEqual([
			"<li>10 Nov 2026: 6 of 1,440 checks failed (major)</li>",
			"<li>12 Nov 2026: 2 of 1,440 checks failed</li>",
		]);
		expect(render([day(0)])).not.toContain("<details");
	});

	it("keeps page variants separate and normalizes unrelated queries", async () => {
		const minute = Math.floor(Date.now() / MINUTE);
		const clock = vi.spyOn(Date, "now").mockReturnValue(minute * MINUTE + 1000);
		const batch = vi.spyOn(env.DB, "batch");
		try {
			const paused = await (await page("/?other=one&refresh=off")).text();
			const normal = await (await page("/?refresh=on")).text();
			expect(paused).not.toContain('http-equiv="refresh"');
			expect(normal).toContain('<meta http-equiv="refresh" content="60">');
			expect(await (await page("/?other=two&refresh=off")).text()).toBe(paused);
			expect(await (await page("/?other=three")).text()).toBe(normal);
			expect(await (await page("/?refresh=off&refresh=on")).text()).toBe(normal);
			expect(batch).toHaveBeenCalledTimes(1);
			expect(await (await caches.default.match(cacheKey("paused-page", minute)))?.text()).toBe(
				paused,
			);
			expect(await (await caches.default.match(cacheKey("page", minute)))?.text()).toBe(normal);
		} finally {
			batch.mockRestore();
			clock.mockRestore();
		}
	});

	it("returns the same JSON for refresh queries", async () => {
		const at = Math.floor(Date.now() / MINUTE) * MINUTE + 1000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(at);
		try {
			const normal = await (await page("/api/status")).json();
			expect(await (await page("/api/status?refresh=off")).json()).toEqual(normal);
			expect(await (await page("/api/status?refresh=on&other=x")).json()).toEqual(normal);
		} finally {
			clock.mockRestore();
		}
	});

	it("answers two page requests in the same minute with one D1 read", async () => {
		await run(Date.now() - MINUTE);
		const batch = vi.spyOn(env.DB, "batch");
		try {
			const first = await page();
			expect(first.status).toBe(200);
			expect(first.headers.get("cache-control")).toBe(
				"public, max-age=30, s-maxage=60, stale-while-revalidate=30",
			);
			const head = await worker.fetch(new Request("https://status.test/", { method: "HEAD" }), env);
			expect(head.status).toBe(200);
			expect(batch).toHaveBeenCalledTimes(1);
		} finally {
			batch.mockRestore();
		}
	});

	it("answers two JSON requests in the same minute with one D1 read", async () => {
		await run(Date.now() - MINUTE);
		const batch = vi.spyOn(env.DB, "batch");
		try {
			const first = await page("/api/status");
			expect(first.status).toBe(200);
			expect(first.headers.get("cache-control")).toBe(
				"public, max-age=30, s-maxage=60, stale-while-revalidate=30",
			);
			await page("/api/status");
			expect(batch).toHaveBeenCalledTimes(1);
		} finally {
			batch.mockRestore();
		}
	});

	it("shares one D1 read between overlapping cold page requests", async () => {
		const at = Math.floor(Date.now() / MINUTE) * MINUTE + 1000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(at);
		const batch = vi.spyOn(env.DB, "batch");
		try {
			const [first, second] = await Promise.all([page(), page()]);
			expect(first.status).toBe(200);
			expect(second.status).toBe(200);
			expect(first.headers.get("x-status-cache-scope")).toBe("cloudflare-location");
			expect(first.headers.get("x-status-generated-at")).toBe(new Date(at).toISOString());
			expect(batch).toHaveBeenCalledTimes(1);
		} finally {
			batch.mockRestore();
			clock.mockRestore();
		}
	});

	it("shares one cold read across separate worker request contexts in one isolate", async () => {
		const at = Math.floor(Date.now() / MINUTE) * MINUTE + 1000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(at);
		const batch = vi.spyOn(env.DB, "batch");
		const firstContext = createExecutionContext();
		const secondContext = createExecutionContext();
		try {
			const [first, second] = await Promise.all([
				worker.fetch(new Request("https://status.test/"), env, firstContext),
				worker.fetch(new Request("https://status.test/"), env, secondContext),
			]);
			expect(first.status).toBe(200);
			expect(second.status).toBe(200);
			expect(batch).toHaveBeenCalledTimes(1);
		} finally {
			await Promise.all([
				waitOnExecutionContext(firstContext),
				waitOnExecutionContext(secondContext),
			]);
			batch.mockRestore();
			clock.mockRestore();
		}
	});

	it("stores the request-written snapshot with a five minute edge TTL", async () => {
		await page();
		const snapshot = await caches.default.match(
			new Request("https://status.test/__status-cache/page/recent-snapshot"),
		);
		expect(snapshot?.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=300");
	});

	it("answers from a bounded recent snapshot when D1 fails after the minute rolls over", async () => {
		const firstAt = Math.floor(Date.now() / MINUTE) * MINUTE + 1000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(firstAt);
		try {
			const first = await page();
			expect(first.status).toBe(200);
			clock.mockReturnValue(firstAt + MINUTE);
			const batch = vi.spyOn(env.DB, "batch").mockRejectedValueOnce(new Error("D1 down"));
			const fallback = await page();
			expect(fallback.status).toBe(200);
			expect(fallback.headers.get("x-status-snapshot")).toBe("recent-location");
			expect(fallback.headers.get("x-status-generated-at")).toBe(new Date(firstAt).toISOString());
			expect(fallback.headers.get("cache-control")).toBe("public, max-age=5");
			expect(batch).toHaveBeenCalledTimes(1);
			batch.mockRestore();
		} finally {
			clock.mockRestore();
		}
	});

	it("uses only a recent paused snapshot when D1 fails", async () => {
		const firstAt = Math.floor(Date.now() / MINUTE) * MINUTE + 1000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(firstAt);
		try {
			const first = await (await page("/?refresh=off")).text();
			clock.mockReturnValue(firstAt + MINUTE);
			const batch = vi.spyOn(env.DB, "batch").mockRejectedValue(new Error("D1 down"));
			try {
				const fallback = await page("/?refresh=off");
				expect(fallback.headers.get("x-status-snapshot")).toBe("recent-location");
				expect(fallback.headers.get("x-status-generated-at")).toBe(new Date(firstAt).toISOString());
				expect(fallback.headers.get("cache-control")).toBe("public, max-age=5");
				expect(await fallback.text()).toBe(first);
				await expect(page()).rejects.toThrow("D1 down");
				clock.mockReturnValue(firstAt + 5 * MINUTE + 1);
				await expect(page("/?refresh=off")).rejects.toThrow("D1 down");
			} finally {
				batch.mockRestore();
			}
		} finally {
			clock.mockRestore();
		}
	});

	it("answers a new minute at once from a snapshot under 90 seconds old, and reads behind it", async () => {
		const firstAt = Math.floor(Date.now() / MINUTE) * MINUTE + 1000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(firstAt);
		const visit = async (path = "/") => {
			const context = createExecutionContext();
			const response = await worker.fetch(new Request(`https://status.test${path}`), env, context);
			return { response, done: () => waitOnExecutionContext(context) };
		};
		const original = env.DB.batch.bind(env.DB);
		let reads = 0;
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const first = await visit();
		await first.done();
		const batch = vi.spyOn(env.DB, "batch").mockImplementation(async (statements) => {
			reads++;
			await held;
			return original(statements);
		});
		try {
			clock.mockReturnValue(firstAt + MINUTE);
			// The database has not answered, and the page has.
			const next = await visit();
			const again = await visit();
			expect(next.response.status).toBe(200);
			expect(again.response.headers.get("x-status-generated-at")).toBe(
				new Date(firstAt).toISOString(),
			);
			expect(again.response.headers.get("cache-control")).toBe("public, max-age=5");
			expect(again.response.headers.has("x-status-snapshot")).toBe(false);
			release();
			await Promise.all([next.done(), again.done()]);
			expect(reads).toBeGreaterThan(0);
			// What was read behind them is this minute's answer.
			const after = await visit();
			await after.done();
			expect(after.response.headers.get("x-status-generated-at")).toBe(
				new Date(firstAt + MINUTE).toISOString(),
			);
		} finally {
			release();
			batch.mockRestore();
			clock.mockRestore();
		}
	});

	it("answers a setting set wrong as itself, not from a fresh snapshot", async () => {
		const firstAt = Math.floor(Date.now() / MINUTE) * MINUTE + 1000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(firstAt);
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		const visit = async (on: Env) => {
			const context = createExecutionContext();
			const response = await worker.fetch(new Request("https://status.test/"), on, context);
			await waitOnExecutionContext(context);
			return response;
		};
		try {
			expect((await visit(env)).status).toBe(200);
			clock.mockReturnValue(firstAt + MINUTE);
			const wrong = { ...env, SERVICES: "[]" } as unknown as Env;
			expect((await visit(wrong)).status).toBe(500);
		} finally {
			spy.mockRestore();
			clock.mockRestore();
		}
	});

	it("reads first when the snapshot is 90 seconds old, and keeps a press on the pause link", async () => {
		const firstAt = Math.floor(Date.now() / MINUTE) * MINUTE + 1000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(firstAt);
		const visit = async (path: string) => {
			const context = createExecutionContext();
			const response = await worker.fetch(new Request(`https://status.test${path}`), env, context);
			await waitOnExecutionContext(context);
			return response;
		};
		try {
			await visit("/?refresh=off");
			clock.mockReturnValue(firstAt + MINUTE);
			const quick = await visit("/?refresh=off");
			expect(quick.headers.get("set-cookie")).toContain("refresh=off");
			const late = firstAt + MINUTE + 90_000;
			clock.mockReturnValue(late);
			const slow = await visit("/?refresh=off");
			expect(slow.headers.get("x-status-generated-at")).toBe(new Date(late).toISOString());
		} finally {
			clock.mockRestore();
		}
	});

	it("keeps the minute's answer until the cron writes a newer one", async () => {
		const empty = await page();
		expect(await empty.text()).toContain("Not checked yet");

		const at = Math.floor(Date.now() / MINUTE) * MINUTE;
		await worker.scheduled(
			{
				scheduledTime: at,
				cron: "* * * * *",
				noRetry: () => undefined,
			},
			{ ...env, PAGE_URL: "https://status.test" },
		);
		const html = await (await page()).text();
		expect(html).toContain("All services are working");
	});

	it("stores the scheduled snapshot with a five minute edge TTL", async () => {
		const at = Math.floor(Date.now() / MINUTE) * MINUTE;
		await worker.scheduled(
			{ scheduledTime: at, cron: "* * * * *", noRetry: () => undefined },
			{ ...env, PAGE_URL: "https://status.test" },
		);
		const snapshot = await caches.default.match(
			new Request("https://status.test/__status-cache/page/recent-snapshot"),
		);
		expect(snapshot?.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=300");
		const paused = await caches.default.match(
			new Request("https://status.test/__status-cache/paused-page/recent-snapshot"),
		);
		expect(paused?.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=300");
		expect(await paused?.text()).not.toContain('http-equiv="refresh"');
	});

	it("says all is working, with each service's days and its share of passed checks", async () => {
		const now = Date.now();
		await run(now - MINUTE);
		const response = await page();
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
		expect(response.headers.get("permissions-policy")).toBe(
			"camera=(), microphone=(), geolocation=(), payment=(), usb=()",
		);
		const html = await response.text();
		expect(html).toContain("All services are working");
		expect(html).toContain("100% of checks passed");
		expect(html.match(/class="bar /g)).toHaveLength(180);
		expect(html.match(/class="bar ok"/g)).toHaveLength(2);
	});

	it("names every service that is down or slow, as an English list", () => {
		const heading = (status: "down" | "slow", ...names: string[]) => {
			const service = (name: string, health: Health) => ({
				id: name.toLowerCase(),
				name,
				status: health,
				since: T0,
				checkedAt: T0,
				ms: 100,
				uptime: 1,
				days: [],
			});
			const html = renderPage({
				now: T0,
				status,
				services: [...names.map((name) => service(name, status)), service("Docs", "up")],
				incidents: [],
				incidentTotal: 0,
			});
			return /<h1>(.*?)<\/h1>/.exec(html)?.[1];
		};
		for (const status of ["down", "slow"] as const) {
			expect(heading(status, "Track")).toBe(`Track is ${status}`);
			expect(heading(status, "Track", "Mail")).toBe(`Track and Mail are ${status}`);
			expect(heading(status, "Track", "Mail", "Guard")).toBe(
				`Track, Mail, and Guard are ${status}`,
			);
		}
	});

	it("names the end's day when an incident ends on another one", () => {
		const startedAt = Date.UTC(2026, 11, 30, 23, 0);
		const endedAt = Date.UTC(2027, 0, 1, 1, 0);
		const listed = (kind: "down" | "maintenance", end: number) =>
			renderPage({
				now: end + MINUTE,
				status: "up",
				services: [],
				incidents: [
					{ service: "track", name: "Track", kind, startedAt, endedAt: end, error: null },
				],
				incidentTotal: 1,
			});
		for (const kind of ["down", "maintenance"] as const) {
			expect(listed(kind, endedAt)).toContain("30 Dec 2026, 23:00–1 Jan 2027, 01:00 UTC");
			expect(listed(kind, startedAt + 30 * MINUTE)).toContain("30 Dec 2026, 23:00–23:30 UTC");
		}
	});

	it("names the end's day in a mail about an incident that ends on another one", () => {
		const incident = {
			id: 1,
			service: "track",
			started_at: Date.UTC(2026, 11, 30, 23, 0),
			ended_at: Date.UTC(2027, 0, 1, 1, 0),
			error: null,
			alerted_at: null,
			resolved_alerted_at: null,
		};
		for (const kind of ["down", "slow"] as const) {
			const text = (alerted_at: number | null) =>
				messageFor({ ...incident, kind, alerted_at }, { name: "Track", url: TRACK }, undefined)
					.text;
			expect(text(null)).toContain("from 23:00 UTC on 30 Dec 2026 until 01:00 UTC on 1 Jan 2027.");
			expect(text(incident.started_at)).toContain("since 01:00 UTC on 1 Jan 2027, after");
		}
	});

	it("names what is down, and lists the incident", async () => {
		const now = Date.now();
		await answer(TRACK, { status: 503 });
		await run(now - 2 * MINUTE);
		await run(now - MINUTE);
		const html = await (await page()).text();
		expect(html).toContain("<h1>Track is down</h1>");
		expect(html).toContain("Answered 503, not 200.");
		const data = await (await page("/api/status")).json<{ status: string; incidents: unknown[] }>();
		expect(data.status).toBe("down");
		expect(data.incidents).toEqual([
			{
				service: "track",
				name: "Track",
				kind: "down",
				startedAt: expect.any(Number),
				endedAt: null,
				error: "Answered 503, not 200.",
			},
		]);
	});

	it("counts eligible incidents before the cap and excludes retired services", async () => {
		const now = T0;
		const day = 24 * 60 * MINUTE;
		const insert = env.DB.prepare(
			"INSERT INTO incident (service, started_at, ended_at, kind) VALUES (?1, ?2, ?3, 'down')",
		);
		await env.DB.batch([
			insert.bind("site", now - 31 * day, null),
			...Array.from({ length: 22 }, (_, index) =>
				insert.bind("site", now - index * MINUTE, now - index * MINUTE + 1),
			),
			...Array.from({ length: 6 }, (_, index) => insert.bind("retired", now + index, null)),
			insert.bind("site", now - 31 * day, now - 30 * day),
		]);
		await clearStatusCache("status.test", now);
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			const data = await (await page("/api/status")).json<{
				incidentTotal: number;
				incidents: { service: string; startedAt: number; endedAt: number | null }[];
			}>();
			expect(data.incidentTotal).toBe(23);
			expect(data.incidents).toHaveLength(20);
			expect(data.incidents.map((incident) => incident.startedAt)).toEqual([
				now - 31 * day,
				...Array.from({ length: 19 }, (_, index) => now - index * MINUTE),
			]);
			expect(data.incidents[0]).toMatchObject({ service: "site", endedAt: null });
			const html = await (await page()).text();
			expect(html).toContain("Showing 20 of 23 incidents.");
			expect(html.match(/<li class="(?:open|closed) down">/g)).toHaveLength(20);
		} finally {
			clock.mockRestore();
		}
	});

	it("omits the truncation note when exactly 20 incidents qualify", async () => {
		const now = T0;
		const insert = env.DB.prepare(
			"INSERT INTO incident (service, started_at, ended_at) VALUES ('site', ?1, ?2)",
		);
		await env.DB.batch(
			Array.from({ length: 20 }, (_, index) => insert.bind(now - index * MINUTE, now)),
		);
		await clearStatusCache("status.test", now);
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			const data = await (await page("/api/status")).json<{
				incidentTotal: number;
				incidents: unknown[];
			}>();
			expect(data.incidentTotal).toBe(20);
			expect(data.incidents).toHaveLength(20);
			expect(await (await page()).text()).not.toContain("Showing 20 of");
		} finally {
			clock.mockRestore();
		}
	});

	it("reports zero and the empty state when no configured incident qualifies", async () => {
		const now = T0;
		const day = 24 * 60 * MINUTE;
		const insert = env.DB.prepare(
			"INSERT INTO incident (service, started_at, ended_at) VALUES (?1, ?2, ?3)",
		);
		await env.DB.batch([
			insert.bind("site", now - 31 * day, now - 30 * day),
			insert.bind("retired", now, null),
		]);
		await clearStatusCache("status.test", now);
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			const data = await (await page("/api/status")).json<{
				incidentTotal: number;
				incidents: unknown[];
			}>();
			expect(data.incidentTotal).toBe(0);
			expect(data.incidents).toEqual([]);
			const html = await (await page()).text();
			expect(html).toContain("No incidents in the last 30 days.");
			expect(html).not.toContain("Showing ");
		} finally {
			clock.mockRestore();
		}
	});

	it("lists an outage that began before the 30 days and ended in them, with its whole length", async () => {
		const now = T0;
		const day = 24 * 60 * MINUTE;
		await env.DB.prepare(
			"INSERT INTO incident (service, started_at, ended_at) VALUES ('site', ?1, ?2)",
		)
			.bind(now - 33 * day, now - 2 * day)
			.run();
		await clearStatusCache("status.test", now);
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		try {
			expect(await (await page("/api/status")).json()).toMatchObject({
				incidentTotal: 1,
				incidents: [{ service: "site", startedAt: now - 33 * day, endedAt: now - 2 * day }],
			});
			const html = await (await page()).text();
			expect(html).toContain("down for 31 d · 10 Oct 2026, 14:00–10 Nov 2026, 14:00 UTC");
			expect(html).not.toContain("No incidents in the last 30 days.");
		} finally {
			clock.mockRestore();
		}
	});

	it("draws amber words in the darker amber, not the bright one of the bars and dots", async () => {
		const html = await (await page()).text();
		expect(html).toContain(".state.slow { color: var(--minor-text); }");
		expect(html).toContain(".incidents .open.maintenance strong { color: var(--minor-text); }");
		expect(html).not.toMatch(/[{;]\s*color: var\(--minor\)/);
	});

	it("names what is slow, with how long it took, and lists the spell", async () => {
		const now = Date.now();
		await answer(TRACK, { delay: SLOW + 150 });
		await runs(now - 5 * MINUTE, 5);
		const html = await (await page()).text();
		expect(html).toContain("<h1>Track is slow</h1>");
		expect(html).toMatch(
			/<span class="state slow"><span class="dot"><\/span>Slow · \d+ ms<\/span>/,
		);
		expect(html).toMatch(/<strong>Track<\/strong> slow since /);
	});

	it("says nothing was checked yet on a page no check has reached", async () => {
		const html = await (await page()).text();
		expect(html).toContain("<h1>Not checked yet</h1>");
		expect(html).not.toContain("The checks have stopped");
	});

	it("says the checks stopped when none ran for five minutes", async () => {
		await run(Date.now() - 10 * MINUTE);
		const data = await statusData(env, Date.now());
		expect(data.status).toBe("unknown");
		expect(await (await page()).text()).toContain("The checks have stopped");
	});

	it("tells a monitor outside by its status alone whether the checks still run", async () => {
		const empty = await page("/api/fresh");
		expect(empty.status).toBe(503);
		expect(await empty.text()).toBe("No check has run yet.");

		await run(Date.now() - MINUTE);
		const fresh = await page("/api/fresh");
		expect(fresh.status).toBe(200);
		expect(fresh.headers.get("cache-control")).toBe("no-store");
		expect(await fresh.text()).toMatch(/^Checked \d+ min ago\.$/);
		// UptimeRobot's free plan asks with HEAD.
		const head = await worker.fetch(
			new Request("https://status.test/api/fresh", { method: "HEAD" }),
			env,
		);
		expect(head.status).toBe(200);

		await env.DB.prepare("UPDATE service_state SET checked_at = ?1")
			.bind(Date.now() - 10 * MINUTE)
			.run();
		const stopped = await page("/api/fresh");
		expect(stopped.status).toBe(503);
		expect(await stopped.text()).toBe("The checks have stopped: the last ran 10 min ago.");
	});

	it("says on /api/fresh what it gave up lately, where alert mail is set up, and only there", async () => {
		await run(Date.now() - MINUTE);
		const long = Date.now() - 5 * 24 * 60 * MINUTE;
		await env.DB.prepare(
			"INSERT INTO incident (service, started_at, ended_at, error, kind) VALUES ('site', ?1, ?2, 'Down.', 'down')",
		)
			.bind(long, long + MINUTE)
			.run();
		// A page without alert mail never sent one, so it gave none up: its answer is as before.
		expect(await (await page("/api/fresh")).text()).toMatch(/^Checked \d+ min ago\.$/);

		const mailed = { ...env, ALERT_TO: "owner@example.com", EMAIL: { send: async () => ({}) } };
		const answer = await worker.fetch(
			new Request("https://status.test/api/fresh"),
			mailed as unknown as typeof env,
		);
		expect(answer.status).toBe(200);
		expect(await answer.text()).toMatch(
			/^Checked \d+ min ago\. Given up after three days of tries, in the last 30 days: 1 alert mail\.$/,
		);
	});

	it("escapes what it shows", async () => {
		// A name no real setting has, to show it can't reach the page as markup.
		const named = { ...env, SERVICES: [{ id: "x", name: "<b>X</b>", url: "https://x.test/" }] };
		await tick(named, Date.now() - MINUTE, { retryAfter: 0 });
		const response = await worker.fetch(
			new Request("https://status.test/"),
			named as unknown as Env,
		);
		const html = await response.text();
		expect(html).toContain("&lt;b&gt;X&lt;/b&gt;");
		expect(html).not.toContain("<b>X</b>");
	});

	it("answers a plain 500 of its own when SERVICES is set wrong, and logs why", async () => {
		const logged: string[] = [];
		const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
			logged.push(String(line));
		});
		try {
			for (const [SERVICES, why] of [
				["[]", "SERVICES is a list of services to check."],
				[[{ id: "x", name: "X", url: "http://x.test/" }], "SERVICES[0].url is an https URL."],
			] as const) {
				const misconfigured = { ...env, SERVICES } as unknown as Env;
				for (const path of ["/", "/?refresh=off", "/api/status"]) {
					logged.length = 0;
					const response = await worker.fetch(
						new Request(`https://status.test${path}`),
						misconfigured,
					);
					expect(response.status, path).toBe(500);
					expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
					expect(response.headers.get("cache-control")).toBe("no-cache");
					expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
					expect(await response.text()).toBe("This status page is not configured correctly.");
					expect(logged.map((line) => JSON.parse(line))).toEqual([{ configError: why }]);
				}
			}
			// What a monitor outside asks doesn't read SERVICES, and still answers.
			const fresh = await worker.fetch(new Request("https://status.test/api/fresh"), {
				...env,
				SERVICES: "[]",
			} as unknown as Env);
			expect(fresh.status).toBe(503);
			expect(await fresh.text()).toBe("No check has run yet.");
		} finally {
			spy.mockRestore();
		}
	});

	it("doesn't hide SERVICES set wrong behind a recent snapshot", async () => {
		const firstAt = Math.floor(Date.now() / MINUTE) * MINUTE + 1000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(firstAt);
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			expect((await page()).status).toBe(200);
			expect((await page("/api/status")).status).toBe(200);
			clock.mockReturnValue(firstAt + MINUTE);
			const misconfigured = { ...env, SERVICES: "[]" } as unknown as Env;
			for (const path of ["/", "/api/status"]) {
				const response = await worker.fetch(
					new Request(`https://status.test${path}`),
					misconfigured,
				);
				expect(response.status, path).toBe(500);
				expect(response.headers.get("x-status-snapshot")).toBeNull();
			}
		} finally {
			spy.mockRestore();
			clock.mockRestore();
		}
	});

	it("answers only GET, at its own paths", async () => {
		expect((await page("/nope")).status).toBe(404);
		expect(
			(await worker.fetch(new Request("https://status.test/", { method: "POST" }), env)).status,
		).toBe(405);
		expect((await page("/favicon.svg")).headers.get("content-type")).toBe("image/svg+xml");
	});
});

describe("manual entries", () => {
	const KEY = "test-manual-key-with-at-least-32-chars";
	const signed = (body: unknown, key = KEY) =>
		worker.fetch(
			new Request("https://status.test/api/manual", {
				method: "POST",
				headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
			{ ...env, MANUAL_KEY: KEY } as Env,
		);

	it("refreshes a cached page after a manual incident is posted", async () => {
		const empty = await worker.fetch(new Request("https://status.test/"), env);
		expect(await empty.text()).toContain("Not checked yet");
		const pausedEmpty = await worker.fetch(new Request("https://status.test/?refresh=off"), env);
		expect(await pausedEmpty.text()).toContain("Not checked yet");
		const posted = await signed({
			kind: "incident",
			service: "track",
			text: "Customers can't sign in.",
		});
		expect(posted.status).toBe(201);
		const html = await (await worker.fetch(new Request("https://status.test/"), env)).text();
		expect(html).toContain("manual incident since");
		expect(html).toContain("Customers can't sign in.");
		const paused = await (
			await worker.fetch(new Request("https://status.test/?refresh=off"), env)
		).text();
		expect(paused).toContain("manual incident since");
		expect(paused).not.toContain('http-equiv="refresh"');
	});

	it("is off without a key, and refuses a wrong one", async () => {
		const off = await worker.fetch(
			new Request("https://status.test/api/manual", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			}),
			env,
		);
		expect(off.status).toBe(404);
		expect((await signed({ action: "post" }, "wrong")).status).toBe(401);
	});

	it("posts a manual incident, shows it as down, ends it, and alerts once", async () => {
		const box = mailbox();
		const now = Date.now();
		await run(now - MINUTE, box);
		const posted = await signed({
			kind: "incident",
			service: "track",
			text: "Customers can't sign in <yet>.",
			startedAt: now - 30_000,
		});
		expect(posted.status).toBe(201);
		const { id } = await posted.json<{ id: number }>();
		expect(await rows("SELECT service, kind, started_at, ended_at, error FROM incident")).toEqual([
			{
				service: "track",
				kind: "manual",
				started_at: now - 30_000,
				ended_at: null,
				error: "Customers can't sign in <yet>.",
			},
		]);

		let data = await statusData(env, now);
		expect(data.status).toBe("down");
		expect(data.services.find((service) => service.id === "track")).toMatchObject({
			status: "down",
			since: now - 30_000,
		});
		const html = await (await worker.fetch(new Request("https://status.test/"), env)).text();
		expect(html).toContain("manual incident since");
		expect(html).toContain("Customers can't sign in &lt;yet&gt;.");
		expect(html).not.toContain("<yet>");

		await run(now, box);
		expect(box.sent.map((message) => message.subject)).toEqual(["Track incident"]);
		expect((await signed({ action: "end", id: id + 1, endedAt: now })).status).toBe(404);
		expect((await signed({ action: "end", id, endedAt: now })).status).toBe(200);
		await run(now + MINUTE, box);
		expect(box.sent.map((message) => message.subject)).toEqual([
			"Track incident",
			"Track incident ended",
		]);
		data = await statusData(env, now + MINUTE);
		expect(data.status).toBe("up");
	});

	it.each([
		{ first: "checks", offset: 2 },
		{ first: "manual incident", offset: -2 },
	])(
		"keeps the earlier outage time on the card and API when $first came first",
		async ({ offset }) => {
			const now = Date.now();
			const outage = now - (now % MINUTE) - 3 * MINUTE;
			const manual = outage + offset * MINUTE;
			await answer(TRACK, { status: 503 });
			await runs(outage, 2);
			const post = await signed({
				kind: "incident",
				service: "track",
				text: "Investigating.",
				startedAt: manual,
			});
			expect(post.status).toBe(201);

			const response = await worker.fetch(new Request("https://status.test/api/status"), env);
			const data = await response.json<Awaited<ReturnType<typeof statusData>>>();
			const since = Math.min(outage, manual);
			expect(data.services.find((s) => s.id === "track")).toMatchObject({ status: "down", since });
			expect(data.incidents).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ service: "track", kind: "down", startedAt: outage }),
					expect.objectContaining({ service: "track", kind: "manual", startedAt: manual }),
				]),
			);
			const html = await (await worker.fetch(new Request("https://status.test/"), env)).text();
			expect(html).toContain(`Down since ${clock(since)} UTC`);

			const stale = await statusData(env, now + 10 * MINUTE);
			expect(stale.services.find((s) => s.id === "track")?.since).toBe(manual);
		},
	);

	it("shows an open manual incident when checks are missing or stale", async () => {
		const now = Date.now();
		const startedAt = now - 2 * MINUTE;
		expect(
			(await signed({ kind: "incident", service: "track", text: "Manual outage.", startedAt }))
				.status,
		).toBe(201);

		const withoutCheck = await statusData(env, now);
		expect(withoutCheck.services.find((service) => service.id === "track")).toMatchObject({
			status: "down",
			since: startedAt,
			checkedAt: null,
		});

		const checkedAt = now - (now % MINUTE) - MINUTE;
		await run(checkedAt);
		const withStaleCheck = await statusData(env, now + 10 * MINUTE);
		expect(withStaleCheck.services.find((service) => service.id === "track")).toMatchObject({
			status: "down",
			since: startedAt,
			checkedAt,
		});
	});

	it("keeps the earliest open incident even outside the recent timeline", async () => {
		const now = Date.now();
		const startedAt = now - 3 * MINUTE;
		await run(now - MINUTE);
		const insert = env.DB.prepare(
			"INSERT INTO incident (service, started_at, kind) VALUES (?1, ?2, 'manual')",
		);
		await env.DB.batch([
			insert.bind("track", startedAt),
			insert.bind("track", startedAt + 1),
			...Array.from({ length: 20 }, (_, index) => insert.bind("site", now - index)),
		]);

		const data = await statusData(env, now);
		expect(data.incidents).toHaveLength(20);
		expect(data.incidents.some((incident) => incident.service === "track")).toBe(false);
		expect(data.services.find((service) => service.id === "track")).toMatchObject({
			status: "down",
			since: startedAt,
		});
	});

	it("reports a conflict for an incident close that loses a race", async () => {
		const now = Date.now();
		const startedAt = now - MINUTE;
		const posted = await signed({ kind: "incident", service: "track", text: "Outage.", startedAt });
		expect(posted.status).toBe(201);
		const { id } = await posted.json<{ id: number }>();

		expect((await signed({ action: "end", id, endedAt: startedAt })).status).toBe(400);
		const closed = await Promise.all([
			signed({ action: "end", id, endedAt: now - 1 }),
			signed({ action: "end", id, endedAt: now }),
		]);
		expect(closed.map((response) => response.status).sort()).toEqual([200, 409]);
		const accepted = closed.find((response) => response.status === 200);
		const result = await accepted?.json<{ endedAt: number }>();
		expect(await rows("SELECT ended_at FROM incident")).toEqual([{ ended_at: result?.endedAt }]);
	});

	it("rejects a future end without closing a manual incident", async () => {
		const now = Date.now();
		const input = { kind: "incident", service: "track", text: "Outage.", startedAt: now - MINUTE };
		const future = now + MINUTE;
		expect((await signed({ ...input, endedAt: future })).status).toBe(400);
		const posted = await signed(input);
		expect(posted.status).toBe(201);
		const { id } = await posted.json<{ id: number }>();
		expect((await signed({ action: "end", id, endedAt: future })).status).toBe(400);
		expect(await rows("SELECT ended_at FROM incident")).toEqual([{ ended_at: null }]);
	});

	it("takes back a window that has not started, and ends a running one", async () => {
		const now = Date.now();
		const window = async (startedAt: number) => {
			const posted = await signed({
				kind: "maintenance",
				service: "track",
				text: "Upgrade.",
				startedAt,
				endedAt: now + 3_600_000,
			});
			return (await posted.json<{ id: number }>()).id;
		};
		const planned = await window(now + 600_000);
		const running = await window(now - 600_000);

		expect((await signed({ action: "end", id: planned })).status).toBe(200);
		expect((await signed({ action: "end", id: planned })).status).toBe(404);
		expect((await signed({ action: "end", id: running })).status).toBe(200);
		expect((await signed({ action: "end", id: running })).status).toBe(409);
		const left = await rows("SELECT id, ended_at FROM incident");
		expect(left).toHaveLength(1);
		expect(left[0]).toMatchObject({ id: running });
		expect(left[0]?.["ended_at"]).toBeLessThanOrEqual(Date.now());
	});

	it("posts a maintenance window without changing the service's health", async () => {
		const now = Date.now();
		await run(now - MINUTE);
		const posted = await signed({
			kind: "maintenance",
			service: "site",
			text: "Database upgrade.",
			startedAt: now + 2 * 60 * MINUTE,
			endedAt: now + 3 * 60 * MINUTE,
		});
		expect(posted.status).toBe(201);
		const data = await statusData(env, now);
		expect(data.status).toBe("up");
		expect(data.incidents[0]).toMatchObject({ kind: "maintenance", service: "site" });
		const html = await (await worker.fetch(new Request("https://status.test/"), env)).text();
		expect(html).toContain("maintenance planned for");
	});

	it("refuses entries it can't show as written", async () => {
		const now = Date.now();
		for (const [body, message] of [
			[{ kind: "incident", service: "nope", text: "x" }, "service is not one of SERVICES"],
			[{ kind: "incident", service: "site", text: "" }, "text is 1 to 500"],
			[
				{ kind: "incident", service: "site", text: "x", startedAt: now + 2 * MINUTE },
				"An incident does not start in the future",
			],
			[
				{ kind: "maintenance", service: "site", text: "x", startedAt: now },
				"Maintenance needs endedAt",
			],
			[
				{ kind: "maintenance", service: "site", text: "x", startedAt: now, endedAt: now },
				"endedAt is after startedAt",
			],
		] as const) {
			const response = await signed(body);
			expect(response.status).toBe(400);
			expect((await response.json<{ error: string }>()).error).toContain(message);
		}
	});
});

describe("words", () => {
	it("give shares rounded down and durations in plain units", () => {
		expect(percent(1)).toBe("100%");
		expect(percent(0.99999)).toBe("99.99%");
		expect(percent(0.5)).toBe("50.00%");
		expect(duration(20_000)).toBe("1 min");
		expect(duration(7 * MINUTE)).toBe("7 min");
		expect(duration(125 * MINUTE)).toBe("2 h 5 min");
		expect(duration(120 * MINUTE)).toBe("2 h");
		expect(duration(28 * 60 * MINUTE)).toBe("1 d 4 h");
	});

	it("tell an open incident, an ended one, and one that ended before its alert", () => {
		const service = { name: "Track", url: TRACK };
		const base = {
			id: 1,
			service: "track",
			kind: "down" as const,
			started_at: T0,
			error: "Answered 503, not 200.",
			resolved_alerted_at: null,
		};
		expect(
			messageFor({ ...base, ended_at: null, alerted_at: null }, service, "https://s.test").subject,
		).toBe("Track is down");
		expect(
			messageFor({ ...base, ended_at: T0 + 7 * MINUTE, alerted_at: T0 }, service, "https://s.test")
				.subject,
		).toBe("Track is back up");
		expect(
			messageFor(
				{ ...base, ended_at: T0 + 7 * MINUTE, alerted_at: null },
				service,
				"https://s.test",
			).subject,
		).toBe("Track was down for 7 min");
		const slow = { ...base, kind: "slow" as const, error: "Answered in 4.8 s." };
		const open = messageFor(
			{ ...slow, ended_at: null, alerted_at: null },
			service,
			"https://s.test",
		);
		expect(open.subject).toBe("Track is slow");
		expect(open.text).toContain("When it turned slow: Answered in 4.8 s.");
		expect(
			messageFor({ ...slow, ended_at: T0 + 7 * MINUTE, alerted_at: T0 }, service, "https://s.test")
				.subject,
		).toBe("Track answers quickly again");
		expect(
			messageFor(
				{ ...slow, ended_at: T0 + 7 * MINUTE, alerted_at: null },
				service,
				"https://s.test",
			).subject,
		).toBe("Track was slow for 7 min");
	});
});

describe("branding", () => {
	const incident = {
		id: 1,
		service: "track",
		kind: "down" as const,
		started_at: T0,
		ended_at: null,
		error: "Answered 503, not 200.",
		alerted_at: null,
		resolved_alerted_at: null,
	};

	it("has neutral defaults that name no one", () => {
		const brand = brandOf({});
		expect(brand).toMatchObject({ name: "Status", pageUrl: undefined, homeUrl: undefined });
		expect(userAgentOf({})).toBe("StatusMonitor/1");
		const { text } = messageFor(incident, { name: "Track", url: TRACK }, undefined);
		expect(text).not.toContain("Gateweave");
		expect(text).not.toContain("Status:");
		expect(text.endsWith("Status checks every minute.")).toBe(true);
	});

	it("drops a PAGE_URL or HOME_URL that is not http(s)", async () => {
		const settings = { PAGE_URL: "javascript:alert(1)", HOME_URL: "ftp://acme.test/" };
		expect(brandOf(settings)).toMatchObject({ pageUrl: undefined, homeUrl: undefined });
		expect(brandOf({ PAGE_URL: "not a url" }).pageUrl).toBeUndefined();
		expect(userAgentOf(settings)).toBe("StatusMonitor/1");
		const html = await (
			await worker.fetch(new Request("https://status.test/"), { ...env, ...settings })
		).text();
		expect(html).not.toContain("javascript:");
		expect(html).not.toContain("ftp://");
	});

	it("takes the name, address and links from settings", async () => {
		const settings = {
			PAGE_NAME: "Acme Status",
			PAGE_DESCRIPTION: "Is Acme up?",
			PAGE_URL: "https://status.acme.test",
			HOME_URL: "https://acme.test",
		};
		expect(userAgentOf(settings)).toBe("StatusMonitor/1 (+https://status.acme.test/)");
		const { text } = messageFor(
			incident,
			{ name: "Track", url: TRACK },
			"https://status.acme.test/",
			"Acme Status",
		);
		expect(text).toContain("Status: https://status.acme.test/");
		expect(text.endsWith("Acme Status checks every minute.")).toBe(true);
		const html = await (
			await worker.fetch(new Request("https://status.test/"), { ...env, ...settings })
		).text();
		expect(html).toContain("<title>Acme Status</title>");
		expect(html).toContain('<meta name="description" content="Is Acme up?">');
		expect(html).toContain('href="https://acme.test/"');
		expect(html).not.toContain("Gateweave");
	});

	it("gives a shared link its title, description and address, from settings", async () => {
		const head = async (settings: object) => {
			await clearStatusCache("status.test");
			const response = await worker.fetch(new Request("https://status.test/"), {
				...env,
				...settings,
			});
			return [
				...(await response.text()).matchAll(/<meta (?:property="og:|name="twitter:).*>/g),
			].map(([tag]) => tag);
		};
		expect(
			await head({
				PAGE_NAME: 'Acme "Status"',
				PAGE_DESCRIPTION: "Is Acme up?",
				PAGE_URL: "https://status.acme.test",
			}),
		).toEqual([
			'<meta property="og:type" content="website">',
			'<meta property="og:title" content="Acme &quot;Status&quot;">',
			'<meta property="og:description" content="Is Acme up?">',
			'<meta property="og:url" content="https://status.acme.test/">',
			'<meta name="twitter:card" content="summary">',
		]);
		expect((await head({})).join()).not.toContain("og:url");
	});
});

describe("one manual entry for one requestId", () => {
	const KEY = "test-manual-key-with-at-least-32-chars";
	const signed = (body: unknown) =>
		worker.fetch(
			new Request("https://status.test/api/manual", {
				method: "POST",
				headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
			{ ...env, MANUAL_KEY: KEY } as Env,
		);
	const entry = { kind: "incident", service: "track", text: "Sign-in is failing." };

	it("answers a repeat with the first entry, also two at once, and after it has ended", async () => {
		const both = await Promise.all([
			signed({ ...entry, requestId: "outage-1" }),
			signed({ ...entry, requestId: "outage-1" }),
		]);
		expect(both.map((r) => r.status)).toEqual([201, 201]);
		const [first, second] = await Promise.all(both.map((r) => r.json<{ id: number }>()));
		expect(second).toEqual(first);
		expect((await signed({ action: "end", id: first?.id })).status).toBeLessThan(300);
		const again = await signed({ ...entry, requestId: "outage-1" });
		expect(again.status).toBe(201);
		expect(await again.json()).toMatchObject({ id: first?.id, endedAt: expect.any(Number) });
		expect(await rows("SELECT id FROM incident")).toHaveLength(1);
		// Without an id nothing changes: the same words are another entry.
		await signed(entry);
		await signed(entry);
		expect(await rows("SELECT id FROM incident")).toHaveLength(3);
	});

	it("refuses the same requestId with other content", async () => {
		expect((await signed({ ...entry, requestId: "outage-2" })).status).toBe(201);
		for (const other of [
			{ text: "Something else." },
			{ service: "site" },
			{ startedAt: 1_780_000_000_000 },
		]) {
			const refused = await signed({ ...entry, ...other, requestId: "outage-2" });
			expect(refused.status).toBe(409);
		}
		expect(await rows("SELECT error FROM incident")).toEqual([{ error: entry.text }]);
	});

	it("refuses a requestId it can't keep", async () => {
		for (const requestId of ["", "a b", "x".repeat(101), 7]) {
			expect((await signed({ ...entry, requestId })).status).toBe(400);
		}
		expect(await rows("SELECT id FROM incident")).toEqual([]);
	});
});

describe("an alert is claimed before it is sent", () => {
	/** A mail service that takes each message, and whose answer can be lost or be its own fault. */
	function lossy(code?: string) {
		const box = mailbox();
		const state = { lost: true };
		const send = box.binding.send.bind(box.binding) as (m: unknown) => Promise<unknown>;
		box.binding.send = (async (message: unknown) => {
			const result = await send(message);
			if (state.lost) throw Object.assign(new Error("no answer"), code ? { code } : {});
			return result;
		}) as SendEmail["send"];
		return { box, state };
	}

	async function open(startedAt: number) {
		await env.DB.prepare("INSERT INTO incident (service, started_at, error) VALUES (?1, ?2, ?3)")
			.bind("track", startedAt, "Answered 503, not 200.")
			.run();
	}

	const at = (minutes: number) => T0 + minutes * MINUTE;
	const takeover = ALERT_CLAIM_MS / MINUTE;
	const send = (box: ReturnType<typeof mailbox>, minute: number) =>
		sendAlerts(monitorEnv(box), [], at(minute));

	it("sends once when two runs look at the same time", async () => {
		const box = mailbox();
		await open(T0);
		await Promise.all([send(box, 1), send(box, 1)]);
		expect(box.sent).toHaveLength(1);
	});

	for (const code of [undefined, "E_INTERNAL_SERVER_ERROR"]) {
		it(`tries once more after an unclear answer (${code ?? "none"}), then says so`, async () => {
			const { box } = lossy(code);
			await open(T0);
			expect(await send(box, 1)).toMatchObject({ sent: 0, failed: 1 });
			for (let minute = 2; minute <= takeover; minute++) await send(box, minute);
			expect(box.sent).toHaveLength(1);
			expect(await send(box, 1 + takeover)).toMatchObject({ sent: 0, failed: 1 });
			expect(box.sent).toHaveLength(2);
			expect(await send(box, 1 + 2 * takeover)).toEqual({ sent: 0, failed: 0, unconfirmed: 1 });
			expect(await send(box, 2 + 2 * takeover)).toEqual({ sent: 0, failed: 0 });
			expect(box.sent).toHaveLength(2);
		});
	}

	it("takes over a claim that was cut off, after a short time", async () => {
		const box = mailbox();
		await open(T0);
		await env.DB.prepare("UPDATE incident SET alert_claim_at = ?1, alert_claim_for = 0")
			.bind(at(1))
			.run();
		await send(box, takeover);
		expect(box.sent).toHaveLength(0);
		expect(await send(box, 1 + takeover)).toEqual({ sent: 1, failed: 0 });
		await send(box, 2 + 2 * takeover);
		expect(box.sent).toHaveLength(1);
	});

	it("still says an incident ended when the answer about its start was lost", async () => {
		const { box, state } = lossy();
		await open(T0);
		await send(box, 1);
		state.lost = false;
		await send(box, 2);
		expect(box.sent).toHaveLength(1);
		await env.DB.prepare("UPDATE incident SET ended_at = ?1").bind(at(3)).run();
		expect(await send(box, 3)).toEqual({ sent: 1, failed: 0 });
		expect(box.sent.map((m) => m.subject)).toEqual(["track is down", "track was down for 3 min"]);
		await send(box, 3 + takeover);
		expect(box.sent).toHaveLength(2);
	});
});

describe("alerts with no sender set", () => {
	it("send nothing, say which setting is missing once, and let the run go on", async () => {
		await env.DB.prepare("INSERT INTO incident (service, started_at, error) VALUES (?1, ?2, ?3)")
			.bind("track", T0, "Answered 503, not 200.")
			.run();
		const box = mailbox();
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const run = await tick({ ...monitorEnv(box), ALERT_FROM: "" }, T0 + MINUTE, {
				retryAfter: 0,
			});
			// What comes after the alerts, filing in Track, still happens.
			expect(run.track).toBeDefined();
			expect(run.alerts).toEqual({ sent: 0, failed: 0 });
			expect(box.sent).toHaveLength(0);
			expect(logged.mock.calls).toEqual([
				[JSON.stringify({ alerts: "not sent", missing: "ALERT_FROM" })],
			]);

			// The mail is still owed, and goes once the sender is set.
			await sendAlerts(monitorEnv(box), [], T0 + 2 * MINUTE);
			expect(box.sent).toHaveLength(1);
		} finally {
			logged.mockRestore();
		}
	});
});
