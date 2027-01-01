/** A service the Worker checks, as `SERVICES` or the secret `HIDDEN_SERVICES` names it. */
export interface Service {
	/** Short and stable: incidents and history are kept under it. */
	id: string;
	name: string;
	/**
	 * The address asked. For a service reached over a service binding, an address the binding carries
	 * to it: no request leaves for it, and only its path means anything.
	 */
	url: string;
	/**
	 * The name of a service binding of this Worker that reaches it, instead of an address on the
	 * internet: for a Worker of the same account that has no public address.
	 */
	binding?: string;
	/** For a service with a `binding`: its place in its setting, such as `HIDDEN_SERVICES[2]`. */
	entry?: string;
	/** The status the URL answers when the service works. */
	expect: number;
	/** Text the body holds when the service works, if its status alone doesn't say. */
	contains?: string;
	/** The key of the Track team this service's incidents are filed in, when not the default. */
	team?: string;
	/** False for a service that is checked and alerted on, but that no public answer mentions. */
	public?: false;
	/** Minutes between its checks, when not every minute. Only for one that isn't public. */
	everyMinutes?: number;
	/** Failed checks in a row that take it down, when not two. Only for one that isn't public. */
	downAfter?: number;
}

/** A setting the Worker can't run with. Its message says which and why. */
export class ConfigError extends Error {
	override name = "ConfigError";
}

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** A binding's name as Wrangler allows it in a variable's place. */
const BINDING = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** A binding's request carries this host; the Worker behind it sees only the path. */
export const BINDING_HOST = "https://service-binding.invalid";
const TEAM = /^[A-Z][A-Z0-9]{0,9}$/;
const MAX_EVERY_MINUTES = 60;
const MAX_DOWN_AFTER = 10;

const isCount = (value: unknown, max: number): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;

/**
 * The services a public answer may mention. Everything a visitor can read starts from these, and
 * never looks at `HIDDEN_SERVICES`, so that secret can't change or break a public answer.
 */
export function publicServicesOf(setting: unknown): Service[] {
	return servicesOf(setting).filter((service) => service.public !== false);
}

/**
 * Reads `SERVICES`, refusing anything it can't check as written. It may also come as JSON text,
 * as the dashboard and `wrangler deploy --var` set it.
 */
export function servicesOf(setting: unknown): Service[] {
	let value = setting;
	if (typeof setting === "string") {
		try {
			value = JSON.parse(setting);
		} catch {
			throw new ConfigError("SERVICES is a list of services to check, as JSON.");
		}
	}
	if (!Array.isArray(value) || value.length === 0) {
		throw new ConfigError("SERVICES is a list of services to check.");
	}
	const services = entriesOf(value, "SERVICES");
	// Without one, the page would say that all is working, and no check would run each minute.
	if (services.every((service) => service.public === false)) {
		throw new ConfigError("SERVICES needs at least one service that is public.");
	}
	return services;
}

/**
 * Reads the secret `HIDDEN_SERVICES`: entries as in `SERVICES`, as JSON text, none of them public
 * whatever they say. Missing or empty, it is no services. `known` are those of `SERVICES`, whose ids
 * it can't use again. Its errors are logged, so they give an entry's place and never what it holds.
 *
 * With `unread`, an entry that can't be read costs only itself: it is named there and the others
 * are checked; without, it throws. A secret outlives the code, so an entry written for a later version, after a revert,
 * must not stop the rest (WEB-366). Text that isn't a JSON list still throws.
 */
export function hiddenServicesOf(setting: unknown, known: Service[], unread?: string[]): Service[] {
	// `trim` also drops the byte order mark that some editors begin a file with.
	const text = typeof setting === "string" ? setting.trim() : setting;
	if (text === undefined || text === null || text === "") return [];
	let value = text;
	if (typeof text === "string") {
		try {
			value = JSON.parse(text);
		} catch {
			throw new ConfigError("HIDDEN_SERVICES isn't JSON.");
		}
	}
	if (!Array.isArray(value)) throw new ConfigError("HIDDEN_SERVICES isn't a list of services.");
	return entriesOf(value, "HIDDEN_SERVICES", new Set(known.map((service) => service.id)), unread);
}

/**
 * Reads a list's entries. With `taken`, the ids already in use, it is the list of hidden ones. With
 * `unread`, an entry that can't be read is left out and its error added there; without, it throws.
 */
