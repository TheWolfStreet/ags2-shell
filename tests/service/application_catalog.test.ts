import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir, userInfo } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { fileURLToPath } from "node:url"

import { load_module } from "../load_module.ts"
import {
	tick,
	immediate_debounce,
	on_shutdown,
	gobject_stub,
	available,
} from "../helpers.ts"

function app(entry, name) {
	return { get_entry: () => entry, get_name: () => name }
}

async function service_fixture(
	catalog,
	variants,
	{
		failed_watches = 0,
		parse,
	}: {
		failed_watches?: number
		parse?: (type: string, text: string) => string[]
	} = {},
) {
	const commands: unknown[] = []
	const reads: {
		resolve: (value: string) => void
		reject: (error: Error) => void
	}[] = []
	const timeouts: { delay: number; callback: () => void }[] = []
	let on_exit
	const notifications: string[] = []
	let on_catalog_change
	let on_favorites_change
	let on_idle
	const apps = { list: catalog, cached: catalog, reloads: 0 }
	const shutdown_handlers: (() => void)[] = []
	let kills = 0

	const imports = {
		"ags/gobject": gobject_stub((name) => notifications.push(name)),
		"ags/process": {
			execAsync: (args) => {
				commands.push(args)
				return new Promise((resolve, reject) => reads.push({ resolve, reject }))
			},
			subprocess: (args, callback) => {
				commands.push(args)
				if (failed_watches-- > 0) throw new Error("dconf missing")

				on_favorites_change = callback
				return {
					connect: (_signal, callback) => {
						on_exit = callback
					},
					kill() {
						kills++
					},
				}
			},
		},
		"$lib/app": {
			default: {
				connect: on_shutdown(shutdown_handlers),
			},
		},
		"$lib/time": {
			retry_delay_ms: (failures: number) => 5000 * 3 ** failures,
			idle: (callback) => {
				on_idle = callback
				return { cancel() {} }
			},
			timeout: (delay, callback) => {
				timeouts.push({ delay, callback })
				return { cancel() {} }
			},
			debounce: immediate_debounce,
		},
		"gi://AstalApps": {
			default: {
				Apps: class {
					get list() {
						return apps.cached
					}

					reload() {
						apps.cached = apps.list
						apps.reloads++
					}
				},
			},
		},
		"gi://Gio": {
			default: {
				AppInfoMonitor: {
					get: () => ({
						connect: (_signal, callback) => {
							on_catalog_change = callback
							return 1
						},
						disconnect() {},
					}),
				},
			},
		},
		"gi://GLib": {
			default: {
				VariantType: class {
					signature: string

					constructor(type) {
						this.signature = type
						if (!parse) assert.equal(type, "as")
					}
				},
				Variant: {
					parse: (type, raw) => {
						if (parse) return { get_strv: () => parse(type.signature, raw) }
						if (!variants.has(raw)) throw new Error(`Invalid GVariant: ${raw}`)
						return { get_strv: () => variants.get(raw) }
					},
				},
			},
		},
	}

	const { applications } = await load_module(
		"service/application_catalog.ts",
		imports,
	)
	return {
		service: applications,
		commands,
		reads,
		notifications,
		async read(raw) {
			assert.ok(reads.length)
			reads.shift()!.resolve(raw)
			await tick()
		},
		async fail(error) {
			reads.shift()!.reject(error)
			await tick()
		},
		exit: (code, signaled) => on_exit({}, code, signaled),
		timeouts,
		watch: () => on_favorites_change(),
		shutdown: () => shutdown_handlers.forEach((handler) => handler()),
		get kills() {
			return kills
		},
		get reloads() {
			return apps.reloads
		},
		change_catalog(next) {
			apps.list = next
			on_catalog_change()
			on_idle()
		},
	}
}

