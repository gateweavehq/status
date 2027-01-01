import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src";
import { messageFor } from "../src/alerts";
import { checkOnce, lateJobsIn } from "../src/check";
import {
	ConfigError,
	hiddenServicesOf,
	publicServicesOf,
	type Service,
	servicesOf,
} from "../src/config";
import { dueServices, type MonitorEnv, SLOW_AFTER, tick } from "../src/monitor";
import { statusData } from "../src/status";
import { clearStatusCache } from "../src/status-cache";

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 10, 12, 14, 0);
const HIDDEN_URL = "https://jobs-internal.test/health";
const SITE = { id: "site", name: "Website", url: "https://site.test/" };
const HIDDEN = {
	id: "nightly-jobs",
	name: "Zebra jobs",
	url: HIDDEN_URL,
	public: false,
	everyMinutes: 5,
	downAfter: 3,
};
const LATE = JSON.stringify({
	ok: false,
	jobs: [
		{ name: "quokka-export", ageMinutes: 4321, state: "late" },
		{ name: "walrus-cleanup", ageMinutes: 2, state: "ok" },
		{ name: "ibex-report", ageMinutes: 77, state: "failed", detail: "secret plans" },
	],
});
/** Anything here in a public answer would say that the service exists, or how it is. */
const TRACES = [
	"nightly",
	"zebra",
	"jobs",
	"internal",
	"quokka",
	"walrus",
	"ibex",
	"503",
	"secret",
];

