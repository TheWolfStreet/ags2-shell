import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test, { type TestContext } from "node:test"

import {
	has_gtk_test_tools,
	available,
	xvfb_args,
	compile_styles,
	gnim,
	mount,
	create_jsx,
	emitter,
	glib_clock as fake_glib,
	on_shutdown,
	nodes,
	read,
	tick,
	type node,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"
import * as result from "../../lib/result.ts"
import * as icons from "../../lib/icons.ts"

const icon = icons.default

function find(root, predicate: (node: node) => boolean) {
	const found = nodes(root).find(predicate)
	assert.ok(found)
	return found
}

async function capture_errors(t: TestContext) {
	await tick()
	const errors: unknown[][] = []
	const error_mock = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)
	return {
		errors,
		restore: () => error_mock.mock.restore(),
	}
}

async function menu_controls() {
	const toggles: ((visible: boolean) => void)[] = []
	const exec: string[][] = []
	const disposes: (() => void)[] = []
	let installed = true
	let fail: Error | null = null

	const {
		Menu,
		ToggleButton,
		Arrow,
		SettingsRow,
		open_gnome_settings,
		quick_settings_submenu,
	} = await load_module(
		"widget/Bar/components/QuickSettings/components/SubmenuControls.tsx",
		{
			ags: gnim,
			"ags/gtk4": {
				Gtk: {
					RevealerTransitionType: { SLIDE_DOWN: 1 },
					Orientation: { VERTICAL: 1 },
					Align: { CENTER: 3 },
					Separator: "separator",
				},
			},
			"ags/gtk4/jsx-runtime": create_jsx(),
			"gi://GLib": {
				default: {
					find_program_in_path: (name) =>
						installed ? `/wrapped/${name}` : null,
				},
			},
			"$lib/app_launch": {
				launch_program: async (argv: string[]) => {
					exec.push(argv)
					return fail ? result.err(fail) : result.ok(undefined)
				},
			},
			"gi://Pango": { default: { EllipsizeMode: { END: 3 } } },
			"$lib/windowing": {
				on_window_toggle: (_name, callback) => toggles.push(callback),
			},
			"$shell/options": { default: { transition: { duration: 7 } } },
		},
	)
	function render(component: () => node) {
		const mounted = mount(component)
		disposes.push(mounted.dispose)
		return mounted.tree
	}
	return {
		Menu: (props) => render(() => Menu(props)),
		ToggleButton: (props) => render(() => ToggleButton(props)),
		Arrow: (props) => render(() => Arrow(props)),
		SettingsRow: (props) => render(() => SettingsRow(props)),
		dispose: () => disposes.forEach((dispose) => dispose()),
		open_gnome_settings,
		quick_settings_submenu,
		exec,
		uninstall() {
			installed = false
		},
		fail: (error: Error) => {
			fail = error
		},
		window: (visible: boolean) => {
			for (const toggle of toggles) toggle(visible)
		},
	}
}

test("menus reveal by name and the quicksettings window closes them", async () => {
	const m = await menu_controls()
	const { quick_settings_submenu: submenu } = m
	const menu = m.Menu({ name: "wifi", title: "Wi-Fi", icon_name: "net" })
	const other = m.Menu({ name: "bt", title: "Bluetooth" })
	const box = find(menu, (node) => node.type === "box")
	assert.deepEqual(box.cssClasses, ["menu", "wifi"])
	assert.equal(
		find(other, (node) => node.type === "box").cssClasses.join(" "),
		"menu bt",
	)
	assert.equal(menu.props.transitionDuration, 7)
	assert.equal(menu.revealChild, false)
	assert.equal(other.revealChild, false)

	submenu.toggle("wifi")
	assert.equal(menu.revealChild, true)
	assert.equal(other.revealChild, false)

	submenu.toggle("wifi")
	assert.equal(submenu.opened.peek(), "")

	submenu.toggle("wifi")
	m.window(true)
	assert.equal(submenu.opened.peek(), "wifi")

	m.window(false)
	assert.equal(submenu.opened.peek(), "")

	const { toggle } = submenu
	toggle("bt")
	assert.equal(submenu.opened.peek(), "bt")
	assert.equal(other.revealChild, true)
	assert.equal(menu.revealChild, false)

	submenu.close()
	assert.equal(submenu.opened.peek(), "")
	assert.equal(other.revealChild, false)
})

test("toggle buttons reflect their active state and arrows open their menu", async () => {
	const m = await menu_controls()
	const [active, set_active] = gnim.createState(false)
	const arrows: string[] = []
	const button = m.ToggleButton({
		name: "bt",
		label: "Bluetooth",
		icon_name: "bt-icon",
		active,
		on_toggle: () => {},
		on_arrow: () => arrows.push(m.quick_settings_submenu.opened.peek()),
	})
	assert.deepEqual(button.cssClasses, ["toggle-button"])

	set_active(true)
	assert.deepEqual(button.cssClasses, ["toggle-button", "active"])

	const [main, arrow] = nodes(button).filter((node) => node.type === "button")
	assert.equal(main.sensitive, true)
	assert.equal(main.tooltipText, "Bluetooth")
	assert.deepEqual(arrow.cssClasses, ["arrow"])
	assert.equal(arrow.visible, undefined)
	assert.equal(arrow.tooltipText, "")
	const image = find(arrow, (node) => node.type === "image")
	assert.deepEqual(image.cssClasses, ["indicator"])

	arrow.emit("clicked")
	assert.deepEqual(arrows, ["bt"])
	assert.deepEqual(image.cssClasses, ["indicator", "open"])

	const simple = m.ToggleButton({ label: "Plain" })
	assert.deepEqual(simple.cssClasses, ["simple-toggle"])
	assert.equal(nodes(simple).filter((node) => node.type === "button").length, 1)
	const plain = find(simple, (node) => node.type === "button")
	assert.equal(plain.sensitive, false)
	assert.equal(Object.hasOwn(plain.props, "onClicked"), false)

	const mixer = m.Arrow({
		name: "mixer",
		tooltip_text: "Mixer",
		visible: false,
	})
	assert.equal(mixer.visible, false)
	assert.equal(mixer.tooltipText, "Mixer")

	mixer.emit("clicked")
	assert.equal(m.quick_settings_submenu.opened.peek(), "mixer")
	assert.deepEqual(image.cssClasses, ["indicator"])

	mixer.emit("clicked")
	assert.equal(m.quick_settings_submenu.opened.peek(), "")
	m.dispose()
	mixer.emit("clicked")
	arrow.emit("clicked")
	assert.equal(m.quick_settings_submenu.opened.peek(), "")
	assert.deepEqual(arrows, ["bt"])
})

test("gnome settings launch through the GNOME desktop and log failures", async (t) => {
	const m = await menu_controls()
	const log = await capture_errors(t)
	try {
		m.open_gnome_settings("wifi")
		await tick()

		const failure = new Error("missing")
		m.fail(failure)
		m.open_gnome_settings("bluetooth")
		await tick()
		assert.deepEqual(m.exec, [
			[
				"env",
				"XDG_CURRENT_DESKTOP=GNOME",
				"/wrapped/gnome-control-center",
				"wifi",
			],
			[
				"env",
				"XDG_CURRENT_DESKTOP=GNOME",
				"/wrapped/gnome-control-center",
				"bluetooth",
			],
		])
		assert.deepEqual(log.errors, [
			["quicksettings.settings: Failed to open bluetooth settings", failure],
		])

		m.uninstall()
		await m.open_gnome_settings("wifi")
		assert.equal(m.exec.length, 2)
		assert.equal(log.errors.length, 2)
		assert.equal(
			log.errors[1][0],
			"quicksettings.settings: Failed to open wifi settings",
		)
		assert.equal(
			(log.errors[1][1] as Error).message,
			"Could not locate gnome-control-center",
		)

		let opened = false
		const settings = m.SettingsRow({
			on_clicked: () => {
				opened = true
			},
		})
		assert.equal(
			find(settings, (node) => node.type === "label").label,
			"Settings",
		)
		settings.emit("clicked")
		assert.equal(opened, true)
	} finally {
		log.restore()
	}
})

class Endpoint {
	declare connect: ReturnType<typeof emitter>["connect"]
	declare disconnect: ReturnType<typeof emitter>["disconnect"]
	declare emit: ReturnType<typeof emitter>["emit"]
	media_class: number
	description: string
	name: string
	icon = "audio-card-analog"
	volume = 0.5
	mute = true
	volumeIcon = "vol"
	isDefault = true

	get id() {
		return this.media_class
	}

	defaults: boolean[] = []

	constructor(media_class: number, name: string, description = "") {
		this.media_class = media_class
		this.name = name
		this.description = description
		emitter({ fields: this })
	}

	get_mute() {
		return this.mute
	}

	set_mute(mute: boolean) {
		this.mute = mute
		this.emit("notify::mute")
	}

	set_volume(volume: number) {
		this.volume = volume
		this.emit("notify::volume")
	}

	set_is_default(value: boolean) {
		this.defaults.push(value)
	}
}

const STREAM = 1
const SINK = 2
const SOURCE = 3

async function audio_fixture() {
	const sink = new Endpoint(SINK, "speaker", "Built-in Audio Analog Stereo Out")
	const plain_sink = { media_class: SINK, name: "plain" }
	const stream = new Endpoint(STREAM, "firefox", "Firefox")
	const mic = new Endpoint(SOURCE, "mic")
	const audio = emitter({
		fields: {
			nodes: [sink, plain_sink, stream, mic] as unknown[] | null,
			get_audio() {
				return this
			},
			get speakers() {
				return this.nodes?.filter(
					(item) => item instanceof Endpoint && item.media_class === SINK,
				)
			},
			get streams() {
				return this.nodes?.filter(
					(item) => item instanceof Endpoint && item.media_class === STREAM,
				)
			},
			get microphones() {
				return this.nodes?.filter(
					(item) => item instanceof Endpoint && item.media_class === SOURCE,
				)
			},
			defaultSpeaker: sink as Endpoint | null,
			defaultMicrophone: mic as Endpoint | null,
		},
	})

	const exec: string[][] = []
	const missing: string[] = []
	let available = true

	const { Audio: component } = await load_module(
		"widget/Bar/components/QuickSettings/components/Audio.tsx",
		{
			"ags/gtk4": {
				Gtk: {
					Align: { CENTER: 3, END: 2 },
					Orientation: { VERTICAL: 1 },
					Separator: "separator",
				},
			},
			"gi://GLib": {
				default: {
					find_program_in_path: (name) =>
						available ? `/wrapped/${name}` : null,
				},
			},
			"$lib/app_launch": {
				launch_program: async (argv: string[]) => {
					exec.push(argv)
					return result.err("pavucontrol launch failed")
				},
			},
			ags: gnim,
			"ags/gtk4/jsx-runtime": create_jsx(),
			"gi://AstalWp": {
				default: {
					get_default: () => audio,
					Endpoint,
				},
			},
			"gi://Pango": { default: { EllipsizeMode: { END: 3 } } },
			"./SubmenuControls": {
				Arrow: (props) => create_jsx().jsx("arrow", props),
				Menu: (props) => create_jsx().jsx("menu", props),
				SettingsRow: (props) =>
					create_jsx().jsx("settings", { onClicked: props.on_clicked }),
			},
			"$lib/notification_daemon": {
				notify_missing_programs: (name) => missing.push(name),
			},
		},
	)
	const disposes: (() => void)[] = []
	function render(component: () => node) {
		const mounted = mount(component)
		disposes.push(mounted.dispose)
		return mounted.tree
	}
	const Audio = {
		AppMixer: () => render(() => component.AppMixer()),
		SinkSelector: () => render(() => component.SinkSelector()),
		State: {
			Speaker: () => render(() => component.State.Speaker()),
			Microphone: () => render(() => component.State.Microphone()),
		},
		Sliders: {
			Volume: () => render(() => component.Sliders.Volume()),
			Microphone: () => render(() => component.Sliders.Microphone()),
		},
	}
	return {
		Audio,
		dispose: () => disposes.forEach((dispose) => dispose()),
		audio,
		sink,
		stream,
		mic,
		exec,
		missing,
		set_available: (value: boolean) => {
			available = value
		},
	}
}

