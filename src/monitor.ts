import {
	type AlertEnv,
	type AlertReport,
	mailCodeOf,
	mailOf,
	sendAlerts,
	sendMail,
} from "./alerts";
import { userAgentOf } from "./brand";
import { type CheckResult, check, OPEN_REQUESTS, SLOW_MS, turns } from "./check";
import { ConfigError, hiddenServicesOf, type Service, servicesOf } from "./config";
import { DAY, dayOf, HOUR, MINUTE } from "./time";
import { fileIncidents, type TrackEnv, type TrackReport } from "./track";

/** Failed checks in a row that take a service down: two, so about two minutes. */
export const DOWN_AFTER = 2;
/** Passing checks in a row that end an outage, so that one answer between failures does not. */
export const UP_AFTER = 2;
/** Slow answers in a row that make a service slow: five, so five minutes, past any one slow start. */
export const SLOW_AFTER = 5;
/** Answers in time in a row that end a slow spell. */
export const QUICK_AFTER = 3;
/** Each check is kept this long; the days' counts are kept for good. */
export const KEEP_CHECKS_MS = 7 * DAY;

export interface MonitorEnv extends AlertEnv, TrackEnv {
	SERVICES: unknown;
	/** More services, none of them public, as JSON text (a secret). */
	HIDDEN_SERVICES?: unknown;
}

/** A service's state as the database keeps it. */
export interface ServiceState {
	service: string;
	status: "up" | "down";
	since: number;
	failures: number;
	failing_since: number | null;
	checked_at: number;
	last_ms: number | null;
	last_error: string | null;
}

export interface Change {
	service: string;
	/** Down and up, or slow and quick again while it stays up. */
	to: "up" | "down" | "slow" | "quick";
	/**
	 * When the change happened: the first failed or slow check of the run, or the first check that
	 * worked again or answered in time.
	 */
	at: number;
}

/** A check as the slow spells are worked out from: newest first. */
export interface RecentCheck {
	at: number;
	ok: boolean;
	ms: number;
}

/**
 * Whether a service turns slow, or quick again, after this check. `recent` holds its last checks,
 * newest first, this one included. A spell that is open ends when the service goes down instead,
 * which `tick` sees to, as the outage says more. An answer is slow when it takes more than
 * `slowMs`, as the page and the alerts say, and in time otherwise: never both, never neither.
 */
export function nextSlowness(
	recent: RecentCheck[],
	open: boolean,
	slowMs = SLOW_MS,
): { to: "slow" | "quick"; at: number } | undefined {
	const slow = (c: RecentCheck) => c.ms > slowMs;
	if (open) {
		const last = recent.slice(0, QUICK_AFTER);
		const first = last.at(-1);
		if (first && last.length === QUICK_AFTER && last.every((c) => c.ok && !slow(c))) {
			return { to: "quick", at: first.at };
		}
		return undefined;
	}
	const last = recent.slice(0, SLOW_AFTER);
	const first = last.at(-1);
	if (first && last.length === SLOW_AFTER && last.every((c) => c.ok && slow(c))) {
		return { to: "slow", at: first.at };
	}
	return undefined;
}

/** `Answered in 4.8 s.`: what a slow spell's alert and the page say. */
export function slowAnswer(ms: number): string {
	return `Answered in ${(ms / 1000).toFixed(1)} s.`;
}

/**
 * The services to check in this minute, the public ones first: a Worker opens few connections at
 * once, and a public service's timing must not hold the wait for another's. Services with the same
 * longer interval take turns by their place in the list rather than all in one minute.
 */
export function dueServices(services: Service[], at: number): Service[] {
	const minute = Math.floor(at / MINUTE);
	const hidden = services.filter((service) => service.public === false);
	return [
		...services.filter((service) => service.public !== false),
		...hidden.filter((service, place) => {
			const every = service.everyMinutes ?? 1;
			return minute % every === place % every;
		}),
	];
}

/**
 * What a check makes of a service's state, and whether it went down or came back. `previous` is the
 * check before this one: a service that is down comes back once that one passed too, and the outage
 * ended when it did.
 */
