import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import {
	gnim,
	mount,
	create_jsx,
	nodes,
	tick,
	load_hyprland,
	emitter,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"
import * as result from "../../lib/result.ts"
import * as icons from "../../lib/icons.ts"

function devices(keymap) {
	return {
		keyboards: [
			{ name: "auxiliary", main: false, active_keymap: "Russian" },
			{ name: "main", main: true, active_keymap: keymap },
		],
	}
}

function stub_namespace(name: string): any {
	return new Proxy(() => ({ type: name, props: {} }), {
		get: (_target, key) =>
			typeof key === "string" ? stub_namespace(`${name}.${key}`) : undefined,
	})
}

function monitor(height: number) {
	const output = emitter({ fields: { height } })
	return Object.assign(output, {
		get_geometry: () => ({ height: output.height }),
		count: (event: string) =>
			[...output.listeners.values()].filter((entry) => entry.event === event)
				.length,
	})
}

async function quicksettings_fixture(t: TestContext) {
	const requests: {
		resolve: (value: string) => void
		reject: (reason: Error) => void
	}[] = []
	const keyboard = emitter()
	const mounted: { dispose: () => void }[] = []
	const errors: unknown[][] = []

	const app_state = emitter({
		fields: { monitors: [monitor(1080), monitor(900)] },
	})
	const app = Object.assign(app_state, {
		get_monitors: () => app_state.monitors,
		count: (event: string) =>
			[...app_state.listeners.values()].filter((entry) => entry.event === event)
				.length,
	})

	const speaker = {
		volume: 0.5 as number | null,
		mute: false,
		get_volume: () => speaker.volume,
		set_volume: (value: number) => {
			speaker.volume = value
		},
		get_mute: () => speaker.mute,
		set_mute: (value: boolean) => {
			speaker.mute = value
		},
	}
	const audio = { speaker: speaker as typeof speaker | null }

	const brightness_state = emitter({
		fields: {
			display: 0.6,
			display_available: true,
			requests: [] as number[],
			failure: null as Error | null,
		},
	})
	const brightness = Object.assign(brightness_state, {
		async set_display(value: number) {
			brightness_state.requests.push(value)
			if (brightness_state.failure) return result.err(brightness_state.failure)

			brightness_state.display = value
			brightness_state.emit("notify::display")
			return result.ok(undefined)
		},
	})

	const daemon_state = emitter({ fields: { dontDisturb: false } })
	const daemon = Object.assign(daemon_state, {
		get_dont_disturb: () => daemon_state.dontDisturb,
		set_dont_disturb: (value: boolean) => {
			daemon_state.dontDisturb = value
			daemon_state.emit("notify::dont-disturb")
		},
	})

	const [scheme_state, set_scheme] = gnim.createState("dark")
	const scheme = Object.assign(scheme_state, { set: set_scheme })

	const watched: {
		path: string
		callback: () => void
		cancelled: boolean
		disconnected: boolean
	}[] = []
	let monitor_failure: Error | null = null

	const [scale, set_scale] = gnim.createState(1.5)
	const [empty_texture] = gnim.createState(null)
	const [popup_position] = gnim.createState("right")
	let has_avatar = true
	const textures: any[] = []
	let pending: (() => void) | null = null
	const jsx = create_jsx()

	const imports = {
		"$lib/time": {
			debounce: (_ms, fn) => ({
				call() {
					pending = fn
				},
				cancel() {
					pending = null
				},
			}),
		},
		ags: {
			createState: gnim.createState,
			createExternal: gnim.createExternal,
			createBinding: gnim.createBinding,
			createComputed: gnim.createComputed,
			For: gnim.For,
			onCleanup: gnim.onCleanup,
		},
		"gi://Gio": {
			default: {
				FileMonitorFlags: { WATCH_MOVES: 1 },
				File: {
					new_for_path: (path: string) => ({
						monitor_file: () => {
							if (monitor_failure) throw monitor_failure

							const watch = {
								path,
								callback: () => {},
								cancelled: false,
								disconnected: false,
							}
							watched.push(watch)
							return {
								connect(_name, fn) {
									watch.callback = fn
									return 1
								},
								disconnect() {
									watch.disconnected = true
									watch.callback = () => {}
								},
								cancel() {
									watch.cancelled = true
								},
							}
						},
					}),
				},
			},
		},
		"ags/gtk4": {
			Gdk: { BUTTON_MIDDLE: 2 },
			Gtk: {
				Align: { CENTER: 1 },
				Orientation: { VERTICAL: 1 },
				EventControllerScrollFlags: { VERTICAL: 1 },
				ContentFit: { COVER: 1 },
				PolicyType: { NEVER: 0, AUTOMATIC: 1 },
				EventControllerScroll: "scroll",
				GestureClick: "gesture",
				Picture: "picture",
				ScrolledWindow: "scrolled",
			},
		},
		"ags/gtk4/jsx-runtime": jsx,
		"gi://AstalMpris": {
			default: { get_default: () => emitter({ fields: { players: [] } }) },
		},
		"gi://AstalWp": {
			default: {
				get_default: () => ({ get_default_speaker: () => audio.speaker }),
			},
		},
		"$lib/app": { default: app },
		"$lib/windowing": { fallback_monitor_height: 1080 },
		"widget/Settings": { Settings: stub_namespace("Settings") },
		"widget/Bar/components/PanelButton": {
			PanelButton: (props) => jsx.jsx("panel", props),
		},
		"widget/shared/PopupWindow": {
			create_popup_position: (popup) => {
				assert.equal(popup, popup_position)
				return {}
			},
			PopupWindow: (props) => jsx.jsx("popup", props),
		},
		"./components/Network": { Network: stub_namespace("Network") },
		"./components/Audio": { Audio: stub_namespace("Audio") },
		"./components/SubmenuControls": {
			ToggleButton: (props) => jsx.jsx("toggle", props),
		},
		"./components/Bluetooth": { Bluetooth: stub_namespace("Bluetooth") },
		"./components/DisplayMirroring": {
			DisplayMirroring: stub_namespace("DisplayMirroring"),
		},
		"./components/MediaPlayer": { MediaPlayer: stub_namespace("MediaPlayer") },
		"./components/PowerProfiles": {
			PowerProfiles: stub_namespace("PowerProfiles"),
		},
		"$lib/env": {
			default: { paths: { avatar: "/home/me/.face" }, username: "me" },
		},
		"$lib/textures": {
			create_texture_request: (path, size) => {
				if (!has_avatar) return { result: empty_texture }

				const [image, set] = gnim.createState(undefined)
				textures.push((value = `${path}@${size}`) => set(value))
				return { result: image }
			},
		},
		"$lib/hyprland": await load_hyprland({
			hyprland: {
				connect: (signal, callback) => {
					assert.equal(signal, "keyboard-layout")
					return keyboard.connect(signal, callback)
				},
				disconnect: (id) => keyboard.disconnect(id),
				message_async: (message) => {
					assert.equal(message, "j/devices")
					return new Promise((resolve, reject) =>
						requests.push({ resolve, reject }),
					)
				},
			},
		}),
		"$lib/notification_daemon": { notification_daemon: daemon },
		"$service/brightness": { brightness },
		"$shell/options": {
			default: {
				bar: {},
				quicksettings: {
					position: popup_position,
					width: gnim.createState(400)[0],
				},
				theme: { scheme },
				scale: gnim.createState(150)[0],
			},
			scale_factor: () => 1.5,
			scaled: (size) => scale.as((value) => Math.round(size * value)),
		},
	}

	const layout = await load_module(
		"widget/Bar/components/QuickSettings/components/KeyboardLayout.tsx",
		imports,
	)
	const module = await load_module(
		"widget/Bar/components/QuickSettings/index.tsx",
		{ ...imports, "./components/KeyboardLayout": layout },
	)
	await tick()
	t.after(() => {
		for (const root of mounted) root.dispose()
	})
	const error_mock = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)
	return {
		requests,
		keyboard,
		errors,
		app,
		audio,
		speaker,
		brightness,
		daemon,
		scheme,
		set_scheme,
		watched,
		textures,
		set_scale,
		delete_avatar() {
			has_avatar = false
		},
		refresh() {
			pending?.()
			pending = null
		},
		fail_monitor: (error: Error) => {
			monitor_failure = error
		},
		restore: () => error_mock.mock.restore(),
		mount_button: () => {
			const root = mount(() => module.QuickSettings.Button())
			mounted.push(root)
			return { ...root, label: nodes(root.tree, "label")[0] }
		},
		mount_window: () => {
			const root = mount(() => module.QuickSettings.Window())
			mounted.push(root)
			return root
		},
		emit: (name, layout) =>
			keyboard.emit("keyboard-layout", null, name, layout),
		complete: async (index, data) => {
			requests[index].resolve(JSON.stringify(data))
			await tick()
		},
	}
}

