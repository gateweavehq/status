import type { Service } from "./config";

/** How one check of a service went. Errors describe the answer, never its body. */
export interface CheckResult {
	service: string;
	ok: boolean;
	/** The status it answered, or null when it didn't. */
	status: number | null;
	/** How long the answer took, in milliseconds. */
	ms: number;
	error: string | null;
	/**
	 * Names of the late or failed jobs a failed answer listed, for the alert mail alone: never kept
	 * in D1, filed or shown.
	 */
	lateJobs?: string[];
}

export const TIMEOUT_MS = 10_000;
/**
 * An answer slower than this is slow. Typical services answer their checks in well under a
 * second; three seconds is what a person notices waiting for a page.
 */
export const SLOW_MS = 3_000;
/** A failed check is tried once more after this, so one dropped request isn't an outage. */
export const RETRY_AFTER_MS = 2_000;
/** Bodies are read this far for `contains`; health answers are short. */
const BODY_LIMIT = 64 * 1024;

/** At most this many job names are quoted, each cut to this length. */
const JOBS_LIMIT = 10;
const JOB_NAME_LIMIT = 60;

const USER_AGENT = "StatusMonitor/1";

/**
 * A Worker keeps at most six connections waiting for their answer at once; a seventh request waits
 * inside the runtime, while its own time limit is already running. So the checks take turns here,
 * six at a time, and a check's time starts only when its request can leave: a service that hangs
 * never makes one that answers look slow or down.
 */
export const OPEN_REQUESTS = 6;

/** Waits for a free turn and gives back the function that frees it again. */
export type Turn = () => Promise<() => void>;

/** Turns for `size` requests at once, given in the order they were asked for. */
export function turns(size: number): Turn {
	let open = 0;
	const waiting: (() => void)[] = [];
	const free = () => {
		const next = waiting.shift();
		if (next) next();
		else open--;
	};
	return () =>
		new Promise((take) => {
			const give = () => {
				let freed = false;
				take(() => {
					if (freed) return;
					freed = true;
					free();
				});
			};
			if (open < size) {
				open++;
				give();
			} else {
				waiting.push(give);
			}
		});
}

/** No waiting: each request leaves at once, as a single check does. */
const NOW: Turn = async () => () => {};

/** Checks a service once. */
export async function checkOnce(
	service: Service,
	send: typeof fetch = fetch,
	timeout = TIMEOUT_MS,
	userAgent = USER_AGENT,
	turn: Turn = NOW,
): Promise<CheckResult> {
	const done = await turn();
	try {
		return await checkNow(service, send, timeout, userAgent);
	} finally {
		// The connection is free once the answer is read or let go, which checkNow always does.
		done();
	}
}

async function checkNow(
	service: Service,
	send: typeof fetch,
	timeout: number,
	userAgent: string,
): Promise<CheckResult> {
	const started = Date.now();
	const result = (ok: boolean, status: number | null, error: string | null): CheckResult => ({
		service: service.id,
		ok,
		status,
		ms: Date.now() - started,
		error,
	});
	let response: Response;
	try {
		response = await send(service.url, {
			// A redirect is an answer of its own: following it would check another page.
			redirect: "manual",
			headers: { "user-agent": userAgent },
			signal: AbortSignal.timeout(timeout),
		});
	} catch (error) {
		const timedOut = error instanceof Error && error.name === "TimeoutError";
		return result(false, null, timedOut ? `No answer in ${timeout / 1000} s.` : "No connection.");
	}
	if (response.status !== service.expect) {
		const failed = result(
			false,
			response.status,
			`Answered ${response.status}, not ${service.expect}.`,
		);
		if (!response.headers.get("content-type")?.toLowerCase().includes("json")) {
			await response.body?.cancel();
			return failed;
		}
		// What the answer says is an extra: the check has failed, whether it can be read or not.
		const body = await readUpTo(response, BODY_LIMIT).catch(() => "");
		return withLateJobs(failed, body);
	}
	if (service.contains !== undefined) {
		let body: string;
		try {
			body = await readUpTo(response, BODY_LIMIT);
		} catch {
			return result(false, response.status, "The answer broke off.");
		}
		if (!body.includes(service.contains)) {
			return withLateJobs(
				result(false, response.status, "The answer isn't the one expected."),
				body,
			);
		}
	} else {
		await response.body?.cancel();
	}
	return result(true, response.status, null);
}

/** Checks a service, and once more after a short wait if that failed. */
export async function check(
	service: Service,
	send: typeof fetch = fetch,
	{
		timeout = TIMEOUT_MS,
		retryAfter = RETRY_AFTER_MS,
		userAgent = USER_AGENT,
		turn = NOW,
	}: { timeout?: number; retryAfter?: number; userAgent?: string; turn?: Turn } = {},
): Promise<CheckResult> {
	const first = await checkOnce(service, send, timeout, userAgent, turn);
	if (first.ok) return first;
	// The wait before the second try holds no turn, so others go meanwhile.
	await new Promise((done) => setTimeout(done, retryAfter));
	return checkOnce(service, send, timeout, userAgent, turn);
}

function withLateJobs(result: CheckResult, body: string): CheckResult {
	const lateJobs = lateJobsIn(body);
	return lateJobs.length > 0 ? { ...result, lateJobs } : result;
}

/**
 * The names of the late or failed jobs in `{"jobs":[{"name":"…","state":"late"}]}`, and nothing
 * else of the answer. Anything of another shape gives none. Control characters and line breaks
 * become spaces, so that a name can't add lines to a mail.
 */
export function lateJobsIn(body: string): string[] {
	let answer: unknown;
	try {
		answer = JSON.parse(body);
	} catch {
		return [];
	}
	const jobs = (answer as { jobs?: unknown } | null)?.jobs;
	if (!Array.isArray(jobs)) return [];
	const names = new Set<string>();
	for (const job of jobs as unknown[]) {
		const { name, state } = (job ?? {}) as { name?: unknown; state?: unknown };
		if ((state !== "late" && state !== "failed") || typeof name !== "string") continue;
		const clean = name.replace(/[\p{C}\p{Z}]+/gu, " ").trim();
		if (clean === "") continue;
		const letters = Array.from(clean);
		names.add(
			letters.length > JOB_NAME_LIMIT ? `${letters.slice(0, JOB_NAME_LIMIT).join("")}…` : clean,
		);
	}
	const all = [...names];
	return all.length > JOBS_LIMIT ? [...all.slice(0, JOBS_LIMIT), "and others"] : all;
}

async function readUpTo(response: Response, limit: number): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let read = 0;
	while (read < limit) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		read += value.length;
		text += decoder.decode(value, { stream: true });
	}
	await reader.cancel();
	return text;
}