test("the catalog resolves legacy names and extensionless IDs alongside canonical IDs in dconf order", async () => {
	const steam = app("com.valvesoftware.Steam.desktop", "Steam")
	const spotify = app("spotify.desktop", "Spotify")
	const vesktop = app("dev.vencord.Vesktop.desktop", "Vesktop")
	const krita = app("org.kde.krita.desktop", "Krita")
	const blender = app("org.blender.Blender.desktop", "Blender")
	const legacy = "['Steam', 'Spotify', 'Vesktop', 'Krita', 'Blender']"
	const raw =
		"['Steam', 'SPOTIFY.DESKTOP', 'dev.vencord.Vesktop', 'Krita.DESKTOP', 'ORG.BLENDER.BLENDER.DESKTOP', 'missing']"

	const fixture = await service_fixture(
		[blender, krita, vesktop, spotify, steam],
		new Map([
			[legacy, ["Steam", "Spotify", "Vesktop", "Krita", "Blender"]],
			[
				raw,
				[
					"Steam",
					"SPOTIFY.DESKTOP",
					"dev.vencord.Vesktop",
					"Krita.DESKTOP",
					"ORG.BLENDER.BLENDER.DESKTOP",
					"missing",
				],
			],
		]),
	)
	assert.deepEqual(fixture.service.favorites, [])
	assert.equal(fixture.service.list.length, 5)

	await fixture.read(legacy)
	assert.deepEqual(fixture.service.favorites, [
		steam,
		spotify,
		vesktop,
		krita,
		blender,
	])

	fixture.watch()
	await fixture.read(raw)
	assert.deepEqual(fixture.service.favorites, [
		steam,
		spotify,
		vesktop,
		krita,
		blender,
	])
	assert.deepEqual(fixture.notifications, ["favorites", "favorites"])

	const before = fixture.commands.length
	assert.equal(fixture.service.favorites, fixture.service.favorites)
	assert.equal(fixture.commands.length, before)
	assert.deepEqual(fixture.commands, [
		["dconf", "watch", "/org/gnome/shell/favorite-apps"],
		["dconf", "read", "/org/gnome/shell/favorite-apps"],
		["dconf", "read", "/org/gnome/shell/favorite-apps"],
	])
})

test("the catalog prefers full IDs, then extensionless IDs, then exact names without fuzzy fallback", async () => {
	const full = app("Steam.desktop", "Other")
	const short = app("Other.desktop", "Steam.desktop")
	const named = app("third.desktop", "Other")
	const first_name = app("first.desktop", "Paint")
	const second_name = app("second.desktop", "Paint")
	const raw =
		"['Steam.desktop', 'Other', 'Paint', 'Pai', 'STEAM', 'Other.desktop']"
	const fixture = await service_fixture(
		[full, short, named, first_name, second_name],
		new Map([
			[
				raw,
				["Steam.desktop", "Other", "Paint", "Pai", "STEAM", "Other.desktop"],
			],
		]),
	)
	await fixture.read(raw)
	assert.deepEqual(fixture.service.favorites, [full, short, first_name])
})

test("the catalog deduplicates aliases and uses the first catalog match for colliding IDs", async () => {
	const first = app("foo.desktop", "Foo")
	const second = app("FOO.DESKTOP", "Alternate")
	const raw = "['foo', 'FOO.DESKTOP', 'Alternate', 'Foo', 'foo.desktop']"
	const fixture = await service_fixture(
		[first, second],
		new Map([[raw, ["foo", "FOO.DESKTOP", "Alternate", "Foo", "foo.desktop"]]]),
	)
	await fixture.read(raw)
	assert.deepEqual(fixture.service.favorites, [first])
})

test("the catalog remaps the last valid snapshot when the catalog changes", async () => {
	const old_app = app("foo.desktop", "Foo")
	const new_app = app("foo.desktop", "Foo")
	const added = app("bar.desktop", "Bar")
	const raw = "['Foo', 'Bar']"
	const fixture = await service_fixture(
		[old_app],
		new Map([[raw, ["Foo", "Bar"]]]),
	)
	await fixture.read(raw)
	assert.deepEqual(fixture.service.favorites, [old_app])

	fixture.change_catalog([new_app, added])
	assert.deepEqual(fixture.service.favorites, [new_app, added])
	assert.deepEqual(fixture.notifications, ["favorites", "favorites", "list"])
	assert.equal(fixture.commands.length, 2)
})