test("audio menus list streams and sink endpoints and open pavucontrol", async (t) => {
	const fixture = await audio_fixture()
	const log = await capture_errors(t)
	try {
		const mixer = fixture.Audio.AppMixer()
		assert.equal(mixer.props.name, "app-mixer")
		assert.equal(mixer.props.icon_name, icon.audio.mixer)
		const stream_labels = nodes(mixer, "label").map((node) => node.label)
		assert.deepEqual(stream_labels, ["firefox"])

		const slider = find(mixer, (node) => node.type === "slider")
		slider.emit("change-value", 0, 0.25)
		assert.equal(fixture.stream.volume, 0.25)
		assert.equal(fixture.stream.mute, true)

		const mixer_icon = find(mixer, (node) => node.type === "image")
		assert.equal(mixer_icon.tooltipText, "Firefox")

		fixture.stream.description = ""
		fixture.stream.emit("notify::description")
		assert.equal(mixer_icon.tooltipText, "")

		fixture.audio.defaultSpeaker = new Endpoint(SINK, "proxy")
		const sinks = fixture.Audio.SinkSelector()
		assert.equal(sinks.props.name, "device-selector")
		const sink_buttons = nodes(sinks).filter((node) => node.type === "button")
		assert.equal(sink_buttons.length, 1)
		assert.equal(
			find(sink_buttons[0], (node) => node.type === "label").label,
			"Built-in Audio Analog Stereo",
		)
		const [device_icon, tick_icon] = nodes(sink_buttons[0]).filter(
			(node) => node.type === "image",
		)
		assert.equal(device_icon.iconName, "audio-card-symbolic")
		assert.equal(device_icon.tooltipText, "speaker")
		assert.equal(tick_icon.visible, true)

		fixture.audio.defaultSpeaker = null
		fixture.sink.isDefault = false
		fixture.sink.emit("notify::is-default")
		assert.equal(tick_icon.visible, false)

		sink_buttons[0].emit("clicked")
		assert.deepEqual(fixture.sink.defaults, [true])

		fixture.audio.nodes = null
		assert.equal(
			nodes(fixture.Audio.SinkSelector()).filter((n) => n.type === "button")
				.length,
			0,
		)

		for (const menu of [mixer, sinks])
			find(menu, (node) => node.type === "settings").emit("clicked")
		await tick()

		fixture.set_available(false)
		find(mixer, (node) => node.type === "settings").emit("clicked")
		await tick()
		assert.deepEqual(fixture.exec, [
			["/wrapped/pavucontrol"],
			["/wrapped/pavucontrol"],
		])
		assert.deepEqual(fixture.missing, ["pavucontrol"])
		assert.deepEqual(
			log.errors.map(([tag]) => tag),
			[
				"audio.settings: Failed to open pavucontrol",
				"audio.settings: Failed to open pavucontrol",
			],
		)
	} finally {
		log.restore()
	}
})

test("volume controls show arrows per node kind and unmute on change", async () => {
	const fixture = await audio_fixture()
	const volume = fixture.Audio.Sliders.Volume()
	const arrows = nodes(volume).filter((node) => node.type === "arrow")
	const holder = find(volume, (node) => node.cssClasses?.includes("volume"))
	assert.deepEqual(
		arrows.map((arrow) => [arrow.props.name, arrow.props.tooltip_text]),
		[
			["device-selector", "Device Selector"],
			["app-mixer", "App Mixer"],
		],
	)
	assert.equal(holder.visible, true)
	assert.equal(arrows[1].visible, true)

	fixture.audio.nodes = [fixture.sink]
	fixture.audio.emit("notify::streams")
	fixture.audio.emit("notify::speakers")
	assert.equal(arrows[1].visible, false)

	fixture.audio.nodes = [fixture.stream]
	fixture.audio.emit("notify::streams")
	fixture.audio.emit("notify::speakers")
	assert.equal(holder.visible, false)
	assert.equal(arrows[1].visible, true)

	fixture.audio.nodes = null
	fixture.audio.emit("notify::speakers")
	assert.equal(holder.visible, false)

	const unit = find(volume, (node) => node.cssClasses?.includes("control-unit"))
	assert.equal(unit.visible, true)
	const button = find(unit, (node) => node.type === "button")
	assert.equal(button.tooltipText, "Volume: 50%")

	button.emit("clicked")
	assert.equal(fixture.sink.mute, false)

	button.emit("clicked")

	const slider = find(unit, (node) => node.type === "slider")
	assert.deepEqual(slider.cssClasses, ["muted"])
	slider.emit("change-value", 0, 0.8)
	assert.equal(fixture.sink.volume, 0.8)
	assert.equal(fixture.sink.mute, false)
	assert.deepEqual(slider.cssClasses, [])
	assert.equal(slider.value, 0.8)
	assert.equal(button.tooltipText, "Volume: 80%")

	fixture.audio.nodes = [fixture.audio.defaultMicrophone]
	const mic = fixture.Audio.Sliders.Microphone()
	const mic_unit = find(mic, (node) =>
		node.cssClasses?.includes("control-unit"),
	)
	assert.equal(mic_unit.visible, true)

	fixture.audio.nodes = [fixture.sink]
	fixture.audio.emit("notify::microphones")
	assert.equal(mic_unit.visible, false)

	fixture.audio.defaultMicrophone = null
	const empty = find(
		fixture.Audio.Sliders.Microphone(),
		(node) => node.type === "box",
	)
	assert.equal(empty.visible, false)
})

test("audio state icons follow the default endpoints", async () => {
	const fixture = await audio_fixture()
	fixture.mic.volumeIcon = "mic-icon"
	const speaker = fixture.Audio.State.Speaker()
	const microphone = fixture.Audio.State.Microphone()
	const image = (tree) => find(tree, (node) => node.type === "image")
	assert.equal(image(speaker).iconName, "vol")
	assert.equal(image(microphone).iconName, "mic-icon")

	const replacement = new Endpoint(SOURCE, "usb-mic")
	replacement.volumeIcon = "usb-icon"
	fixture.audio.defaultMicrophone = replacement
	fixture.audio.emit("notify::default-microphone")
	assert.equal(image(microphone).iconName, "usb-icon")
	fixture.mic.volumeIcon = "old-icon"
	fixture.mic.emit("notify::volume-icon")
	assert.equal(image(microphone).iconName, "usb-icon")
	replacement.volumeIcon = "usb-muted"
	replacement.emit("notify::volume-icon")
	assert.equal(image(microphone).iconName, "usb-muted")

	const new_speaker = new Endpoint(SINK, "headphones")
	new_speaker.volumeIcon = "headphone-icon"
	fixture.audio.defaultSpeaker = new_speaker
	fixture.audio.emit("notify::default-speaker")
	assert.equal(image(speaker).iconName, "headphone-icon")
	fixture.sink.volumeIcon = "old-speaker"
	fixture.sink.emit("notify::volume-icon")
	assert.equal(image(speaker).iconName, "headphone-icon")
	assert.equal(image(microphone).iconName, "usb-muted")

	fixture.audio.defaultMicrophone = null
	fixture.audio.emit("notify::default-microphone")
	assert.equal(nodes(microphone, "image").length, 0)
	assert.equal(find(microphone, (node) => node.type === "box").visible, false)
	fixture.audio.defaultSpeaker = null
	fixture.audio.emit("notify::default-speaker")
	assert.equal(nodes(speaker, "image").length, 0)
	assert.equal(find(speaker, (node) => node.type === "box").visible, false)
	fixture.dispose()
})

