import { ALERT_CLAIM_MS, ALERT_RETRY_MS, mailCodeOf } from "./alerts";
import { brandOf } from "./brand";
import { ConfigError } from "./config";
import { clock, HOUR, MINUTE } from "./time";

/**
 * The error watch: every 15 minutes it asks Cloudflare's analytics how often each watched host
 * answered 5xx and each watched Worker and its Durable Objects failed, and emails when that crosses
 * a line. A health check only proves one URL works; this catches the page or API that broke while
 * it still answers.
 */
export interface ErrorWatch {
	/** The account whose Workers are watched, and the zone whose hosts are. */
	account: string;
	zone: string;
	hosts: string[];
	scripts: string[];
	/** Errors in a window below this never alert, so a handful on a quiet host doesn't. */
	minErrors: number;
	/** Nor does a share of requests below this, so a busy host's background noise doesn't. */
	minShare: number;
}

export const WINDOW_MS = 15 * MINUTE;
/** How much of the previous window is read again on the next run, for analytics that arrive late. */
export const OVERLAP_MS = WINDOW_MS;
/** Analytics take a minute or two to arrive, so a window ends this long before the check. */
export const LAG_MS = 2 * MINUTE;
/** The same type of finding for a service alerts again after this long at the earliest. */
export const QUIET_MS = 6 * HOUR;
/** Kept for a look back at what alerted. */
const KEEP_MS = 90 * 24 * HOUR;
/** Every analytics list is read with this limit; a full answer may have been cut off. */
const GRAPHQL_LIMIT = 1000;
/** Leave room for the service checks and D1 operations in the same scheduled invocation. */
const MAX_ANALYTICS_READS = 31;
/** Attempts one page read gets when the failure looks transient: the first, plus two retries. */
const TRANSIENT_ATTEMPTS = 3;
/** How long a retry waits after a 429, so the throttling has a chance to lift. */
const THROTTLE_PAUSE_MS = 1_000;

const ID = /^[0-9a-f]{32}$/;
const HOST = /^[a-z0-9.-]{1,253}$/;
const SCRIPT = /^[a-z0-9-]{1,63}$/;

/**
 * Reads `ERROR_WATCH`, or undefined when it isn't set. It may come as JSON text. The account's and
 * the zone's ids may be left out of it and come from `ids` instead (the secrets `ERROR_WATCH_ACCOUNT`
 * and `ERROR_WATCH_ZONE`), so that a public `wrangler.jsonc` need not name either.
 */
export function errorWatchOf(
	setting: unknown,
	ids: { account?: string; zone?: string } = {},
): ErrorWatch | undefined {
	if (setting === undefined || setting === null || setting === "") return undefined;
	let value = setting;
	if (typeof setting === "string") {
		try {
			value = JSON.parse(setting);
		} catch {
			throw new ConfigError("ERROR_WATCH is an object, as JSON.");
		}
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new ConfigError("ERROR_WATCH is an object.");
	}
	const {
		account = ids.account,
		zone = ids.zone,
		hosts = [],
		scripts = [],
		minErrors = 10,
		minShare = 0.05,
	} = value as Record<string, unknown>;
	if (typeof account !== "string" || !ID.test(account)) {
		throw new ConfigError("ERROR_WATCH.account is the account's id.");
	}
	if (typeof zone !== "string" || !ID.test(zone)) {
		throw new ConfigError("ERROR_WATCH.zone is the zone's id.");
	}
	const list = (items: unknown, pattern: RegExp, what: string) => {
		if (
			!Array.isArray(items) ||
			!items.every((item) => typeof item === "string" && pattern.test(item))
		) {
			throw new ConfigError(`ERROR_WATCH.${what} is a list of names.`);
		}
		return items as string[];
	};
	const watch = {
		account,
		zone,
		hosts: list(hosts, HOST, "hosts"),
		scripts: list(scripts, SCRIPT, "scripts"),
		minErrors,
		minShare,
	};
	if (watch.hosts.length + watch.scripts.length === 0) {
		throw new ConfigError("ERROR_WATCH names no host and no script.");
	}
	if (typeof minErrors !== "number" || !Number.isInteger(minErrors) || minErrors < 1) {
		throw new ConfigError("ERROR_WATCH.minErrors is a whole number, 1 or more.");
	}
	if (typeof minShare !== "number" || !(minShare >= 0 && minShare <= 1)) {
		throw new ConfigError("ERROR_WATCH.minShare is a share, from 0 to 1.");
	}
	return { ...watch, minErrors, minShare };
}

/** Something that crossed the line in a window. */
export interface Finding {
	/**
	 * `http:<host>`, a Worker or Durable Object key with an alert type, or `watch` when the
	 * analytics couldn't be read.
	 */
	key: string;
	subject?: string;
	text: string;
	errors: number;
	total: number;
	/** The end of the fifteen-minute window these counts belong to. */
	windowEnd: number;
}