async function control(path: string, body?: unknown) {
	return fetch(`https://control.test${path}`, {
		method: body === undefined ? "GET" : "POST",
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

const late = () => control("/__set", { [HIDDEN_URL]: { status: 503, body: LATE } });

/** A service binding that answers as the hidden jobs do when late, and notes what it was asked. */
function boundJobs(
	answer: () => Response = () =>
		new Response(LATE, { status: 503, headers: { "content-type": "application/json" } }),
) {
	const asked: { path: string; method: string; userAgent: string | null }[] = [];
	return {
		asked,
		binding: {
			async fetch(input: RequestInfo | URL, init?: RequestInit) {
				const request = new Request(input, init);
				asked.push({
					path: new URL(request.url).pathname,
					method: request.method,
					userAgent: request.headers.get("user-agent"),
				});
				return answer();
			},
		},
	};
}
/** The hidden jobs, reached over a binding instead of an address. */
const BOUND = {
	id: "nightly-jobs",
	name: "Zebra jobs",
	binding: "ZEBRA_JOBS",
	path: "/health/jobs",
	public: false,
	everyMinutes: 5,
	downAfter: 3,
};

async function rows(sql: string) {
	return (await env.DB.prepare(sql).all()).results;
}

function mailbox() {
	const box = {
		failing: false,
		sent: [] as { subject: string; text: string }[],
		binding: {
			async send(message: { subject: string; text: string }) {
				if (box.failing) throw Object.assign(new Error("no"), { code: "E_SENDER_NOT_VERIFIED" });
				box.sent.push(message);
				return { messageId: "test" };
			},
		} as unknown as SendEmail,
	};
	return box;
}

function envWith(services: unknown[], box?: ReturnType<typeof mailbox>, more: object = {}) {
	return {
		...env,
		SERVICES: services,
		PAGE_URL: "https://status.test",
		...(box ? { EMAIL: box.binding, ALERT_TO: "owner@example.com" } : {}),
		...more,
	} as unknown as Env & MonitorEnv;
}

async function runs(
	on: MonitorEnv,
	from: number,
	count: number,
	options: { send?: typeof fetch; slowMs?: number } = {},
) {
	const reports = [];
	for (let i = 0; i < count; i++) {
		reports.push(await tick(on, from + i * MINUTE, { retryAfter: 0, ...options }));
	}
	return reports;
}

beforeEach(async () => {
	await control("/__reset");
	await clearStatusCache("status.test");
	await env.DB.batch(
		["check_result", "daily", "service_state", "incident"].map((table) =>
			env.DB.prepare(`DELETE FROM ${table}`),
		),
	);
});

describe("a service that isn't public, in SERVICES", () => {
	it("is marked with public: false, and may have its own interval and number of failures", () => {
		expect(servicesOf([SITE, HIDDEN])[1]).toEqual({ ...HIDDEN, expect: 200 });
		expect(publicServicesOf([SITE, HIDDEN]).map((s) => s.id)).toEqual(["site"]);
		// Said or not, a service is public.
		expect(servicesOf([{ ...SITE, public: true }])).toEqual(servicesOf([SITE]));
	});

	it("is refused when the setting could be read in two ways", () => {
		const wrong: [unknown[], string][] = [
			[[SITE, { ...HIDDEN, public: "false" }], "public is true or false"],
			[[SITE, { ...HIDDEN, public: null }], "public is true or false"],
			[[SITE, { ...HIDDEN, everyMinutes: 0 }], "everyMinutes is a whole number"],
			[[SITE, { ...HIDDEN, everyMinutes: 61 }], "everyMinutes is a whole number"],
			[[SITE, { ...HIDDEN, downAfter: 1.5 }], "downAfter is a whole number"],
			[[{ ...SITE, everyMinutes: 5 }], 'need "public": false'],
			[[{ ...SITE, downAfter: 3 }], 'need "public": false'],
			[[HIDDEN], "at least one service that is public"],
		];
		for (const [value, message] of wrong) {
			expect(() => servicesOf(value), message).toThrow(ConfigError);
			expect(() => servicesOf(value), message).toThrow(message);
		}
	});
});

describe("the secret HIDDEN_SERVICES", () => {
	const known = servicesOf([SITE]);
	const { public: _, ...unmarked } = HIDDEN;
	/** Secrets that can't be read, each holding a name and an address, and what is said of them. */
	const UNREADABLE: [string, string][] = [
		[`[{"id":"nightly-jobs","name":"Zebra jobs","url":"${HIDDEN_URL}"`, "isn't JSON"],
		[JSON.stringify({ services: [HIDDEN] }), "isn't a list"],
		[JSON.stringify([{ ...HIDDEN, public: true }]), "[0].public can't be true"],
		[JSON.stringify([HIDDEN, HIDDEN]), "[1].id is used before"],
		[JSON.stringify([{ ...HIDDEN, id: "site" }]), "[0].id is used before"],
		[JSON.stringify([{ ...HIDDEN, id: "Zebra jobs" }]), "[0].id is lower-case"],
		[JSON.stringify([{ ...HIDDEN, url: "http://jobs-internal.test/" }]), "[0].url is an https"],
		[JSON.stringify([{ ...HIDDEN, everyMinutes: "zebra" }]), "[0].everyMinutes is a whole"],
	];

	it("holds entries as in SERVICES, hidden whether they say so or not", () => {
		const hidden = [{ ...HIDDEN, expect: 200 }];
		expect(hiddenServicesOf(JSON.stringify([unmarked]), known)).toEqual(hidden);
		expect(hiddenServicesOf(JSON.stringify([HIDDEN]), known)).toEqual(hidden);
		// As a file with a byte order mark and a last line break gives it.
		expect(hiddenServicesOf(`\ufeff${JSON.stringify([HIDDEN])}\r\n`, known)).toEqual(hidden);
	});

	it("changes nothing when it is missing or empty", async () => {
		for (const HIDDEN_SERVICES of [undefined, "", " \n", "[]"]) {
			expect(hiddenServicesOf(HIDDEN_SERVICES, known)).toEqual([]);
		}
		const [report] = await runs(envWith([SITE], undefined, { HIDDEN_SERVICES: "" }), T0, 1);
		expect(report?.results.map((r) => r.service)).toEqual(["site"]);
		expect(report).not.toHaveProperty("hiddenError");
	});

	it("checks the entries it can read when another can't be, and names that one by its place", async () => {
		// A secret outlives the code: after a revert, an entry written for a later version must cost
		// only itself (WEB-366).
		const later = { id: "later-jobs", name: "Later jobs", binding: "LATER", url: HIDDEN_URL };
		const unread: string[] = [];
		expect(hiddenServicesOf(JSON.stringify([later, HIDDEN]), known, unread)).toEqual([
			{ ...HIDDEN, expect: 200 },
		]);
		expect(unread).toEqual(["HIDDEN_SERVICES[0] names a url or a binding, not both."]);

		const [report] = await runs(
			envWith([SITE], undefined, { HIDDEN_SERVICES: JSON.stringify([later, HIDDEN]) }),
			T0,
			1,
		);
		expect(report?.results.map((r) => r.service)).toEqual(["site", "nightly-jobs"]);
		expect(report?.hiddenEntryErrors).toEqual(unread);
		expect(report).not.toHaveProperty("hiddenError");
	});

	it("joins the checks and alerts, beside a hidden service in SERVICES", async () => {
		const box = mailbox();
		await late();
		const other = {
			...HIDDEN,
			id: "other",
			name: "Other",
			everyMinutes: 1,
			url: "https://o.test/",
		};
		const on = envWith([SITE, other], box, {
			HIDDEN_SERVICES: JSON.stringify([{ ...unmarked, everyMinutes: 1, downAfter: 2 }]),
		});
		const reports = await runs(on, T0, 2);
		expect(reports[0]?.results.map((r) => r.service)).toEqual(["site", "other", "nightly-jobs"]);
		expect(reports[1]?.changes).toEqual([{ service: "nightly-jobs", to: "down", at: T0 }]);
		expect(box.sent.map((m) => m.subject)).toEqual(["Zebra jobs is down"]);
		expect(box.sent[0]?.text).toContain("quokka-export");
		expect(box.sent[0]?.text).not.toContain("status.test");
	});

	it("fails the run when it can't be read, after the public checks, alerts and page", async () => {
		const at = Math.floor(Date.now() / MINUTE) * MINUTE;
		await control("/__set", { [SITE.url]: { status: 500 } });
		vi.spyOn(console, "log").mockImplementation(() => {});
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		// No wait before a failed check's second try: two seconds each would add up over the list.
		const wait = vi.spyOn(globalThis, "setTimeout").mockImplementation(((done: () => void) => {
			queueMicrotask(done);
			return 0;
		}) as unknown as typeof setTimeout);
		try {
			for (const [HIDDEN_SERVICES, why] of UNREADABLE) {
				await env.DB.batch(
					["check_result", "service_state", "incident"].map((table) =>
						env.DB.prepare(`DELETE FROM ${table}`),
					),
				);
				await clearStatusCache("status.test");
				logged.mockClear();
				const box = mailbox();
				const on = envWith([SITE], box, { HIDDEN_SERVICES });
				const scheduled = (scheduledTime: number) =>
					worker
						.scheduled(
							{ scheduledTime, cron: "* * * * *", noRetry() {} } as ScheduledController,
							on,
						)
						.then(
							() => undefined,
							(error: unknown) => error,
						);
				for (const minute of [at - MINUTE, at]) {
					const error = await scheduled(minute);
					expect(error).toBeInstanceOf(ConfigError);
					const said = `${String(error)} ${JSON.stringify(logged.mock.calls)}`;
					expect(said).toContain(`HIDDEN_SERVICES`);
					expect(said).toContain(why);
					for (const trace of ["nightly", "zebra", "internal", "site", "https:"]) {
						expect(said.toLowerCase(), why).not.toContain(trace);
					}
				}
				// An entry that can't be read costs only itself: the one before it is checked when it is
				// due, which these real minutes may or may not be.
				const checked = await rows("SELECT DISTINCT service FROM check_result ORDER BY service");
				expect(
					checked.filter((row) => !(why.startsWith("[1]") && row.service === "nightly-jobs")),
				).toEqual([{ service: "site" }]);
				expect(box.sent.map((m) => m.subject)).toEqual(["Website is down"]);
				const copy = await caches.default.match(
					new Request(`https://status.test/__status-cache/page/${at / MINUTE}`),
				);
				expect(await copy?.text()).toContain("Website is down");
				// A second cron for the same minute says it as well.
				expect(await scheduled(at)).toBeInstanceOf(ConfigError);
			}
		} finally {
			wait.mockRestore();
			vi.restoreAllMocks();
		}
	});
});

describe("a service reached over a service binding", () => {
	const known = servicesOf([SITE]);

	it("is read with its binding and path instead of a url", () => {
		expect(hiddenServicesOf(JSON.stringify([BOUND]), known)).toEqual([
			{
				id: "nightly-jobs",
				name: "Zebra jobs",
				url: "https://service-binding.invalid/health/jobs",
				binding: "ZEBRA_JOBS",
				entry: "HIDDEN_SERVICES[0]",
				expect: 200,
				public: false,
				everyMinutes: 5,
				downAfter: 3,
			},
		]);
		const { path: _, ...noPath } = BOUND;
		expect(hiddenServicesOf(JSON.stringify([noPath]), known)[0]?.url).toBe(
			"https://service-binding.invalid/",
		);
	});

	it("is refused unless it names exactly one of url and binding, each as written", () => {
		const { binding: _, ...neither } = BOUND;
		const wrong: [unknown, string][] = [
			[{ ...BOUND, url: HIDDEN_URL }, "[0] names a url or a binding, not both"],
			[neither, "[0].path goes with a binding"],
			[{ ...neither, path: undefined }, "[0].url isn't a URL"],
			[{ ...BOUND, binding: "zebra-jobs" }, "[0].binding is a binding's name"],
			[{ ...BOUND, binding: 7 }, "[0].binding is a binding's name"],
			[{ ...BOUND, path: "health" }, "[0].path is a path that starts with one /"],
			[{ ...BOUND, path: "//jobs.test/health" }, "[0].path is a path that starts with one /"],
			[{ ...HIDDEN, path: "/health" }, "[0].path goes with a binding"],
		];
		for (const [entry, message] of wrong) {
			const read = () => hiddenServicesOf(JSON.stringify([entry]), known);
			expect(read, message).toThrow(ConfigError);
			expect(read, message).toThrow(message);
			// Its errors give the entry's place, never its binding.
			expect(() => read()).not.toThrow(/zebra/i);
		}
	});

	it("is checked over its binding, by the same rules as a url, and alerted on", async () => {
		const box = mailbox();
		const jobs = boundJobs();
		const on = envWith([SITE], box, {
			HIDDEN_SERVICES: JSON.stringify([BOUND]),
			ZEBRA_JOBS: jobs.binding,
		});
		const send = vi.fn(fetch);
		// At 14:00, 14:05 and 14:10: down after its own three failures, as with an address.
		const reports = await runs(on, T0, 11, { send });
		expect(reports.flatMap((r) => r.changes)).toEqual([
			{ service: "nightly-jobs", to: "down", at: T0 },
		]);
		expect(reports.every((r) => r.bindingErrors === undefined)).toBe(true);
		// Each check tried twice, and none of it went to the internet.
		expect(jobs.asked).toHaveLength(6);
		expect(new Set(jobs.asked.map((a) => `${a.method} ${a.path}`))).toEqual(
			new Set(["GET /health/jobs"]),
		);
		expect(jobs.asked[0]?.userAgent).toBeTruthy();
		expect(send.mock.calls.map(([input]) => String(input))).not.toContain(
			"https://service-binding.invalid/health/jobs",
		);
		expect(box.sent.map((m) => m.subject)).toEqual(["Zebra jobs is down"]);
		expect(box.sent[0]?.text).toContain("quokka-export");
		expect(box.sent[0]?.text).toContain("/health/jobs over the service binding ZEBRA_JOBS");
		expect(box.sent[0]?.text).not.toContain("service-binding.invalid");
	});

	it("without its binding, costs its own checks only, and fails the run by the entry's place", async () => {
		const at = Math.floor(Date.now() / MINUTE) * MINUTE;
		vi.spyOn(console, "log").mockImplementation(() => {});
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// No binding of that name, or one that isn't a service binding.
			for (const more of [{}, { ZEBRA_JOBS: env.DB }, { ZEBRA_JOBS: "zebra" }]) {
				await env.DB.batch(
					["check_result", "service_state", "incident"].map((table) =>
						env.DB.prepare(`DELETE FROM ${table}`),
					),
				);
				logged.mockClear();
				const other = {
					...HIDDEN,
					id: "other",
					name: "Other",
					url: "https://o.test/",
					everyMinutes: 1,
				};
				const on = envWith([SITE], undefined, {
					HIDDEN_SERVICES: JSON.stringify([other, { ...BOUND, everyMinutes: 1 }]),
					...more,
				});
				const [report] = await runs(on, at - 10 * MINUTE, 1);
				expect(report?.bindingErrors).toEqual([
					"HIDDEN_SERVICES[1].binding isn't a service binding of this Worker.",
				]);
				expect(report?.results.map((r) => r.service)).toEqual(["site", "other"]);
				const error = await worker
					.scheduled(
						{ scheduledTime: at, cron: "* * * * *", noRetry() {} } as ScheduledController,
						on,
					)
					.then(
						() => undefined,
						(thrown: unknown) => thrown,
					);
				expect(error).toBeInstanceOf(ConfigError);
				const said = `${String(error)} ${JSON.stringify(logged.mock.calls)}`;
				expect(said).toContain("HIDDEN_SERVICES[1].binding");
				expect(said.toLowerCase()).not.toContain("zebra");
				expect(await rows("SELECT DISTINCT service FROM check_result ORDER BY service")).toEqual([
					{ service: "other" },
					{ service: "site" },
				]);
			}
		} finally {
			vi.restoreAllMocks();
		}
	});
});

describe("its checks", () => {
	it("run at its own interval, in turns with others, after the public ones", () => {
		const hidden = Array.from({ length: 15 }, (_, i) => ({ ...HIDDEN, id: `h${i}` }));
		const services = servicesOf([...hidden, SITE]);
		const seen = new Map<string, number>();
		for (let minute = 0; minute < 10; minute++) {
			const due = dueServices(services, T0 + minute * MINUTE).map((s) => s.id);
			expect(due[0]).toBe("site");
			expect(due).toHaveLength(1 + 3);
			for (const id of due) seen.set(id, (seen.get(id) ?? 0) + 1);
		}
		expect(seen.get("site")).toBe(10);
		expect(hidden.map((s) => seen.get(s.id))).toEqual(Array(15).fill(2));
	});

	it("open an incident after its own number of failures, alert and file it, and close it", async () => {
		const box = mailbox();
		const filed: { title: string; description: string }[] = [];
		const comments: unknown[] = [];
		const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) !== "https://track-issues.test/mcp") return fetch(input, init);
			const { params } = JSON.parse(String(init?.body)) as {
				params: { name: string; arguments: { title: string; description: string } };
			};
			if (params.name === "create_issue") filed.push(params.arguments);
			else comments.push(params.arguments);
			return Response.json({ result: { structuredContent: { key: "OPS-1" } } });
		}) as typeof fetch;
		const on = envWith([SITE, HIDDEN], box, {
			TRACK_URL: "https://track-issues.test",
			TRACK_WORKSPACE: "example",
			TRACK_TEAM: "OPS",
			TRACK_KEY: `gwt_${"k".repeat(43)}`,
		});
		await late();

		// Checked at 14:00 and 14:05: two failures are not enough for this one.
		expect((await runs(on, T0, 10, { send })).flatMap((r) => r.changes)).toEqual([]);
		expect(box.sent).toEqual([]);
		const [third] = await runs(on, T0 + 10 * MINUTE, 1, { send });
		expect(third?.changes).toEqual([{ service: "nightly-jobs", to: "down", at: T0 }]);
		expect(box.sent.map((m) => m.subject)).toEqual(["Zebra jobs is down"]);
		expect(filed.map((issue) => issue.title)).toEqual([
			"Incident: Zebra jobs down since 2026-11-12 14:00 UTC",
		]);
		expect(await rows("SELECT COUNT(*) AS n FROM check_result WHERE service <> 'site'")).toEqual([
			{ n: 3 },
		]);

		await control("/__reset");
		// Two passing checks, five minutes apart: the outage ended at the first.
		await runs(on, T0 + 11 * MINUTE, 10, { send });
		expect(box.sent.map((m) => m.subject)).toEqual(["Zebra jobs is down", "Zebra jobs is back up"]);
		expect(await rows("SELECT service, ended_at FROM incident")).toEqual([
			{ service: "nightly-jobs", ended_at: T0 + 15 * MINUTE },
		]);
		expect(comments).toHaveLength(1);

		// Neither the issue nor the mail sends anyone to a page that doesn't show it.
		expect(filed[0]?.description).not.toContain("status.test");
		for (const { text } of box.sent) {
			expect(text).not.toContain("status.test");
			expect(text).toContain("checks every 5 minutes.");
		}
		// The jobs' names are for the mail alone.
		const kept = JSON.stringify([
			filed,
			comments,
			await rows("SELECT * FROM incident"),
			await rows("SELECT * FROM check_result"),
			await rows("SELECT * FROM service_state"),
		]);
		expect(kept).not.toContain("quokka");
		expect(kept).not.toContain("ibex");
	});

	it("find a slow spell over as many checks as for the others, so over a longer time", async () => {
		await control("/__set", { [HIDDEN_URL]: { delay: 300 } });
		const on = envWith([SITE, HIDDEN]);
		const before = await runs(on, T0, (SLOW_AFTER - 1) * 5, { slowMs: 150 });
		expect(before.flatMap((r) => r.changes)).toEqual([]);
		const [fifth] = await runs(on, T0 + (SLOW_AFTER - 1) * 5 * MINUTE, 1, { slowMs: 150 });
		expect(fifth?.changes).toEqual([{ service: "nightly-jobs", to: "slow", at: T0 }]);
	});
});