test("the catalog reloads the cached catalog on installs and removals without restarting", async () => {
	const existing = app("foo.desktop", "Foo")
	const installed = app("org.example.Installed.desktop", "Installed")
	const fixture = await service_fixture([existing], new Map([["[]", []]]))
	await fixture.read("[]")
	fixture.change_catalog([existing, installed])
	assert.deepEqual(fixture.service.list, [existing, installed])
	assert.equal(fixture.reloads, 1)

	fixture.change_catalog([installed])
	assert.deepEqual(fixture.service.list, [installed])
	assert.equal(fixture.reloads, 2)
	assert.deepEqual(fixture.notifications, [
		"favorites",
		"favorites",
		"list",
		"favorites",
		"list",
	])
})

const username = userInfo().username
const profile_apps = [
	"/nix/var/nix/profiles/system/sw/share/applications",
	`/nix/var/nix/profiles/per-user/${username}/profile/share/applications`,
	`/etc/profiles/per-user/${username}/share/applications`,
].filter(existsSync)

test(
	"native catalog observes desktop files and Flatpak-style exports without restarting",
	{
		skip:
			!available("gjs") ||
			!available("ags") ||
			(profile_apps.length > 0 && !available("bwrap")),
	},
	() => {
		const root = fileURLToPath(new URL("../../", import.meta.url))
		const stage = mkdtempSync(join(tmpdir(), "ags-app-catalog-"))
		try {
			const user_apps = join(stage, "data/applications")
			const system_data = join(stage, "flatpak/exports/share")
			mkdirSync(user_apps, { recursive: true })
			mkdirSync(join(system_data, "applications"), { recursive: true })

			copyFileSync(
				join(root, "service/application_catalog.ts"),
				join(stage, "application_catalog.ts"),
			)
			const fake_app = join(stage, "fixture_app.ts")
			const fake_process = join(stage, "fixture_process.ts")
			writeFileSync(
				fake_app,
				`export let shutdown
export default { connect: (_signal, callback) => { shutdown = callback } }`,
			)
			writeFileSync(
				fake_process,
				`export const execAsync = async () => "['org.example.Installed.desktop', 'org.example.Flatpak.desktop']"
export const subprocess = () => ({ connect() {}, kill() {} })`,
			)
			const entry = join(stage, "catalog.ts")
			const output = join(stage, "catalog")
			writeFileSync(
				entry,
				`import GLib from "gi://GLib"
import Gio from "gi://Gio"
import { applications } from "./application_catalog.ts"
import { shutdown } from "./fixture_app.ts"

function check(condition, message) { if (!condition) throw new Error(message) }
async function change(action, expected) {
	await new Promise((resolve, reject) => {
		let deadline = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
			deadline = 0
			applications.disconnect(handler)
			reject(new Error('catalog did not update: ' + JSON.stringify(expected)))
			return GLib.SOURCE_REMOVE
		})
		const handler = applications.connect('notify::list', () => {
			const entries = applications.list.map(app => app.get_entry()).sort()
			if (JSON.stringify(entries) !== JSON.stringify(expected)) return
			applications.disconnect(handler)
			if (deadline) GLib.Source.remove(deadline)
			resolve()
		})
		action()
	})
	check(JSON.stringify(applications.favorites.map(app => app.get_entry()).sort()) === JSON.stringify(expected), 'favorites did not follow catalog')
}
function desktop(path, name) {
	GLib.file_set_contents(path, '[Desktop Entry]\\nType=Application\\nName=' + name + '\\nExec=true\\n')
}
const user_path = GLib.get_user_data_dir() + '/applications/org.example.Installed.desktop'
const export_path = GLib.get_system_data_dirs()[0] + '/applications/org.example.Flatpak.desktop'
const deployment = GLib.getenv('HOME') + '/deployment.desktop'
check(applications.list.length === 0, 'catalog is not isolated')
await change(() => desktop(user_path, 'Installed'), ['org.example.Installed.desktop'])
desktop(deployment, 'Flatpak')
await change(() => Gio.File.new_for_path(export_path).make_symbolic_link(deployment, null), ['org.example.Flatpak.desktop', 'org.example.Installed.desktop'])
await change(() => Gio.File.new_for_path(user_path).delete(null), ['org.example.Flatpak.desktop'])
await change(() => Gio.File.new_for_path(export_path).delete(null), [])
shutdown()
print('native catalog installs and removals passed')
`,
			)

			const bundle = spawnSync(
				"ags",
				[
					"bundle",
					entry,
					output,
					"-g",
					"4",
					"-r",
					root,
					"--alias",
					`$lib/app=${fake_app}`,
					"--alias",
					`ags/process=${fake_process}`,
				],
				{
					encoding: "utf8",
					timeout: 60000,
				},
			)
			assert.equal(bundle.status, 0, bundle.stderr || bundle.stdout)

			const isolated = profile_apps.length
				? [
						"bwrap",
						"--ro-bind",
						"/",
						"/",
						"--bind",
						stage,
						stage,
						...profile_apps.flatMap((path) => ["--tmpfs", path]),
						output,
					]
				: [output]
			const run = spawnSync(isolated[0], isolated.slice(1), {
				encoding: "utf8",
				timeout: 20000,
				env: {
					...process.env,
					TMPDIR: stage,
					HOME: stage,
					XDG_CONFIG_HOME: join(stage, "config"),
					XDG_CONFIG_DIRS: join(stage, "config"),
					XDG_DATA_HOME: join(stage, "data"),
					XDG_DATA_DIRS: system_data,
					XDG_CACHE_HOME: join(stage, "cache"),
					XDG_RUNTIME_DIR: stage,
				},
			})
			assert.equal(run.status, 0, run.stderr || run.error?.message)
			assert.match(
				run.stdout,
				/native catalog installs and removals passed/,
				run.stderr,
			)
			assert.doesNotMatch(run.stderr, /CRITICAL|WARNING/)
		} finally {
			rmSync(stage, { recursive: true, force: true })
		}
	},
)