function analyticsQuery(watch: ErrorWatch): string {
	const scripts = watch.scripts.length > 0;
	const hosts = watch.hosts.length > 0;
	const declarations = [
		...(scripts ? ["$account: String!"] : []),
		...(hosts ? ["$zone: String!"] : []),
		"$start: Time!",
		"$end: Time!",
		...(hosts ? ["$hosts: [String!]"] : []),
		...(scripts ? ["$scripts: [String!]"] : []),
	].join("\n\t");
	const accountPart = scripts
		? `\t\taccounts(filter: { accountTag: $account }) {
\t\t\tworkersInvocationsAdaptive(
\t\t\t\tlimit: ${GRAPHQL_LIMIT}
\t\t\t\tfilter: { datetime_geq: $start, datetime_lt: $end, scriptName_in: $scripts }
\t\t\t) {
\t\t\t\tdimensions { scriptName status datetimeMinute }
\t\t\t\tsum { requests errors }
\t\t\t}
\t\t\tdurableObjectsInvocationsAdaptiveGroups(
\t\t\t\tlimit: ${GRAPHQL_LIMIT}
\t\t\t\tfilter: { datetime_geq: $start, datetime_lt: $end, scriptName_in: $scripts }
\t\t\t) {
\t\t\t\tdimensions { scriptName status datetimeMinute }
\t\t\t\tsum { requests errors }
\t\t\t}
\t\t}
`
		: "";
	const zonePart = hosts
		? `\t\tzones(filter: { zoneTag: $zone }) {
\t\t\tall: httpRequestsAdaptiveGroups(
\t\t\t\tlimit: ${GRAPHQL_LIMIT}
\t\t\t\tfilter: {
\t\t\t\t\tdatetime_geq: $start
\t\t\t\t\tdatetime_lt: $end
\t\t\t\t\trequestSource: "eyeball"
\t\t\t\t\tclientRequestHTTPHost_in: $hosts
\t\t\t\t}
\t\t\t) {
\t\t\t\tcount
\t\t\t\tdimensions { clientRequestHTTPHost datetimeMinute }
\t\t\t}
\t\t\tfailed: httpRequestsAdaptiveGroups(
\t\t\t\tlimit: ${GRAPHQL_LIMIT}
\t\t\t\tfilter: {
\t\t\t\t\tdatetime_geq: $start
\t\t\t\t\tdatetime_lt: $end
\t\t\t\t\tedgeResponseStatus_geq: 500
\t\t\t\t\trequestSource: "eyeball"
\t\t\t\t\tclientRequestHTTPHost_in: $hosts
\t\t\t\t}
\t\t\t) {
\t\t\t\tcount
\t\t\t\tdimensions { clientRequestHTTPHost edgeResponseStatus datetimeMinute }
\t\t\t}
\t\t}
`
		: "";
	return `query ErrorWatch(\n\t${declarations}\n) {\n\tviewer {\n${accountPart}${zonePart}\t}\n}`;
}

/** The host forms Cloudflare may report: bare, or with its default port. */
function hostVariables(hosts: string[]): string[] {
	return hosts.flatMap((host) => [host, `${host}:80`, `${host}:443`]);
}

interface Invocations {
	dimensions: { scriptName: string; status: string; datetimeMinute: string };
	sum: { requests: number; errors: number };
}

/**
 * Statuses that aren't a failure of ours. Cloudflare counts a client that went away as an error of
 * a Durable Object (a browser closing a sync socket does it), but nothing failed on our side.
 */
const NOT_A_FAILURE = new Set(["success", "clientDisconnected"]);
const STREAM_DISCONNECTED = "responseStreamDisconnected";

/**
 * A Durable Object's caller is always one of our Workers, and Cloudflare counts that Worker
 * closing the stream it read the answer from as a disconnect of the object. The Agents SDK's MCP
 * servers, such as Growth's, do it once for every request they answer. A Worker that fails while
 * reading counts among its own invocations.
 */
const NOT_A_FAILURE_OF_AN_OBJECT = new Set([...NOT_A_FAILURE, STREAM_DISCONNECTED]);

interface Answer {
	data?: {
		viewer?: {
			accounts?: {
				workersInvocationsAdaptive?: Invocations[];
				durableObjectsInvocationsAdaptiveGroups?: Invocations[];
			}[];
			zones?: {
				all?: {
					count: number;
					dimensions: { clientRequestHTTPHost: string; datetimeMinute: string };
				}[];
				failed?: {
					count: number;
					dimensions: {
						clientRequestHTTPHost: string;
						edgeResponseStatus: number;
						datetimeMinute: string;
					};
				}[];
			}[];
		};
	};
	errors?: { message?: string }[] | null;
}

