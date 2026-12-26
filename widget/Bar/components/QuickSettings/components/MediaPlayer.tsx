import { Gdk, Gtk } from "ags/gtk4"
import {
	type Accessor,
	createMemo,
	createBinding,
	createComputed,
	createState,
	onCleanup,
} from "ags"

import AstalMpris from "gi://AstalMpris"
import GLib from "gi://GLib"
import Pango from "gi://Pango"

import icons from "$lib/icons"
import { clamp_unit } from "$lib/clamp_unit"
import { debounce, format_clock, timeout, type timer } from "$lib/time"
import { create_texture_accessor, decode_size } from "$lib/textures"

import { scaled } from "$shell/options"

const { START, CENTER, END } = Gtk.Align
const { VERTICAL } = Gtk.Orientation
const { PLAYING } = AstalMpris.PlaybackStatus
const { PLAYLIST, TRACK, NONE, UNSUPPORTED: loop_unsupported } = AstalMpris.Loop
const { ON, OFF, UNSUPPORTED: shuffle_unsupported } = AstalMpris.Shuffle

const duration_cache = new Map<string, number>()
const duration_cache_limit = 64
const cover_size = scaled(100)
const seek_preview_timeout_ms = 1500

const { BUTTON_PRESS, BUTTON_RELEASE, GRAB_BROKEN } = Gdk.EventType
const { TOUCH_BEGIN, TOUCH_CANCEL, TOUCH_END } = Gdk.EventType
const press_events = [BUTTON_PRESS, TOUCH_BEGIN]
const release_events = [BUTTON_RELEASE, TOUCH_END, TOUCH_CANCEL]
const secondary_touch = -1

function pressed_button(event: Gdk.Event) {
	if (event instanceof Gdk.ButtonEvent) return event.get_button()
	if (event instanceof Gdk.TouchEvent && !event.get_emulating_pointer())
		return secondary_touch
	return 0
}

function remember_duration(track: string, duration: number) {
	if (duration_cache.has(track)) duration_cache.delete(track)
	duration_cache.set(track, duration)
	if (duration_cache.size > duration_cache_limit) {
		const oldest = duration_cache.keys().next().value
		if (oldest) duration_cache.delete(oldest)
	}
}

function metadata_length(metadata: GLib.Variant) {
	const value = metadata?.lookup_value("mpris:length", null)
	const unpacked: unknown = value?.deepUnpack()
	return typeof unpacked === "number" && unpacked > 0 ? unpacked / 1_000_000 : 0
}

function loop_descriptor(status: AstalMpris.Loop) {
	if (status === TRACK)
		return { icon: icons.mpris.loop.track, tooltip: "Loop: Track" }
	if (status === PLAYLIST)
		return { icon: icons.mpris.loop.playlist, tooltip: "Loop: Playlist" }
	return { icon: icons.mpris.loop.none, tooltip: "Loop: Disabled" }
}

function next_loop(status: AstalMpris.Loop) {
	if (status === NONE) return PLAYLIST
	if (status === PLAYLIST) return TRACK
	if (status === TRACK) return NONE
	return null
}

function next_shuffle(status: AstalMpris.Shuffle) {
	if (status === OFF) return ON
	if (status === ON) return OFF
	return null
}

function track_snapshot(player: AstalMpris.Player) {
	const metadata = createBinding(player, "metadata")
	let current = { key: "", duration: 0 }
	return createMemo(() => {
		const reported = metadata_length(metadata())
		const key = GLib.compute_checksum_for_string(
			GLib.ChecksumType.SHA256,
			JSON.stringify([
				player.busName,
				player.trackid,
				player.title,
				player.artUrl,
			]),
			-1,
		)!

		const duration = Math.max(player.length, reported)
		if (duration > 0) {
			remember_duration(key, duration)
			current = { key, duration }
		} else if (current.key !== key) {
			current = { key, duration: duration_cache.get(key) ?? 0 }
		}
		return current
	})
}

