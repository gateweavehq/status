import { brandOf, DEFAULT_NAME } from "./brand";
import { type CheckResult, SLOW_MS } from "./check";
import type { Service } from "./config";
import { ConfigError } from "./config";
import { clock, dayOf, duration, when } from "./time";

/** The settings alerts need. Without ALERT_TO, incidents are only shown on the page. */
export interface AlertEnv {
	DB: D1Database;
	ALERT_FROM?: string;
	ALERT_TO?: string;
	EMAIL?: SendEmail;
	PAGE_URL?: string;
	PAGE_NAME?: string;
}

/** An incident as the database keeps it: an outage, or a spell of slow answers. */
export interface Incident {
	id: number;
	service: string;
	kind: "down" | "slow" | "manual" | "maintenance";
	started_at: number;
	ended_at: number | null;
	error: string | null;
	alerted_at: number | null;
	resolved_alerted_at: number | null;
}

/** Alerts that couldn't go are tried again on later checks for this long. */
export const ALERT_RETRY_MS = 3 * 24 * 60 * 60 * 1000;
/** A send not heard of for this long was cut off or lost its answer, and is tried once more. */
export const ALERT_CLAIM_MS = 10 * 60 * 1000;

const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

interface Mail {
	from: string | EmailAddress;
	to: string[];
}

/**
 * Where alerts go, or undefined when nowhere is set up or no sender is. A setting that is wrong
 * is refused.
 */
export function mailOf(env: AlertEnv): Mail | undefined {
	const to = (env.ALERT_TO ?? "")
		.split(",")
		.map((address) => address.trim())
		.filter((address) => address !== "");
	if (to.length === 0) return undefined;
	for (const address of to) {
		if (!ADDRESS.test(address))
			throw new ConfigError("ALERT_TO holds something that isn't an address.");
	}
	if (!env.EMAIL) throw new ConfigError("Alerts by email need the EMAIL binding.");
	const value = env.ALERT_FROM?.trim() ?? "";
	// Nothing can be sent without a sender. The rest of a run goes on, and says which is missing.
	if (value === "") return undefined;
	const named = /^(.*?)\s*<([^<>]+)>$/.exec(value);
	const email = (named?.[2] ?? value).trim();
	if (!ADDRESS.test(email)) throw new ConfigError("ALERT_FROM isn't an email address.");
	const name = named?.[1]?.trim().replace(/^"(.*)"$/, "$1");
	return { from: name ? { name, email } : email, to };
}

/** Whether someone is to be mailed, whether or not the other settings let it happen. */
export function mailWanted(env: Pick<AlertEnv, "ALERT_TO">): boolean {
	return Boolean(env.ALERT_TO?.replaceAll(",", "").trim());
}

/** Whether someone is to be mailed and no sender is set. */
function senderMissing(env: AlertEnv): boolean {
	return mailWanted(env) && !env.ALERT_FROM?.trim();
}

/**
 * Why a send failed, as a fixed word for logs and issues: Email Service's own `E_` code,
 * `settings` for a setting of ours, or `no-code`. Never the error's text, which may hold an address.
 */
export function mailCodeOf(error: unknown): string {
	if (error instanceof ConfigError) return "settings";
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && /^E_[A-Z0-9_]{1,60}$/.test(code) ? code : "no-code";
}

/** Sends one message to ALERT_TO. Throws when nowhere is set up or Email Service refuses it. */
export async function sendMail(env: AlertEnv, subject: string, text: string): Promise<void> {
	const mail = mailOf(env);
	if (!mail || !env.EMAIL) {
		throw new ConfigError(senderMissing(env) ? "ALERT_FROM is not set." : "ALERT_TO names nobody.");
	}
	await env.EMAIL.send({ from: mail.from, to: mail.to, subject, text });
}

export interface AlertMessage {
	subject: string;
	text: string;
}

/** When an incident ended, with its day when that isn't the day it started on. */
function endOf(startedAt: number, endedAt: number): string {
	const time = `${clock(endedAt)} UTC`;
	return dayOf(endedAt) === dayOf(startedAt) ? time : `${time} on ${when(endedAt)}`;
}