/**
 * Thrown when the analytics can't be read. Its message names the answer, never the token.
 * `transient` marks the failures another attempt right away may survive — a dropped connection,
 * a timeout, throttling or a 5xx of the API itself — as opposed to a wrong token or a bad query,
 * which fail every attempt the same way.
 */
export class WatchError extends Error {
	override name = "WatchError";
	constructor(
		message: string,
		readonly transient = false,
		/** A 429: retrying the very next moment asks for the same answer, so the retry waits first. */
		readonly throttled = false,
	) {
		super(message);
	}
}

/**
 * A failed fetch as fixed labels for the logs. An exception's own text may carry anything, so
 * only known names pass through and the message is reduced to a category.
 */
export function fetchFailureKind(error: unknown): { name: string; kind: string } {
	const names = ["TypeError", "TimeoutError", "AbortError", "RangeError", "Error"];
	const name = error instanceof Error && names.includes(error.name) ? error.name : "other";
	const message = error instanceof Error ? error.message : "";
	const kinds: [RegExp, string][] = [
		[/subrequest/i, "too-many-subrequests"],
		[/timed? ?out|timeout/i, "timeout"],
		[/abort/i, "aborted"],
		[/dns|resolve|lookup/i, "dns"],
		[/connection|network|socket|reset|closed/i, "connection"],
		[/fetch failed|failed to fetch/i, "fetch-failed"],
	];
	return { name, kind: kinds.find(([pattern]) => pattern.test(message))?.[1] ?? "unknown" };
}

/** A host as the request named it, without the port a client may have added. */
function hostOf(value: string): string {
	return value.toLowerCase().replace(/:(?:80|443)$/, "");
}

/** `500 ×12, 503 ×3`, most first. */
function tally(counts: Map<string, number>): string {
	return [...counts]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(([what, n]) => `${what} ×${n}`)
		.join(", ");
}

const share = (part: number, whole: number) => `${Math.round((part / whole) * 100)}%`;

// Old HTTP buckets include internal requests and must never merge into visitor counts.
type BucketKind = "http-visitor-all" | "http-visitor-failed" | "worker" | "objects";

/** One minute of analytics for one host or script and status, as counted after earlier reads. */
interface Bucket {
	bucketStart: number;
	kind: BucketKind;
	name: string;
	status: string;
	requests: number;
	errors: number;
}

function bucketKey(row: Bucket): string {
	return [row.bucketStart, row.kind, row.name, row.status].join("\0");
}

function minuteOf(text: string): number {
	const minute = Date.parse(text);
	if (!Number.isFinite(minute))
		throw new WatchError("The analytics answer had a minute that couldn't be read.");
	return minute;
}

/** Normalizes the analytics answer into minute buckets, merging ports on HTTP hostnames. */
function bucketsOf(answer: Answer, watch: ErrorWatch): Bucket[] {
	const rows = new Map<string, Bucket>();
	const add = (row: Bucket) => {
		const key = bucketKey(row);
		const existing = rows.get(key);
		if (existing) {
			existing.requests += row.requests;
			existing.errors += row.errors;
		} else {
			rows.set(key, { ...row });
		}
	};
	const viewer = answer.data?.viewer;
	const account = viewer?.accounts?.[0];
	const scripts = new Set(watch.scripts);
	const hosts = new Set(watch.hosts);
	for (const [kind, list] of [
		["worker", account?.workersInvocationsAdaptive ?? []],
		["objects", account?.durableObjectsInvocationsAdaptiveGroups ?? []],
	] as const) {
		for (const row of list) {
			if (!scripts.has(row.dimensions.scriptName)) continue;
			add({
				bucketStart: minuteOf(row.dimensions.datetimeMinute),
				kind,
				name: row.dimensions.scriptName,
				status: row.dimensions.status,
				requests: row.sum.requests,
				errors: row.sum.errors,
			});
		}
	}
	const zone = viewer?.zones?.[0];
	for (const row of zone?.all ?? []) {
		if (!hosts.has(hostOf(row.dimensions.clientRequestHTTPHost))) continue;
		add({
			bucketStart: minuteOf(row.dimensions.datetimeMinute),
			kind: "http-visitor-all",
			name: hostOf(row.dimensions.clientRequestHTTPHost),
			status: "all",
			requests: row.count,
			errors: 0,
		});
	}
	for (const row of zone?.failed ?? []) {
		if (!hosts.has(hostOf(row.dimensions.clientRequestHTTPHost))) continue;
		add({
			bucketStart: minuteOf(row.dimensions.datetimeMinute),
			kind: "http-visitor-failed",
			name: hostOf(row.dimensions.clientRequestHTTPHost),
			status: String(row.dimensions.edgeResponseStatus),
			requests: 0,
			errors: row.count,
		});
	}
	return [...rows.values()];
}

