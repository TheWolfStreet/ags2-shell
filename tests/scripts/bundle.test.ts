import assert from "node:assert/strict"
import { spawnSync, type SpawnSyncReturns } from "node:child_process"
import { createHash } from "node:crypto"
import {
	accessSync,
	constants,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { available, command_path, shell_quote } from "../helpers.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))

const stub_source = `import { readFileSync, statSync } from "node:fs"
import { createHash } from "node:crypto"
const [interpreter, flag, module_path, ...args] = process.argv.slice(2)
if (flag !== "-m") process.exit(2)
console.log(JSON.stringify({ interpreter, module_path, args, umask: process.umask(), tunables: process.env.GLIBC_TUNABLES, preload: process.env.LD_PRELOAD, runtime_dir: process.env.XDG_RUNTIME_DIR, mode: statSync(module_path).mode & 0o777, hash: createHash("sha256").update(readFileSync(module_path)).digest("hex") }))
`

const malloc_tunables =
	"glibc.malloc.mmap_threshold=131072:glibc.malloc.trim_threshold=131072"

function run_bundle(launcher, stub, runtime, inherited_tunables?: string) {
	accessSync(launcher, constants.X_OK)
	const name = launcher.includes("wallpaper") ? "wallpaper" : "main"
	const module_path = join(
		dirname(launcher),
		"../share/ags2-shell",
		`${name}.js`,
	)

	const payload = readFileSync(module_path)
	assert.ok(payload.length > 0)
	const expected_hash = createHash("sha256").update(payload).digest("hex")

	const hostile = join(runtime, "dmFyIF-ags.js")
	writeFileSync(hostile, "do not overwrite", { mode: 0o600 })
	const args = [
		"wallpaper with spaces.png",
		"literal $HOME; $(false)",
		"apostrophe's & backslash\\",
	]
	const env: NodeJS.ProcessEnv = { ...process.env, XDG_RUNTIME_DIR: runtime }
	delete env.GLIBC_TUNABLES
	delete env.LD_PRELOAD
	delete env.BASH_ENV
	if (inherited_tunables) env.GLIBC_TUNABLES = inherited_tunables

	const previous_umask = process.umask(0o027)
	let result: SpawnSyncReturns<string>
	try {
		result = spawnSync(
			"bash",
			[
				"-c",
				`enable -n exec
exec() { ${shell_quote(process.execPath)} ${shell_quote(stub)} "$@"; exit $?; }
source "$0"`,
				launcher,
				...args,
			],
			{ encoding: "utf8", env },
		)
	} finally {
		process.umask(previous_umask)
	}
	assert.equal(result.status, 0, result.stderr)

	const report = JSON.parse(result.stdout)
	assert.equal(basename(report.interpreter), "gjs")
	accessSync(report.interpreter, constants.X_OK)
	assert.equal(report.hash, expected_hash)
	assert.equal(report.mode & 0o444, 0o444)
	assert.equal(report.mode & 0o022, 0)
	assert.equal(report.umask, 0o027)
	assert.deepEqual(report.args, args)
	assert.equal(report.runtime_dir, runtime)
	assert.ok(report.preload)
	accessSync(report.preload, constants.R_OK)
	assert.equal(
		report.tunables,
		inherited_tunables
			? `${malloc_tunables}:${inherited_tunables}`
			: malloc_tunables,
	)
	assert.equal(report.module_path, module_path)
	assert.equal(readFileSync(hostile, "utf8"), "do not overwrite")
	assert.deepEqual(readdirSync(runtime), ["dmFyIF-ags.js"])
}

test(
	"packaged launchers exec installed modules and preserve arguments and umask",
	{ skip: !process.env.BUNDLED_MAIN },
	() => {
		const stage = mkdtempSync(join(tmpdir(), "ags-package-"))
		try {
			const stub = join(stage, "stub.mjs")
			writeFileSync(stub, stub_source)
			for (const launcher of [
				process.env.BUNDLED_MAIN!,
				process.env.BUNDLED_WALLPAPER!,
			]) {
				const runtime = join(
					stage,
					`runtime ${launcher.includes("wallpaper") ? "wallpaper" : "main"}`,
				)
				mkdirSync(runtime)
				run_bundle(launcher, stub, runtime)
				const inherited_runtime = `${runtime} inherited`
				mkdirSync(inherited_runtime)
				run_bundle(
					launcher,
					stub,
					inherited_runtime,
					"glibc.malloc.arena_max=2",
				)
			}
		} finally {
			rmSync(stage, { recursive: true, force: true })
		}
	},
)

test(
	"native installer launchers exec installed modules and preserve arguments and umask",
	{ skip: !available("gjs") || !available("ags") },
	() => {
		const stage = mkdtempSync(join(tmpdir(), "ags-native-"))
		try {
			const prefix = join(stage, "prefix with spaces & $HOME ' quote")
			const env = {
				...process.env,
				PREFIX: prefix,
				TMPDIR: stage,
				PATH: `${stage}:${process.env.PATH}`,
			}
			writeFileSync(
				join(stage, "ags"),
				`#!${command_path("bash")}
set -eu
${shell_quote(command_path("ags"))} "$@"
cp -- "$3" "$TMPDIR/\${2##*/}.bundle"
`,
				{ mode: 0o755 },
			)
			const result = spawnSync(
				"bash",
				[join(root, "scripts/install-native.sh")],
				{ encoding: "utf8", env },
			)
			assert.equal(result.status, 0, result.stderr)

			const stub = join(stage, "stub.mjs")
			writeFileSync(stub, stub_source)
			for (const [name, launcher] of [
				["main", join(prefix, "bin/ags2-shell")],
				["wallpaper", join(prefix, "libexec/ags2-shell-wallpaper")],
			]) {
				const source = readFileSync(join(stage, `${name}.tsx.bundle`), "utf8")
				const payload = source.match(/^([A-Za-z0-9+/=]+)\nEOF$/m)
				assert.ok(payload, `Missing AGS payload for ${name}`)
				const installed = readFileSync(
					join(prefix, "share/ags2-shell", `${name}.js`),
				)
				assert.ok(
					installed.equals(Buffer.from(payload[1], "base64")),
					`Changed AGS payload for ${name}`,
				)

				const runtime = join(stage, `runtime ${name}`)
				mkdirSync(runtime)
				run_bundle(launcher, stub, runtime)
				const inherited_runtime = join(stage, `runtime ${name} inherited`)
				mkdirSync(inherited_runtime)
				run_bundle(
					launcher,
					stub,
					inherited_runtime,
					"glibc.malloc.arena_max=2",
				)
			}

			const css = join(prefix, "share/ags2-shell/style/compile/main.css")
			writeFileSync(css, "previous sheet")
			writeFileSync(
				join(stage, "ags"),
				`#!${command_path("bash")}\necho invalid > "$3"\n`,
				{ mode: 0o755 },
			)

			const failed = spawnSync(
				"bash",
				[join(root, "scripts/install-native.sh")],
				{ encoding: "utf8", env },
			)
			assert.notEqual(failed.status, 0)
			assert.match(failed.stderr, /Unexpected AGS launcher format/)
			assert.equal(readFileSync(css, "utf8"), "previous sheet")
		} finally {
			rmSync(stage, { recursive: true, force: true })
		}
	},
)
