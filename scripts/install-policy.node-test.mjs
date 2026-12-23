import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

test("the lock keeps Linux binary filters and install-script metadata", async () => {
	// Older updaters can retain the format number while stripping these fields.
	// Parse with the same JSONC reader on both test hosts.
	const path = fileURLToPath(new URL("../bun.lock", import.meta.url));
	const { stdout } = await exec(
		"bun",
		[
			"-e",
			"console.log(JSON.stringify(Bun.JSONC.parse(await Bun.file(process.argv[1]).text()).packages))",
			path,
		],
		{ windowsHide: true },
	);
	const packages = JSON.parse(stdout);
	// Compare actual pairs. Some architectures ship only a single Linux binary.
	for (const [name, entry] of Object.entries(packages)) {
		if (!name.includes("-linux") || !name.includes("musl")) continue;
		const base = name.replace("-linuxmusl-", "-linux-").replace(/-musl$/, "");
		const other = packages[base] ? base : `${base}-gnu`;
		if (other === name || !packages[other]) continue;
		assert.equal(entry[2].libc, "musl", name);
		assert.equal(packages[other][2].libc, "glibc", other);
	}
	for (const name of manifest.trustedDependencies) {
		assert.equal(packages[name]?.[2].hasInstallScript, true, name);
	}
});

async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "status-install-"));
	await copyFile(new URL("../bunfig.toml", import.meta.url), join(dir, "bunfig.toml"));
	return dir;
}

function install(cwd, registry, args = []) {
	return exec("bun", ["install", "--no-cache", "--registry", registry, ...args], {
		cwd,
		timeout: 10000,
		windowsHide: true,
		env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(cwd, "cache") },
	});
}

test("fresh resolutions accept a mature version and reject one younger than 14 days", async () => {
	const name = "status-age-fixture";
	const server = createServer((request, response) => {
		if (request.url !== `/${name}`) return response.writeHead(404).end();
		const versions = {};
		const time = {};
		for (const [version, days] of [
			["1.0.0", 15],
			["1.0.1", 13],
		]) {
			versions[version] = {
				name,
				version,
				dist: { tarball: `${registry}/${name}-${version}.tgz` },
			};
			time[version] = new Date(Date.now() - days * 86400000).toISOString();
		}
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ name, versions, time, "dist-tags": { latest: "1.0.1" } }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const registry = `http://127.0.0.1:${server.address().port}`;
	try {
		for (const version of ["1.0.0", "1.0.1"]) {
			const dir = await fixture();
			try {
				const pkg = { name: "fixture", dependencies: { [name]: version } };
				await writeFile(join(dir, "package.json"), JSON.stringify(pkg));
				const result = install(dir, registry, ["--lockfile-only", "--ignore-scripts"]);
				if (version === "1.0.0") await result;
				else
					await assert.rejects(result, (error) =>
						error.stderr.includes("minimum-release-age: 1209600"),
					);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		}
	} finally {
		server.close();
	}
});

test("only esbuild and workerd run their install scripts", async () => {
	const { trustedDependencies } = manifest;
	assert.equal(manifest.packageManager, "bun@1.5.0");
	assert.deepEqual(trustedDependencies, ["esbuild", "workerd"]);
	const dir = await fixture();
	try {
		// All three are local dummy packages. sharp would be allowed by Bun's default list.
		const dependencies = {};
		for (const name of ["esbuild", "workerd", "sharp"]) {
			const folder = join(dir, "fixtures", name);
			await mkdir(folder, { recursive: true });
			const pkg = { name, version: "0.0.0", scripts: { postinstall: "node marker.cjs" } };
			await writeFile(join(folder, "package.json"), JSON.stringify(pkg));
			await writeFile(
				join(folder, "marker.cjs"),
				"require('node:fs').writeFileSync('executed','yes')",
			);
			dependencies[name] = `file:./fixtures/${name}`;
		}
		await writeFile(
			join(dir, "package.json"),
			JSON.stringify({ name: "fixture", dependencies, trustedDependencies }),
		);
		await install(dir, "http://127.0.0.1:1");
		const marker = (name) => readFile(join(dir, "node_modules", name, "executed"), "utf8");
		for (const name of trustedDependencies) assert.equal(await marker(name), "yes");
		await readFile(join(dir, "node_modules", "sharp", "package.json"));
		await assert.rejects(marker("sharp"), { code: "ENOENT" });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