export function nextState(
	before: ServiceState | undefined,
	result: CheckResult,
	at: number,
	downAfter = DOWN_AFTER,
	previous?: RecentCheck,
): { state: ServiceState; change?: Change } {
	const prev = before ?? { status: "up" as const, since: at, failures: 0, failing_since: null };
	const common = { service: result.service, checked_at: at, last_ms: result.ms };
	if (result.ok) {
		// UP_AFTER is two: this check and the one before it.
		const first = previous?.ok && previous.at >= prev.since ? previous.at : undefined;
		if (before?.status === "down" && first === undefined) {
			return {
				state: {
					...common,
					status: "down",
					since: before.since,
					failures: 0,
					failing_since: null,
					last_error: before.last_error,
				},
			};
		}
		const back = prev.status === "down";
		const since = back ? (first ?? at) : prev.since;
		return {
			state: {
				...common,
				status: "up",
				since,
				failures: 0,
				failing_since: null,
				last_error: null,
			},
			...(back ? { change: { service: result.service, to: "up" as const, at: since } } : {}),
		};
	}
	const failures = prev.failures + 1;
	const failingSince = prev.failing_since ?? at;
	const down = prev.status === "up" && failures >= downAfter;
	return {
		state: {
			...common,
			status: down ? "down" : prev.status,
			since: down ? failingSince : prev.since,
			failures,
			failing_since: failingSince,
			last_error: result.error,
		},
		...(down ? { change: { service: result.service, to: "down" as const, at: failingSince } } : {}),
	};
}

const NO_TRACK: TrackReport = {
	filed: 0,
	noted: 0,
	failed: 0,
	gaveUp: 0,
	gone: 0,
	misconfigured: false,
};

export interface TickReport {
	at: number;
	/** True when another run had checked this minute already. */
	skipped: boolean;
	results: CheckResult[];
	changes: Change[];
	alerts: AlertReport;
	track: TrackReport;
	/** Why `HIDDEN_SERVICES` couldn't be read, when it couldn't: its services weren't checked. */
	hiddenError?: string;
	/**
	 * Entries of `HIDDEN_SERVICES` that couldn't be read, by their place and never what they hold,
	 * such as `HIDDEN_SERVICES[2].url isn't a URL.`: they weren't checked, the others were.
	 */
	hiddenEntryErrors?: string[];
	/**
	 * Entries whose `binding` isn't a service binding of this Worker, by their place, such as
	 * `HIDDEN_SERVICES[2].binding`: they weren't checked, the others were.
	 */
	bindingErrors?: string[];
}

/**
 * Incidents that could not be filed in Track for three days are given up on once: told once by
 * mail, when mail is set up, so that they are not dropped with only a log line. A mail that fails
 * is logged; they are not filed or mailed again.
 */
async function tellTrackGaveUp(
	env: MonitorEnv,
	services: Pick<Service, "id" | "name">[],
	track: TrackReport,
): Promise<void> {
	const given = track.gaveUpOf ?? [];
	if (given.length === 0) return;
	try {
		if (!mailOf(env) || !env.EMAIL) return;
	} catch {
		return;
	}
	const nameOf = (id: string) => services.find((service) => service.id === id)?.name ?? id;
	const lines = given.map(
		({ service, startedAt }) =>
			`- ${nameOf(service)}, from ${new Date(startedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`,
	);
	const count = given.length === 1 ? "An incident" : `${given.length} incidents`;
	try {
		await sendMail(
			env,
			`${count} could not be filed in Track`,
			[
				`Filing in Track was tried for three days and did not go through, so ${given.length === 1 ? "this is" : "these are"} not in Track:`,
				lines.join("\n"),
				"They stay on the status page. Check the Track settings and TRACK_KEY.",
			].join("\n\n"),
		);
		track.gaveUpTold = true;
	} catch (error) {
		console.error(JSON.stringify({ trackGaveUpMail: "failed", code: mailCodeOf(error) }));
	}
}