export function MediaPlayer({ player }: { player: AstalMpris.Player }) {
	const art_url = createBinding(player, "artUrl")

	const selected_cover = createComputed(() =>
		create_texture_accessor(
			art_url() ?? "",
			decode_size(cover_size() * 2),
			"contain",
		),
	)
	const cover_texture = createComputed(() => selected_cover()())

	const position = createBinding(player, "position").as((value) =>
		Math.max(0, value),
	)
	const snapshot = track_snapshot(player)
	const track_key = createMemo(() => snapshot().key)
	const length = snapshot.as((track) => track.duration)
	const has_length = length.as((duration) => duration > 0)
	const can_seek = createBinding(player, "canSeek")

	const seek_preview = create_seek_preview(player, length, position, track_key)

	return (
		<box class="player" vexpand={false}>
			<Gtk.Image
				class={cover_texture.as((texture) =>
					texture ? "cover-art" : "cover-art empty",
				)}
				widthRequest={cover_size}
				heightRequest={cover_size}
				pixelSize={cover_size}
				overflow={Gtk.Overflow.HIDDEN}
				halign={CENTER}
				valign={CENTER}
				paintable={cover_texture.as((texture) => texture as Gdk.Paintable)}
			/>

			<box orientation={VERTICAL}>
				{player_metadata(player)}
				<slider
					tooltipText={length.as((duration) =>
						duration > 0
							? `Duration: ${format_clock(duration)}`
							: "Duration unavailable",
					)}
					visible={has_length}
					sensitive={createComputed(() => can_seek() && has_length())}
					onChangeValue={(_slider, _scroll, proposed) =>
						seek_preview.move(clamp_unit(proposed))
					}
					onUnmap={seek_preview.release}
					value={seek_preview.position}
				>
					<Gtk.EventControllerLegacy
						propagationPhase={Gtk.PropagationPhase.CAPTURE}
						onEvent={(_controller, event) => {
							const type = event.get_event_type()
							if (press_events.includes(type))
								seek_preview.hold(pressed_button(event))
							if (release_events.includes(type))
								seek_preview.release_button(pressed_button(event))
							if (type === GRAB_BROKEN) seek_preview.release()
							return false
						}}
					/>
				</slider>
				<PlayerControls player={player} length={length} position={position} />
			</box>
		</box>
	)
}

function player_metadata(player: AstalMpris.Player) {
	const title = createBinding(player, "title").as(
		(title) => title || "Untitled",
	)
	const artist = createBinding(player, "artist").as(
		(artist) => artist || "Unknown Artist",
	)
	const player_icon = createBinding(player, "entry").as(
		(entry) => entry || icons.fallback.audio,
	)
	const text_max_width = 20
	return [
		<box class="title horizontal">
			<label
				label={title}
				halign={START}
				wrap
				hexpand
				ellipsize={Pango.EllipsizeMode.END}
				lines={2}
				maxWidthChars={text_max_width}
			/>
			<image iconName={player_icon} useFallback />
		</box>,
		<label
			class="artist"
			label={artist}
			halign={START}
			valign={START}
			wrap
			vexpand
			ellipsize={Pango.EllipsizeMode.END}
			lines={3}
			maxWidthChars={text_max_width}
		/>,
	]
}

function PlayerControls({
	player,
	length,
	position,
}: {
	player: AstalMpris.Player
	length: Accessor<number>
	position: Accessor<number>
}) {
	const has_length = length.as((duration) => duration > 0)
	const remaining = createComputed(() => Math.max(0, length() - position()))
	return (
		<box class="horizontal">
			<label
				hexpand
				class="position"
				halign={START}
				visible={has_length}
				label={position.as(format_clock)}
			/>
			<PlaybackButtons player={player} />
			<label
				class="length"
				hexpand
				halign={END}
				visible={has_length}
				label={remaining.as(format_clock)}
			/>
		</box>
	)
}