async function bluetooth_fixture({
	notification_error = null as Error | null,
} = {}) {
	const [prompt, set_prompt] = gnim.createState(null)
	const disposes: (() => void)[] = []
	const window_toggles: ((visible: boolean) => void)[] = []
	const [opened, set_opened] = gnim.createState("bluetooth-selector")

	const exec: string[][] = []
	const pairings: string[] = []
	const notifications: Record<string, unknown>[] = []
	let settle_pairing: ((value: unknown) => void) | undefined
	let release: (() => void) | undefined
	let hold = false
	let exec_failure: Error | null = null

	const adapter = emitter({
		fields: {
			powered: true,
			discovering: false,
			calls: [] as string[],
			fail: null as Error | null,
			set_powered(value: boolean) {
				this.calls.push(`powered:${value}`)
				if (this.fail) throw this.fail
				this.powered = value
				adapter.emit("notify::powered")
			},
			get_property(name, value) {
				assert.equal(name, "object-path")
				value.path = "/org/bluez/hci0"
			},
		},
	})

	const bluetooth = emitter({
		fields: {
			isPowered: true,
			isConnected: false,
			adapters: [] as (typeof adapter)[],
			devices: [] as unknown[],
			get_adapter() {
				return this.adapters[0] ?? null
			},
			get_adapters() {
				return this.adapters.slice()
			},
			get_devices() {
				return this.devices.slice()
			},
		},
	})

	const { Bluetooth: component } = await load_module(
		"widget/Bar/components/QuickSettings/components/Bluetooth.tsx",
		{
			"ags/gtk4": {
				Gtk: {
					Orientation: { VERTICAL: 1 },
					Align: { CENTER: 3 },
					ScrolledWindow: "scroll",
					Separator: "separator",
					GestureClick: "gesture",
					Spinner: "spinner",
					Window: "window",
					Justification: { CENTER: 1 },
				},
				Gdk: { BUTTON_PRIMARY: 1, BUTTON_MIDDLE: 2, BUTTON_SECONDARY: 3 },
			},
			ags: gnim,
			"ags/gtk4/jsx-runtime": create_jsx(),
			"gi://GObject": {
				default: {
					TYPE_STRING: 1,
					Value: class {
						path = ""

						init(type) {
							assert.equal(type, 1)
						}

						get_string() {
							return this.path
						}
					},
				},
			},
			"gi://GLib": {
				default: {
					Variant: class {
						path: string

						constructor(signature, [path]) {
							assert.equal(signature, "(o)")
							this.path = path
						}
					},
				},
			},
			"gi://Gio": {
				default: {
					DBusCallFlags: { NONE: 0 },
					DBus: {
						system: {
							async call(
								service,
								path,
								iface,
								method,
								params,
								_type,
								_flags,
								timeout,
							) {
								assert.deepEqual(
									[service, iface, timeout],
									["org.bluez", "org.bluez.Adapter1", 5000],
								)

								if (method === "RemoveDevice") {
									exec.push([path, method, params.path])
									if (exec_failure) throw exec_failure
									return
								}

								assert.equal(path, "/org/bluez/hci0")
								assert.equal(params, null)
								const starting = method === "StartDiscovery"
								if (!starting) assert.equal(method, "StopDiscovery")
								adapter.calls.push(starting ? "start" : "stop")
								if (hold && starting)
									await new Promise<void>((resolve) => {
										release = resolve
									})
								if (adapter.fail) throw adapter.fail

								adapter.discovering = starting
								adapter.emit("notify::discovering")
							},
						},
					},
				},
			},
			"gi://AstalBluetooth": { default: { get_default: () => bluetooth } },
			"widget/Bar/components/QuickSettings/components/SubmenuControls": {
				ToggleButton: (props) => create_jsx().jsx("toggle", props),
				Menu: (props) =>
					create_jsx().jsx("menu", {
						...props,
						children: [props.header_child, props.children],
					}),
				SettingsRow: (props) =>
					create_jsx().jsx("settings", { onClicked: props.on_clicked }),
				open_gnome_settings: () => {},
				quick_settings_submenu: {
					opened,
				},
			},
			"widget/shared/Placeholder": {
				Placeholder: (props) => create_jsx().jsx("placeholder", props),
			},
			"$lib/app": { default: { get_window: () => null } },
			"$service/bluetooth_agent": {
				agent_prompt_state: prompt,
				answer_prompt: () => {},
				dismiss_prompt: () => {},
				pair_device: (address: string) => {
					pairings.push(address)
					if (settle_pairing)
						return Promise.resolve(
							result.err("Bluetooth pairing is already in progress"),
						)
					return new Promise((resolve) => {
						settle_pairing = resolve
					})
				},
			},
			"$lib/notification_daemon": {
				notify: async (options: Record<string, unknown>) => {
					notifications.push(options)
					if (notification_error) return { ok: false, err: notification_error }
					return { ok: true, value: 1 }
				},
			},
			"$lib/windowing": {
				on_window_toggle: (_name, callback) => {
					window_toggles.push(callback)
					return () => {}
				},
			},
			"$shell/options": { default: { transition: { duration: 0 } } },
		},
	)

	bluetooth.adapters.push(adapter)
	bluetooth.emit("adapter-added", adapter)
	function render(component: () => node) {
		const mounted = mount(component)
		disposes.push(mounted.dispose)
		return mounted.tree
	}
	const Bluetooth = {
		Toggle: () => render(() => component.Toggle()),
		Selector: () => render(() => component.Selector()),
		Window: () => render(() => component.Window()),
	}
	return {
		Bluetooth,
		add_devices(...devices: unknown[]) {
			for (const device of devices) {
				bluetooth.devices.push(device)
				bluetooth.emit("device-added", device)
			}
		},
		set_prompt,
		pairings,
		notifications,
		settle_pairing: async (value: unknown) => {
			assert.ok(settle_pairing)
			settle_pairing(value)
			settle_pairing = undefined
			await Promise.resolve()
		},
		bluetooth,
		adapter,
		exec,
		dispose: () => disposes.forEach((dispose) => dispose()),
		hold_scan() {
			hold = true
		},
		finish_scan() {
			release!()
		},
		fail_exec: (error: Error) => {
			exec_failure = error
		},
		open: set_opened,
		window: (visible: boolean) => {
			for (const toggle of window_toggles) toggle(visible)
		},
	}
}

function bluetooth_device(fields: Record<string, unknown> = {}) {
	const device = {
		get_property(key, value) {
			value.path =
				key === "adapter" ? "/org/bluez/hci1" : "/org/bluez/hci1/dev_AA_BB"
		},
		name: "Headset",
		address: "AA:BB",
		icon: "audio-headset",
		connected: false,
		connecting: false,
		paired: true,
		batteryPercentage: 0.456,
		calls: [] as string[],
		start_failure: null as Error | null,
		finish_failure: null as Error | null,
		trusted: false,
		get_connected() {
			return this.connected
		},
		get_paired() {
			return this.paired
		},
		get_address() {
			return this.address
		},
		set_trusted(value: boolean) {
			this.calls.push(`trust:${value}`)
			this.trusted = value
		},
		connect_device(callback) {
			this.calls.push("connect")
			if (this.start_failure) throw this.start_failure
			callback(this, "connect-result")
		},
		connect_device_finish(res: string) {
			this.calls.push(`finish:${res}`)
			if (this.finish_failure) throw this.finish_failure
		},
		disconnect_device(callback) {
			this.calls.push("disconnect")
			if (this.start_failure) throw this.start_failure
			callback(this, "disconnect-result")
		},
		disconnect_device_finish(res: string) {
			this.calls.push(`finish:${res}`)
			if (this.finish_failure) throw this.finish_failure
		},
		...fields,
	}
	return emitter({ fields: device })
}

function press(entry, button: number) {
	const gesture = find(entry, (node) => node.type === "gesture")
	let resets = 0
	gesture.get_current_button = () => button
	gesture.reset = () => resets++
	gesture.emit("pressed")
	return resets
}

function scan_button(selector: node) {
	const header = find(selector, (item) => item.type === "centerbox")
	const button = header.end
	assert.ok(button)
	assert.equal(button.type, "button")
	assert.equal(button.get_parent(), header)
	return button
}

test("bluetooth keeps pre-mount additions and handles removals before deletion", async () => {
	const fixture = await bluetooth_fixture()
	const headset = bluetooth_device({ connected: true })
	fixture.add_devices(headset)
	fixture.bluetooth.isConnected = true
	const toggle = fixture.Bluetooth.Toggle()
	const selector = fixture.Bluetooth.Selector()
	const labels = () => nodes(selector, "label").map((node) => node.label)
	assert.equal(toggle.label, "Headset")
	assert.ok(labels().includes("Headset"))

	fixture.bluetooth.emit("device-removed", headset)
	assert.deepEqual(fixture.bluetooth.get_devices(), [headset])
	assert.equal(labels().includes("Headset"), false)

	fixture.bluetooth.devices.pop()
	const other = { ...fixture.adapter, discovering: true }
	fixture.bluetooth.adapters.push(other)
	fixture.bluetooth.emit("adapter-added", other)
	fixture.bluetooth.emit("adapter-removed", fixture.adapter)
	assert.ok(labels().includes("Cancel"))

	fixture.bluetooth.adapters.shift()
	fixture.bluetooth.emit("adapter-removed", other)
	assert.equal(toggle.label, "No Device")
	assert.equal(nodes(selector, "placeholder")[0].label, "No Device Found")
})

test("bluetooth toggle label and power follow the adapter state", async (t) => {
	const fixture = await bluetooth_fixture()
	const log = await capture_errors(t)
	try {
		const toggle = fixture.Bluetooth.Toggle()
		assert.equal(toggle.label, "Not Connected")
		assert.equal(toggle.icon_name, icon.bluetooth.enabled)

		const headset = bluetooth_device({ connected: true })
		fixture.add_devices(bluetooth_device({ name: "Mouse" }), headset)
		fixture.bluetooth.isConnected = true
		fixture.bluetooth.emit("notify::is-connected")
		assert.equal(toggle.label, "Headset")

		fixture.bluetooth.isPowered = false
		fixture.bluetooth.emit("notify::is-powered")
		assert.equal(toggle.label, "Disabled")
		assert.equal(toggle.icon_name, icon.bluetooth.disabled)

		fixture.bluetooth.emit("adapter-removed", fixture.adapter)
		fixture.bluetooth.adapters.pop()
		assert.equal(toggle.label, "No Device")

		fixture.bluetooth.adapters.push(fixture.adapter)
		fixture.bluetooth.emit("adapter-added", fixture.adapter)
		toggle.props.on_arrow()
		toggle.props.on_toggle()
		assert.deepEqual(fixture.adapter.calls, ["powered:true", "powered:true"])

		fixture.bluetooth.isPowered = true
		toggle.props.on_arrow()
		toggle.props.on_toggle()
		assert.deepEqual(fixture.adapter.calls.slice(2), ["powered:false"])

		const failure = new Error("rfkill")
		fixture.adapter.fail = failure
		toggle.props.on_toggle()
		assert.deepEqual(log.errors, [
			["bluetooth.power: Failed to change power", failure],
		])

		fixture.bluetooth.emit("adapter-removed", fixture.adapter)
		fixture.bluetooth.adapters.pop()
		toggle.props.on_toggle()
		assert.equal(fixture.adapter.calls.length, 4)
	} finally {
		log.restore()
	}
})

test("bluetooth entries connect, disconnect and unpair by mouse button", async (t) => {
	const fixture = await bluetooth_fixture()
	const log = await capture_errors(t)
	try {
		const device = bluetooth_device()
		fixture.add_devices(device)
		const entry = () =>
			find(
				fixture.Bluetooth.Selector(),
				(node) => node.type === "button" && "tooltipText" in node.props,
			)
		assert.equal(press(entry(), 1), 1)

		device.connected = true
		press(entry(), 1)
		assert.deepEqual(device.calls, [
			"trust:true",
			"connect",
			"finish:connect-result",
			"disconnect",
			"finish:disconnect-result",
		])
		assert.equal(device.trusted, true)

		const finish = new Error("finish")
		device.finish_failure = finish
		press(entry(), 1)
		device.connected = false
		press(entry(), 1)
		device.finish_failure = null

		const start = new Error("start")
		device.start_failure = start
		press(entry(), 1)
		device.connected = true
		press(entry(), 1)
		assert.deepEqual(log.errors, [
			["bluetooth.device: Failed to disconnect", finish],
			["bluetooth.device: Failed to connect", finish],
			["bluetooth.device: Failed to start connection", start],
			["bluetooth.device: Failed to start disconnect", start],
		])

		log.errors.length = 0
		assert.equal(press(entry(), 2), 1)

		await tick()
		device.paired = false
		press(entry(), 2)
		assert.equal(fixture.exec.length, 1)

		device.paired = true
		const unpair = new Error("unpair")
		fixture.fail_exec(unpair)
		press(entry(), 2)
		await tick()
		assert.equal(press(entry(), 3), 1)
		assert.deepEqual(fixture.exec, [
			["/org/bluez/hci1", "RemoveDevice", "/org/bluez/hci1/dev_AA_BB"],
			["/org/bluez/hci1", "RemoveDevice", "/org/bluez/hci1/dev_AA_BB"],
		])
		assert.deepEqual(log.errors, [
			["bluetooth.device: Failed to unpair", unpair],
		])
	} finally {
		log.restore()
	}
})