/** A full page may be truncated and must be replaced with narrower reads. */
async function readBucketPage(
	watch: ErrorWatch,
	token: string,
	start: number,
	end: number,
	send: typeof fetch,
	signal: AbortSignal,
): Promise<Bucket[] | null> {
	let answer: Answer;
	try {
		const response = await send("https://api.cloudflare.com/client/v4/graphql", {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({
				query: analyticsQuery(watch),
				variables: {
					...(watch.scripts.length ? { account: watch.account, scripts: watch.scripts } : {}),
					...(watch.hosts.length ? { zone: watch.zone, hosts: hostVariables(watch.hosts) } : {}),
					start: new Date(start).toISOString(),
					end: new Date(end).toISOString(),
				},
			}),
			signal,
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new WatchError(
				`The analytics API answered ${response.status}.`,
				response.status === 408 || response.status === 429 || response.status >= 500,
				response.status === 429,
			);
		}
		try {
			answer = await response.json();
		} catch (error) {
			// Only a body that isn't JSON. A connection lost while reading the body is a connection
			// failure, and falls through to the outer catch like one.
			if (!(error instanceof SyntaxError)) throw error;
			throw new WatchError("The analytics API answered with data it couldn't read.", true);
		}
	} catch (error) {
		if (error instanceof WatchError) throw error;
		// The kind of failure, never its text: it says whether the connection dropped, the Worker
		// ran out of subrequests, or the fetch was refused, which the alert text can't.
		const failure = fetchFailureKind(error);
		console.error(JSON.stringify({ errorWatchFetch: failure }));
		// The category is a fixed label, so the alert can carry it too: the email and the
		// error_alert row then say what kind of failure it was without anyone reading the logs.
		throw new WatchError(
			error instanceof Error && error.name === "TimeoutError"
				? "The analytics API didn't answer in time."
				: `The analytics API couldn't be reached (${failure.kind}).`,
			true,
		);
	}
	if (answer.errors && answer.errors.length > 0) {
		// GraphQL's messages say what was wrong with the query or the token's rights, not data.
		const message = String(answer.errors[0]?.message ?? "").slice(0, 200);
		throw new WatchError(`The analytics API refused the query: ${message}`);
	}
	const viewer = answer.data?.viewer;
	const account = watch.scripts.length ? viewer?.accounts?.[0] : undefined;
	const zone = watch.hosts.length ? viewer?.zones?.[0] : undefined;
	// A quiet service has an account and a zone with empty lists. Without them nothing was read,
	// which must not pass for no errors.
	if ((watch.scripts.length > 0 && !account) || (watch.hosts.length > 0 && !zone)) {
		throw new WatchError("The analytics API answered without the account or the zone.", true);
	}
	if (
		[
			account?.workersInvocationsAdaptive,
			account?.durableObjectsInvocationsAdaptiveGroups,
			zone?.all,
			zone?.failed,
		].some((rows) => rows && rows.length >= GRAPHQL_LIMIT)
	) {
		return null;
	}
	return bucketsOf(answer, watch);
}

type WatchTarget = { list: "hosts" | "scripts"; name: string };

/** Keep the usual single request and discard a service's rows if its reads cannot be completed. */
async function readBuckets(
	watch: ErrorWatch,
	token: string,
	start: number,
	end: number,
	send: typeof fetch,
) {
	const signal = AbortSignal.timeout(20_000);
	let reads = 0;
	const read = async (scope: ErrorWatch, from: number, to: number) => {
		// A transient failure — the connection, a timeout, throttling, a 5xx of the API itself —
		// gets two more attempts within the same budget before the run gives up on the page. One
		// dropped request must not fail the whole watch, as it did before this retry existed.
		let lastTransient: WatchError | undefined;
		for (let attempt = 0; attempt < TRANSIENT_ATTEMPTS; attempt += 1) {
			// A signal that fired mid-fetch must not degrade into the incomplete-pagination
			// path: the accurate alert is the transient failure it interrupted, and the
			// operator reads what actually happened.
			if (signal.aborted) {
				if (lastTransient) throw lastTransient;
				return null;
			}
			if (reads >= MAX_ANALYTICS_READS) return null;
			reads += 1;
			try {
				return await readBucketPage(scope, token, from, to, send, signal);
			} catch (error) {
				if (!(error instanceof WatchError) || !error.transient) throw error;
				if (attempt === TRANSIENT_ATTEMPTS - 1) throw error;
				lastTransient = error;
				// Throttling answers the same way to an immediate retry: wait a moment first,
				// still inside the run's shared budget — an abort ends the wait early, and the
				// loop's check above then rethrows the throttling as the run's failure.
				if (error.throttled) {
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, THROTTLE_PAUSE_MS);
						signal.addEventListener(
							"abort",
							() => {
								clearTimeout(timer);
								resolve();
							},
							{ once: true },
						);
					});
				}
			}
		}
		return null;
	};
	const whole = await read(watch, start, end);
	if (whole !== null) return { watch, buckets: whole, incomplete: false };

	// Split on minute boundaries so a bucket is never shared between the two pages.
	async function readHalves(scope: ErrorWatch, from: number, to: number): Promise<Bucket[] | null> {
		const offset = Math.floor((to - from) / (2 * MINUTE)) * MINUTE;
		if (offset === 0 || reads >= MAX_ANALYTICS_READS) return null;
		const middle = from + offset;
		const first = (await read(scope, from, middle)) ?? (await readHalves(scope, from, middle));
		if (first === null) return null;
		const second = (await read(scope, middle, to)) ?? (await readHalves(scope, middle, to));
		return second === null ? null : first.concat(second);
	}

	const targets: WatchTarget[] = [];
	for (const list of ["hosts", "scripts"] as const) {
		for (const name of new Set(watch[list])) targets.push({ list, name });
	}
	const covered: ErrorWatch = { ...watch, hosts: [], scripts: [] };
	const buckets: Bucket[] = [];
	const complete = (group: WatchTarget[], page: Bucket[]) => {
		for (const { list, name } of group) covered[list].push(name);
		for (const bucket of page) buckets.push(bucket);
	};

	// Give every group a chance to finish before spending more reads on a busy service.
	const pending = [targets];
	const busy: { group: WatchTarget[]; scope: ErrorWatch }[] = [];
	for (const group of pending) {
		const scope: ErrorWatch = { ...watch, hosts: [], scripts: [] };
		for (const { list, name } of group) scope[list].push(name);
		const page = group === targets ? null : await read(scope, start, end);
		if (page !== null) {
			complete(group, page);
		} else if (group.length > 1 && reads < MAX_ANALYTICS_READS && !signal.aborted) {
			const midpoint = Math.ceil(group.length / 2);
			pending.push(group.slice(0, midpoint), group.slice(midpoint));
		} else {
			busy.push({ group, scope });
		}
	}

	let incomplete = false;
	for (const { group, scope } of busy) {
		const page = group.length === 1 ? await readHalves(scope, start, end) : null;
		if (page === null) incomplete = true;
		else complete(group, page);
	}
	for (const list of ["hosts", "scripts"] as const) {
		const observed = new Set(covered[list]);
		covered[list] = [...new Set(watch[list])].filter((name) => observed.has(name));
	}
	return { watch: covered, buckets, incomplete };
}

