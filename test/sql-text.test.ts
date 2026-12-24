import { describe, expect, it } from "vitest";

// Traces keep each D1 statement's text (`db.query.text`), so the text must hold no value: every
// value is bound, and a statement is built only from the code's own words.
const sources = import.meta.glob<string>("../src/*.ts", {
	query: "?raw",
	import: "default",
	eager: true,
});

/** What a statement may interpolate: names of the code's own fixed fragments and numbers. */
const FRAGMENTS = new Set(["phase", "owed", "PER_RUN"]);

/** Each `.prepare(…)` argument in a source file, as written. */
function statements(source: string): string[] {
	const found: string[] = [];
	for (const match of source.matchAll(/\.prepare\(\s*/g)) {
		const start = (match.index ?? 0) + match[0].length;
		const quote = source[start];
		if (quote !== '"' && quote !== "'" && quote !== "`") {
			found.push(source.slice(start, start + 40));
			continue;
		}
		const end = source.indexOf(quote, start + 1);
		found.push(source.slice(start, end + 1));
	}
	return found;
}

describe("D1 statements, whose text traces keep", () => {
	it("are written in place, and interpolate only the code's fixed fragments", () => {
		const all = Object.entries(sources).flatMap(([file, source]) =>
			statements(source).map((text) => ({ file, text })),
		);
		expect(all.length).toBeGreaterThan(20);
		for (const { file, text } of all) {
			expect(/^["'`]/.test(text), `${file}: ${text}`).toBe(true);
			for (const [, name] of text.matchAll(/\$\{\s*([^}]*?)\s*\}/g)) {
				expect(FRAGMENTS.has(name ?? ""), `${file} interpolates ${name}`).toBe(true);
			}
		}
	});

	it("catches a value written into a statement", () => {
		// Written in two parts, so that this file holds no placeholder of its own.
		const bad = "db.prepare(`SELECT * FROM incident WHERE service = $" + "{service.id}`)";
		const [text] = statements(bad);
		expect([...(text ?? "").matchAll(/\$\{\s*([^}]*?)\s*\}/g)].map((m) => m[1])).toEqual([
			"service.id",
		]);
		expect(statements("db.prepare(query)")[0]).not.toMatch(/^["'`]/);
	});
});