test("bluetooth reports missing adapter and device paths without a D-Bus call", async (t) => {
	const fixture = await bluetooth_fixture()
	const log = await capture_errors(t)
	try {
		let adapter_path = ""
		let device_path = "/org/bluez/hci1/dev_AA_BB"
		const device = bluetooth_device({
			get_property(key, value) {
				value.path = key === "adapter" ? adapter_path : device_path
			},
		})
		fixture.add_devices(device)
		const entry = find(
			fixture.Bluetooth.Selector(),
			(node) => node.type === "button" && "tooltipText" in node.props,
		)

		press(entry, 2)
		await tick()
		adapter_path = "/org/bluez/hci1"
		device_path = ""
		press(entry, 2)
		await tick()
		assert.deepEqual(fixture.exec, [])
		assert.deepEqual(
			log.errors.map(([tag, error]) => [tag, (error as Error).message]),
			[
				["bluetooth.device: Failed to unpair", "Missing Bluetooth object path"],
				["bluetooth.device: Failed to unpair", "Missing Bluetooth object path"],
			],
		)
	} finally {
		log.restore()
	}
})

test("a remote prompt replacement clears the previous PIN", async () => {
	const fixture = await bluetooth_fixture()
	const entry = find(
		fixture.Bluetooth.Window(),
		(node) => node.type === "entry",
	)
	fixture.set_prompt({ kind: "pin", device: "AA" })
	entry.text = "123"
	entry.emit("notify::text")
	assert.equal(entry.text, "123")

	fixture.set_prompt({ kind: "pin", device: "BB" })
	assert.equal(entry.text, "")

	entry.text = "456"
	entry.emit("notify::text")
	fixture.set_prompt(null)
	assert.equal(entry.text, "")
})

test("an unpaired entry pairs over D-Bus, then trusts and connects", async () => {
	const fixture = await bluetooth_fixture()
	const device = bluetooth_device({ paired: false })
	fixture.add_devices(device)
	const entry = find(
		fixture.Bluetooth.Selector(),
		(node) => node.type === "button" && "tooltipText" in node.props,
	)

	press(entry, 1)
	press(entry, 1)
	assert.deepEqual(fixture.pairings, ["AA:BB"])
	assert.deepEqual(device.calls, [])

	await fixture.settle_pairing({ ok: true, value: undefined })
	assert.deepEqual(device.calls, [
		"trust:true",
		"connect",
		"finish:connect-result",
	])
	assert.equal(device.trusted, true)
	assert.deepEqual(fixture.notifications, [])
})

test("pairing suppresses only repeat clicks on the same address and reports a busy agent", async (t) => {
	const fixture = await bluetooth_fixture()
	t.after(fixture.dispose)
	const log = await capture_errors(t)
	t.after(log.restore)
	const headset = bluetooth_device({ paired: false })
	const keyboard = bluetooth_device({
		name: "Keyboard",
		address: "CC:DD",
		paired: false,
	})
	fixture.add_devices(headset, keyboard)
	const [first, second] = nodes(fixture.Bluetooth.Selector(), "button").filter(
		(node) => node.tooltipText === "Pair this device",
	)

	press(first, 1)
	press(second, 1)
	await tick()
	press(first, 1)
	assert.deepEqual(fixture.pairings, ["AA:BB", "CC:DD"])
	assert.equal(fixture.notifications.length, 1)
	assert.equal(fixture.notifications[0].summary, "Could not pair Keyboard")
	assert.equal(
		fixture.notifications[0].body,
		"Bluetooth pairing is already in progress",
	)
	assert.deepEqual(keyboard.calls, [])

	await fixture.settle_pairing(result.ok(undefined))
	assert.equal(headset.trusted, true)
	press(second, 1)
	await fixture.settle_pairing(result.ok(undefined))
	assert.equal(keyboard.trusted, true)
})

test("failed delivery of a pairing diagnostic is logged separately", async (t) => {
	const error = new Error("unavailable")
	const fixture = await bluetooth_fixture({ notification_error: error })
	const log = await capture_errors(t)
	try {
		fixture.add_devices(bluetooth_device({ paired: false }))
		press(
			find(
				fixture.Bluetooth.Selector(),
				(node) => node.type === "button" && "tooltipText" in node.props,
			),
			1,
		)
		await fixture.settle_pairing({ ok: false, err: new Error("pair failed") })
		await tick()
		assert.deepEqual(log.errors.at(-1), [
			"bluetooth.device: Failed to report pairing failure",
			error,
		])
	} finally {
		log.restore()
	}
})

test("a pairing that fails is reported with the BlueZ reason alone", async (t) => {
	const fixture = await bluetooth_fixture()
	const log = await capture_errors(t)
	try {
		const device = bluetooth_device({ paired: false, name: "Keyboard" })
		fixture.add_devices(device)
		press(
			find(
				fixture.Bluetooth.Selector(),
				(node) => node.type === "button" && "tooltipText" in node.props,
			),
			1,
		)

		const failure = new Error(
			"Gio.IOErrorEnum: GDBus.Error:org.bluez.Error.AuthenticationFailed: Authentication Failed",
		)
		await fixture.settle_pairing({ ok: false, err: failure })
		assert.deepEqual(device.calls, [])
		assert.equal(device.trusted, false)
		assert.deepEqual(log.errors, [
			["bluetooth.device: Failed to pair", failure],
		])
		assert.deepEqual(fixture.notifications, [
			{
				app_name: "Bluetooth",
				summary: "Could not pair Keyboard",
				body: "Authentication Failed",
				urgency: "critical",
			},
		])
	} finally {
		log.restore()
	}
})

test("bluetooth entries list paired first with paired battery details", async () => {
	const fixture = await bluetooth_fixture()
	fixture.add_devices(
		bluetooth_device({ name: "", address: "11", paired: false }),
		bluetooth_device({ name: "  ", address: "22", batteryPercentage: -1 }),
		bluetooth_device({ name: "Keyboard", connected: true }),
		bluetooth_device({ name: null, address: "33", connecting: true }),
		bluetooth_device({ name: "Mouse", batteryPercentage: undefined }),
	)

	const tree = fixture.Bluetooth.Selector()
	const entries = nodes(tree).filter(
		(node) =>
			node.type === "button" &&
			nodes(node).some((child) => child.cssClasses?.includes("bluetooth-item")),
	)
	assert.deepEqual(
		nodes(tree).filter((node) => node.cssClasses?.includes("section-title")),
		[],
	)

	const labels = entries.map((entry) =>
		nodes(entry, "label").map((node) => node.label),
	)
	assert.deepEqual(labels, [
		["Keyboard", "46%"],
		["Mouse", "Paired"],
		["22", "Paired"],
		["33", "46%"],
		["11", ""],
	])
	assert.deepEqual(
		entries.map((entry) => [entry.cssClasses.join(" "), entry.tooltipText]),
		[
			["active", "Middle click to forget device"],
			["", "Middle click to forget device"],
			["", "Middle click to forget device"],
			["", "Middle click to forget device"],
			["", "Pair this device"],
		],
	)

	const details = entries.map(
		(entry) =>
			find(entry, (node) => node.cssClasses?.includes("device-detail")).visible,
	)
	assert.deepEqual(details, [true, true, true, true, false])
	assert.ok(
		entries.every(
			(entry) =>
				find(entry, (node) => node.cssClasses?.includes("device-detail"))
					.valign === 3,
		),
	)
	assert.equal(
		find(entries[3], (node) => node.type === "spinner").visible,
		true,
	)
	assert.equal(
		find(entries[0], (node) => node.type === "image").iconName,
		"audio-headset-symbolic",
	)
})

test("bluetooth tags react to pairing and preserve connection and battery details", async () => {
	const fixture = await bluetooth_fixture()
	const device = bluetooth_device({
		paired: false,
		batteryPercentage: undefined,
	})
	fixture.add_devices(device)
	const tree = fixture.Bluetooth.Selector()
	const name = find(tree, (node) => node.label === "Headset")
	device.name = "  "
	device.emit("notify::name")
	assert.equal(name.label, "AA:BB")
	device.address = "CC:DD"
	device.emit("notify::address")
	assert.equal(name.label, "CC:DD")
	device.name = "Speaker"
	device.emit("notify::name")
	assert.equal(name.label, "Speaker")

	const detail = find(tree, (node) =>
		node.cssClasses?.includes("device-detail"),
	)
	assert.equal(detail.visible, false)
	assert.equal(detail.label, "")

	device.paired = true
	device.emit("notify::paired")
	assert.equal(detail.visible, true)
	assert.equal(detail.label, "Paired")

	device.connected = true
	device.emit("notify::connected")
	assert.equal(detail.label, "Connected")

	device.batteryPercentage = 0
	device.emit("notify::battery-percentage")
	assert.equal(detail.label, "0%")

	device.batteryPercentage = 1
	device.emit("notify::battery-percentage")
	assert.equal(detail.label, "100%")

	device.paired = false
	device.emit("notify::paired")
	assert.equal(detail.visible, false)
	assert.equal(detail.label, "")
})

test("the last Scan click wins while Bluetooth discovery is starting", async () => {
	for (const clicks of [2, 3]) {
		const fixture = await bluetooth_fixture()
		fixture.hold_scan()
		const scan = scan_button(fixture.Bluetooth.Selector())

		scan.emit("clicked")
		for (let index = 1; index < clicks; index++) scan.emit("clicked")
		assert.deepEqual(fixture.adapter.calls, ["start"])

		fixture.finish_scan()
		await tick()
		assert.deepEqual(
			fixture.adapter.calls,
			clicks === 2 ? ["start", "stop"] : ["start"],
		)
		assert.equal(fixture.adapter.discovering, clicks === 3)

		fixture.window(false)
		await tick()
		assert.deepEqual(fixture.adapter.calls, ["start", "stop"])
	}
})

test("a pending Bluetooth scan is stopped if its owner disappears before the reply", async () => {
	for (const cause of ["menu", "window", "cleanup", "adapter"]) {
		const fixture = await bluetooth_fixture()
		fixture.hold_scan()
		const scan = scan_button(fixture.Bluetooth.Selector())

		scan.emit("clicked")
		if (cause === "menu") fixture.open("other")
		if (cause === "window") fixture.window(false)
		if (cause === "cleanup") fixture.dispose()
		if (cause === "adapter")
			fixture.bluetooth.emit("adapter-removed", fixture.adapter)
		assert.deepEqual(fixture.adapter.calls, ["start"])

		fixture.finish_scan()
		await tick()
		assert.deepEqual(fixture.adapter.calls, ["start", "stop"])
	}
})