describe("what a visitor can read", () => {
	const KEY = "test-manual-key-with-at-least-32-chars";

	it.each(["SERVICES", "HIDDEN_SERVICES", "HIDDEN_SERVICES over a binding"])(
		"has no trace of a service hidden in %s, in trouble in every way",
		async (where) => {
			const now = Math.floor(Date.now() / MINUTE) * MINUTE;
			const clock = vi.spyOn(Date, "now").mockReturnValue(now + 1000);
			try {
				const hidden = { ...HIDDEN, everyMinutes: 1, downAfter: 1 };
				const bound = { ...BOUND, everyMinutes: 1, downAfter: 1 };
				const on =
					where === "SERVICES"
						? envWith([hidden, SITE], undefined, { MANUAL_KEY: KEY })
						: where === "HIDDEN_SERVICES"
							? envWith([SITE], undefined, {
									MANUAL_KEY: KEY,
									HIDDEN_SERVICES: JSON.stringify([hidden]),
								})
							: envWith([SITE], undefined, {
									MANUAL_KEY: KEY,
									HIDDEN_SERVICES: JSON.stringify([bound]),
									ZEBRA_JOBS: boundJobs().binding,
								});
				await late();
				await runs(on, now - 2 * MINUTE, 3);
				// Every kind of incident, open and over, and more than the page's cap of 20.
				await env.DB.batch(
					["down", "slow", "manual", "maintenance"].flatMap((kind) =>
						Array.from({ length: 8 }, (_, i) =>
							env.DB.prepare(
								`INSERT INTO incident (service, started_at, ended_at, error, kind)
								VALUES ('nightly-jobs', ?1, ?2, 'secret zebra', ?3)`,
							).bind(now - (i + 2) * MINUTE, i % 2 === 0 ? null : now - MINUTE, kind),
						),
					),
				);
				expect(
					await rows("SELECT status FROM service_state WHERE service = 'nightly-jobs'"),
				).toEqual([{ status: "down" }]);

				const ask = async (path: string, method: string, asked: Env) => {
					const response = await worker.fetch(
						new Request(`https://status.test${path}`, { method }),
						asked,
					);
					// The cache stamps these two from the real clock, which goes on between two requests.
					const headers = [...response.headers].filter(
						([name]) => name !== "date" && name !== "age",
					);
					return [response.status, JSON.stringify(headers), await response.text()];
				};
				const askAll = async (asked: Env) => {
					await clearStatusCache("status.test");
					const answers: Record<string, unknown[]> = {};
					for (const path of [
						"/",
						"/?refresh=off",
						"/api/status",
						"/api/status?service=nightly-jobs",
						"/api/fresh",
						"/api/manual",
						"/favicon.svg",
						"/nightly-jobs",
					]) {
						for (const method of ["GET", "HEAD", "POST"]) {
							answers[`${method} ${path}`] = await ask(path, method, asked);
						}
					}
					return answers;
				};

				const answers = await askAll(on);
				for (const [asked, answer] of Object.entries(answers)) {
					const text = answer.join("\n").toLowerCase();
					for (const trace of TRACES) expect(text, `${asked}: ${trace}`).not.toContain(trace);
				}
				expect(String(answers["GET /"]?.[2])).toContain("All services are working");
				const json = JSON.parse(String(answers["GET /api/status"]?.[2]));
				expect(json).toMatchObject({ status: "up", incidents: [], incidentTotal: 0 });
				expect(json.services).toHaveLength(1);

				// Nor does a secret that can't be read change or break an answer.
				if (where !== "SERVICES") {
					const unreadable = { MANUAL_KEY: KEY, HIDDEN_SERVICES: `[{"name":"Zebra jobs",` };
					expect(await askAll(envWith([SITE], undefined, unreadable))).toEqual(answers);
				}

				// Stronger than a list of words: each answer is the same, byte for byte, as without it.
				await env.DB.batch(
					["check_result", "daily", "service_state", "incident"].map((table) =>
						env.DB.prepare(`DELETE FROM ${table} WHERE service = 'nightly-jobs'`),
					),
				);
				expect(await askAll(envWith([SITE], undefined, { MANUAL_KEY: KEY }))).toEqual(answers);
			} finally {
				clock.mockRestore();
			}
		},
	);

	it("has none in the copies the scheduled run writes either", async () => {
		const at = Math.floor(Date.now() / MINUTE) * MINUTE;
		await late();
		const on = envWith([SITE, { ...HIDDEN, everyMinutes: 1, downAfter: 1 }]);
		vi.spyOn(console, "log").mockImplementation(() => {});
		await worker.scheduled(
			{ scheduledTime: at, cron: "* * * * *", noRetry() {} } as ScheduledController,
			on,
		);
		vi.restoreAllMocks();
		expect(await rows("SELECT service FROM incident")).toEqual([{ service: "nightly-jobs" }]);
		for (const kind of ["page", "paused-page", "json"]) {
			for (const which of [at / MINUTE, "recent-snapshot"]) {
				const copy = await caches.default.match(
					new Request(`https://status.test/__status-cache/${kind}/${which}`),
				);
				const text = (await copy?.text())?.toLowerCase();
				expect(text).toContain("website");
				for (const trace of TRACES) expect(text, `${kind}: ${trace}`).not.toContain(trace);
			}
		}
	});

	it("loses a service's history as soon as it is marked", async () => {
		const shown = { ...HIDDEN, public: true, everyMinutes: undefined, downAfter: undefined };
		await late();
		await runs(envWith([SITE, shown]), T0, 2);
		expect((await statusData(envWith([SITE, shown]), T0 + MINUTE)).status).toBe("down");
		const after = await statusData(envWith([SITE, HIDDEN]), T0 + MINUTE);
		expect(after).toMatchObject({ status: "up", incidents: [], incidentTotal: 0 });
		expect(after.services.map((s) => s.id)).toEqual(["site"]);
	});

	it("gets no manual entry for it: the endpoint answers as for an unknown service", async () => {
		const inSecret = { MANUAL_KEY: KEY, HIDDEN_SERVICES: JSON.stringify([HIDDEN]) };
		const post = async (service: string, kind: string, on: Env) => {
			const response = await worker.fetch(
				new Request("https://status.test/api/manual", {
					method: "POST",
					headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
					body: JSON.stringify({ kind, service, text: "Words.", endedAt: null }),
				}),
				on,
			);
			return [response.status, await response.text()];
		};
		for (const kind of ["incident", "maintenance"]) {
			for (const on of [
				envWith([SITE, HIDDEN], undefined, { MANUAL_KEY: KEY }),
				envWith([SITE], undefined, inSecret),
			]) {
				const refused = await post("nightly-jobs", kind, on);
				expect(refused[0]).toBe(400);
				expect(refused).toEqual(await post("nobody", kind, on));
			}
		}
		expect(await rows("SELECT id FROM incident")).toEqual([]);
	});
});