test("layout events re-query the main keyboard instead of displaying event error or none", async (t) => {
	const fixture = await quicksettings_fixture(t)
	t.after(fixture.restore)
	const { label } = fixture.mount_button()
	await fixture.complete(0, devices("English (US)"))
	assert.equal(label.label, "en")

	for (const [index, payload, keymap, code] of [
		[1, "error", "Russian", "ru"],
		[2, "none", "Hebrew", "he"],
		[3, "English (US)", "English (US)", "en"],
	] as [number, string, string, string][]) {
		fixture.emit("main", payload)
		assert.equal(fixture.requests.length, index + 1)
		await fixture.complete(index, devices(keymap))
		assert.equal(label.label, code)
	}

	fixture.emit("auxiliary", "Russian")
	await fixture.complete(4, devices("English (US)"))
	assert.equal(label.label, "en")

	fixture.emit("main", "x")
	await fixture.complete(5, devices("Klingon (tlh)"))
	assert.equal(label.label, "klingon")

	fixture.emit("main", "x")
	await fixture.complete(6, devices("(intl)"))
	assert.equal(label.label, "unk")
	assert.equal(fixture.errors.length, 0)
})

test("invalid device layouts and failed reads retain the last good label and report failure", async (t) => {
	const fixture = await quicksettings_fixture(t)
	t.after(fixture.restore)
	const { label } = fixture.mount_button()
	await fixture.complete(0, devices("English (US)"))

	const invalid = [
		devices("error"),
		devices("none"),
		devices(" Error "),
		devices(" NONE "),
		devices("  "),
		devices(""),
		devices(undefined),
		devices(123),
		{ keyboards: [] },
		{ keyboards: [null] },
		{ keyboards: "main" },
		{ keyboards: 5 },
		{},
		{ keyboards: [{ main: 0, active_keymap: "German" }] },
		[devices("German")],
		"text",
		null,
	]

	for (const [index, data] of invalid.entries()) {
		fixture.emit("main", "error")
		await fixture.complete(index + 1, data)
		assert.equal(label.label, "en")
		assert.equal(fixture.errors.length, index + 1)
	}
	assert.deepEqual(
		fixture.errors.slice(0, 9).map(([, error]) => {
			assert.ok(error instanceof Error)
			return error.message
		}),
		[
			"Invalid main keyboard layout: error",
			"Invalid main keyboard layout: none",
			"Invalid main keyboard layout: error",
			"Invalid main keyboard layout: none",
			"Invalid main keyboard layout: ",
			"Invalid main keyboard layout: ",
			"Main keyboard has no active keymap",
			"Main keyboard has no active keymap",
			"No main keyboard layout",
		],
	)
	assert.ok(
		fixture.errors.every(
			(args) => args[0] === "keyboard_layout.read: Failed to read layout",
		),
	)

	fixture.emit("main", "none")
	fixture.requests.at(-1)!.resolve("not JSON")
	await tick()
	assert.equal(label.label, "en")
	assert.ok(fixture.errors.at(-1)![1] instanceof SyntaxError)

	fixture.emit("main", "none")
	const unavailable = new Error("hyprctl unavailable")
	fixture.requests.at(-1)!.reject(unavailable)
	await tick()
	assert.equal(label.label, "en")
	assert.equal(fixture.errors.at(-1)![1], unavailable)
	assert.equal(fixture.errors.length, invalid.length + 2)

	fixture.emit("replacement-keyboard", "error")
	await fixture.complete(fixture.requests.length - 1, devices("Hebrew"))
	assert.equal(label.label, "he")
})

