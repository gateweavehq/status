import { type BrandEnv, brandOf } from "./brand";
import { renderPage } from "./page";
import { type StatusData, statusData } from "./status";
import { MINUTE } from "./time";

export const STATUS_CACHE_CONTROL = "public, max-age=30, s-maxage=60, stale-while-revalidate=30";

export const PAGE_HEADERS = {
	"content-security-policy":
		"default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
};

export interface StatusCacheEnv extends BrandEnv {
	DB: D1Database;
	SERVICES: unknown;
}

type Kind = "page" | "json";

/** Cache keys never go through the network; the deployment's own host namespaces them. */
function keyOf(kind: Kind, minute: number, host: string): Request {
	return new Request(`https://${host}/__status-cache/${kind}/${minute}`);
}

/** The canonical host for cron-written entries, when the page's address is configured. */
export function statusCacheHost(env: StatusCacheEnv): string | undefined {
	const pageUrl = brandOf(env).pageUrl;
	return pageUrl ? new URL(pageUrl).host : undefined;
}

function responseFor(kind: Kind, data: StatusData, env: StatusCacheEnv): Response {
	if (kind === "json") {
		return Response.json(data, {
			headers: {
				...PAGE_HEADERS,
				"cache-control": STATUS_CACHE_CONTROL,
				"access-control-allow-origin": "*",
			},
		});
	}
	return new Response(renderPage(data, brandOf(env)), {
		headers: {
			...PAGE_HEADERS,
			"content-type": "text/html; charset=utf-8",
			"cache-control": STATUS_CACHE_CONTROL,
		},
	});
}

/** Renders the minute once after the cron and replaces both cached answers for that minute. */
export async function writeStatusCache(
	env: StatusCacheEnv,
	at: number,
	host: string,
): Promise<void> {
	const data = await statusData(env, at);
	const minute = Math.floor(at / MINUTE);
	await Promise.all([
		caches.default.put(keyOf("page", minute, host), responseFor("page", data, env)),
		caches.default.put(keyOf("json", minute, host), responseFor("json", data, env)),
	]);
}

/** Drops the current and neighbouring minute's entries. Tests use it beside their database reset. */
export async function clearStatusCache(host: string, at = Date.now()): Promise<void> {
	const minute = Math.floor(at / MINUTE);
	await Promise.all(
		[minute - 1, minute, minute + 1].flatMap((which) =>
			(["page", "json"] as const).map((kind) => caches.default.delete(keyOf(kind, which, host))),
		),
	);
}

/**
 * The cached answer for this minute, rendering it only when the cron has not. A cache failure is
 * never a reason for the status page itself to fail.
 */
export async function cachedStatus(
	env: StatusCacheEnv,
	kind: Kind,
	host: string,
	ctx?: ExecutionContext,
): Promise<Response> {
	const now = Date.now();
	const minute = Math.floor(now / MINUTE);
	const key = keyOf(kind, minute, host);
	const hit = await caches.default.match(key).catch(() => undefined);
	if (hit) return hit;
	const data = await statusData(env, now);
	const response = responseFor(kind, data, env);
	const write = caches.default.put(key, response.clone()).catch((error: unknown) => {
		console.error(JSON.stringify({ statusCache: "write-failed" }));
	});
	if (ctx) ctx.waitUntil(write);
	else await write;
	return response;
}