interface StoredBucket {
	bucket_start: number;
	kind: BucketKind;
	name: string;
	status: string;
	requests: number;
	errors: number;
}

function fromStored(row: StoredBucket): Bucket {
	return {
		bucketStart: row.bucket_start,
		kind: row.kind,
		name: row.name,
		status: row.status,
		requests: row.requests,
		errors: row.errors,
	};
}

/**
 * Merges a new read with what earlier reads saw. Analytics may fill a minute in late or raise its
 * count; the largest count seen is kept, so one request is never counted twice.
 */
async function mergeBuckets(
	db: D1Database,
	read: Bucket[],
	storedStart: number,
	end: number,
): Promise<{ rows: Bucket[]; changed: Bucket[] }> {
	const stored = (
		await db
			.prepare(
				`SELECT bucket_start, kind, name, status, requests, errors FROM error_watch_bucket
					WHERE bucket_start >= ?1 AND bucket_start < ?2
						AND kind IN ('http-visitor-all', 'http-visitor-failed', 'worker', 'objects')`,
			)
			.bind(storedStart, end)
			.all<StoredBucket>()
	).results;
	const rows = new Map<string, Bucket>();
	for (const row of stored) {
		const bucket = fromStored(row);
		rows.set(bucketKey(bucket), bucket);
	}
	const changed: Bucket[] = [];
	for (const row of read) {
		const key = bucketKey(row);
		const existing = rows.get(key);
		if (!existing) {
			rows.set(key, { ...row });
			changed.push({ ...row });
			continue;
		}
		const requests = Math.max(existing.requests, row.requests);
		const errors = Math.max(existing.errors, row.errors);
		if (requests !== existing.requests || errors !== existing.errors) {
			existing.requests = requests;
			existing.errors = errors;
			changed.push({ ...existing });
		}
	}
	return { rows: [...rows.values()], changed };
}