test("startup failure recovers when a keyboard appears", async (t) => {
	const fixture = await quicksettings_fixture(t)
	t.after(fixture.restore)
	const { label } = fixture.mount_button()
	await fixture.complete(0, { keyboards: [] })
	assert.equal(label.label, "")
	assert.equal(fixture.errors.length, 1)

	fixture.emit("new-keyboard", "none")
	await fixture.complete(1, devices("Russian"))
	assert.equal(label.label, "ru")
})

test("only the latest layout query updates shared monitor labels", async (t) => {
	const fixture = await quicksettings_fixture(t)
	t.after(fixture.restore)
	const first = fixture.mount_button()
	const second = fixture.mount_button()
	assert.equal(fixture.requests.length, 1)
	assert.equal(fixture.keyboard.listeners.size, 1)

	fixture.emit("main", "Russian")
	fixture.emit("main", "Hebrew")
	await fixture.complete(2, devices("Hebrew"))
	await fixture.complete(1, devices("Russian"))
	await fixture.complete(0, devices("English (US)"))
	assert.equal(first.label.label, "he")
	assert.equal(second.label.label, "he")

	first.dispose()
	assert.equal(fixture.keyboard.listeners.size, 1)

	fixture.emit("main", "English (US)")
	await fixture.complete(3, devices("English (US)"))
	assert.equal(second.label.label, "en")

	second.dispose()
	assert.equal(fixture.keyboard.listeners.size, 0)
})

