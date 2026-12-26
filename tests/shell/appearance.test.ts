import assert from "node:assert/strict"
import test from "node:test"
import { createContext } from "node:vm"

import { load_module } from "../load_module.ts"
import * as result from "../../lib/result.ts"
import {
	tick,
	with_hyprland_command,
	immediate_debounce,
	capture_log,
	gnim,
} from "../helpers.ts"

import { start_main } from "./main_fixture.ts"

async function load_decoder(imports, files) {
	const { read_image_info, decode_scaled } = await load_module(
		"lib/wallpaper.ts",
		{
			...imports,
			ags: { createState: gnim.createState },
			"$lib/env": { default: { paths: { home: "", cache: "" } } },
			"$lib/app": { default: { connect() {} } },
			"$lib/time": { debounce: immediate_debounce, interval: () => null },
			"$lib/files": {
				...files,
				ensure_directory() {},
				file_size: () => assert.fail("unexpected second stat"),
				query_file_signature: () => result.ok(null),
				watch_file: () => result.ok({ cancel() {} }),
			},
			"gi://GLib": {
				default: {
					path_get_dirname: () => "/",
					file_test: () => false,
					FileTest: {},
				},
			},
			"gi://Gio": {
				default: {
					FileMonitorFlags: {},
					File: {
						new_for_path: (path) => ({
							...imports["gi://Gio"].default.File.new_for_path(path),
							monitor_directory: () => ({ connect() {} }),
						}),
					},
				},
			},
		},
	)
	return { read_image_info, decode_scaled }
}

type option = {
	id: string
	peek(): unknown
	set(value: unknown): void
	subscribe(callback: () => void): () => void
}

function options_tree(
	sets: string[],
	subscription_order: string[],
	events: string[],
) {
	function option(id: string, initial: unknown): option {
		const [value, set_value] = gnim.createState(initial)
		return {
			id,
			peek: () => value.peek(),
			set(next) {
				if (Object.is(value.peek(), next)) return
				events.push(`set:${id}`)
				sets.push(`${id}=${next}`)
				set_value(next)
			},
			subscribe(callback) {
				subscription_order.push(id)
				return value.subscribe(callback)
			},
		}
	}

	function colors(scheme: string, primary: string) {
		return {
			bg: option(`theme.${scheme}.bg`, "#000000"),
			fg: option(`theme.${scheme}.fg`, "#000000"),
			widget: option(`theme.${scheme}.widget`, "#000000"),
			border: option(`theme.${scheme}.border`, "#000000"),
			primary: {
				bg: option(`theme.${scheme}.primary.bg`, primary),
				fg: option(`theme.${scheme}.primary.fg`, "#000000"),
			},
			error: { bg: option(`theme.${scheme}.error.bg`, "#000000") },
		}
	}
	return {
		autotheme: option("autotheme", false),
		tmux: { accent: option("tmux.accent", true) },
		hyprland: {
			gaps: option("hyprland.gaps", 2.4),
			inactiveBorder: option("hyprland.inactiveBorder", "#282828"),
		},
		theme: {
			scheme: option("theme.scheme", "dark"),
			dark: colors("dark", "#51a4e7"),
			light: colors("light", "#426ede"),
			spacing: option("theme.spacing", 6),
			roundness: option("theme.roundness", 12),
			border: { width: option("theme.border.width", 1) },
			blur: option("theme.blur", false),
			shadows: option("theme.shadows", true),
		},
	}
}