/** What one fifteen-minute window's merged buckets say crossed the line. */
function findingsInWindow(
	watch: ErrorWatch,
	rows: Bucket[],
	start: number,
	end: number,
): Finding[] {
	const inWindow = rows.filter((row) => row.bucketStart >= start && row.bucketStart < end);
	const findings: Finding[] = [];
	const between = `between ${clock(start)} and ${clock(end)} UTC`;
	const over = (errors: number, total: number) =>
		errors >= watch.minErrors && total > 0 && errors / total >= watch.minShare;

	for (const host of watch.hosts) {
		let total = 0;
		const statuses = new Map<string, number>();
		for (const row of inWindow) {
			if (row.name !== host) continue;
			if (row.kind === "http-visitor-all") total += row.requests;
			if (row.kind === "http-visitor-failed") {
				statuses.set(row.status, (statuses.get(row.status) ?? 0) + row.errors);
			}
		}
		const errors = [...statuses.values()].reduce((sum, n) => sum + n, 0);
		if (!over(errors, total)) continue;
		findings.push({
			key: `http-visitor:${host}`,
			errors,
			total,
			windowEnd: end,
			text: `${host} answered ${errors} of ${total} requests with a 5xx (${share(errors, total)}) ${between}: ${tally(statuses)}.`,
		});
	}

	const kinds = [
		{ key: "worker", what: "The Worker", ignored: NOT_A_FAILURE },
		{ key: "objects", what: "The Durable Objects of", ignored: NOT_A_FAILURE_OF_AN_OBJECT },
	] as const;
	for (const kind of kinds) {
		for (const script of watch.scripts) {
			let total = 0;
			const statuses = new Map<string, number>();
			for (const row of inWindow) {
				if (row.kind !== kind.key || row.name !== script) continue;
				total += row.requests;
				if (row.errors > 0 && !kind.ignored.has(row.status)) {
					statuses.set(row.status, (statuses.get(row.status) ?? 0) + row.errors);
				}
			}
			const disconnects = statuses.get(STREAM_DISCONNECTED) ?? 0;
			statuses.delete(STREAM_DISCONNECTED);
			const errors = [...statuses.values()].reduce((sum, n) => sum + n, 0);
			const errorSpike = over(errors, total);
			const streamSpike = over(disconnects, total);
			const service = `${kind.what} ${script}`;
			if (errorSpike) {
				findings.push({
					key: `${kind.key}-errors:${script}`,
					errors,
					total,
					windowEnd: end,
					text: `${service} failed ${errors} of ${total} invocations (${share(errors, total)}) ${between}: ${tally(statuses)}.`,
				});
			}
			if (streamSpike) {
				const other =
					!errorSpike && errors > 0 ? ` Other errors in this window: ${tally(statuses)}.` : "";
				findings.push({
					key: `${kind.key}-streams:${script}`,
					subject: `Response stream disconnects on ${script}`,
					errors: disconnects,
					total,
					windowEnd: end,
					text: `${service} had ${disconnects} response stream disconnects in ${total} invocations (${share(disconnects, total)}) ${between}.${other}`,
				});
			}
			// Keep detecting spikes that cross the old combined threshold. A mixed alert must not
			// start either category's quiet time.
			if (!errorSpike && !streamSpike && over(errors + disconnects, total)) {
				findings.push({
					key: `${kind.key}-mixed:${script}`,
					subject: `Errors and response stream disconnects on ${script}`,
					errors: errors + disconnects,
					total,
					windowEnd: end,
					text: `${service} had ${errors} errors and ${disconnects} response stream disconnects in ${total} invocations (${share(errors + disconnects, total)}) ${between}: ${tally(statuses)}.`,
				});
			}
		}
	}
	return findings;
}

/** Record each window once. Only an unclaimed queued finding may take updated observations. */
function recordFinding(db: D1Database, finding: Finding, at: number): D1PreparedStatement {
	return db
		.prepare(
			`INSERT INTO error_alert (key, window_end, errors, total, text, subject, retry_until)
				VALUES (?1, ?2, ?3, ?4, ?5, ?6, CASE WHEN NOT EXISTS (
					SELECT 1 FROM error_alert WHERE key = ?1 AND (sent_at > ?7 OR retry_until > ?8)
				) THEN ?9 END)
				ON CONFLICT (key, window_end) DO UPDATE SET
					errors = excluded.errors, total = excluded.total,
					text = excluded.text, subject = excluded.subject
				WHERE error_alert.retry_until > ?8 AND error_alert.send_claim IS NULL
					AND excluded.errors >= error_alert.errors AND excluded.total >= error_alert.total`,
		)
		.bind(
			finding.key,
			finding.windowEnd,
			finding.errors,
			finding.total,
			finding.text,
			finding.subject ?? null,
			at - QUIET_MS,
			at,
			at + ALERT_RETRY_MS,
		);
}