function entriesOf(
	list: unknown[],
	setting: "SERVICES" | "HIDDEN_SERVICES",
	taken?: ReadonlySet<string>,
	unread?: string[],
): Service[] {
	const secret = taken !== undefined;
	const seen = new Set(taken);
	const entry = (item: unknown, index: number): Service => {
		const where = `${setting}[${index}]`;
		if (typeof item !== "object" || item === null)
			throw new ConfigError(`${where} isn't an object.`);
		const fields = item as Record<string, unknown>;
		const { id, name, url, binding, path, expect = 200, contains, team } = fields;
		const { public: shown = !secret, everyMinutes, downAfter } = fields;
		if (typeof id !== "string" || !ID.test(id)) {
			throw new ConfigError(`${where}.id is lower-case letters, digits and dashes, up to 32.`);
		}
		if (seen.has(id)) {
			throw new ConfigError(
				secret
					? `${where}.id is used before, here or in SERVICES.`
					: `${where}.id "${id}" is there twice.`,
			);
		}
		seen.add(id);
		if (typeof name !== "string" || name.trim() === "" || name.length > 40) {
			throw new ConfigError(`${where}.name is a name of up to 40 characters.`);
		}
		if (url !== undefined && binding !== undefined) {
			throw new ConfigError(`${where} names a url or a binding, not both.`);
		}
		let parsed: URL;
		if (binding !== undefined) {
			if (typeof binding !== "string" || !BINDING.test(binding)) {
				throw new ConfigError(`${where}.binding is a binding's name, such as BACKUP_JOBS.`);
			}
			const route = path ?? "/";
			if (typeof route !== "string" || !route.startsWith("/") || route.startsWith("//")) {
				throw new ConfigError(`${where}.path is a path that starts with one /, such as /health.`);
			}
			try {
				parsed = new URL(route, BINDING_HOST);
			} catch {
				throw new ConfigError(`${where}.path is a path that starts with one /, such as /health.`);
			}
		} else {
			if (path !== undefined) {
				throw new ConfigError(`${where}.path goes with a binding; a url holds its own path.`);
			}
			try {
				parsed = new URL(typeof url === "string" ? url : "");
			} catch {
				throw new ConfigError(`${where}.url isn't a URL.`);
			}
			if (parsed.protocol !== "https:") throw new ConfigError(`${where}.url is an https URL.`);
		}
		if (typeof expect !== "number" || !Number.isInteger(expect) || expect < 100 || expect > 599) {
			throw new ConfigError(`${where}.expect is an HTTP status, such as 200.`);
		}
		if (contains !== undefined && (typeof contains !== "string" || contains === "")) {
			throw new ConfigError(`${where}.contains is text the body holds.`);
		}
		if (team !== undefined && (typeof team !== "string" || !TEAM.test(team))) {
			throw new ConfigError(`${where}.team is a Track team's key, such as TRK.`);
		}
		// Refused rather than guessed: "false" as text would put the service on the page.
		if (typeof shown !== "boolean") throw new ConfigError(`${where}.public is true or false.`);
		if (secret && shown) {
			throw new ConfigError(`${where}.public can't be true: a public service goes in SERVICES.`);
		}
		if (everyMinutes !== undefined && !isCount(everyMinutes, MAX_EVERY_MINUTES)) {
			throw new ConfigError(`${where}.everyMinutes is a whole number from 1 to 60.`);
		}
		if (downAfter !== undefined && !isCount(downAfter, MAX_DOWN_AFTER)) {
			throw new ConfigError(`${where}.downAfter is a whole number from 1 to 10.`);
		}
		// The page promises a check each minute and an incident after two failures.
		if (shown && (everyMinutes !== undefined || downAfter !== undefined)) {
			throw new ConfigError(`${where}.everyMinutes and downAfter need "public": false.`);
		}
		return {
			id,
			name: name.trim(),
			url: parsed.href,
			...(typeof binding === "string" ? { binding, entry: where } : {}),
			expect,
			...(contains ? { contains } : {}),
			...(team ? { team } : {}),
			...(shown ? {} : { public: false }),
			...(everyMinutes === undefined ? {} : { everyMinutes }),
			...(downAfter === undefined ? {} : { downAfter }),
		};
	};
	if (unread === undefined) return list.map(entry);
	return list.flatMap((item, index) => {
		try {
			return [entry(item, index)];
		} catch (error) {
			if (!(error instanceof ConfigError)) throw error;
			unread.push(error.message);
			return [];
		}
	});
}
