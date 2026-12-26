import assert from "node:assert/strict"
import test from "node:test"

import {
	capture_timer,
	create_jsx,
	emitter,
	gnim,
	mount,
	nodes,
	type fake_timer,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"

function endpoint(volume: number, icon: string) {
	return emitter({
		fields: {
			volume,
			mute: false,
			get_volume() {
				return this.volume
			},
			get_volume_icon: () => icon,
			get_mute() {
				return this.mute
			},
		},
	})
}

async function osd_fixture() {
	const speaker = endpoint(0.5, "speaker")
	const microphone = endpoint(0.2, "mic")
	const audio = emitter({
		fields: {
			get_default_speaker: () => speaker,
			get_default_microphone: () => microphone,
		},
	})
	const brightness = emitter({
		fields: { initialized: false, display: 0.4, kbd: 0.6 },
	})
	const timers: fake_timer[] = []
	const jsx = create_jsx()
	const module = await load_module("widget/OSD/index.tsx", {
		"$lib/app": { default: { name: "app" } },
		"ags/gtk4": {
			Astal: {
				Layer: { OVERLAY: 3 },
				Exclusivity: { IGNORE: 2 },
				Keymode: { NONE: 0 },
			},
			Gtk: {
				Orientation: { VERTICAL: 1 },
				AspectFrame: "aspect",
				ProgressBar: "progress",
			},
		},
		"ags/gtk4/jsx-runtime": jsx,
		"$lib/time": { timeout: capture_timer(timers) },
		ags: gnim,
		"gi://AstalWp": { default: { get_default: () => audio } },
		"widget/shared/PopupWindow": {
			PopupWindow: (props) => jsx.jsx("popup", props),
		},
		"$service/brightness": { brightness },
		"$lib/icons": {
			brightness_icon: (value, kind) => `${kind}:${value}`,
		},
		"$lib/windowing": { ignore_input: () => {} },
		"$shell/options": {
			default: {
				osd: { position: "bottom-center", dismiss: gnim.createState(1500)[0] },
			},
			scaled: (value) => value,
		},
	})

	const mounted = mount(() => module.OSD.Window())
	return { ...mounted, module, speaker, microphone, audio, brightness, timers }
}

test("the window is built once and renders the current content", async () => {
	const fixture = await osd_fixture()
	const window = fixture.tree
	assert.equal(fixture.module.OSD.Window(), window)
	assert.equal(window.props.name, "state-display")
	assert.equal(window.props.keymode, 0)
	assert.equal(window.props.layer, 3)
	assert.equal(window.props.layout, "bottom-center")

	const bar = nodes(window, "progress")[0]
	const image = nodes(window, "image")[0]
	fixture.speaker.volume = 1.4
	fixture.speaker.emit("notify::volume")
	assert.equal(bar.fraction, 1)
	assert.equal(bar.class, "percentage")
	assert.equal(image.iconName, "speaker")

	fixture.speaker.volume = Number.NaN
	fixture.speaker.mute = true
	fixture.speaker.emit("notify::mute")
	assert.equal(bar.fraction, 0)
	assert.equal(bar.class, "percentage muted")

	fixture.speaker.volume = -1
	fixture.speaker.emit("notify::volume")
	assert.equal(bar.fraction, 0)
	fixture.dispose()
})

test("volume changes reveal the OSD and restart the dismiss timer", async () => {
	const fixture = await osd_fixture()
	const image = nodes(fixture.tree, "image")[0]
	const bar = nodes(fixture.tree, "progress")[0]
	assert.equal(fixture.tree.visible, false)
	fixture.microphone.emit("notify::volume")
	assert.equal(fixture.tree.visible, true)
	assert.equal(image.iconName, "mic")
	assert.equal(bar.fraction, 0.2)
	assert.equal(fixture.timers[0].ms, 1500)

	fixture.speaker.emit("notify::volume")
	assert.equal(fixture.timers[0].cancelled, true)
	assert.equal(image.iconName, "speaker")
	assert.equal(bar.fraction, 0.5)
	fixture.timers[1].callback()
	assert.equal(fixture.tree.visible, false)
	fixture.dispose()
})

test("default audio proxies keep their watches as volume and mute change", async () => {
	const fixture = await osd_fixture()
	const image = nodes(fixture.tree, "image")[0]
	const bar = nodes(fixture.tree, "progress")[0]
	fixture.speaker.volume = 0.9
	fixture.speaker.get_volume_icon = () => "headset"
	fixture.speaker.emit("notify::volume")
	assert.equal(fixture.tree.visible, true)
	assert.equal(image.iconName, "headset")
	assert.equal(bar.fraction, 0.9)
	assert.equal(bar.class, "percentage")
	assert.equal(fixture.timers.length, 1)

	fixture.speaker.mute = true
	fixture.speaker.emit("notify::mute")
	assert.equal(image.iconName, "headset")
	assert.equal(bar.fraction, 0.9)
	assert.equal(bar.class, "percentage muted")
	assert.equal(fixture.timers.length, 2)
	fixture.dispose()
	assert.equal(fixture.speaker.listeners.size, 0)
	fixture.speaker.emit("notify::volume")
	assert.equal(fixture.timers.length, 2)
})

test("brightness shows only after the service is initialized", async () => {
	const fixture = await osd_fixture()
	const image = nodes(fixture.tree, "image")[0]
	const bar = nodes(fixture.tree, "progress")[0]
	fixture.brightness.emit("notify::display")
	fixture.brightness.emit("notify::kbd")
	assert.equal(fixture.tree.visible, false)
	assert.equal(fixture.timers.length, 0)

	fixture.brightness.initialized = true
	fixture.brightness.emit("notify::display")
	assert.equal(fixture.tree.visible, true)
	assert.equal(image.iconName, "screen:0.4")
	assert.equal(bar.fraction, 0.4)
	fixture.brightness.kbd = 0.8
	fixture.brightness.emit("notify::kbd")
	assert.equal(image.iconName, "keyboard:0.8")
	assert.equal(bar.fraction, 0.8)
	fixture.dispose()
})

test("cleanup disconnects everything and allows a fresh window", async () => {
	const fixture = await osd_fixture()
	const window = fixture.tree
	fixture.speaker.emit("notify::volume")
	fixture.dispose()
	assert.equal(fixture.timers[0].cancelled, true)
	assert.equal(fixture.brightness.listeners.size, 0)
	assert.equal(fixture.speaker.listeners.size, 0)
	assert.equal(fixture.microphone.listeners.size, 0)
	const next = mount(() => fixture.module.OSD.Window())
	assert.notEqual(next.tree, window)
	next.dispose()
})