/** What to say about an incident: that it started, that it ended, or both at once. */
export function messageFor(
	incident: Incident,
	service: Pick<Service, "name" | "url" | "binding" | "public" | "everyMinutes">,
	pageUrl: string | undefined,
	product: string = DEFAULT_NAME,
	lateJobs: string[] = [],
	removed = false,
): AlertMessage {
	const { name, everyMinutes = 1 } = service;
	// The page says nothing about a service that isn't public, so its mail doesn't send anyone there.
	const link = service.public === false ? undefined : pageUrl;
	const started = `${clock(incident.started_at)} UTC on ${when(incident.started_at)}`;
	const footer = [
		"",
		...(link ? [`Status: ${link}`, ""] : []),
		"--",
		`${product} checks every ${everyMinutes === 1 ? "minute" : `${everyMinutes} minutes`}.`,
	];
	if (removed && incident.ended_at !== null) {
		const state = incident.kind === "slow" ? "slow" : "down";
		return {
			subject: `${name} is no longer checked`,
			text: [
				`${name} was taken off the list of checked services at ${endOf(incident.started_at, incident.ended_at)}, while it was ${state} (since ${started}).`,
				"Whether it works now is not known.",
				"",
				"--",
				product,
			].join("\n"),
		};
	}
	if (incident.kind === "slow") return slowMessage(incident, service, started, footer);
	if (incident.kind === "manual") return manualMessage(incident, name, started, footer);
	if (incident.ended_at === null) {
		return {
			subject: `${name} is down`,
			text: [
				`${name} has failed every check since ${started}.`,
				`The last one: ${incident.error ?? "it failed"}`,
				...(lateJobs.length > 0 ? [`Late or failed jobs: ${lateJobs.join(", ")}`] : []),
				`Checked: ${checkedAt(service)}`,
				...footer,
			].join("\n"),
		};
	}
	const lasted = duration(incident.ended_at - incident.started_at);
	const ended = endOf(incident.started_at, incident.ended_at);
	if (incident.alerted_at === null) {
		return {
			subject: `${name} was down for ${lasted}`,
			text: [
				`${name} failed every check from ${started} until ${ended}.`,
				`What it answered: ${incident.error ?? "it failed"}`,
				...footer,
			].join("\n"),
		};
	}
	return {
		subject: `${name} is back up`,
		text: [
			`${name} works again since ${ended}, after ${lasted} down (from ${started}).`,
			...footer,
		].join("\n"),
	};
}

/** How many incidents the summary lists by name; the rest are counted. */
const SUMMARY_LINES = 50;

/** One mail for the incidents that ended before anything was sent about them. */
function summaryFor(
	incidents: Incident[],
	services: Pick<Service, "id" | "name" | "public">[],
	pageUrl: string | undefined,
	product: string,
): AlertMessage {
	let allPublic = true;
	const lines = incidents.map((incident) => {
		const service = services.find((s) => s.id === incident.service);
		if (!service || service.public === false) allPublic = false;
		const what = { down: "down", slow: "slow", manual: "incident", maintenance: "maintenance" };
		const ended = incident.ended_at ?? incident.started_at;
		return `${service?.name ?? incident.service}: ${what[incident.kind]} from ${clock(incident.started_at)} UTC on ${when(incident.started_at)}, for ${duration(ended - incident.started_at)}`;
	});
	const more = lines.length - SUMMARY_LINES;
	return {
		subject: `${incidents.length} incidents ended before they could be mailed`,
		text: [
			...lines.slice(0, SUMMARY_LINES),
			...(more > 0 ? [`And ${more} more.`] : []),
			"",
			...(pageUrl && allPublic ? [`Status: ${pageUrl}`, ""] : []),
			"--",
			product,
		].join("\n"),
	};
}

/**
 * Whether an ended outage or slow spell ended because its service was taken off the list: it is not
 * set up now, it was checked before, and no check passed at the time it ended.
 */
export async function endedByRemoval(
	db: D1Database,
	incident: Incident,
	services: Pick<Service, "id">[],
): Promise<boolean> {
	if (incident.ended_at === null || (incident.kind !== "down" && incident.kind !== "slow")) {
		return false;
	}
	if (services.some((s) => s.id === incident.service)) return false;
	const checks = await db
		.prepare(
			`SELECT COUNT(*) AS earlier,
				EXISTS (SELECT 1 FROM check_result WHERE service = ?1 AND at = ?2 AND ok = 1) AS passed
				FROM check_result WHERE service = ?1 AND at < ?2`,
		)
		.bind(incident.service, incident.ended_at)
		.first<{ earlier: number; passed: number }>();
	return Boolean(checks && checks.earlier > 0 && !checks.passed);
}