async function appearance_fixture({
	tmux = true,
	themes = [] as string[],
	icon_theme = "",
	failing = [] as string[],
	sessions = "main\nwork\n",
	autotheme = false,
	defer_decode = false,
} = {}) {
	const pending_decodes: (() => void)[] = []
	let closes = 0
	const [revision, set_revision] = gnim.createState(1)
	const commands: string[][] = []
	const settings: string[] = []
	const messages: string[] = []
	const sets: string[] = []
	const events: string[] = []
	const subscription_order: string[] = []

	const options = options_tree(sets, subscription_order, events)
	options.autotheme.set(autotheme)
	sets.length = 0
	events.length = 0
	let current_icon_theme = icon_theme
	const settings_handlers = new Map<string, () => void>()
	const shell_app = { iconTheme: "" }
	let color_scheme = "prefer-light"

	const imports = {
		"$lib/subprocess": {
			has_program: (name: string) => name === "tmux" && tmux,
			run_command: async (args: string[]) => {
				commands.push(args)
				if (failing.includes(args[1]) || failing.includes(args[3]))
					return result.err(`${args[1]} failed`)
				if (args[1] === "list-sessions") return result.ok(sessions)
				return result.ok("")
			},
		},
		"$lib/app": { default: shell_app },
		"gi://Gio": {
			default: {
				File: {
					new_for_path: () => ({
						read_async: async () => ({
							close: () => {
								closes++
								return true
							},
						}),
					}),
				},
				Settings: class {
					connect(signal: string, handler: () => void) {
						settings_handlers.set(signal, handler)
					}

					get_string(key: string) {
						return key === "icon-theme" ? current_icon_theme : color_scheme
					}

					set_string(key: string, value: string) {
						settings.push(`${key}=${value}`)
						if (key === "icon-theme") current_icon_theme = value
						else color_scheme = value
					}
				},
			},
		},
		"gi://GdkPixbuf": {
			default: {
				Pixbuf: {
					get_file_info_async: (_path, _cancel, done) => done(null, {}),
					get_file_info_finish: () => [{}, 10, 10],
					new_from_stream_at_scale_async: (...args) => {
						assert.deepEqual(args.slice(1, 4), [96, 96, true])
						const finish = () => args.at(-1)(null, "decoded")
						if (defer_decode) pending_decodes.push(finish)
						else finish()
					},
					new_from_stream_finish: () => ({
						get_pixels: () => new Uint8Array([10, 20, 30]),
						get_width: () => 1,
						get_height: () => 1,
						get_rowstride: () => 3,
						get_n_channels: () => 3,
						get_has_alpha: () => false,
					}),
				},
			},
		},
		"gi://GLib": {
			default: {
				find_program_in_path: (name: string) =>
					name === "tmux" && tmux ? name : null,
				build_filenamev: (parts: string[]) => parts.join("/"),
				get_home_dir: () => "/home",
				get_user_data_dir: () => "/home/.local/share",
				get_system_data_dirs: () => ["/usr/share"],
				file_test: (path: string) =>
					themes.some(
						(theme) => path === `/usr/share/icons/${theme}/index.theme`,
					),
				FileTest: { EXISTS: 1 },
			},
		},
		"$lib/colors": {
			build_wallpaper_palette: () => ({
				dark: palette("d"),
				light: palette("l"),
			}),
		},
		"$lib/time": {
			debounce: immediate_debounce,
		},
		"$lib/files": {
			file_size: () => result.ok(1),
			is_not_found_error: () => false,
			max_image_bytes: 2,
			valid_image: () => true,
		},
		"$lib/hyprland": with_hyprland_command({
			hyprland: {
				connect() {},
				message_async: async (message: string) => {
					messages.push(message)
					return "ok"
				},
			},
		}),
		"$lib/wallpaper": {
			wallpaper_path: "/wall",
			wallpaper_revision: revision,
		},
		"$shell/options": { default: options },
		"$lib/option_schema": {
			subscribe_options: (nodes: unknown[], callback: () => void) => {
				function subscribe(node: unknown) {
					if (!node || typeof node !== "object") return
					if ("subscribe" in node && typeof node.subscribe === "function") {
						node.subscribe(callback)
						return
					}
					for (const child of Object.values(node)) subscribe(child)
				}
				for (const node of nodes) subscribe(node)
				return () => {}
			},
		},
	}

	const module = await load_module("shell/appearance.ts", {
		...imports,
		"$lib/wallpaper": {
			...imports["$lib/wallpaper"],
			...(await load_decoder(imports, imports["$lib/files"])),
		},
	})

	const set_system_icon_theme = (name: string) => {
		current_icon_theme = name
		settings_handlers.get("changed::icon-theme")?.()
	}
	return {
		start: module.default,
		options,
		commands,
		settings,
		messages,
		sets,
		events,
		subscription_order,
		set_system_icon_theme,
		shell_app,
		pending_decodes,
		closes: () => closes,
		bump_revision() {
			set_revision((current) => current + 1)
		},
	}
}

function palette(prefix: string) {
	return {
		bg: `${prefix}bg`,
		fg: `${prefix}fg`,
		widget: `${prefix}widget`,
		border: `${prefix}border`,
		primary_bg: `${prefix}primary_bg`,
		primary_fg: `${prefix}primary_fg`,
		error_bg: `${prefix}error_bg`,
	}
}