test("Scan restarts after discovery ends on the same Bluetooth adapter", async () => {
	const fixture = await bluetooth_fixture()
	const { adapter } = fixture
	const scan = scan_button(fixture.Bluetooth.Selector())
	scan.emit("clicked")
	await tick()
	adapter.set_powered(false)
	adapter.discovering = false
	adapter.emit("notify::discovering")
	adapter.set_powered(true)
	assert.equal(nodes(scan, "label")[0].label, "Scan")
	scan.emit("clicked")
	await tick()
	assert.deepEqual(adapter.calls, [
		"start",
		"powered:false",
		"powered:true",
		"start",
	])
	adapter.discovering = false
	scan.emit("clicked")
	await tick()
	assert.equal(adapter.calls.at(-1), "start")
	fixture.dispose()
	await tick()
	assert.equal(adapter.calls.at(-1), "stop")
	assert.equal(adapter.listeners.size, 0)
})

test("Bluetooth relinquishes a lost scan before another client starts one", async () => {
	for (const property of ["powered", "discovering"] as const) {
		const fixture = await bluetooth_fixture()
		const { adapter } = fixture
		const scan = scan_button(fixture.Bluetooth.Selector())
		scan.emit("clicked")
		await tick()
		adapter[property] = false
		adapter.emit(`notify::${property}`)
		adapter[property] = true
		adapter.emit(`notify::${property}`)
		fixture.window(false)
		fixture.dispose()
		await tick()
		assert.deepEqual(adapter.calls, ["start"], property)
	}
})

test("a late Bluetooth start reply cannot reclaim an ended scan", async () => {
	const fixture = await bluetooth_fixture()
	const { adapter } = fixture
	const scan = scan_button(fixture.Bluetooth.Selector())
	scan.emit("clicked")
	adapter.discovering = false
	adapter.emit("notify::discovering")
	fixture.window(false)
	await tick()
	assert.deepEqual(adapter.calls, ["start"])
	fixture.dispose()
})

test("bluetooth scans it started stop when the menu or window closes", async (t) => {
	const fixture = await bluetooth_fixture()
	const log = await capture_errors(t)
	try {
		const selector = fixture.Bluetooth.Selector()
		const scan = () => scan_button(selector)
		const label = () => find(scan(), (node) => node.type === "label").label
		assert.equal(label(), "Scan")

		fixture.adapter.powered = false
		scan().emit("clicked")
		await tick()
		assert.deepEqual(fixture.adapter.calls, ["powered:true", "start"])
		assert.equal(label(), "Cancel")

		fixture.open("wifi-selector")
		await tick()
		assert.deepEqual(fixture.adapter.calls.slice(2), ["stop"])

		fixture.open("bluetooth-selector")
		fixture.open("wifi-selector")
		assert.equal(fixture.adapter.calls.length, 3)

		scan().emit("clicked")
		await tick()
		fixture.window(true)
		fixture.window(false)
		await tick()
		assert.deepEqual(fixture.adapter.calls.slice(3), ["start", "stop"])

		fixture.adapter.discovering = true
		fixture.open("wifi-selector")
		assert.equal(fixture.adapter.calls.length, 5)

		scan().emit("clicked")
		await tick()
		assert.deepEqual(fixture.adapter.calls.slice(5), ["stop"])

		scan().emit("clicked")
		await tick()
		const failure = new Error("busy")
		fixture.adapter.fail = failure
		fixture.dispose()
		await tick()
		assert.deepEqual(fixture.adapter.calls.slice(6), ["start", "stop"])
		assert.deepEqual(log.errors, [
			["bluetooth.discovery: Failed to stop scan", failure],
		])

		fixture.bluetooth.emit("adapter-removed", fixture.adapter)
		fixture.bluetooth.adapters.pop()
		const empty = fixture.Bluetooth.Selector()
		assert.equal(
			find(empty, (node) => node.type === "placeholder").label,
			"No Device Found",
		)
	} finally {
		log.restore()
	}
})

class Variant {
	value: unknown

	constructor(value: unknown) {
		this.value = value
	}

	lookup_value(key: string) {
		if (key !== "mpris:length" || this.value === undefined) return null
		return { deepUnpack: () => this.value }
	}
}

const PLAYING = 0
const PAUSED = 1
const LOOP = { UNSUPPORTED: 0, NONE: 1, TRACK: 2, PLAYLIST: 3 }
const SHUFFLE = { UNSUPPORTED: 0, ON: 1, OFF: 2 }

const event_types = {
	BUTTON_PRESS: 1,
	BUTTON_RELEASE: 2,
	TOUCH_BEGIN: 3,
	TOUCH_END: 4,
	TOUCH_CANCEL: 5,
	GRAB_BROKEN: 6,
}

class fake_button_event {
	type: number
	button: number
	constructor(type: number, button: number) {
		this.type = type
		this.button = button
	}
	get_event_type() {
		return this.type
	}
	get_button() {
		return this.button
	}
}

class fake_touch_event {
	type: number
	primary: boolean
	constructor(type: number, primary: boolean) {
		this.type = type
		this.primary = primary
	}
	get_event_type() {
		return this.type
	}
	get_emulating_pointer() {
		return this.primary
	}
}

async function media_fixture({ scale = 100 } = {}) {
	const disposes: (() => void)[] = []
	const clock = fake_glib()
	const time = await load_module("lib/time.ts", {
		"gi://GLib": { default: clock.glib },
	})

	const { MediaPlayer: component } = await load_module(
		"widget/Bar/components/QuickSettings/components/MediaPlayer.tsx",
		{
			"ags/gtk4": {
				Gtk: {
					Align: { START: 1, CENTER: 3, END: 2 },
					Orientation: { VERTICAL: 1 },
					Image: "image",
					Overflow: { HIDDEN: 1 },
					EventControllerLegacy: "legacy",
					PropagationPhase: { CAPTURE: 1 },
				},
				Gdk: {
					EventType: event_types,
					ButtonEvent: fake_button_event,
					TouchEvent: fake_touch_event,
				},
			},
			ags: gnim,
			"ags/gtk4/jsx-runtime": create_jsx(),
			"$lib/time": time,
			"gi://AstalMpris": {
				default: {
					PlaybackStatus: { PLAYING, PAUSED },
					Loop: LOOP,
					Shuffle: SHUFFLE,
				},
			},
			"gi://GLib": {
				default: {
					ChecksumType: { SHA256: 1 },
					compute_checksum_for_string: (_kind, key) => key,
				},
			},
			"gi://Pango": { default: { EllipsizeMode: { END: 3 } } },
			"$lib/textures": {
				decode_size: (size: number) =>
					[32, 64, 128, 256, 512].find((step) => step >= size) ?? 512,
				create_texture_accessor: (uri: string, size: number, fit: string) =>
					gnim.createComputed(() => (uri ? `${uri}@${size}:${fit}` : null)),
			},
			"$shell/options": {
				scaled: (px: number) => gnim.createComputed(() => (px * scale) / 100),
			},
		},
	)
	return {
		MediaPlayer: (props) => {
			const mounted = mount(() => component(props))
			disposes.push(mounted.dispose)
			return mounted.tree
		},
		clock,
		dispose: () => disposes.forEach((dispose) => dispose()),
	}
}

function player(fields: Record<string, unknown> = {}) {
	let position = Number(fields.position ?? 30)
	const seek_writes: number[] = []
	const instance = emitter({
		fields: {
			title: "Song",
			artist: "Band",
			coverArt: "",
			artUrl: "",
			entry: "spotify",
			position,
			length: -1,
			metadata: new Variant(undefined),
			trackid: "/t/1",
			playbackStatus: PLAYING,
			loopStatus: LOOP.NONE,
			shuffleStatus: SHUFFLE.OFF,
			canControl: true,
			canGoNext: true,
			canGoPrevious: false,
			canSeek: true,
			calls: [] as string[],
			set_loop_status(status: number) {
				this.loopStatus = status
				instance.emit("notify::loop-status")
			},
			set_shuffle_status(status: number) {
				this.shuffleStatus = status
				instance.emit("notify::shuffle-status")
			},
			previous() {
				this.calls.push("previous")
			},
			play_pause() {
				this.calls.push("play_pause")
			},
			next() {
				this.calls.push("next")
			},
			...fields,
		},
	})
	Object.defineProperty(instance, "position", {
		get: () => position,
		set(value: number) {
			position = value
			seek_writes.push(value)
		},
	})
	return Object.assign(instance, {
		seek_writes,
		notify_position(value: number) {
			position = value
			instance.emit("notify::position")
		},
	})
}

function media_parts(root) {
	const buttons = nodes(root).filter((node) => node.type === "button")
	return {
		root,
		slider: find(root, (node) => node.type === "slider"),
		touch: (type: number, primary: boolean) =>
			find(root, (node) => node.type === "legacy").props.onEvent(
				null,
				new fake_touch_event(type, primary),
			),
		pointer: (type: number, button = 1) =>
			find(root, (node) => node.type === "legacy").props.onEvent(
				null,
				new fake_button_event(type, button),
			),
		position: find(root, (node) => node.cssClasses?.includes("position")),
		remaining: find(root, (node) => node.cssClasses?.includes("length")),
		cover: find(root, (node) => node.cssClasses?.includes("cover-art")),
		shuffle: buttons[0],
		previous: buttons[1],
		play: buttons[2],
		next: buttons[3],
		loop: buttons[4],
		icon: (button) => find(button, (node) => node.type === "image").iconName,
	}
}

test("media controls cycle loop and shuffle and forward transport", async () => {
	const fixture = await media_fixture()
	const p = player()
	const ui = media_parts(fixture.MediaPlayer({ player: p }))
	const loop_state = () => [
		ui.loop.cssClasses.join(" "),
		ui.loop.tooltipText,
		ui.icon(ui.loop),
	]
	assert.deepEqual(loop_state(), ["", "Loop: Disabled", icon.mpris.loop.none])

	ui.loop.emit("clicked")
	assert.equal(p.loopStatus, LOOP.PLAYLIST)
	assert.deepEqual(loop_state(), [
		"active",
		"Loop: Playlist",
		icon.mpris.loop.playlist,
	])

	ui.loop.emit("clicked")
	assert.equal(p.loopStatus, LOOP.TRACK)
	assert.deepEqual(loop_state(), [
		"active",
		"Loop: Track",
		icon.mpris.loop.track,
	])

	ui.loop.emit("clicked")
	assert.equal(p.loopStatus, LOOP.NONE)
	assert.equal(ui.loop.visible, true)

	p.loopStatus = LOOP.UNSUPPORTED
	p.emit("notify::loop-status")
	ui.loop.emit("clicked")
	assert.equal(p.loopStatus, LOOP.UNSUPPORTED)
	assert.deepEqual(loop_state(), ["", "Loop: Disabled", icon.mpris.loop.none])
	assert.equal(ui.loop.visible, false)

	assert.deepEqual(ui.shuffle.cssClasses, [])

	ui.shuffle.emit("clicked")
	assert.equal(p.shuffleStatus, SHUFFLE.ON)
	assert.deepEqual(ui.shuffle.cssClasses, ["active"])

	ui.shuffle.emit("clicked")
	assert.equal(p.shuffleStatus, SHUFFLE.OFF)
	assert.equal(ui.shuffle.visible, true)

	p.shuffleStatus = SHUFFLE.UNSUPPORTED
	p.emit("notify::shuffle-status")
	ui.shuffle.emit("clicked")
	assert.equal(p.shuffleStatus, SHUFFLE.UNSUPPORTED)
	assert.equal(ui.shuffle.visible, false)

	assert.equal(ui.icon(ui.play), icon.mpris.playing)

	p.playbackStatus = PAUSED
	p.emit("notify::playback-status")
	assert.equal(ui.icon(ui.play), icon.mpris.paused)
	ui.previous.emit("clicked")
	ui.play.emit("clicked")
	ui.next.emit("clicked")
	assert.deepEqual(p.calls, ["previous", "play_pause", "next"])
	assert.deepEqual(
		[ui.previous.visible, ui.play.visible, ui.next.visible],
		[false, true, true],
	)

	const labels = nodes(ui.root)
		.filter((node) => node.type === "label")
		.map((node) => node.label)
	assert.deepEqual(labels.slice(0, 2), ["Song", "Band"])

	p.title = ""
	p.artist = ""
	p.entry = ""
	p.emit("notify::title")
	p.emit("notify::artist")
	p.emit("notify::entry")
	const fallback = nodes(ui.root).filter((node) => node.type === "label")
	assert.deepEqual(
		fallback.slice(0, 2).map((node) => node.label),
		["Untitled", "Unknown Artist"],
	)
	assert.equal(
		find(
			ui.root,
			(node) => node.type === "image" && node.iconName !== undefined,
		).iconName,
		icon.fallback.audio,
	)
})