interface QueuedAlert {
	key: string;
	window_end: number;
	queue_order: number;
	subject: string | null;
	text: string;
	errors: number;
	total: number;
	retry_until: number;
}

/** An alert that could not be mailed: its row in `error_alert`, and its counts. */
export interface UnsentAlert {
	key: string;
	windowEnd: number;
	errors: number;
	total: number;
	/** Whether this run queued it, so that one from an earlier run is not taken for a new one. */
	queuedNow: boolean;
}

export interface Unsent {
	/** Why the mail failed (`mailCodeOf`). */
	code: string;
	alerts: UnsentAlert[];
}

/** Ends the claim of a send that took over one not heard of. */
const AGAIN = ":again";

/**
 * Gives up alerts whose second try wasn't heard of either, and says how many, so that they neither
 * repeat nor hold back their key's next alert.
 */
async function giveUpUnheard(db: D1Database, at: number): Promise<number> {
	const { results } = await db
		.prepare(
			`UPDATE error_alert SET retry_until = NULL, send_claim = NULL
				WHERE send_claim LIKE '%' || ?1 AND CAST(send_claim AS INTEGER) <= ?2 RETURNING key`,
		)
		.bind(AGAIN, at - ALERT_CLAIM_MS)
		.all();
	return results.length;
}

/**
 * Lets go of alerts whose time to be sent ran out, and says how many, so that none is lost without a
 * word. One that a run is sending right now is left to it.
 */
async function giveUpExpired(db: D1Database, at: number): Promise<number> {
	const { results } = await db
		.prepare(
			`UPDATE error_alert SET retry_until = NULL, send_claim = NULL
				WHERE retry_until <= ?1 AND (send_claim IS NULL OR CAST(send_claim AS INTEGER) <= ?2)
				RETURNING key`,
		)
		.bind(at, at - ALERT_CLAIM_MS)
		.all();
	return results.length;
}

/**
 * Reserve the oldest unsent alert for each key before making the external call. A claim starts with
 * its time, and one left by a run that was cut off is taken over once after `ALERT_CLAIM_MS`. A
 * claim from before they carried a time reads as an old one.
 * Legacy HTTP findings lack visitor scope and remain in history without delivery.
 */
async function deliverAlerts(
	db: D1Database,
	at: number,
	brandName: string,
	alert: (subject: string, text: string) => Promise<void>,
): Promise<{ sent: string[]; unsent?: Unsent }> {
	const claim = `${at}:${crypto.randomUUID()}`;
	const { results: due } = await db
		.prepare(
			`UPDATE error_alert AS candidate
				SET send_claim = CASE WHEN send_claim IS NULL THEN ?1 ELSE ?1 || ?4 END
				WHERE retry_until > ?2 AND (send_claim IS NULL OR CAST(send_claim AS INTEGER) <= ?3)
					AND candidate.key NOT LIKE 'http:%'
					AND NOT EXISTS (
					SELECT 1 FROM error_alert AS queued WHERE queued.key = candidate.key
						AND queued.retry_until > ?2
						AND (queued.window_end < candidate.window_end
							OR CAST(queued.send_claim AS INTEGER) > ?3)
				)
				RETURNING key, window_end, rowid AS queue_order, subject, text,
					errors, total, retry_until`,
		)
		.bind(claim, at, at - ALERT_CLAIM_MS, AGAIN)
		.all<QueuedAlert>();
	due.sort((a, b) => a.window_end - b.window_end || a.queue_order - b.queue_order);
	const first = due[0];
	if (!first) return { sent: [] };
	const subject =
		due.length === 1
			? (first.subject ??
				(first.key === "watch"
					? "The error watch couldn't run"
					: `Errors on ${first.key.slice(first.key.indexOf(":") + 1)}`))
			: due.some((finding) => finding.subject)
				? `${brandName} alerts`
				: `Errors on ${due.length} services`;
	const text = [
		...due.map((finding) => finding.text),
		"",
		"Workers Logs in the Cloudflare dashboard has the details. The same type of alert for a service can repeat after six hours.",
		"",
		"--",
		`${brandName} watches errors every 15 minutes.`,
	].join("\n");
	try {
		await alert(subject, text);
	} catch (error) {
		await db
			.prepare("UPDATE error_alert SET send_claim = NULL WHERE send_claim IN (?1, ?1 || ?2)")
			.bind(claim, AGAIN)
			.run();
		return {
			sent: [],
			unsent: {
				code: mailCodeOf(error),
				alerts: due.map((row) => ({
					key: row.key,
					windowEnd: row.window_end,
					errors: row.errors,
					total: row.total,
					// Set when a finding is queued (`recordFinding`), and never moved.
					queuedNow: row.retry_until === at + ALERT_RETRY_MS,
				})),
			},
		};
	}
	await db
		.prepare(
			`UPDATE error_alert SET sent_at = ?2, retry_until = NULL, send_claim = NULL
				WHERE send_claim IN (?1, ?1 || ?3)`,
		)
		.bind(claim, at, AGAIN)
		.run();
	return { sent: due.map((finding) => finding.key) };
}