test(
	"the catalog parses empty defaults, typed empty arrays, and escaped strings via GVariant",
	{ skip: !available("gjs") },
	async () => {
		const quoted = app("quoted.desktop", "It's Krita")
		const raw = '["It\'s Krita"]'
		const parse = (type: string, text: string) => {
			const code = `const GLib = imports.gi.GLib;
const names = GLib.Variant.parse(new GLib.VariantType(ARGV[0]), ARGV[1], null, null).get_strv();
print(JSON.stringify(names))`
			const run = spawnSync("gjs", ["-c", code, type, text], {
				encoding: "utf8",
				timeout: 5000,
			})
			assert.equal(run.status, 0, run.stderr || run.error?.message)
			return JSON.parse(run.stdout)
		}
		const fixture = await service_fixture([quoted], new Map(), { parse })
		await fixture.read("")
		assert.deepEqual(fixture.service.favorites, [])
		assert.deepEqual(fixture.notifications, ["favorites"])

		fixture.watch()
		await fixture.read("@as []")
		assert.deepEqual(fixture.service.favorites, [])
		assert.deepEqual(fixture.notifications, ["favorites", "favorites"])
		fixture.watch()
		await fixture.read(raw)
		assert.deepEqual(fixture.service.favorites, [quoted])
		assert.deepEqual(fixture.notifications, [
			"favorites",
			"favorites",
			"favorites",
		])
	},
)