test("media length prefers the longest report and is remembered per track", async () => {
	const fixture = await media_fixture()
	const p = player({ length: 100, metadata: new Variant(250_000_000) })
	const ui = media_parts(fixture.MediaPlayer({ player: p }))
	assert.equal(ui.slider.tooltipText, "Duration: 4:10")
	assert.equal(ui.slider.visible, true)
	assert.equal(ui.remaining.label, "3:40")
	assert.equal(ui.position.label, "0:30")
	p.length = 300
	p.metadata = new Variant(100_000_000)
	p.emit("notify::metadata")
	assert.equal(ui.slider.tooltipText, "Duration: 5:00")
	assert.equal(ui.remaining.label, "4:30")
	p.length = 100
	p.metadata = new Variant(250_000_000)
	p.emit("notify::metadata")
	assert.equal(ui.slider.tooltipText, "Duration: 4:10")

	p.notify_position(-1)
	assert.equal(ui.position.label, "0:00")
	assert.equal(ui.remaining.label, "4:10")

	p.notify_position(30)
	assert.equal(ui.slider.value, 30 / 250)
	assert.equal(ui.slider.sensitive, true)

	p.length = -1
	p.metadata = new Variant(undefined)
	p.emit("notify::metadata")
	assert.equal(ui.slider.tooltipText, "Duration: 4:10")

	p.trackid = "/t/2"
	p.metadata = new Variant(undefined)
	p.emit("notify::metadata")
	assert.equal(ui.slider.tooltipText, "Duration unavailable")
	assert.deepEqual(
		[
			ui.slider.visible,
			ui.position.visible,
			ui.remaining.visible,
			ui.slider.sensitive,
			ui.slider.value,
		],
		[false, false, false, false, 0],
	)

	p.metadata = new Variant("bogus")
	p.emit("notify::metadata")
	assert.equal(ui.slider.tooltipText, "Duration unavailable")

	p.trackid = "/t/1"
	p.metadata = new Variant(undefined)
	p.emit("notify::metadata")
	assert.equal(ui.slider.tooltipText, "Duration: 4:10")

	p.canSeek = false
	p.emit("notify::can-seek")
	assert.equal(ui.slider.sensitive, false)

	const again = media_parts(
		fixture.MediaPlayer({ player: player({ length: -1 }) }),
	)
	assert.equal(again.slider.tooltipText, "Duration: 4:10")

	const fresh = media_parts(
		fixture.MediaPlayer({ player: player({ trackid: "/t/9", length: 60 }) }),
	)
	assert.equal(fresh.slider.tooltipText, "Duration: 1:00")

	p.notify_position(400)
	assert.equal(ui.slider.value, 1)
	assert.equal(ui.remaining.label, "0:00")

	p.notify_position(-5)
	assert.equal(ui.slider.value, 0)
})

test("a mounted player keeps its duration when another player fills the track cache", async (t) => {
	const fixture = await media_fixture()
	t.after(fixture.dispose)
	const podcast = player({
		busName: "podcast",
		playbackStatus: PAUSED,
		length: 600,
	})
	const ui = media_parts(fixture.MediaPlayer({ player: podcast }))
	const music = player({ busName: "music", length: 120 })
	fixture.MediaPlayer({ player: music })
	for (let index = 2; index <= 64; index++) {
		music.trackid = `/t/${index}`
		music.metadata = new Variant(undefined)
		music.emit("notify::metadata")
	}

	podcast.length = -1
	podcast.metadata = new Variant(undefined)
	podcast.emit("notify::metadata")
	assert.equal(ui.slider.visible, true)
	assert.equal(ui.slider.tooltipText, "Duration: 10:00")
	assert.equal(ui.position.visible, true)
	assert.equal(ui.remaining.visible, true)
	assert.equal(ui.remaining.label, "9:30")

	podcast.trackid = "/next"
	podcast.metadata = new Variant(undefined)
	podcast.emit("notify::metadata")
	assert.equal(ui.slider.visible, false)
})

test("media cover art prefers the art url and keeps its place without a texture", async () => {
	const fixture = await media_fixture()
	const p = player({
		artUrl: "file:///cover.png",
		coverArt: "file:///cover.png",
	})
	const ui = media_parts(fixture.MediaPlayer({ player: p }))
	assert.equal(ui.cover.type, "image")
	assert.equal(ui.cover.pixelSize, 100)
	assert.equal(ui.cover.props.overflow, 1)
	assert.equal(ui.cover.paintable, "file:///cover.png@256:contain")
	assert.deepEqual(ui.cover.cssClasses, ["cover-art"])

	p.artUrl = "https://art"
	p.emit("notify::art-url")
	assert.equal(ui.cover.paintable, "https://art@256:contain")

	p.artUrl = ""
	p.emit("notify::art-url")
	assert.deepEqual(ui.cover.cssClasses, ["cover-art", "empty"])
	assert.notEqual(ui.cover.visible, false)
	assert.equal(ui.cover.widthRequest, 100)
	assert.equal(ui.cover.heightRequest, 100)
})

test(
	"native media artwork stays square, rounded and aspect-fitted with anchored controls",
	{ skip: !has_gtk_test_tools() || !available("sass") },
	async () => {
		const compiled = compile_styles()
		const properties = [
			"class",
			"orientation",
			"halign",
			"valign",
			"hexpand",
			"vexpand",
			"visible",
			"sensitive",
			"label",
			"wrap",
			"ellipsize",
			"lines",
			"maxWidthChars",
			"pixelSize",
			"widthRequest",
			"heightRequest",
			"overflow",
			"iconName",
		]

		function layout(node) {
			return {
				type: node.type,
				props: Object.fromEntries(
					properties
						.filter((key) => node.props[key] !== undefined)
						.map((key) => [key, read(node.props[key])]),
				),
				children: node.children
					.filter((child) => child.type !== "legacy")
					.map(layout),
			}
		}

		const layouts: { size: number; root: ReturnType<typeof layout> }[] = []
		const dimensions = [
			[256, 256],
			[512, 288],
			[288, 512],
			[1024, 768],
			[768, 1024],
			[1, 1],
			[2, 1],
			[1, 2],
			[64, 64],
			[8192, 1],
			[1, 8192],
			[4096, 2160],
			[2160, 4096],
			[4096, 4096],
		]

		for (const scale of [100, 150, 200]) {
			const fixture = await media_fixture({ scale })
			const root = fixture.MediaPlayer({
				player: player({ artUrl: "/cover", length: 180 }),
			})
			layouts.push({ size: scale, root: layout(root) })
			fixture.dispose()
		}

		const script = `
imports.gi.versions.Gtk = "4.0"
const { Gtk, Gdk, Gsk, GLib } = imports.gi
Gtk.init()
const css = new Gtk.CssProvider()
css.load_from_string(${JSON.stringify(compiled)} + "\\n* { --font-name: Sans; --font-size: 12px; --fg: white; --bg: #222; --widget-bg: rgba(255,255,255,0.06); --border-width: 1px; --border-color: #555; --padding: 8px; --spacing: 6px; --radius: 12px; --scale: 1; --transition: 0ms; }")
Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css, 600)
function build(node) {
    let widget
    if (node.type === "slider") {
        widget = Gtk.Scale.new_with_range(Gtk.Orientation.HORIZONTAL, 0, 1, 0.01)
        widget.set_draw_value(false)
    } else {
        const constructors = { box: Gtk.Box, image: Gtk.Image, label: Gtk.Label, button: Gtk.Button }
        widget = new constructors[node.type]()
    }
    for (const [key, original] of Object.entries(node.props)) {
        if (key === "class") widget.set_css_classes(original.split(" ").filter(Boolean))
        else {
            widget.set_property(key.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase()), original)
        }
    }
    for (const child of node.children) {
        if (node.type === "box") widget.append(build(child))
        else widget.set_child(build(child))
    }
    return widget
}
function settle() {
    const loop = new GLib.MainLoop(null, false)
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => { loop.quit(); return GLib.SOURCE_REMOVE })
    loop.run()
}
function check(value, message) { if (!value) throw new Error(message) }
let checked = 0
for (const {size, root} of ${JSON.stringify(layouts)}) {
    const widget = build(root)
    const cover = widget.get_first_child()
    const metadata = widget.get_last_child()
    const artist = metadata.get_first_child().get_next_sibling()
    const media = new Gtk.Box({ css_classes: ["media"] })
    media.append(widget)
    const quicksettings = new Gtk.Box({ css_classes: ["quicksettings"] })
    quicksettings.append(media)
    const window = new Gtk.Window({ name: "quicksettings", default_width: 800, child: quicksettings })
    window.present()
    let initial
    for (const [width, height] of ${JSON.stringify(dimensions)}) {
        const bytes = new Uint8Array(width * height * 4)
        bytes.fill(255)
        const texture = Gdk.MemoryTexture.new(width, height, Gdk.MemoryFormat.R8G8B8A8, bytes, width * 4)
        cover.set_from_paintable(texture)
        settle()
        check(cover.get_width() === size && cover.get_height() === size, "Artwork escaped its square: " + size + " " + cover.get_width() + "x" + cover.get_height())
        const geometry = [widget.get_height(), metadata.get_width(), metadata.get_height(), artist.get_height()]
        if (!initial) initial = geometry
        check(JSON.stringify(geometry) === JSON.stringify(initial), "Artwork ratio changed the text/control layout: " + geometry + " vs " + initial)
        const [cover_inside, cover_bounds] = cover.compute_bounds(widget)
        const [title_inside, title_bounds] = metadata.get_first_child().compute_bounds(widget)
        const [controls_inside, controls_bounds] = metadata.get_last_child().compute_bounds(widget)
        check(cover_inside && title_inside && controls_inside, "Player bounds are unavailable")
        check(Math.abs(title_bounds.get_y() - cover_bounds.get_y()) < 0.01, "Title lost its top anchor")
        check(Math.abs(controls_bounds.get_y() + controls_bounds.get_height() - cover_bounds.get_y() - cover_bounds.get_height()) < 0.01, "Controls lost their bottom anchor")
        const snapshot = new Gtk.Snapshot()
        Gtk.WidgetPaintable.new(cover).snapshot(snapshot, size, size)
        let textures = 0
        let rounded = false
        function visit(node) {
            if (!node) return
            check(node.get_node_type() !== Gsk.RenderNodeType.BLUR_NODE, "Artwork was blurred")
            if (node.get_node_type() === Gsk.RenderNodeType.ROUNDED_CLIP_NODE) rounded = true
            if (node.get_node_type() === Gsk.RenderNodeType.TEXTURE_NODE || node.get_node_type() === Gsk.RenderNodeType.TEXTURE_SCALE_NODE) {
                const bounds = node.get_bounds()
                check(Math.abs((bounds.get_width() / bounds.get_height()) / (width / height) - 1) < 0.01, "Artwork was stretched or cropped")
                check(bounds.get_width() <= size && bounds.get_height() <= size, "Artwork overflowed")
                check(Math.abs(Math.max(bounds.get_width(), bounds.get_height()) - size) < 0.01, "Artwork did not fill the square along its long edge")
                check(node.get_texture() === texture, "Artwork was replaced by a pre-blurred or padded texture")
                textures++
            }
            if (typeof node.get_n_children === "function") {
                for (let i = 0; i < node.get_n_children(); i++) visit(node.get_child(i))
            } else if (typeof node.get_child === "function") visit(node.get_child())
        }
        visit(snapshot.to_node())
        check(textures === 1, "Artwork did not render exactly once: " + textures)
        check(cover.get_overflow() === Gtk.Overflow.HIDDEN, "Artwork frame no longer clips its corners")
        if (width === height) check(rounded, "Square artwork pixels were not clipped to rounded corners: " + size + " " + width + "x" + height)
        checked++
    }
    window.destroy()
}
print(checked)
`

		const run = spawnSync("xvfb-run", xvfb_args("gjs", "-c", script), {
			encoding: "utf8",
			timeout: 30000,
			env: {
				...process.env,
				GDK_BACKEND: "x11",
				GTK_A11Y: "none",
				GSK_RENDERER: "cairo",
			},
		})
		assert.equal(run.status, 0, run.stdout + run.stderr)
		assert.doesNotMatch(
			run.stderr,
			/Gtk-(?:WARNING|CRITICAL)|Gjs-CRITICAL|Theme parser error/,
		)
		assert.equal(Number(run.stdout.trim()), layouts.length * dimensions.length)
	},
)