test("unmount invalidates pending queries even after remount", async (t) => {
	const fixture = await quicksettings_fixture(t)
	t.after(fixture.restore)
	const first = fixture.mount_button()
	first.dispose()
	const { label } = fixture.mount_button()
	await fixture.complete(1, devices("Russian"))
	await fixture.complete(0, devices("English (US)"))
	assert.equal(label.label, "ru")
})

test("latest failure retains the prior layout and obsolete failures do not log", async (t) => {
	const fixture = await quicksettings_fixture(t)
	t.after(fixture.restore)
	const { label, dispose } = fixture.mount_button()
	await fixture.complete(0, devices("English (US)"))
	fixture.emit("main", "Russian")
	fixture.emit("main", "Hebrew")
	fixture.requests[2].reject(new Error("latest read failed"))
	await tick()
	await fixture.complete(1, devices("Russian"))
	assert.equal(label.label, "en")
	assert.equal(fixture.errors.length, 1)

	fixture.emit("main", "Russian")
	fixture.emit("main", "Hebrew")
	await fixture.complete(4, devices("Hebrew"))
	fixture.requests[3].reject(new Error("obsolete read failed"))
	await tick()
	assert.equal(label.label, "he")
	assert.equal(fixture.errors.length, 1)

	fixture.emit("main", "English (US)")
	dispose()
	fixture.requests[5].reject(new Error("unmounted read failed"))
	await tick()
	assert.equal(label.label, "he")
	assert.equal(fixture.errors.length, 1)
})

test("panel scroll nudges the speaker volume and middle click mutes", async (t) => {
	const fixture = await quicksettings_fixture(t)
	t.after(fixture.restore)
	const { tree: panel } = fixture.mount_button()
	const scroll = nodes(panel).find((node) => node.type === "scroll")!
	const gesture = nodes(panel).find((node) => node.type === "gesture")!
	assert.equal(scroll.props.onScroll(null, 0, 4), true)
	assert.equal(fixture.speaker.volume, 0.4)
	assert.equal(scroll.props.onScroll(null, 0, -100), true)
	assert.equal(fixture.speaker.volume, 1)

	scroll.props.onScroll(null, 0, 100)
	assert.equal(fixture.speaker.volume, 0)

	fixture.speaker.volume = null
	scroll.props.onScroll(null, 0, -2)
	assert.equal(fixture.speaker.volume, 0.05)

	let resets = 0
	const press = (button: number) =>
		gesture.props.onPressed({
			get_current_button: () => button,
			reset: () => resets++,
		})
	press(1)
	assert.equal(fixture.speaker.mute, false)

	press(2)
	assert.equal(fixture.speaker.mute, true)
	press(2)
	assert.equal(fixture.speaker.mute, false)

	fixture.audio.speaker = null
	assert.equal(scroll.props.onScroll(null, 0, 1), true)
	press(2)
	assert.equal(resets, 4)
})

