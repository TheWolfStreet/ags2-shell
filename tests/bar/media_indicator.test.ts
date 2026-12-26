import assert from "node:assert/strict"
import test from "node:test"

import {
	capture_timer,
	create_jsx,
	emitter,
	gnim,
	mount,
	nodes,
	revealer_transitions,
	type fake_timer,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"

function player(bus_name: string, status = 2) {
	const calls: string[] = []
	return emitter({
		fields: {
			calls,
			title: "",
			artist: "",
			entry: "",
			get_bus_name: () => bus_name,
			get_title() {
				return this.title
			},
			get_playback_status: () => status,
			pause: () => calls.push("pause"),
			play: () => calls.push("play"),
		},
	})
}

async function media_fixture(initial_players, { preferred = "" } = {}) {
	const media = emitter({ fields: { players: initial_players } })
	const timers: fake_timer[] = []
	const jsx = create_jsx()
	const module = await load_module(
		"widget/Bar/components/Buttons/MediaIndicator.tsx",
		{
			ags: gnim,
			"ags/gtk4": {
				Gtk: {
					Align: { CENTER: 3 },
					RevealerTransitionType: revealer_transitions,
					EventControllerMotion: "motion",
				},
			},
			"ags/gtk4/jsx-runtime": jsx,
			"$lib/time": { timeout: capture_timer(timers) },
			"gi://AstalMpris": {
				default: {
					get_default: () => media,
					PlaybackStatus: { PLAYING: 0 },
				},
			},
			"gi://Pango": { default: { EllipsizeMode: { END: 3 } } },
			"$shell/options": {
				default: {
					bar: { media: { preferred: () => preferred } },
					notifications: { dismiss: gnim.createState(3000)[0] },
				},
			},
			"../PanelButton": {
				PanelButton: (props) => jsx.jsx("panel", props),
			},
			"$lib/icons": { default: { fallback: { audio: "audio" } } },
		},
	)

	const { tree, dispose } = mount(() => module.MediaIndicator())
	return { tree, dispose, media, timers }
}

test("no player hides the indicator", async () => {
	const fixture = await media_fixture([])
	assert.equal(fixture.tree.visible, false)
	assert.equal(nodes(fixture.tree, "panel").length, 0)
	fixture.media.players = [player("new")]
	fixture.media.emit("notify::players")
	assert.equal(fixture.tree.visible, true)
	assert.equal(nodes(fixture.tree, "panel").length, 1)
	fixture.dispose()
})

test("the preferred player is chosen and a click toggles its playback", async () => {
	const spotify = player("org.mpris.MediaPlayer2.spotify", 0)
	const other = player("org.mpris.MediaPlayer2.firefox", 2)
	const fixture = await media_fixture([other, spotify], {
		preferred: "spotify",
	})
	assert.equal(fixture.tree.visible, true)
	nodes(fixture.tree, "panel")[0].emit("clicked")
	assert.deepEqual(spotify.calls, ["pause"])
	fixture.dispose()

	const paused = await media_fixture([other])
	nodes(paused.tree, "panel")[0].emit("clicked")
	assert.deepEqual(other.calls, ["play"])
	paused.dispose()
})

test("the label shows artist and title with fallbacks", async () => {
	const current = player("a")
	const fixture = await media_fixture([current])
	const label = nodes(fixture.tree, "label")[0]
	const image = nodes(fixture.tree, "image")[0]
	assert.equal(label.label, "Untitled")
	assert.equal(image.iconName, "audio")

	current.title = "Song"
	current.emit("notify::title")
	assert.equal(label.label, "Song")
	current.artist = "Band"
	current.emit("notify::artist")
	assert.equal(label.label, "Band - Song")
	current.entry = "spotify"
	current.emit("notify::entry")
	assert.equal(image.iconName, "spotify")
	fixture.dispose()
})

test("a new title reveals briefly, hovering keeps it open and cleanup resets", async () => {
	const current = player("a")
	const next = player("b")
	const fixture = await media_fixture([current])
	const revealer = nodes(fixture.tree, "revealer")[0]
	const motion = nodes(fixture.tree, "motion")[0]
	assert.equal(revealer.transitionType, revealer_transitions.SLIDE_LEFT)
	assert.equal(revealer.revealChild, false)
	assert.equal(fixture.timers.length, 0)
	current.title = "One"
	current.emit("notify::title")
	assert.equal(revealer.revealChild, true)
	assert.equal(fixture.timers.length, 1)
	assert.equal(fixture.timers[0].ms, 3000)

	current.emit("notify::title")
	assert.equal(fixture.timers.length, 1)
	current.title = "Two"
	current.emit("notify::title")
	assert.equal(fixture.timers[0].cancelled, true)
	fixture.timers[1].callback()
	assert.equal(revealer.revealChild, false)

	current.title = "Three"
	current.emit("notify::title")
	motion.emit("enter")
	assert.equal(fixture.timers[2].cancelled, true)
	current.title = "Hovered"
	current.emit("notify::title")
	assert.equal(fixture.timers.length, 3)
	assert.equal(revealer.revealChild, true)
	motion.emit("leave")
	assert.equal(revealer.revealChild, false)

	current.title = "Four"
	current.emit("notify::title")
	assert.equal(revealer.revealChild, true)
	fixture.media.players = [next]
	fixture.media.emit("notify::players")
	assert.equal(fixture.timers[3].cancelled, true)
	assert.equal(current.listeners.size, 0)
	assert.equal(revealer.revealChild, false)
	assert.equal(nodes(fixture.tree, "revealer").length, 1)
	const next_revealer = nodes(fixture.tree, "revealer")[0]
	assert.notEqual(next_revealer, revealer)
	next.title = "Five"
	next.emit("notify::title")
	assert.equal(next_revealer.revealChild, true)
	fixture.dispose()
	assert.equal(fixture.timers[4].cancelled, true)
	assert.equal(next.listeners.size, 0)
	assert.equal(next_revealer.revealChild, false)
})