test("dragging the media slider seeks once, on release", async () => {
	const fixture = await media_fixture()
	const p = player({ length: 200 })
	const ui = media_parts(fixture.MediaPlayer({ player: p }))
	const { BUTTON_PRESS, BUTTON_RELEASE, GRAB_BROKEN } = event_types

	assert.equal(ui.pointer(BUTTON_PRESS), false)
	ui.slider.emit("change-value", 0, 0.5)
	fixture.clock.run(60)
	ui.slider.emit("change-value", 0, 1)
	fixture.clock.run(2000)
	p.notify_position(199)
	assert.equal(ui.slider.value, 1)
	assert.deepEqual(p.seek_writes, [])

	ui.slider.emit("change-value", 0, 0.8)
	ui.pointer(BUTTON_PRESS, 3)
	ui.pointer(BUTTON_RELEASE, 3)
	fixture.clock.run(60)
	assert.deepEqual(p.seek_writes, [])
	assert.equal(ui.pointer(BUTTON_RELEASE), false)
	fixture.clock.run(60)
	assert.deepEqual(p.seek_writes, [160])

	ui.pointer(BUTTON_PRESS)
	fixture.clock.run(3000)
	ui.pointer(BUTTON_RELEASE)
	fixture.clock.run(60)
	assert.deepEqual(p.seek_writes, [160])

	fixture.clock.run(1500)
	ui.pointer(BUTTON_PRESS)
	ui.pointer(BUTTON_RELEASE)
	fixture.clock.run(60)
	assert.deepEqual(p.seek_writes, [160])

	ui.pointer(BUTTON_PRESS)
	ui.slider.emit("change-value", 0, 0.3)
	ui.pointer(GRAB_BROKEN)
	fixture.clock.run(60)
	assert.deepEqual(p.seek_writes, [160, 60])

	ui.touch(event_types.TOUCH_BEGIN, true)
	ui.slider.emit("change-value", 0, 0.6)
	ui.touch(event_types.TOUCH_BEGIN, false)
	ui.touch(event_types.TOUCH_END, false)
	fixture.clock.run(60)
	assert.deepEqual(p.seek_writes, [160, 60])
	ui.touch(event_types.TOUCH_END, true)
	fixture.clock.run(60)
	assert.deepEqual(p.seek_writes, [160, 60, 120])
	fixture.dispose()
	assert.equal(fixture.clock.sources.size, 0)
})

test("media seeking debounces and holds the dragged position until it settles", async () => {
	const fixture = await media_fixture()
	const p = player({ length: 200 })
	const ui = media_parts(fixture.MediaPlayer({ player: p }))
	ui.slider.emit("change-value", 0, 0.4)
	ui.slider.emit("change-value", 0, 0.7)
	assert.equal(ui.slider.value, 0.7)
	assert.deepEqual(p.seek_writes, [])

	p.notify_position(45)
	assert.equal(ui.slider.value, 0.7)
	assert.deepEqual(p.seek_writes, [])
	fixture.clock.run(60)
	assert.deepEqual(p.seek_writes, [140])
	assert.equal(ui.slider.value, 0.7)

	p.emit("notify::position")
	p.notify_position(80)
	assert.equal(ui.slider.value, 0.4)
	assert.equal(
		[...fixture.clock.sources.values()].some((source) => source.ms === 1500),
		false,
	)

	ui.slider.emit("change-value", 0, 0.25)
	fixture.clock.run(60)
	assert.deepEqual(p.seek_writes, [140, 50])
	p.notify_position(80)
	assert.equal(ui.slider.value, 0.25)
	fixture.clock.run(1500)
	assert.equal(ui.slider.value, 0.4)

	ui.slider.emit("change-value", 0, 0.9)
	p.trackid = "/t/2"
	p.metadata = new Variant(undefined)
	p.emit("notify::metadata")
	assert.equal(ui.slider.value, 0.4)
	fixture.clock.run(60)
	assert.deepEqual(p.seek_writes, [140, 50])

	fixture.dispose()
	assert.equal(fixture.clock.sources.size, 0)
})

async function power_fixture({ asus = false, in_path = true } = {}) {
	const disposes: (() => void)[] = []
	const watcher_callbacks: { appear: () => void; vanish: () => void }[] = []
	const unwatched: number[] = []
	const shutdown: (() => void)[] = []
	const window_toggles: ((visible: boolean) => void)[] = []
	const launched: string[][] = []
	const inhibits: string[] = []
	let launch_failure: Error | null = null
	let programs = true

	const asusctl = emitter({
		fields: {
			available: asus,
			profile: "Quiet",
			profiles: ["Quiet", "Balanced", "Performance"],
			mode: "Integrated",
			selected: [] as string[],
			refreshes: 0,
			failure: null as Error | null,
			async refresh() {
				this.refreshes++
				return this.failure ? result.err(this.failure) : result.ok(undefined)
			},
			async set_profile(profile: string) {
				this.selected.push(profile)
				return this.failure ? result.err(this.failure) : result.ok(undefined)
			},
		},
	})

	const daemon = {
		construct_failure: null as Error | null,
		version: "0.21" as string | (() => string),
		profiles: ["power-saver", "balanced", "performance"] as
			string[] | (() => string[]),
		activeProfile: "balanced",
		selected: [] as string[],
		select_failure: null as Error | null,
		handlers: new Map<number, { signal: string; notify: () => void }>(),
		serial: 0,
	}

	class PowerProfilesService {
		constructor() {
			if (daemon.construct_failure) throw daemon.construct_failure
		}

		get activeProfile() {
			return daemon.activeProfile
		}

		get_version() {
			return typeof daemon.version === "function"
				? daemon.version()
				: daemon.version
		}

		get_profiles() {
			const profiles =
				typeof daemon.profiles === "function"
					? daemon.profiles()
					: daemon.profiles
			return profiles.map((profile) => ({ profile }))
		}

		set_active_profile(profile: string) {
			if (daemon.select_failure) throw daemon.select_failure
			daemon.selected.push(profile)
			daemon.activeProfile = profile
			for (const handler of daemon.handlers.values())
				if (handler.signal === "notify::active-profile") handler.notify()
		}

		connect(signal: string, notify: () => void) {
			daemon.handlers.set(++daemon.serial, { signal, notify })
			return daemon.serial
		}

		disconnect(id: number) {
			assert.ok(daemon.handlers.delete(id))
		}
	}

	const { PowerProfiles: component } = await load_module(
		"widget/Bar/components/QuickSettings/components/PowerProfiles.tsx",
		{
			"$lib/app": {
				default: {
					connect: on_shutdown(shutdown),
				},
			},
			"ags/gtk4": { Gtk: { Orientation: { VERTICAL: 1 }, Separator: "sep" } },
			"ags/gtk4/jsx-runtime": create_jsx(),
			ags: gnim,
			"gi://AstalPowerProfiles": {
				default: { PowerProfiles: PowerProfilesService },
			},
			"gi://Gio": {
				default: {
					BusType: { SYSTEM: 0 },
					BusNameWatcherFlags: { NONE: 0 },
					bus_watch_name: (_bus, name, _flags, appear, vanish) => {
						assert.equal(name, "org.freedesktop.UPower.PowerProfiles")
						watcher_callbacks.push({ appear, vanish })
						return 42
					},
					bus_unwatch_name: (id: number) => unwatched.push(id),
				},
			},
			"widget/Bar/components/QuickSettings/components/SubmenuControls": {
				ToggleButton: (props) => create_jsx().jsx("toggle", props),
				Menu: (props) =>
					create_jsx().jsx("menu", {
						...props,
						children: [props.header_child, props.children],
					}),
				SettingsRow: (props) =>
					create_jsx().jsx("settings", { onClicked: props.on_clicked }),
			},
			"widget/shared/Placeholder": {
				Placeholder: (props) => create_jsx().jsx("placeholder", props),
			},
			"$lib/app_launch": {
				launch_program: async (argv: string[]) => {
					launched.push(argv)
					return launch_failure
						? result.err(launch_failure)
						: result.ok(undefined)
				},
			},
			"$lib/notification_daemon": { notify_missing_programs: () => programs },
			"$lib/subprocess": { has_program: () => in_path },
			"$service/asusctl": { asusctl },
			"$service/sleep_inhibitor": {
				sleep_inhibitor: {
					inhibited: gnim.createState(false)[0],
					toggle: () => inhibits.push("toggle"),
				},
			},
			"$lib/windowing": {
				on_window_toggle: (_name, callback) => {
					window_toggles.push(callback)
					return () => {}
				},
			},
		},
	)

	function render(component: () => node) {
		const mounted = mount(component)
		disposes.push(mounted.dispose)
		return mounted.tree
	}
	const PowerProfiles = {
		Toggle: () => render(() => component.Toggle()),
		Selector: () => render(() => component.Selector()),
		State: {
			Power: () => render(() => component.State.Power()),
			Asus: () => render(() => component.State.Asus()),
		},
	}
	const toggle = () =>
		find(PowerProfiles.Toggle(), (node) => node.type === "toggle")
	const selector = () =>
		find(PowerProfiles.Selector(), (node) => node.type === "menu")
	return {
		PowerProfiles,
		asusctl,
		daemon,
		unwatched,
		shutdown,
		dispose: () => disposes.forEach((dispose) => dispose()),
		launched,
		inhibits,
		toggle,
		selector,
		profile_buttons: () =>
			nodes(selector())
				.filter(
					(node) =>
						node.type === "button" &&
						node.children.some((child) =>
							child.cssClasses?.includes("profile-item"),
						),
				)
				.map((button) => ({
					label: find(button, (node) => node.type === "label").label,
					icon: find(button, (node) => node.type === "image").iconName,
					click: () => button.emit("clicked"),
				})),
		window: (visible: boolean) => {
			for (const toggle of window_toggles) toggle(visible)
		},
		appear: () => watcher_callbacks[0].appear(),
		vanish: () => watcher_callbacks[0].vanish(),
		set_programs: (value: boolean) => {
			programs = value
		},
		fail_launch: (error: Error) => {
			launch_failure = error
		},
	}
}