function window_parts(
	fixture: Awaited<ReturnType<typeof quicksettings_fixture>>,
) {
	const root = fixture.mount_window()
	const popup = root.tree
	const all = nodes(popup)
	const unit = all.find((node) => node.props.class === "control-unit")!
	return {
		...root,
		scrolled: all.find((node) => node.type === "scrolled")!,
		content: all.find((node) => node.props.class === "quicksettings vertical")!,
		avatar: all.find((node) => node.type === "picture")!,
		brightness: {
			unit,
			button: nodes(unit, "button")[0],
			image: nodes(unit, "image")[0],
			slider: nodes(unit, "slider")[0],
		},
		toggles: all.filter((node) => node.type === "toggle"),
	}
}

test("brightness mute restores the last level and logs failed writes", async (t) => {
	const fixture = await quicksettings_fixture(t)
	t.after(fixture.restore)
	const { brightness } = window_parts(fixture)
	assert.equal(brightness.unit.visible, true)
	assert.equal(brightness.button.tooltipText, "Screen Brightness: 60% ")
	assert.equal(brightness.image.iconName, icons.brightness_icon(0.6))

	brightness.button.props.onClicked()
	await tick()
	assert.equal(fixture.brightness.display, 0)

	brightness.button.props.onClicked()
	await tick()
	assert.deepEqual(fixture.brightness.requests, [0, 0.6])

	brightness.slider.props.onChangeValue({ value: 0.1 }, 0, 0.3)
	await tick()
	brightness.button.props.onClicked()
	await tick()
	brightness.button.props.onClicked()
	await tick()
	assert.deepEqual(fixture.brightness.requests, [0, 0.6, 0.3, 0, 0.3])

	const failure = new Error("backlight")
	fixture.brightness.failure = failure
	brightness.button.props.onClicked()
	await tick()
	brightness.button.props.onClicked()
	await tick()
	brightness.slider.props.onChangeValue({ value: 0.1 }, 0, 0.9)
	await tick()
	assert.deepEqual(fixture.brightness.requests.slice(5), [0, 0, 0.9])
	assert.deepEqual(fixture.errors, [
		["brightness.toggle:", failure],
		["brightness.toggle:", failure],
		["brightness.slider:", failure],
	])
})

test("popup height follows the shortest monitor and rewires on hotplug", async (t) => {
	const fixture = await quicksettings_fixture(t)
	t.after(fixture.restore)
	const window = window_parts(fixture)
	const [first, second] = fixture.app.monitors
	assert.equal(window.scrolled.maxContentHeight, 900 - 144)
	assert.equal(window.content.props.css(), "min-width: 600px;")
	assert.equal(fixture.app.count("notify::monitors"), 1)
	assert.equal(first.count("notify::geometry"), 1)

	second.height = 600
	second.emit("notify::geometry")
	assert.equal(window.scrolled.maxContentHeight, 600 - 144)

	const third = monitor(300)
	fixture.app.monitors = [first, third]
	fixture.app.emit("notify::monitors")
	assert.equal(second.count("notify::geometry"), 0)
	assert.equal(first.count("notify::geometry"), 1)
	assert.equal(third.count("notify::geometry"), 1)
	assert.equal(window.scrolled.maxContentHeight, 200)

	fixture.app.monitors = []
	fixture.app.emit("notify::monitors")
	assert.equal(window.scrolled.maxContentHeight, 1080 - 144)

	fixture.app.monitors = [first]
	fixture.app.emit("notify::monitors")
	window.dispose()
	assert.equal(fixture.app.count("notify::monitors"), 0)
	assert.equal(first.count("notify::geometry"), 0)
})