test("invalid GVariant leaves favorites and snapshot intact and can be retried", async (t) => {
	const old_app = app("foo.desktop", "Foo")
	const new_app = app("bar.desktop", "Bar")
	const valid = "['Foo']"
	const invalid = "['Bar'"
	const variants = new Map([[valid, ["Foo"]]])
	const fixture = await service_fixture([old_app, new_app], variants)
	await fixture.read(valid)

	const errors: string[][] = []
	const error_mock = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)
	try {
		fixture.watch()
		await fixture.read(invalid)
	} finally {
		error_mock.mock.restore()
	}
	assert.equal(errors.length, 1)
	assert.match(errors[0][0], /Failed to read favorite apps/)
	assert.deepEqual(fixture.service.favorites, [old_app])

	const remapped = app("foo.desktop", "Foo")
	fixture.change_catalog([remapped, new_app])
	assert.deepEqual(fixture.service.favorites, [remapped])

	variants.set(invalid, ["Bar"])
	fixture.watch()
	await fixture.read(invalid)
	assert.deepEqual(fixture.service.favorites, [new_app])
})

test("shell shutdown kills the dconf watch exactly once", async () => {
	const fixture = await service_fixture([], [])
	assert.equal(fixture.kills, 0)
	fixture.shutdown()
	assert.equal(fixture.kills, 1)
	fixture.shutdown()
	assert.equal(fixture.kills, 1)
})

async function capture_errors(t: TestContext, run: () => Promise<void> | void) {
	const errors: unknown[][] = []
	const error_mock = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)
	try {
		await run()
	} finally {
		error_mock.mock.restore()
	}
	return errors
}

test("a failed favorites read is logged and keeps the previous favorites", async (t) => {
	const kept = app("foo.desktop", "Foo")
	const raw = "['Foo']"
	const fixture = await service_fixture([kept], new Map([[raw, ["Foo"]]]))
	await fixture.read(raw)

	const failure = new Error("dconf failed")
	const errors = await capture_errors(t, async () => {
		fixture.watch()
		await fixture.fail(failure)
	})
	assert.deepEqual(errors, [
		["applications.refresh_favorites: Failed to read favorites", failure],
	])
	assert.deepEqual(fixture.service.favorites, [kept])
})

test("a stale favorites read is ignored once a newer read started", async () => {
	const first = app("foo.desktop", "Foo")
	const second = app("bar.desktop", "Bar")
	const fixture = await service_fixture(
		[first, second],
		new Map([
			["['Foo']", ["Foo"]],
			["['Bar']", ["Bar"]],
		]),
	)

	fixture.watch()
	const [stale, fresh] = fixture.reads.splice(0)
	fresh.resolve("['Bar']")
	stale.resolve("['Foo']")
	await tick()
	assert.deepEqual(fixture.service.favorites, [second])
	assert.deepEqual(fixture.notifications, ["favorites"])
})

test("a watch that cannot start or exits is logged and retried with backoff", async (t) => {
	let fixture
	const errors = await capture_errors(t, async () => {
		fixture = await service_fixture([], new Map(), { failed_watches: 1 })
	})
	assert.equal(errors.length, 1)
	assert.equal(errors[0][0], "applications.favorites_watch:")
	assert.equal((errors[0][1] as Error).message, "dconf missing")
	assert.deepEqual(
		fixture.timeouts.map((timer) => timer.delay),
		[5000],
	)

	fixture.timeouts[0].callback()
	assert.equal(fixture.commands.filter((args) => args[1] === "watch").length, 2)
	assert.equal(fixture.commands.filter((args) => args[1] === "read").length, 2)

	const exited = await capture_errors(t, () => fixture.exit(1, false))
	assert.deepEqual(exited, [
		["applications.favorites_watch: Dconf watch exited with status 1"],
	])

	const signaled = await capture_errors(t, () => fixture.exit(9, true))
	assert.deepEqual(signaled, [
		["applications.favorites_watch: Dconf watch exited with signal 9"],
	])
	assert.deepEqual(
		fixture.timeouts.map((timer) => timer.delay),
		[5000, 15000],
	)

	fixture.shutdown()
	assert.deepEqual(await capture_errors(t, () => fixture.exit(1, false)), [])
})
