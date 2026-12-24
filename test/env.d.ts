// The bindings only the tests have (vitest.config.ts).
declare namespace Cloudflare {
	interface Env {
		TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
	}
}

declare module "*.jsonc?raw" {
	const text: string;
	export default text;
}

// Vite's import.meta.glob, as test/sql-text.test.ts reads the sources with it.
interface ImportMeta {
	glob<T>(
		pattern: string,
		options: { query: "?raw"; import: "default"; eager: true },
	): Record<string, T>;
}
