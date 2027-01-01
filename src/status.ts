import type { Incident } from "./alerts";
import { publicServicesOf, type Service } from "./config";
import type { ServiceState } from "./monitor";
import { DAY, dayOf, MINUTE } from "./time";

/** Days the page draws. */
export const DAYS = 90;
/** Incidents the page lists were open at some time in these days, however long ago they started. */
export const INCIDENT_DAYS = 30;
/** A service not checked for this long is shown as unknown: the checks themselves stopped. */
export const STALE_MS = 5 * MINUTE;

/** Slow: it answers, but has taken longer than SLOW_MS for a while (see monitor.ts). */
export type Health = "up" | "slow" | "down" | "unknown";

export interface DayCount {
	day: string;
	checks: number;
	failures: number;
}

export interface ServiceStatus {
	id: string;
	name: string;
	status: Health;
	/** Since when it has been up, slow or down. */
	since: number | null;
	checkedAt: number | null;
	ms: number | null;
	/** The share of checks that passed over the days drawn, or null with none. */
	uptime: number | null;
	/** One entry per day drawn, oldest first; a day without checks has none. */
	days: (DayCount | null)[];
}

export interface IncidentView {
	service: string;
	name: string;
	kind: Incident["kind"];
	startedAt: number;
	endedAt: number | null;
	error: string | null;
}

export interface StatusData {
	now: number;
	status: Health;
	services: ServiceStatus[];
	incidents: IncidentView[];
	incidentTotal: number;
}

/**
 * When the last check ran, for any service: what a monitor outside Cloudflare asks to learn that
 * the checks themselves stopped, which the page alone tells it only in words. Null before any.
 * It tells nothing of a service that isn't public: a public one is checked in every run, so the
 * newest time is always theirs as well.
 */
export async function lastCheckAt(env: { DB: D1Database }): Promise<number | null> {
	const row = await env.DB.prepare("SELECT MAX(checked_at) AS at FROM service_state").first<{
		at: number | null;
	}>();
	return row?.at ?? null;
}

/** Where every public service stands now, its last 90 days, and the recent incidents. */
export async function statusData(
	env: { DB: D1Database; SERVICES: unknown },
	now: number,
): Promise<StatusData> {
	// Every row read below is a public service's: what isn't read can't reach an answer.
	const services = publicServicesOf(env.SERVICES);
	const first = dayOf(now - (DAYS - 1) * DAY);
	const serviceIds = JSON.stringify(services.map((service) => service.id));
	const [states, counts, incidents, openIncidents] = await env.DB.batch<unknown>([
		env.DB.prepare(
			"SELECT * FROM service_state WHERE service IN (SELECT value FROM json_each(?1))",
		).bind(serviceIds),
		env.DB.prepare(
			`SELECT service, day, checks, failures FROM daily
				WHERE service IN (SELECT value FROM json_each(?2)) AND day >= ?1`,
		).bind(first, serviceIds),
		env.DB.prepare(
			`SELECT incident.*, COUNT(*) OVER () AS total_count FROM incident
				WHERE service IN (SELECT value FROM json_each(?2))
				AND (started_at >= ?1 OR ended_at IS NULL OR ended_at > ?1)
				ORDER BY (ended_at IS NULL) DESC, started_at DESC, id DESC LIMIT 20`,
		).bind(now - INCIDENT_DAYS * DAY, serviceIds),
		env.DB.prepare(
			`SELECT service, kind, MIN(started_at) AS started_at FROM incident
				WHERE service IN (SELECT value FROM json_each(?1))
				AND ended_at IS NULL AND kind IN ('slow', 'manual') GROUP BY service, kind`,
		).bind(serviceIds),
	]);
	const stateOf = new Map(
		((states?.results ?? []) as ServiceState[]).map((row) => [row.service, row]),
	);
	const countsOf = new Map<string, Map<string, DayCount>>();
	for (const row of (counts?.results ?? []) as (DayCount & { service: string })[]) {
		const days = countsOf.get(row.service) ?? new Map<string, DayCount>();
		days.set(row.day, { day: row.day, checks: row.checks, failures: row.failures });
		countsOf.set(row.service, days);
	}
	const rows = (incidents?.results ?? []) as (Incident & { total_count: number })[];
	// Display limits must not hide an incident from the service's health.
	const openSlow = new Map<string, number>();
	const openManual = new Map<string, number>();
	for (const incident of (openIncidents?.results ?? []) as Pick<
		Incident,
		"service" | "kind" | "started_at"
	>[]) {
		const open = incident.kind === "manual" ? openManual : openSlow;
		open.set(incident.service, incident.started_at);
	}
	const viewOf = (service: Service): ServiceStatus => {
		const state = stateOf.get(service.id);
		const slowSince = openSlow.get(service.id);
		const stale = !state || now - state.checked_at > STALE_MS;
		const manualSince = openManual.get(service.id);
		// Posting an update must not restart the clock on an outage still seen by checks.
		const downSince =
			manualSince !== undefined && !stale && state.status === "down"
				? Math.min(manualSince, state.since)
				: manualSince;
		const days = Array.from({ length: DAYS }, (_, i) => {
			const day = dayOf(now - (DAYS - 1 - i) * DAY);
			return countsOf.get(service.id)?.get(day) ?? null;
		});
		let checks = 0;
		let failures = 0;
		for (const day of days) {
			checks += day?.checks ?? 0;
			failures += day?.failures ?? 0;
		}
		const status: Health =
			manualSince !== undefined
				? "down"
				: stale
					? "unknown"
					: state.status === "up" && slowSince !== undefined
						? "slow"
						: state.status;
		return {
			id: service.id,
			name: service.name,
			status,
			since: status === "slow" ? (slowSince ?? null) : (downSince ?? state?.since ?? null),
			checkedAt: state?.checked_at ?? null,
			ms: state?.last_ms ?? null,
			uptime: checks === 0 ? null : (checks - failures) / checks,
			days,
		};
	};
	const views = services.map(viewOf);
	const names = new Map(services.map((s) => [s.id, s.name]));
	return {
		now,
		status: views.some((s) => s.status === "down")
			? "down"
			: views.some((s) => s.status === "unknown")
				? "unknown"
				: views.some((s) => s.status === "slow")
					? "slow"
					: "up",
		services: views,
		incidents: rows.map((incident) => ({
			service: incident.service,
			name: names.get(incident.service) ?? incident.service,
			kind: incident.kind,
			startedAt: incident.started_at,
			endedAt: incident.ended_at,
			error: incident.error,
		})),
		incidentTotal: rows[0]?.total_count ?? 0,
	};
}