function manualMessage(
	incident: Incident,
	name: string,
	started: string,
	footer: string[],
): AlertMessage {
	const note = incident.error ?? "A manual incident was posted.";
	if (incident.ended_at === null) {
		return {
			subject: `${name} incident`,
			text: [`${note}`, `Started: ${started}.`, ...footer].join("\n"),
		};
	}
	const lasted = duration(incident.ended_at - incident.started_at);
	return {
		subject: `${name} incident ended`,
		text: [`${note}`, `Started: ${started}; ended after ${lasted}.`, ...footer].join("\n"),
	};
}

function slowMessage(
	incident: Incident,
	service: Pick<Service, "name" | "url" | "binding">,
	started: string,
	footer: string[],
): AlertMessage {
	const { name } = service;
	const line = `${SLOW_MS / 1000} s`;
	if (incident.ended_at === null) {
		return {
			subject: `${name} is slow`,
			text: [
				`${name} has taken more than ${line} to answer every check since ${started}. It still answers.`,
				`When it turned slow: ${incident.error ?? "it was slow"}`,
				`Checked: ${checkedAt(service)}`,
				...footer,
			].join("\n"),
		};
	}
	const lasted = duration(incident.ended_at - incident.started_at);
	const ended = endOf(incident.started_at, incident.ended_at);
	if (incident.alerted_at === null) {
		return {
			subject: `${name} was slow for ${lasted}`,
			text: [
				`${name} took more than ${line} to answer every check from ${started} until ${ended}.`,
				...footer,
			].join("\n"),
		};
	}
	return {
		subject: `${name} answers quickly again`,
		text: [
			`${name} answers in time again since ${ended}, after ${lasted} slow (from ${started}).`,
			...footer,
		].join("\n"),
	};
}

/**
 * What is owed about an incident: the start (0) while it is open, or the end (1), which covers a
 * start that was never told.
 */
const owed = `((alert_claim_for = 0 AND ended_at IS NULL AND alerted_at IS NULL)
	OR (alert_claim_for = 1 AND resolved_alerted_at IS NULL))`;

/**
 * Whether an error of `EMAIL.send` says that nothing went. Email Service names its refusals with an
 * `E_` code. Its own failure may come after it took the message, and an error without a code, such
 * as a lost connection, says nothing either way.
 */
function refused(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && code.startsWith("E_") && code !== "E_INTERNAL_SERVER_ERROR";
}

export interface AlertReport {
	sent: number;
	failed: number;
	unconfirmed?: number;
	/** The incidents whose mail failed in this run, by their row's id, and why, when there are any. */
	notSent?: { incident: number; code: string }[];
}

/**
 * Sends what is due about recent incidents and notes it, so each goes once. A run claims an alert
 * before it sends it. One that Email Service refuses is free again and tried on the next check, for
 * up to three days. One whose answer is lost, or whose run was cut off, keeps its claim: it is
 * taken over once after `ALERT_CLAIM_MS`, and counted as `unconfirmed` if that try says nothing
 * either. `results` are this run's checks, whose late jobs the mail about an outage's start names.
 */