test("tmux accent sync sets the global accent pair, then every session's pair in order", async () => {
	const state = await appearance_fixture()
	state.start()
	assert.deepEqual(state.subscription_order, [
		"theme.scheme",
		"tmux.accent",
		"theme.dark.primary.bg",
		"theme.dark.primary.fg",
		"theme.light.primary.bg",
		"theme.light.primary.fg",
		"theme.scheme",
		"autotheme",
		"hyprland.gaps",
		"hyprland.inactiveBorder",
		"theme.spacing",
		"theme.roundness",
		"theme.border.width",
		"theme.blur",
		"theme.shadows",
		"theme.dark.primary.bg",
		"theme.light.primary.bg",
		"theme.scheme",
	])

	await tick()
	assert.deepEqual(state.commands, [
		["tmux", "set", "-g", "@main_accent", "#51a4e7"],
		["tmux", "set", "-g", "@main_accent_fg", "#000000"],
		["tmux", "list-sessions", "-F", "#S"],
		["tmux", "set-option", "-t", "main", "@main_accent", "#51a4e7"],
		["tmux", "set-option", "-t", "main", "@main_accent_fg", "#000000"],
		["tmux", "set-option", "-t", "work", "@main_accent", "#51a4e7"],
		["tmux", "set-option", "-t", "work", "@main_accent_fg", "#000000"],
	])
})

test("tmux failures are debug notes and never stop the remaining sessions", async (t) => {
	const debug = t.mock.method(console, "debug", () => {})
	const error = t.mock.method(console, "error", () => {})
	const state = await appearance_fixture({ failing: ["set", "main"] })
	state.start()
	await tick()
	assert.equal(state.commands.length, 7)
	assert.deepEqual(
		debug.mock.calls.map((call) => [
			call.arguments[0],
			(call.arguments[1] as Error).message,
		]),
		[
			["startup.tmux: @main_accent sync skipped", "set failed"],
			["startup.tmux: @main_accent_fg sync skipped", "set failed"],
			[
				"startup.tmux: @main_accent sync skipped for session main",
				"set-option failed",
			],
			[
				"startup.tmux: @main_accent_fg sync skipped for session main",
				"set-option failed",
			],
		],
	)
	assert.equal(error.mock.calls.length, 0)
})

test("missing tmux sessions end the sync after the global accent", async (t) => {
	const debug = t.mock.method(console, "debug", () => {})
	const error = t.mock.method(console, "error", () => {})
	const state = await appearance_fixture({ failing: ["list-sessions"] })
	state.start()
	await tick()
	assert.equal(state.commands.length, 3)
	assert.equal(error.mock.calls.length, 0)
	assert.equal(
		debug.mock.calls[0].arguments[0],
		"startup.tmux: No tmux sessions to sync",
	)

	const empty = await appearance_fixture({ sessions: "" })
	empty.start()
	await tick()
	assert.equal(empty.commands.length, 3)
})

