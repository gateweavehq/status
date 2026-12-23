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

type Kind = "page" | "paused-page" | "json";
const KINDS: readonly Kind[] = ["page", "paused-page", "json"];

const SNAPSHOT_MS = 5 * MINUTE;
const SNAPSHOT_STORAGE_CACHE_CONTROL = "public, max-age=0, s-maxage=300";
const minuteReads = new Map<number, Promise<StatusData>>();

/** Cache keys never go through the network; the deployment's own host namespaces them. */
function keyOf(kind: Kind, minute: number, host: string): Request {
	return new Request(`https://${host}/__status-cache/${kind}/${minute}`);
}

function snapshotKeyOf(kind: Kind, host: string): Request {
	return new Request(`https://${host}/__status-cache/${kind}/recent-snapshot`);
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
				"x-status-cache-scope": "cloudflare-location",
				"x-status-generated-at": new Date(data.now).toISOString(),
			},
		});
	}
	return new Response(renderPage(data, brandOf(env), kind === "paused-page"), {
		headers: {
			...PAGE_HEADERS,
			// The page uses none of these features, so a script that got in cannot ask for them.
			"permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
			"content-type": "text/html; charset=utf-8",
			"cache-control": STATUS_CACHE_CONTROL,
			"x-status-cache-scope": "cloudflare-location",
			"x-status-generated-at": new Date(data.now).toISOString(),
		},
	});
}

function snapshotForStorage(response: Response): Response {
	const headers = new Headers(response.headers);
	headers.set("cache-control", SNAPSHOT_STORAGE_CACHE_CONTROL);
	return new Response(response.body, { status: response.status, headers });
}

/** Renders the minute once after the cron and replaces every cached answer for that minute. */
export async function writeStatusCache(
	env: StatusCacheEnv,
	at: number,
	host: string,
): Promise<void> {
	const data = await statusData(env, at);
	const minute = Math.floor(at / MINUTE);
	await Promise.all(
		KINDS.flatMap((kind) => {
			const response = responseFor(kind, data, env);
			return [
				caches.default.put(keyOf(kind, minute, host), response.clone()),
				caches.default.put(snapshotKeyOf(kind, host), snapshotForStorage(response)),
			];
		}),
	);
}

/** Drops the current and neighbouring minute's entries. Tests use it beside their database reset. */
export async function clearStatusCache(host: string, at = Date.now()): Promise<void> {
	const minute = Math.floor(at / MINUTE);
	minuteReads.clear();
	await Promise.all([
		...[minute - 1, minute, minute + 1].flatMap((which) =>
			KINDS.map((kind) => caches.default.delete(keyOf(kind, which, host))),
		),
		...KINDS.map((kind) => caches.default.delete(snapshotKeyOf(kind, host))),
	]);
}

/**
 * The cached answer for this minute, rendering it only when the cron has not. A cache failure is
 * never a reason for the status page itself to fail.
 */
function readStatusData(env: StatusCacheEnv, minute: number, now: number): Promise<StatusData> {
	const existing = minuteReads.get(minute);
	if (existing) return existing;
	const read = statusData(env, now);
	minuteReads.set(minute, read);
	read.catch(() => {
		if (minuteReads.get(minute) === read) minuteReads.delete(minute);
	});
	for (const key of minuteReads.keys()) {
		if (minuteReads.size <= 2) break;
		if (key !== minute) minuteReads.delete(key);
	}
	return read;
}

async function recentSnapshot(
	kind: Kind,
	host: string,
	now: number,
): Promise<Response | undefined> {
	const hit = await caches.default.match(snapshotKeyOf(kind, host)).catch(() => undefined);
	if (!hit) return undefined;
	const generatedAt = Date.parse(hit.headers.get("x-status-generated-at") ?? "");
	if (!Number.isFinite(generatedAt) || generatedAt > now || now - generatedAt > SNAPSHOT_MS) {
		return undefined;
	}
	const headers = new Headers(hit.headers);
	headers.set("cache-control", "public, max-age=5");
	headers.set("x-status-snapshot", "recent-location");
	return new Response(hit.body, { status: hit.status, headers });
}

/**
 * The cached answer for this minute, rendering it only when the cron has not. Cache API entries
 * are local to the Cloudflare location that wrote them; overlapping cold misses in one isolate there
 * share one D1 read; separate isolates can each start cold, and a bounded recent snapshot is the fallback when D1 fails. A cache failure
 * is never a reason for the status page itself to fail.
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
	let data: StatusData;
	try {
		data = await readStatusData(env, minute, now);
	} catch (error) {
		const snapshot = await recentSnapshot(kind, host, now);
		if (snapshot) return snapshot;
		throw error;
	}
	const response = responseFor(kind, data, env);
	const write = Promise.all([
		caches.default.put(key, response.clone()),
		caches.default.put(snapshotKeyOf(kind, host), snapshotForStorage(response.clone())),
	]).catch(() => {
		console.error(JSON.stringify({ statusCache: "write-failed" }));
	});
	if (ctx) ctx.waitUntil(write);
	else await write;
	return response;
}
