import { sendMail } from "./alerts";
import { ConfigError } from "./config";
import { watchErrors } from "./errors";
import { postManual } from "./manual";
import { tick } from "./monitor";
import { FAVICON } from "./page";
import { lastCheckAt, STALE_MS } from "./status";
import { cachedStatus, PAGE_HEADERS, statusCacheHost, writeStatusCache } from "./status-cache";
import { duration, MINUTE } from "./time";

/** The pause lasts until the person resumes; nothing else is kept in it. */
const PAUSE_COOKIE = "refresh=off";
const PAUSE_ATTRIBUTES = "Path=/; SameSite=Lax; Secure; HttpOnly";

/**
 * The page, paused or not. `?refresh=off` or `on` is a press on the link, which the browser is
 * asked to remember; without one, what it remembers decides.
 */
async function statusPage(
	request: Request,
	env: Env,
	url: URL,
	ctx?: ExecutionContext,
): Promise<Response> {
	const asked = url.searchParams.getAll("refresh");
	const choice = asked.length === 1 && (asked[0] === "off" || asked[0] === "on") ? asked[0] : null;
	const remembered = (request.headers.get("cookie") ?? "")
		.split(";")
		.some((part) => part.trim() === PAUSE_COOKIE);
	const paused = choice ? choice === "off" : remembered;
	const answer = await cachedStatus(env, paused ? "paused-page" : "page", url.host, ctx);
	const page = new Response(answer.body, answer);
	page.headers.set("vary", "cookie");
	// An older page given while the database fails keeps its own few seconds and sets nothing.
	if (choice && !page.headers.has("x-status-snapshot")) {
		page.headers.set(
			"set-cookie",
			choice === "off"
				? `${PAUSE_COOKIE}; Max-Age=31536000; ${PAUSE_ATTRIBUTES}`
				: `refresh=; Max-Age=0; ${PAUSE_ATTRIBUTES}`,
		);
		// An answer that sets a cookie is for this browser alone.
		page.headers.set("cache-control", "private, no-cache");
	}
	return page;
}

/**
 * A setting the page can't run with, such as `SERVICES` set wrong, answers a short 500 of its own
 * rather than Cloudflare's exception page. The body stays generic, as the page is public; the log
 * says which setting and why. Any other error still throws.
 */
async function catchConfigError(answer: Promise<Response>): Promise<Response> {
	try {
		return await answer;
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		console.error(JSON.stringify({ configError: error.message }));
		return new Response("This status page is not configured correctly.", {
			status: 500,
			headers: {
				...PAGE_HEADERS,
				"content-type": "text/plain; charset=utf-8",
				"cache-control": "no-cache",
			},
		});
	}
}

