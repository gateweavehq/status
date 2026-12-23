// Both runtimes must use exactly the same files. Worker tests stay with Vitest.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const runtime = process.argv[2];
if (runtime !== "node" && runtime !== "bun") throw new Error("Expected node or bun");

const files = readdirSync(new URL("./", import.meta.url), { recursive: true })
	.filter((name) => /[.-](?:test|spec)\.[cm]?[jt]sx?$/.test(name))
	.map((name) => `./scripts/${name.replaceAll("\\", "/")}`)
	.sort();
if (!files.includes("./scripts/check-dependency-audit.node-test.mjs")) {
	throw new Error("The dependency audit tests are missing");
}

const child = spawnSync(
	runtime === "node" ? process.execPath : "bun",
	[runtime === "node" ? "--test" : "test", ...files],
	{ cwd: root, stdio: "inherit" },
);
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