describe("the late jobs in an alert mail", () => {
	const service: Service = { id: "jobs", name: "Jobs", url: HIDDEN_URL, expect: 200 };

	it("are named, late and failed ones, with nothing else the answer said", async () => {
		const box = mailbox();
		await late();
		await runs(envWith([SITE, { ...HIDDEN, downAfter: 1 }], box), T0, 1);
		expect(box.sent[0]?.text).toContain("\nLate or failed jobs: quokka-export, ibex-report\n");
		for (const other of ["walrus", "4321", "77", "secret", "state"]) {
			expect(box.sent[0]?.text).not.toContain(other);
		}
	});

	it("are left out when the mail goes in a later run that didn't check the service", async () => {
		const box = mailbox();
		box.failing = true;
		await late();
		const on = envWith([SITE, { ...HIDDEN, downAfter: 1 }], box);
		await runs(on, T0, 1);
		box.failing = false;
		await runs(on, T0 + MINUTE, 1);
		expect(box.sent.map((m) => m.subject)).toEqual(["Zebra jobs is down"]);
		expect(box.sent[0]?.text).not.toContain("Late or failed jobs");
	});

	it("come from a failed answer only, whether its status or its text was wrong", async () => {
		await late();
		expect((await checkOnce(service)).lateJobs).toEqual(["quokka-export", "ibex-report"]);
		await control("/__set", { [HIDDEN_URL]: { body: LATE } });
		expect((await checkOnce({ ...service, contains: '"ok":true' })).lateJobs).toHaveLength(2);
		expect(await checkOnce(service)).not.toHaveProperty("lateJobs");
	});

	it("are not looked for in an answer that isn't JSON", async () => {
		const html = (async () =>
			new Response(LATE, {
				status: 503,
				headers: { "content-type": "text/html" },
			})) as unknown as typeof fetch;
		expect(await checkOnce(service, html)).not.toHaveProperty("lateJobs");
		for (const body of ["", "<h1>", "null", "[]", '{"jobs":{}}', '{"jobs":[null,1,"late",{}]}']) {
			expect(lateJobsIn(body), body).toEqual([]);
		}
	});

	it("still leave the check failed when the answer breaks off", async () => {
		const broken = (async () =>
			new Response(
				new ReadableStream({
					pull(controller) {
						controller.error(new Error("cut"));
					},
				}),
				{ status: 503, headers: { "content-type": "application/json" } },
			)) as unknown as typeof fetch;
		expect(await checkOnce(service, broken)).toMatchObject({
			ok: false,
			status: 503,
			error: "Answered 503, not 200.",
		});
	});

	it("can't add lines to the mail or make it long", () => {
		const jobs = (names: unknown[]) =>
			lateJobsIn(JSON.stringify({ jobs: names.map((name) => ({ name, state: "late" })) }));
		expect(jobs(["a\r\nSubject: b\u202e", "  ", 7, "a", "a"])).toEqual(["a Subject: b", "a"]);
		expect(jobs(["x".repeat(61)])).toEqual([`${"x".repeat(60)}…`]);
		const many = jobs(Array.from({ length: 12 }, (_, i) => `job-${i}`));
		expect(many).toHaveLength(11);
		expect(many.at(-1)).toBe("and others");
	});

	it("are not in the mail about its end", () => {
		const incident = {
			id: 1,
			service: "jobs",
			kind: "down" as const,
			started_at: T0,
			ended_at: T0 + MINUTE,
			error: null,
			alerted_at: null,
			resolved_alerted_at: null,
		};
		for (const alerted_at of [null, T0]) {
			const { text } = messageFor({ ...incident, alerted_at }, service, undefined, "S", ["export"]);
			expect(text).not.toContain("export");
		}
	});
});