export default {
	async fetch(request, env, ctx?: ExecutionContext) {
		const url = new URL(request.url);
		if (url.pathname === "/api/manual") {
			if (request.method !== "POST") {
				return new Response("Only POST.", { status: 405, headers: { allow: "POST" } });
			}
			const posted = await postManual(request, env);
			if (posted.ok) {
				try {
					await writeStatusCache(env, Date.now(), url.host);
				} catch {
					console.error(JSON.stringify({ statusCache: "write-failed" }));
				}
			}
			return posted;
		}
		if (request.method !== "GET" && request.method !== "HEAD") {
			return new Response("Only GET.", { status: 405, headers: { allow: "GET, HEAD" } });
		}
		switch (url.pathname) {
			case "/":
				return catchConfigError(statusPage(request, env, url, ctx));
			case "/api/status":
				return catchConfigError(cachedStatus(env, "json", url.host, ctx));
			// For a monitor outside Cloudflare, which sees only the status code (and on UptimeRobot's free
			// plan sends HEAD): 503 once no check has run for as long as the page calls "stopped".
			case "/api/fresh": {
				const now = Date.now();
				const at = await lastCheckAt(env);
				const fresh = at !== null && now - at <= STALE_MS;
				const text =
					at === null
						? "No check has run yet."
						: fresh
							? `Checked ${duration(now - at)} ago.`
							: `The checks have stopped: the last ran ${duration(now - at)} ago.`;
				return new Response(text, {
					status: fresh ? 200 : 503,
					headers: {
						...PAGE_HEADERS,
						"content-type": "text/plain; charset=utf-8",
						"cache-control": "no-store",
					},
				});
			}
			case "/favicon.svg":
				return new Response(FAVICON, {
					headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" },
				});
			default:
				return new Response("Not found.", { status: 404, headers: PAGE_HEADERS });
		}
	},

	async scheduled(controller, env, _ctx?: ExecutionContext) {
		const at = Math.floor(controller.scheduledTime / MINUTE) * MINUTE;
		// Side by side, so a slow check doesn't hold up the error watch, and one failing doesn't stop
		// the other.
		const [checks, watch] = await Promise.allSettled([
			tick(env, at),
			watchErrors(env, at, (subject, text) => sendMail(env, subject, text)),
		]);
		// Workers Logs keeps these: service ids, keys, outcomes and timings, never a body.
		if (checks.status === "fulfilled") {
			try {
				const host = statusCacheHost(env);
				if (host) await writeStatusCache(env, at, host);
			} catch {
				console.error(JSON.stringify({ statusCache: "write-failed" }));
			}
			for (const change of checks.value.changes) console.log(JSON.stringify({ change }));
			if (checks.value.alerts.failed > 0) {
				console.error(JSON.stringify({ alertsFailed: checks.value.alerts.failed }));
			}
			if (checks.value.alerts.unconfirmed) {
				console.error(JSON.stringify({ alertsUnconfirmed: checks.value.alerts.unconfirmed }));
			}
			// Counts only: what Track answered, and the key, are never logged.
			const { track } = checks.value;
			const { filed, noted, gaveUp, gone } = track;
			if (filed > 0 || noted > 0 || gaveUp > 0 || gone > 0) {
				console.log(JSON.stringify({ track: { filed, noted, gaveUp, gone } }));
			}
			if (track.failed > 0 || track.misconfigured) {
				console.error(
					JSON.stringify({ trackFailed: track.failed, misconfigured: track.misconfigured }),
				);
			}
		}
		if (watch.status === "fulfilled" && watch.value.ran) {
			console.log(
				JSON.stringify({
					errorWatch: watch.value.findings.map((f) => f.key),
					alerted: watch.value.alerted,
				}),
			);
			if (watch.value.unconfirmed) {
				console.error(JSON.stringify({ errorAlertsUnconfirmed: watch.value.unconfirmed }));
			}
			if (watch.value.failed) {
				console.error(JSON.stringify({ errorAlertsFailed: watch.value.failed }));
			}
			if (watch.value.gaveUp) {
				console.error(JSON.stringify({ errorAlertsGivenUp: watch.value.gaveUp }));
			}
		}
		const failed = [checks, watch].find((result) => result.status === "rejected");
		if (failed?.status === "rejected") throw failed.reason;
		// Last, when the public services are checked and their page is written: a run that fails is
		// how a secret that can't be read gets noticed. The message quotes nothing from it.
		if (checks.status === "fulfilled") {
			const entries = checks.value.hiddenEntryErrors ?? [];
			const said = [
				checks.value.hiddenError,
				// Counted, so the log says how many were left out; each is named by its place.
				...(entries.length === 0
					? []
					: [
							`HIDDEN_SERVICES: ${entries.length} entr${entries.length === 1 ? "y" : "ies"} can't be read and ${entries.length === 1 ? "wasn't" : "weren't"} checked; the others were.`,
							...entries,
						]),
				...(checks.value.bindingErrors ?? []),
			].filter((message): message is string => message !== undefined);
			for (const configError of said) console.error(JSON.stringify({ configError }));
			if (said.length > 0) throw new ConfigError(said.join(" "));
		}
	},
} satisfies ExportedHandler<Env>;