test("power profiles daemon drives the toggle, selector and state icon", async (t) => {
	const fixture = await power_fixture()
	const log = await capture_errors(t)
	try {
		assert.equal(fixture.toggle().label, "No Provider")
		assert.equal(fixture.toggle().props.name, "missing-profile")
		assert.equal(
			fixture.selector().props.title,
			"Install asusctl or powerprofiles daemon",
		)

		fixture.appear()
		const header = find(fixture.selector(), (node) => node.type === "centerbox")
		assert.equal(header.end?.get_parent(), header)
		assert.equal(header.end.type, "button")
		header.end.emit("clicked")
		assert.deepEqual(fixture.inhibits, ["toggle"])
		const version = [...fixture.daemon.handlers.values()].find(
			(handler) => handler.signal === "notify::version",
		)
		assert.ok(version)

		const mounted = fixture.PowerProfiles.Toggle()
		const mounted_label = () =>
			find(mounted, (node) => node.type === "toggle").label
		assert.equal(mounted_label(), "Balanced")

		fixture.daemon.version = ""
		version.notify()
		assert.equal(mounted_label(), "No Provider")
		fixture.daemon.version = "0.22"
		version.notify()
		assert.equal(mounted_label(), "Balanced")

		const toggle = fixture.toggle()
		assert.equal(toggle.props.name, "profile-selector")
		assert.equal(toggle.label, "Balanced")
		assert.equal(toggle.icon_name, icon.powerprofile.balanced)
		assert.equal(toggle.active, false)

		const state = () =>
			find(fixture.PowerProfiles.State.Power(), (node) => node.type === "image")
		assert.equal(state().visible, false)

		toggle.props.on_toggle()
		assert.deepEqual(fixture.daemon.selected, ["power-saver"])
		assert.equal(toggle.label, "Power Saver")
		assert.equal(toggle.active, true)
		assert.equal(state().visible, true)
		assert.equal(state().iconName, icon.powerprofile["power-saver"])

		toggle.props.on_toggle()
		assert.deepEqual(fixture.daemon.selected, ["power-saver", "balanced"])

		const buttons = fixture.profile_buttons()
		assert.deepEqual(
			buttons.map(({ label, icon }) => [label, icon]),
			[
				["Power Saver", icon.powerprofile["power-saver"]],
				["Balanced", icon.powerprofile.balanced],
				["Performance", icon.powerprofile.performance],
			],
		)

		buttons[2].click()
		assert.equal(fixture.daemon.activeProfile, "performance")
		assert.equal(
			nodes(fixture.selector()).some((node) => node.type === "settings"),
			false,
		)

		const failure = new Error("denied")
		fixture.daemon.select_failure = failure
		buttons[0].click()
		assert.deepEqual(log.errors, [["power_profiles.select:", failure]])

		fixture.vanish()
		assert.equal(fixture.daemon.handlers.size, 0)
		assert.equal(fixture.toggle().label, "No Provider")

		fixture.shutdown.forEach((callback) => callback())
		assert.deepEqual(fixture.unwatched, [42])
	} finally {
		log.restore()
	}
})

test("power toggle profiles fall back to the available profiles", async (t) => {
	const fixture = await power_fixture()
	const log = await capture_errors(t)
	try {
		fixture.appear()
		fixture.daemon.profiles = ["performance", "eco"]
		fixture.daemon.activeProfile = "performance"
		const toggle = fixture.toggle()
		assert.equal(toggle.active, false)

		toggle.props.on_toggle()
		assert.equal(fixture.daemon.activeProfile, "eco")
		assert.equal(toggle.label, "Eco")

		fixture.daemon.profiles = ["performance"]
		assert.equal(fixture.toggle().props.on_toggle, undefined)

		fixture.daemon.profiles = ["balanced", "turbo-boost"]
		fixture.daemon.activeProfile = "balanced"
		fixture.toggle().props.on_toggle()
		assert.equal(fixture.daemon.activeProfile, "turbo-boost")
		assert.equal(fixture.toggle().label, "Turbo Boost")
		assert.equal(fixture.toggle().icon_name, icon.missing)

		const failure = new Error("dbus")
		fixture.daemon.profiles = () => {
			throw failure
		}
		assert.equal(fixture.toggle().props.on_toggle, undefined)
		assert.deepEqual(fixture.profile_buttons(), [])
		assert.deepEqual(
			log.errors.map(([tag]) => tag),
			Array(log.errors.length).fill("power_profiles.profiles:"),
		)
		assert.ok(log.errors.length > 0)
		assert.equal(log.errors[0][1], failure)
	} finally {
		log.restore()
	}
})

test("power profiles daemon failures leave no provider and are logged", async (t) => {
	const fixture = await power_fixture()
	const log = await capture_errors(t)
	try {
		const construct = new Error("no bus")
		fixture.daemon.construct_failure = construct
		fixture.appear()

		fixture.daemon.construct_failure = null
		const version = new Error("no version")
		fixture.daemon.version = () => {
			throw version
		}
		fixture.appear()
		assert.deepEqual(log.errors, [
			["power_profiles.connect:", construct],
			["power_profiles.version:", version],
		])
		assert.equal(fixture.daemon.handlers.size, 0)
		assert.equal(fixture.toggle().label, "No Provider")

		fixture.daemon.version = ""
		fixture.appear()
		assert.equal(fixture.toggle().label, "No Provider")

		fixture.daemon.version = "1"
		fixture.appear()
		assert.equal(fixture.toggle().label, "Balanced")

		fixture.daemon.version = () => {
			throw version
		}
		log.errors.length = 0
		const [handler] = fixture.daemon.handlers.values()
		handler.notify()
		assert.equal(fixture.toggle().label, "No Provider")
		assert.deepEqual(log.errors, [["power_profiles.provider:", version]])
	} finally {
		log.restore()
	}
})

test("asusctl takes precedence with its profiles, settings and mode icon", async (t) => {
	const fixture = await power_fixture({ asus: true })
	const log = await capture_errors(t)
	try {
		fixture.appear()
		const toggle = fixture.toggle()
		assert.equal(toggle.label, "Quiet")
		assert.equal(toggle.icon_name, icon.asusctl.profile.Quiet)
		assert.equal(toggle.active, true)

		toggle.props.on_toggle()
		fixture.asusctl.profile = "Balanced"
		fixture.asusctl.emit("notify::profile")
		toggle.props.on_toggle()
		assert.deepEqual(fixture.asusctl.selected, ["Balanced", "Quiet"])
		assert.deepEqual(
			fixture.profile_buttons().map(({ label }) => label),
			["Quiet", "Balanced", "Performance"],
		)

		const failure = new Error("asusd")
		fixture.asusctl.failure = failure
		fixture.profile_buttons()[2].click()
		await tick()

		const settings = () =>
			find(fixture.selector(), (node) => node.type === "settings")
		settings().emit("clicked")
		await tick()
		const launch = new Error("no rog")
		fixture.fail_launch(launch)
		settings().emit("clicked")
		await tick()

		fixture.set_programs(false)
		settings().emit("clicked")
		await tick()
		assert.deepEqual(fixture.launched, [
			["rog-control-center"],
			["rog-control-center"],
		])
		assert.deepEqual(log.errors, [
			["power_profiles.select:", failure],
			["power_profiles: Could not open settings", launch],
		])

		const mode = find(
			fixture.PowerProfiles.State.Asus(),
			(node) => node.type === "image",
		)
		assert.equal(mode.visible, true)
		assert.equal(mode.iconName, icon.asusctl.mode.Integrated)

		fixture.asusctl.mode = "Hybrid"
		fixture.asusctl.emit("notify::mode")
		assert.equal(mode.visible, false)

		fixture.asusctl.mode = "Unknown"
		fixture.asusctl.emit("notify::mode")
		assert.equal(mode.iconName, icon.missing)

		fixture.asusctl.available = false
		fixture.asusctl.emit("notify::available")
		fixture.asusctl.mode = "Integrated"
		fixture.asusctl.emit("notify::mode")
		assert.equal(mode.visible, false)
		assert.equal(fixture.toggle().label, "Balanced")
	} finally {
		log.restore()
	}
})

test("opening quicksettings refreshes asusctl only when it is installed", async (t) => {
	const log = await capture_errors(t)
	try {
		const installed = await power_fixture({ asus: true })
		installed.selector()
		installed.window(false)
		installed.window(true)
		await tick()
		assert.equal(installed.asusctl.refreshes, 1)

		const failure = new Error("asusd down")
		installed.asusctl.failure = failure
		installed.window(true)
		await tick()
		assert.deepEqual(log.errors, [["power_profiles.refresh:", failure]])

		const missing = await power_fixture({ in_path: false })
		missing.selector()
		missing.window(true)
		await tick()
		assert.equal(missing.asusctl.refreshes, 0)
	} finally {
		log.restore()
	}
})