test("tmux sync follows the accent toggle and the active scheme", async () => {
	const state = await appearance_fixture()
	state.options.tmux.accent.set(false)
	state.start()
	await tick()
	assert.deepEqual(state.commands, [])

	state.options.tmux.accent.set(true)
	await tick()
	state.commands.length = 0
	state.options.theme.scheme.set("light")
	await tick()
	assert.deepEqual(state.commands[0], [
		"tmux",
		"set",
		"-g",
		"@main_accent",
		"#426ede",
	])
	assert.equal(state.commands[1][3], "@main_accent_fg")
	assert.match(state.commands[1][4], /^#[0-9a-f]{6}$/)

	const absent = await appearance_fixture({ tmux: false })
	absent.start()
	await tick()
	assert.deepEqual(absent.commands, [])
})

test("the icon theme follows the scheme through its dark and light variants", async () => {
	const dark = await appearance_fixture({
		icon_theme: "Papirus",
		themes: ["Papirus", "Papirus-Dark"],
	})
	dark.start()
	assert.deepEqual(dark.settings, [
		"color-scheme=prefer-dark",
		"icon-theme=Papirus-Dark",
	])
	assert.equal(dark.shell_app.iconTheme, "Papirus-Dark")

	dark.options.theme.scheme.set("light")
	assert.deepEqual(dark.settings.slice(2), [
		"color-scheme=prefer-light",
		"icon-theme=Papirus",
	])
	assert.equal(dark.shell_app.iconTheme, "Papirus")

	const light_variant = await appearance_fixture({
		icon_theme: "Adwaita_dark",
		themes: ["Adwaita_light", "Adwaita"],
	})
	light_variant.options.theme.scheme.set("light")
	light_variant.start()
	assert.deepEqual(light_variant.settings, ["icon-theme=Adwaita_light"])

	const current = await appearance_fixture({
		icon_theme: "Papirus-Dark",
		themes: ["Papirus-Dark"],
	})
	current.start()
	assert.deepEqual(current.settings, ["color-scheme=prefer-dark"])

	const missing = await appearance_fixture({ icon_theme: "Custom", themes: [] })
	missing.start()
	assert.deepEqual(missing.settings, ["color-scheme=prefer-dark"])
	assert.equal(missing.shell_app.iconTheme, "Custom")

	const unset = await appearance_fixture({ themes: ["-Dark"] })
	unset.start()
	assert.deepEqual(unset.settings, ["color-scheme=prefer-dark"])
})

test("a new system icon theme is followed through its scheme variant", async () => {
	const state = await appearance_fixture({
		icon_theme: "Adwaita",
		themes: ["Adwaita", "MacTahoe", "MacTahoe-dark"],
	})
	state.start()
	state.settings.length = 0
	state.set_system_icon_theme("MacTahoe")
	assert.deepEqual(state.settings, ["icon-theme=MacTahoe-dark"])

	state.set_system_icon_theme("MacTahoe-dark")
	assert.deepEqual(state.settings, ["icon-theme=MacTahoe-dark"])
})

const appearance =
	'eval hl.config({ general = { border_size = 1, gaps_out = 14, gaps_in = 7, col = { active_border = "rgba(51a4e7ff)", inactive_border = "rgba(282828ff)" } }, decoration = { rounding = 12, shadow = { enabled = true }, blur = { enabled = false } } })'

test("Hyprland appearance renders spacing, borders and effects as one Lua config", async () => {
	const state = await appearance_fixture({ tmux: false })
	state.start()
	await tick()
	assert.deepEqual(state.messages, [appearance])
})

test("a Hyprland appearance that cannot be built is logged", async (t) => {
	const error = t.mock.method(console, "error", () => {})
	const state = await appearance_fixture({ tmux: false })
	state.options.theme.roundness = {
		...state.options.theme.roundness,
		peek: () => {
			throw new Error("broken")
		},
	}
	state.start()
	await tick()
	assert.deepEqual(
		error.mock.calls.map((call) => call.arguments[0]),
		["startup.hyprland: Failed to synchronize appearance"],
	)
	assert.deepEqual(state.messages, [])
})

test("a wallpaper palette updates both schemes after CSS initialization", async () => {
	const state = await appearance_fixture({ tmux: false, autotheme: true })
	await start_main(state.start, state.events)
	await tick()
	assert.equal(state.events[1], "css:init")
	assert.equal(state.events.filter((event) => event === "css:init").length, 1)
	const expected = new Map<string, string>()
	for (const [scheme, prefix] of [
		["dark", "d"],
		["light", "l"],
	])
		for (const [name, value] of Object.entries(palette(prefix))) {
			const key = name
				.replace("primary_", "primary.")
				.replace("error_", "error.")
			expected.set(`theme.${scheme}.${key}`, value)
		}

	const actual = new Map<string, unknown>()
	for (const scheme of ["dark", "light"] as const) {
		const colors = state.options.theme[scheme]
		for (const name of ["bg", "fg", "widget", "border"] as const)
			actual.set(`theme.${scheme}.${name}`, colors[name].peek())
		for (const name of ["bg", "fg"] as const)
			actual.set(`theme.${scheme}.primary.${name}`, colors.primary[name].peek())
		actual.set(`theme.${scheme}.error.bg`, colors.error.bg.peek())
	}
	assert.deepEqual(actual, expected)
})

test("palette sampling decodes off the main loop and drops results for a replaced wallpaper", async () => {
	const state = await appearance_fixture({
		tmux: false,
		autotheme: true,
		defer_decode: true,
	})
	state.start()
	await tick()
	assert.equal(state.pending_decodes.length, 1)
	assert.deepEqual(state.sets, [])

	state.bump_revision()
	await tick()
	assert.equal(state.pending_decodes.length, 2)

	state.pending_decodes.shift()!()
	await tick()
	assert.deepEqual(state.sets, [])
	assert.equal(state.closes(), 1)

	state.pending_decodes.shift()!()
	await tick()
	assert.equal(state.sets.length, 14)
	assert.equal(state.closes(), 2)

	state.bump_revision()
	await tick()
	state.options.autotheme.set(false)
	state.sets.length = 0
	state.pending_decodes.shift()!()
	await tick()
	assert.deepEqual(state.sets, [])
})

test("palette sampling accepts setter-sized wallpapers and rejects sources outside its bounds", async (t) => {
	const logged: unknown[][] = []
	t.mock.method(console, "error", capture_log(logged))
	const option = (initial) => {
		const [value, set] = gnim.createState(initial)
		return Object.assign(value, { set, id: String(initial) })
	}

	const colors = () => ({
		bg: option("#123456"),
		fg: option("#ffffff"),
		widget: option("#123456"),
		border: { ...option("#123456"), width: option(1) },
		primary: { bg: option("#123456"), fg: option("#ffffff") },
		error: { bg: option("#123456") },
	})

	const palette_colors = {
		bg: "#123456",
		fg: "#ffffff",
		widget: "#123456",
		border: "#123456",
		primary_bg: "#123456",
		primary_fg: "#ffffff",
		error_bg: "#123456",
	}

	let dimensions = [6000, 6000]
	let bytes = 64 * 1024 * 1024
	const [revision, set_revision] = gnim.createState(0)
	let info_checks = 0
	let sampled = 0
	const messages: string[] = []

	const theme = {
		scheme: option("dark"),
		dark: colors(),
		light: colors(),
		spacing: option(6),
		roundness: option(12),
		border: { width: option(1) },
		blur: option(false),
		shadows: option(false),
	}

	const imports = {
		"$lib/subprocess": {
			has_program: () => false,
			run_command: async () => result.ok(""),
		},
		"$lib/app": { default: { iconTheme: "" } },
		"gi://Gio": {
			default: {
				File: {
					new_for_path: () => ({
						read_async: async () => ({ close: () => true }),
					}),
				},
				Settings: class {
					connect() {}

					get_string(key) {
						return key === "icon-theme" ? "" : "prefer-dark"
					}
				},
			},
		},
		"gi://GdkPixbuf": {
			default: {
				Pixbuf: {
					get_file_info_async: (_path, _cancel, done) => done(null, {}),
					get_file_info_finish: () => {
						info_checks++
						return [{}, ...dimensions]
					},
					new_from_stream_at_scale_async: (...args) =>
						args.at(-1)(null, "decoded"),
					new_from_stream_finish: () => ({
						get_pixels: () => new Uint8Array([64, 128, 192]),
						get_width: () => 1,
						get_height: () => 1,
						get_rowstride: () => 3,
						get_n_channels: () => 3,
						get_has_alpha: () => false,
					}),
				},
			},
		},
		"gi://GLib": { default: { find_program_in_path: () => null } },
		"$lib/colors": {
			build_wallpaper_palette: (samples) => {
				assert.equal(samples.length, 1)
				sampled++
				return { dark: palette_colors, light: palette_colors }
			},
		},
		"$lib/time": { debounce: immediate_debounce },
		"$lib/hyprland": with_hyprland_command({
			hyprland: {
				connect() {},
				message_async: async (message) => {
					messages.push(message)
					return "ok"
				},
			},
		}),
		"$lib/wallpaper": {
			wallpaper_path: "/wall",
			wallpaper_revision: revision,
		},
		"$shell/options": {
			default: {
				theme,
				autotheme: option(true),
				hyprland: { gaps: option(2), inactiveBorder: option("#000000") },
			},
		},
		"$lib/option_schema": { subscribe_options() {} },
	}

	const files = await load_module(
		"lib/files.ts",
		{ "gi://Gio": imports["gi://Gio"], "gi://GLib": imports["gi://GLib"] },
		createContext({ console }),
	)

	const module = await load_module(
		"shell/appearance.ts",
		{
			...imports,
			"$lib/files": { ...files, file_size: () => result.ok(bytes) },
			"$lib/wallpaper": {
				...imports["$lib/wallpaper"],
				...(await load_decoder(imports, files)),
			},
		},
		createContext({ console: { error() {} } }),
	)

	module.default()

	await tick()
	assert.deepEqual(messages, [
		'eval hl.config({ general = { border_size = 1, gaps_out = 12, gaps_in = 6, col = { active_border = "rgba(123456ff)", inactive_border = "rgba(000000ff)" } }, decoration = { rounding = 12, shadow = { enabled = false }, blur = { enabled = false } } })',
	])
	assert.equal(sampled, 1)
	assert.equal(info_checks, 1)
	assert.equal(logged.length, 0)

	dimensions = [6400, 6400]
	set_revision((current) => current + 1)
	await tick()
	assert.equal(sampled, 1)
	assert.equal(info_checks, 2)
	assert.deepEqual(
		logged.map(([tag, error]) => [tag, (error as Error).message]),
		[
			[
				"wallpaper.theme: Failed to sample wallpaper",
				"Wallpaper dimensions exceed palette sampling limit",
			],
		],
	)

	bytes++
	set_revision((current) => current + 1)
	await tick()
	assert.equal(info_checks, 2)
	assert.equal(sampled, 1)

	bytes = 0
	set_revision((current) => current + 1)
	await tick()
	assert.equal(info_checks, 2)

	dimensions = [96, 96]
	bytes = 100
	set_revision((current) => current + 1)
	await tick()
	assert.equal(sampled, 2)
})