export async function sendAlerts(
	env: AlertEnv,
	services: Service[],
	at: number,
	results: Pick<CheckResult, "service" | "lateJobs">[] = [],
): Promise<AlertReport> {
	const mail = mailOf(env);
	if (!mail || !env.EMAIL) {
		// Once a run. What is owed stays owed, and goes once the sender is set, for up to three days.
		if (senderMissing(env)) {
			console.error(JSON.stringify({ alerts: "not sent", missing: "ALERT_FROM" }));
		}
		return { sent: 0, failed: 0 };
	}
	const stale = at - ALERT_CLAIM_MS;
	// Both tries of these said nothing: counted once, so that they are not lost without a word.
	const given = await env.DB.prepare(
		`UPDATE incident SET alert_takeovers = 2
			WHERE alert_takeovers = 1 AND alert_claim_at <= ?1 AND ${owed} RETURNING id`,
	)
		.bind(stale)
		.all();
	const due = await env.DB.prepare(
		`SELECT id, ended_at IS NOT NULL AS phase, alerted_at IS NULL AS untold FROM incident
			WHERE kind <> 'maintenance' AND COALESCE(ended_at, started_at) >= ?1
			AND (alerted_at IS NULL OR (ended_at IS NOT NULL AND resolved_alerted_at IS NULL))
			ORDER BY started_at, id`,
	)
		.bind(at - ALERT_RETRY_MS)
		.all<{ id: number; phase: number; untold: number }>();
	const brand = brandOf(env);
	let sent = 0;
	let failed = 0;
	const notSent: { incident: number; code: string }[] = [];
	// Several that ended untold, say because ALERT_TO was not set, go as one mail and not as one each.
	const missed = due.results.filter((row) => row.phase && row.untold);
	const groups =
		missed.length > 1
			? [missed, ...due.results.filter((row) => !missed.includes(row)).map((row) => [row])]
			: due.results.map((row) => [row]);
	for (const group of groups) {
		// A claim on the start does not hold the end back.
		const claimed = (
			await env.DB.batch<Incident>(
				group.map(({ id, phase }) =>
					env.DB.prepare(
						`UPDATE incident SET
							alert_takeovers = CASE WHEN alert_claim_at IS NOT NULL AND alert_claim_for = ?3 THEN 1 ELSE 0 END,
							alert_claim_at = ?2, alert_claim_for = ?3
							WHERE id = ?1 AND (ended_at IS NOT NULL) = ?3
							AND (alerted_at IS NULL OR (ended_at IS NOT NULL AND resolved_alerted_at IS NULL))
							AND (alert_claim_at IS NULL OR alert_claim_for <> ?3
								OR (alert_claim_at <= ?4 AND alert_takeovers = 0))
							RETURNING *`,
					).bind(id, at, phase, stale),
				),
			)
		).flatMap((result) => result.results);
		const [incident] = claimed;
		if (!incident) continue;
		const phase = incident.ended_at === null ? 0 : 1;
		// One that is not in the settings now may have been a hidden one: its mail has no page link.
		const service = services.find((s) => s.id === incident.service) ?? {
			name: incident.service,
			url: "",
			public: false,
		};
		const { subject, text } =
			claimed.length > 1
				? summaryFor(claimed, services, brand.pageUrl, brand.name)
				: messageFor(
						incident,
						service,
						brand.pageUrl,
						brand.name,
						results.find((result) => result.service === incident.service)?.lateJobs,
						await endedByRemoval(env.DB, incident, services),
					);
		try {
			await env.EMAIL.send({ from: mail.from, to: mail.to, subject, text });
		} catch (error) {
			failed++;
			const code = mailCodeOf(error);
			notSent.push(...claimed.map(({ id }) => ({ incident: id, code })));
			if (refused(error)) {
				await env.DB.batch(
					claimed.map(({ id }) =>
						env.DB.prepare(
							`UPDATE incident SET alert_claim_at = NULL
								WHERE id = ?1 AND alert_claim_at = ?2 AND alert_claim_for = ?3`,
						).bind(id, at, phase),
					),
				);
			}
			continue;
		}
		sent++;
		// An incident that ended is told once, whether it was told before or not.
		await env.DB.batch(
			claimed.map(({ id }) =>
				env.DB.prepare(
					`UPDATE incident SET alerted_at = COALESCE(alerted_at, ?2),
						resolved_alerted_at = COALESCE(resolved_alerted_at, ?3),
						alert_claim_at = CASE WHEN alert_claim_for = ?4 THEN NULL ELSE alert_claim_at END
						WHERE id = ?1`,
				).bind(id, at, phase ? at : null, phase),
			),
		);
	}
	const unconfirmed = given.results.length;
	return {
		sent,
		failed,
		...(unconfirmed ? { unconfirmed } : {}),
		...(notSent.length > 0 ? { notSent } : {}),
	};
}

/** Where a service is checked, for staff: its address, or its binding and path. */
function checkedAt(service: Pick<Service, "url" | "binding">): string {
	return service.binding === undefined
		? service.url
		: `${new URL(service.url).pathname} over the service binding ${service.binding}`;
}