function PlaybackButtons({ player }: { player: AstalMpris.Player }) {
	const loop_status = createBinding(player, "loopStatus")
	const shuffle_status = createBinding(player, "shuffleStatus")
	const can_control = createBinding(player, "canControl")
	const can_go_next = createBinding(player, "canGoNext")
	const can_go_previous = createBinding(player, "canGoPrevious")

	const play_icon = createBinding(player, "playbackStatus").as((status) =>
		status === PLAYING ? icons.mpris.playing : icons.mpris.paused,
	)
	const loop = loop_status.as(loop_descriptor)

	function cycle_loop() {
		const next = next_loop(player.loopStatus)
		if (next !== null) player.set_loop_status(next)
	}

	function cycle_shuffle() {
		const next = next_shuffle(player.shuffleStatus)
		if (next !== null) player.set_shuffle_status(next)
	}
	return (
		<box hexpand halign={CENTER}>
			<button
				class={shuffle_status.as((status) => (status === ON ? "active" : ""))}
				onClicked={cycle_shuffle}
				visible={shuffle_status.as((status) => status !== shuffle_unsupported)}
			>
				<image iconName={icons.mpris.shuffle} useFallback />
			</button>
			<button onClicked={() => player.previous()} visible={can_go_previous}>
				<image iconName={icons.mpris.prev} useFallback />
			</button>
			<button
				class="play-pause"
				onClicked={() => player.play_pause()}
				visible={can_control}
			>
				<image iconName={play_icon} useFallback />
			</button>
			<button onClicked={() => player.next()} visible={can_go_next}>
				<image iconName={icons.mpris.next} useFallback />
			</button>
			<button
				class={loop_status.as((status) =>
					status !== NONE && status !== loop_unsupported ? "active" : "",
				)}
				tooltipText={loop.as((descriptor) => descriptor.tooltip)}
				onClicked={cycle_loop}
				visible={loop_status.as((status) => status !== loop_unsupported)}
			>
				<image
					iconName={loop.as((descriptor) => descriptor.icon)}
					useFallback
				/>
			</button>
		</box>
	)
}

function create_pending_position() {
	const [position, set_position] = createState<number | null>(null)
	let expiry: timer | null = null

	function keep() {
		expiry?.cancel()
		expiry = null
	}

	function clear() {
		keep()
		set_position(null)
	}

	function settle() {
		keep()
		expiry = timeout(seek_preview_timeout_ms, clear)
	}

	onCleanup(keep)
	return { position, set: set_position, keep, clear, settle }
}

function create_seek_preview(
	player: AstalMpris.Player,
	length: Accessor<number>,
	position: Accessor<number>,
	track_key: Accessor<string>,
) {
	const normalized_position = createComputed(() => {
		const duration = length()
		return duration > 0 ? Math.min(1, position() / duration) : 0
	})
	const pending = create_pending_position()
	const displayed_position = createComputed(
		() => pending.position() ?? normalized_position(),
	)

	const seek = debounce<[number]>(60, (value) => {
		const duration = length.peek()
		if (duration > 0) player.position = value * duration
	})

	let held = false
	let held_button = 0
	let unsent = false

	const unsubscribe_position = normalized_position.subscribe(() => {
		if (held) return

		const target = pending.position.peek()
		if (target !== null && Math.abs(normalized_position.peek() - target) < 0.02)
			pending.clear()
	})

	const unsubscribe_track = track_key.subscribe(() => {
		seek.cancel()
		pending.clear()
	})

	function move(value: number) {
		pending.set(value)
		unsent = held
		if (held) return

		seek.call(value)
		pending.settle()
	}

	function hold(button: number) {
		if (held) return

		held = true
		held_button = button
		unsent = seek.pending
		seek.cancel()
		pending.keep()
	}

	function release() {
		if (!held) return

		held = false
		const value = pending.position.peek()
		if (value === null) return

		if (unsent) seek.call(value)
		pending.settle()
	}

	function release_button(button: number) {
		if (button === held_button) release()
	}

	onCleanup(() => {
		seek.cancel()
		unsubscribe_position()
		unsubscribe_track()
	})
	return { position: displayed_position, move, hold, release, release_button }
}