/** A service binding as far as a check uses it. */
interface Fetcher {
	fetch: typeof fetch;
}

const isFetcher = (value: unknown): value is Fetcher =>
	typeof value === "object" &&
	value !== null &&
	typeof (value as { fetch?: unknown }).fetch === "function";

/**
 * Finds each service's binding in `env`. One that isn't there, or isn't a service binding, costs
 * its own service only, and is said by the entry's place, never its name.
 */
function withBindings(
	services: Service[],
	env: MonitorEnv,
): { services: Service[]; fetchers: Map<string, Fetcher>; bindingErrors: string[] } {
	const fetchers = new Map<string, Fetcher>();
	const bindingErrors: string[] = [];
	const reachable = services.filter((service) => {
		if (service.binding === undefined) return true;
		const bound = (env as unknown as Record<string, unknown>)[service.binding];
		if (isFetcher(bound)) {
			fetchers.set(service.id, bound);
			return true;
		}
		bindingErrors.push(`${service.entry}.binding isn't a service binding of this Worker.`);
		return false;
	});
	return { services: reachable, fetchers, bindingErrors };
}

/**
 * Every service to check: `SERVICES` and the secret's. A secret that can't be read costs its own
 * services only, and says so, rather than stopping the checks of the others.
 */
function checkedServices(env: MonitorEnv): {
	services: Service[];
	hiddenError?: string;
	hiddenEntryErrors?: string[];
} {
	const services = servicesOf(env.SERVICES);
	const unread: string[] = [];
	try {
		const hidden = hiddenServicesOf(env.HIDDEN_SERVICES, services, unread);
		return {
			services: [...services, ...hidden],
			...(unread.length === 0 ? {} : { hiddenEntryErrors: unread }),
		};
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		return { services, hiddenError: error.message };
	}
}

/**
 * One minute's work: checks every service that is due, keeps the results, takes services down or
 * brings them back, opens and closes incidents, sends the alerts that are due and files the
 * incidents in Track.
 */
