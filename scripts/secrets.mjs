/**
 * The secrets Gateweave Cloud's deployment needs before `bun run deploy:cloud` may go ahead. The
 * error watch reads its account and zone ids from two, because the public `wrangler.jsonc` names
 * neither: without them every scheduled run fails (see docs/self-hosting.md). ALERT_TO is who is
 * told of an outage: without it an outage reaches nobody, and no run says so.
 */
export const CLOUD_SECRETS = ["ALERT_TO", "ERROR_WATCH_ACCOUNT", "ERROR_WATCH_ZONE"];

/**
 * Secrets the deployment may have: the preflight says when one is not set, with what goes
 * missing, and goes on.
 */
export const OPTIONAL_CLOUD_SECRETS = ["HIDDEN_SERVICES", "TRACK_KEY", "ANALYTICS_TOKEN"];

/** What a deployment goes without when an optional secret is not set. */
export const WITHOUT_OPTIONAL = {
	HIDDEN_SERVICES: "only the services in SERVICES are checked",
	TRACK_KEY: "no incident is filed in Track",
	ANALYTICS_TOKEN: "the error watch does not run",
};

/**
 * The names in `required` that `wrangler secret list --format json` did not list. `output` is
 * that command's text: a JSON array of `{ name, type }`, possibly with log lines around it. Only
 * names are ever read; Wrangler does not return values. Throws when no list can be found, so that
 * an unreadable answer never counts as "present".
 *
 * @param {string} output
 * @param {readonly string[]} required
 * @returns {string[]}
 */
export function missingSecrets(output, required = CLOUD_SECRETS) {
	const from = output.indexOf("[");
	const to = output.lastIndexOf("]");
	if (from === -1 || to < from) throw new Error("Wrangler's answer holds no list of secrets.");
	let list;
	try {
		list = JSON.parse(output.slice(from, to + 1));
	} catch {
		throw new Error("Wrangler's answer holds no list of secrets.");
	}
	if (!Array.isArray(list)) throw new Error("Wrangler's answer holds no list of secrets.");
	const names = new Set(
		list.map((secret) => secret?.name).filter((name) => typeof name === "string"),
	);
	return required.filter((name) => !names.has(name));
}