test("a failed avatar replacement clears the previous picture and can recover", async (t) => {
	const fixture = await quicksettings_fixture(t)
	t.after(fixture.restore)
	const { avatar } = window_parts(fixture)
	for (const texture of fixture.textures) texture("first")
	fixture.watched[0].callback()
	fixture.refresh()
	assert.equal(avatar.paintable, "first")
	fixture.textures.at(-1)!(null)
	assert.equal(avatar.paintable, null)

	fixture.watched[0].callback()
	fixture.refresh()
	fixture.textures.at(-1)!("replacement")
	assert.equal(avatar.paintable, "replacement")
})

test("avatar follows its file and the theme and silence toggles flip state", async (t) => {
	const fixture = await quicksettings_fixture(t)
	t.after(fixture.restore)
	const failure = new Error("inotify")
	fixture.fail_monitor(failure)
	const broken = window_parts(fixture)
	assert.equal(broken.avatar.paintable, null)

	assert.ok(fixture.textures.length > 1)
	fixture.textures[0]("unobserved")
	assert.equal(broken.avatar.paintable, null)
	for (const texture of fixture.textures) texture()
	assert.equal(broken.avatar.paintable, "/home/me/.face@84")

	assert.deepEqual(fixture.errors, [
		["quicksettings.avatar: Failed to watch avatar", failure],
	])
	broken.dispose()

	fixture.fail_monitor(null as unknown as Error)
	const previous_textures = fixture.textures.length
	const window = window_parts(fixture)
	assert.equal(window.avatar.widthRequest, 84)
	assert.equal(fixture.watched[0].path, "/home/me/.face")

	for (const texture of fixture.textures.slice(previous_textures))
		texture("first")
	const first_texture = fixture.textures.at(-1)!
	assert.equal(window.avatar.paintable, "first")

	fixture.watched[0].callback()
	fixture.watched[0].callback()
	const before_refresh = fixture.textures.length
	fixture.refresh()
	assert.ok(fixture.textures.length > before_refresh)
	assert.equal(window.avatar.paintable, "first")

	first_texture("stale")
	assert.equal(window.avatar.paintable, "first")

	fixture.textures.at(-1)!()
	assert.equal(window.avatar.paintable, "/home/me/.face@84")

	fixture.set_scale(2)
	assert.equal(window.avatar.widthRequest, 112)
	assert.equal(window.avatar.paintable, "/home/me/.face@84")

	fixture.textures.at(-1)!()
	assert.equal(window.avatar.paintable, "/home/me/.face@112")

	fixture.delete_avatar()
	fixture.watched[0].callback()
	fixture.refresh()
	assert.equal(window.avatar.paintable, null)

	const [dark, silence] = window.toggles
	assert.equal(dark.label, "Dark")
	assert.equal(dark.icon_name, icons.default.color.dark)

	dark.props.on_toggle()
	assert.equal(fixture.scheme(), "light")
	assert.equal(dark.label, "Light")
	assert.equal(dark.active, false)

	dark.props.on_toggle()
	assert.equal(fixture.scheme(), "dark")
	assert.equal(silence.label, "Normal")

	silence.props.on_toggle()
	assert.equal(fixture.daemon.dontDisturb, true)
	assert.equal(silence.label, "Silent")
	assert.equal(silence.icon_name, icons.default.notifications.silent)

	window.dispose()
	assert.equal(fixture.watched[0].cancelled, true)
	assert.equal(fixture.watched[0].disconnected, true)
	const textures_after_dispose = fixture.textures.length
	fixture.watched[0].callback()
	fixture.refresh()
	assert.equal(fixture.textures.length, textures_after_dispose)
	first_texture("after-dispose")
	assert.equal(window.avatar.paintable, null)
	fixture.set_scheme("light")
	assert.equal(dark.label, "Dark")
})