export interface WatchEnv {
	DB: D1Database;
	ERROR_WATCH?: unknown;
	ERROR_WATCH_ACCOUNT?: string;
	ERROR_WATCH_ZONE?: string;
	ANALYTICS_TOKEN?: string;
	PAGE_NAME?: string;
}

export interface WatchReport {
	/** Whether this minute was one the watch runs on, with a watch set up. */
	ran: boolean;
	findings: Finding[];
	/** The keys sent now, including any queued findings from older windows. */
	alerted: string[];
	/** How many alerts were given up because neither try was heard of, when there are any. */
	unconfirmed?: number;
	/** How many alerts could not be sent in this run and wait for the next, when there are any. */
	failed?: number;
	/** Those alerts and why their mail failed. */
	unsent?: Unsent;
	/** How many alerts were given up because their time to be sent ran out, when there are any. */
	gaveUp?: number;
}

function watchFailure(windowEnd: number, text: string): Finding {
	return { key: "watch", errors: 0, total: 0, windowEnd, text };
}

/**
 * Runs the watch on the quarter hours, and alerts about what crossed the line and hasn't alerted
 * in the last six hours. `alert` sends one message, and throws when it couldn't.
 */
export async function watchErrors(
	env: WatchEnv,
	at: number,
	alert: (subject: string, text: string) => Promise<void>,
	send: typeof fetch = fetch,
): Promise<WatchReport> {
	const watch = errorWatchOf(env.ERROR_WATCH, {
		account: env.ERROR_WATCH_ACCOUNT,
		zone: env.ERROR_WATCH_ZONE,
	});
	if (!watch || !env.ANALYTICS_TOKEN || at % WINDOW_MS !== 0) {
		return { ran: false, findings: [], alerted: [] };
	}
	const brand = brandOf(env);
	const end = at - LAG_MS;
	const start = end - WINDOW_MS;
	// Read the whole previous window again. Its first buckets are usually the same ones the last
	// run saw, but the merge below counts every minute once no matter when analytics filled it in.
	const queryStart = start - OVERLAP_MS;
	const db = env.DB;
	let findings: Finding[];
	let changedBuckets: Bucket[] = [];
	try {
		const read = await readBuckets(watch, env.ANALYTICS_TOKEN, queryStart, end, send);
		const merged = await mergeBuckets(db, read.buckets, queryStart, end);
		changedBuckets = merged.changed;
		findings = [
			...findingsInWindow(read.watch, merged.rows, start - WINDOW_MS, start),
			...findingsInWindow(read.watch, merged.rows, start, end),
		];
		if (read.incomplete) {
			findings.push(
				watchFailure(
					end,
					`The error watch couldn't read every service after reaching the analytics ${GRAPHQL_LIMIT}-row limit.`,
				),
			);
		}
	} catch (error) {
		if (!(error instanceof WatchError)) throw error;
		findings = [watchFailure(end, `The error watch couldn't run: ${error.message}`)];
	}
	// Before the findings are recorded, so that one of this run can already queue.
	const unconfirmed = await giveUpUnheard(db, at);
	const gaveUp = await giveUpExpired(db, at);
	const statements = findings.map((finding) => recordFinding(db, finding, at));
	for (const row of changedBuckets) {
		statements.push(
			db
				.prepare(
					`INSERT INTO error_watch_bucket (bucket_start, kind, name, status, requests, errors)
						VALUES (?1, ?2, ?3, ?4, ?5, ?6)
						ON CONFLICT (bucket_start, kind, name, status) DO UPDATE SET
							requests = MAX(error_watch_bucket.requests, excluded.requests),
							errors = MAX(error_watch_bucket.errors, excluded.errors)`,
				)
				.bind(row.bucketStart, row.kind, row.name, row.status, row.requests, row.errors),
		);
	}
	statements.push(
		db.prepare("DELETE FROM error_watch_bucket WHERE bucket_start < ?1").bind(queryStart),
	);
	if (at % (24 * HOUR) === 0) {
		statements.push(db.prepare("DELETE FROM error_alert WHERE window_end < ?1").bind(at - KEEP_MS));
	}
	await db.batch(statements);
	const { sent: alerted, unsent } = await deliverAlerts(db, at, brand.name, alert);
	return {
		ran: true,
		findings,
		alerted,
		...(unconfirmed ? { unconfirmed } : {}),
		...(unsent ? { failed: unsent.alerts.length, unsent } : {}),
		...(gaveUp ? { gaveUp } : {}),
	};
}