export async function tick(
	env: MonitorEnv,
	scheduledTime: number,
	{
		send = fetch,
		retryAfter,
		slowMs = SLOW_MS,
		timeout,
	}: { send?: typeof fetch; retryAfter?: number; slowMs?: number; timeout?: number } = {},
): Promise<TickReport> {
	const read = checkedServices(env);
	const { hiddenError, hiddenEntryErrors } = read;
	const { services, fetchers, bindingErrors } = withBindings(read.services, env);
	const unread = {
		...(hiddenError === undefined ? {} : { hiddenError }),
		...(hiddenEntryErrors === undefined ? {} : { hiddenEntryErrors }),
		...(bindingErrors.length === 0 ? {} : { bindingErrors }),
	};
	const at = Math.floor(scheduledTime / MINUTE) * MINUTE;
	const skipped: TickReport = {
		at,
		skipped: true,
		results: [],
		changes: [],
		alerts: { sent: 0, failed: 0 },
		track: NO_TRACK,
		...unread,
	};
	const done = await env.DB.prepare("SELECT 1 FROM check_result WHERE at = ?1 LIMIT 1")
		.bind(at)
		.first();
	if (done) return skipped;

	const userAgent = userAgentOf(env);
	const due = dueServices(services, at);
	// Six requests at a time, each timed from when it leaves (OPEN_REQUESTS).
	const turn = turns(OPEN_REQUESTS);
	const results = await Promise.all(
		due.map((service) => {
			// Over its binding: the same request, the same rules for up, time limit and failures.
			const bound = fetchers.get(service.id);
			const by: typeof fetch = bound ? (input, init) => bound.fetch(input, init) : send;
			return check(service, by, {
				userAgent,
				turn,
				...(retryAfter === undefined ? {} : { retryAfter }),
				...(timeout === undefined ? {} : { timeout }),
			});
		}),
	);
	const db = env.DB;
	const [stateRows, recentRows, slowRows] = await db.batch<unknown>([
		db.prepare("SELECT * FROM service_state"),
		// The checks before this one that a slow spell is worked out from: as many for a service with
		// a longer interval, so further back. CROSS JOIN keeps SQLite to one index range a service.
		db
			.prepare(
				`SELECT c.service, c.at, c.ok, c.ms FROM json_each(?1) AS since
					CROSS JOIN check_result AS c
					ON c.service = since.key AND c.at >= since.value AND c.at < ?2
					ORDER BY c.at DESC`,
			)
			.bind(
				JSON.stringify(
					Object.fromEntries(
						due.map(({ id, everyMinutes = 1 }) => [id, at - SLOW_AFTER * everyMinutes * MINUTE]),
					),
				),
				at,
			),
		db.prepare("SELECT service FROM incident WHERE kind = 'slow' AND ended_at IS NULL"),
	]);
	const states = new Map(
		((stateRows?.results ?? []) as ServiceState[]).map((row) => [row.service, row]),
	);
	const recentOf = new Map<string, RecentCheck[]>();
	type Row = { service: string; at: number; ok: number; ms: number };
	for (const row of (recentRows?.results ?? []) as Row[]) {
		const list = recentOf.get(row.service) ?? [];
		list.push({ at: row.at, ok: row.ok === 1, ms: row.ms });
		recentOf.set(row.service, list);
	}
	const slowNow = new Set(
		((slowRows?.results ?? []) as { service: string }[]).map((r) => r.service),
	);
	const day = dayOf(at);
	const statements: D1PreparedStatement[] = [];
	const changes: Change[] = [];
	const downAfterOf = new Map(due.map((service) => [service.id, service.downAfter]));
	for (const result of results) {
		const { state, change } = nextState(
			states.get(result.service),
			result,
			at,
			downAfterOf.get(result.service),
			recentOf.get(result.service)?.[0],
		);
		// The check goes in with no ON CONFLICT: a run of a minute another run already kept fails
		// there, and nothing of its batch is written, so the day doesn't count its checks twice.
		statements.push(
			db
				.prepare(
					"INSERT INTO check_result (service, at, ok, status, ms, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
				)
				.bind(result.service, at, result.ok ? 1 : 0, result.status, result.ms, result.error),
			db
				.prepare(
					`INSERT INTO daily (service, day, checks, failures, total_ms) VALUES (?1, ?2, 1, ?3, ?4)
						ON CONFLICT (service, day) DO UPDATE SET checks = checks + 1,
						failures = failures + excluded.failures, total_ms = total_ms + excluded.total_ms`,
				)
				.bind(result.service, day, result.ok ? 0 : 1, result.ms),
			db
				.prepare(
					`INSERT OR REPLACE INTO service_state
						(service, status, since, failures, failing_since, checked_at, last_ms, last_error)
						VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
				)
				.bind(
					state.service,
					state.status,
					state.since,
					state.failures,
					state.failing_since,
					state.checked_at,
					state.last_ms,
					state.last_error,
				),
		);
		if (change?.to === "down") {
			statements.push(
				db
					// One open outage a service: never a second beside it.
					.prepare(
						`INSERT INTO incident (service, started_at, error) SELECT ?1, ?2, ?3
							WHERE NOT EXISTS (SELECT 1 FROM incident
								WHERE service = ?1 AND kind = 'down' AND ended_at IS NULL)`,
					)
					.bind(result.service, change.at, result.error),
			);
		} else if (change?.to === "up") {
			statements.push(
				db
					.prepare(
						"UPDATE incident SET ended_at = ?2 WHERE service = ?1 AND kind = 'down' AND ended_at IS NULL",
					)
					.bind(result.service, change.at),
			);
		}
		if (change) changes.push(change);

		const slow = slowNow.has(result.service);
		if (slow && state.status === "down") {
			// The outage takes over: the slow spell ends where it began, and its alerts are done, as
			// the outage's say what matters now.
			const end = change?.to === "down" ? change.at : at;
			statements.push(
				db
					.prepare(
						`UPDATE incident SET ended_at = ?2, alerted_at = COALESCE(alerted_at, ?3), resolved_alerted_at = ?3
							WHERE service = ?1 AND kind = 'slow' AND ended_at IS NULL`,
					)
					.bind(result.service, end, at),
			);
			continue;
		}
		const recent = [{ at, ok: result.ok, ms: result.ms }, ...(recentOf.get(result.service) ?? [])];
		const turn = nextSlowness(recent, slow, slowMs);
		if (turn?.to === "slow") {
			statements.push(
				db
					.prepare(
						`INSERT INTO incident (service, started_at, error, kind) SELECT ?1, ?2, ?3, 'slow'
							WHERE NOT EXISTS (SELECT 1 FROM incident
								WHERE service = ?1 AND kind = 'slow' AND ended_at IS NULL)`,
					)
					.bind(result.service, turn.at, slowAnswer(result.ms)),
			);
		} else if (turn?.to === "quick") {
			statements.push(
				db
					.prepare(
						"UPDATE incident SET ended_at = ?2 WHERE service = ?1 AND kind = 'slow' AND ended_at IS NULL",
					)
					.bind(result.service, turn.at),
			);
		}
		if (turn) changes.push({ service: result.service, ...turn });
	}
	// An outage or slow spell of a service that is no longer set up would stay open for good, so it
	// ends here, with nothing newly filed. Whoever was mailed its start is told that it is no longer
	// checked, and its issue gets that as its comment. One last checked over a day ago ends quietly:
	// that is old news. Not while a list or an entry of it can't be read: its services are still set
	// up. One whose binding is missing is set up too.
	if (hiddenError === undefined && hiddenEntryErrors === undefined) {
		const configured = JSON.stringify(read.services.map((service) => service.id));
		statements.push(
			db
				.prepare(
					`UPDATE incident SET ended_at = ?1, alerted_at = COALESCE(alerted_at, ?1),
						resolved_alerted_at = CASE WHEN alerted_at IS NOT NULL AND EXISTS (SELECT 1 FROM check_result AS c
								WHERE c.service = incident.service AND c.at >= ?3)
							THEN resolved_alerted_at ELSE COALESCE(resolved_alerted_at, ?1) END,
						track_gave_up_at = CASE WHEN track_issue IS NOT NULL AND EXISTS (SELECT 1 FROM check_result AS c
								WHERE c.service = incident.service AND c.at >= ?3)
							THEN track_gave_up_at ELSE COALESCE(track_gave_up_at, ?1) END
						WHERE kind IN ('down', 'slow') AND ended_at IS NULL
						AND service NOT IN (SELECT value FROM json_each(?2))`,
				)
				.bind(at, configured, at - DAY),
			// Put back later, it starts as up: a failure then opens a new outage.
			db
				.prepare(
					`UPDATE service_state SET status = 'up', since = ?1, failures = 0, failing_since = NULL
						WHERE (status = 'down' OR failures > 0)
						AND service NOT IN (SELECT value FROM json_each(?2))`,
				)
				.bind(at, configured),
		);
	}
	if (at % HOUR === 0) {
		statements.push(db.prepare("DELETE FROM check_result WHERE at < ?1").bind(at - KEEP_CHECKS_MS));
	}
	try {
		await db.batch(statements);
	} catch (error) {
		// Another run of this minute came between the look above and this batch, and kept it first:
		// this one is skipped, all of it, as if it had seen that in time.
		if (String(error).includes("UNIQUE constraint failed: check_result")) return skipped;
		throw error;
	}
	// Mail that cannot go (a wrong setting, say) still fails the run, but only after the incidents
	// are filed: each of them is filed whether it can be mailed or not.
	const mailed = await sendAlerts(env, services, at, results).then(
		(alerts) => ({ alerts }),
		(error: unknown) => ({ error }),
	);
	// After the alerts, so Track being slow or down never holds an email back.
	const track = await fileIncidents(env, services, at, send);
	await tellTrackGaveUp(env, services, track);
	if ("error" in mailed) throw mailed.error;
	const { alerts } = mailed;
	return { at, skipped: false, results, changes, alerts, track, ...unread };
}
