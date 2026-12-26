import { onCleanup } from "ags"
import { Astal, Gdk, Gtk } from "ags/gtk4"

import GdkPixbuf from "gi://GdkPixbuf"
import Gio from "gi://Gio"
import GLib from "gi://GLib"
import LayerShell from "gi://Gtk4LayerShell"

import { idle, type timer } from "$lib/time"
import { ignore_input, schedule_monitor_window_release } from "$lib/windowing"
import {
	attempt,
	attempt_async,
	err,
	guard,
	guard_async,
	log_error,
	ok,
	start_async,
	type result,
} from "$lib/result"
import {
	read_image_info,
	decode_scaled,
	wallpaper_is_empty,
	wallpaper_path,
	wallpaper_revision,
} from "$lib/wallpaper"

type active_gif = {
	iter: GdkPixbuf.PixbufAnimationIter
	pixels: monitor_pixels
	pictures: Set<Gtk.Picture>
	current: Gdk.Texture | null
	source_id: number
}

const { BACKGROUND } = Astal.Layer
const { IGNORE } = Astal.Exclusivity
const { NONE } = Astal.Keymode
const { TOP, BOTTOM, LEFT, RIGHT } = Astal.WindowAnchor
const fade_ms = 600
const slot_names = ["a", "b"] as const

const flat_black_css =
	"background: black; border: none; border-radius: 0; box-shadow: none; margin: 0; padding: 0;"

type monitor_pixels = { width: number; height: number }

type animated_image = {
	animation: GdkPixbuf.PixbufAnimation
	pixels: monitor_pixels
}
type decoded_image = { texture: Gdk.Texture } | animated_image

export namespace Wallpaper {
	export function Window({ gdkmonitor }: { gdkmonitor: Gdk.Monitor }) {
		let monitor = gdkmonitor
		let stack: Gtk.Stack

		const window = (
			<window
				name="wallpaper"
				namespace="wallpaper"
				layer={BACKGROUND}
				exclusivity={IGNORE}
				anchor={TOP | BOTTOM | LEFT | RIGHT}
				gdkmonitor={gdkmonitor}
				onRealize={ignore_input}
				onMap={ignore_input}
				keymode={NONE}
				focusable={false}
				decorated={false}
				css={flat_black_css}
			>
				<Gtk.Stack
					css={flat_black_css}
					hexpand
					vexpand
					$={(self) => {
						stack = self
					}}
				/>
			</window>
		) as Gtk.Window

		const repaint = setup_crossfade_stack(stack!, monitor, () =>
			window.set_visible(true),
		)

		const watch = (target: Gdk.Monitor) =>
			["notify::geometry", "notify::scale"].map((signal) =>
				target.connect(signal, () => repaint(target)),
			)
		let handlers = watch(monitor)
		onCleanup(() => {
			for (const handler of handlers) monitor.disconnect(handler)
			schedule_monitor_window_release(window)
		})
		return {
			retarget(next_monitor: Gdk.Monitor) {
				for (const handler of handlers) monitor.disconnect(handler)
				monitor = next_monitor
				handlers = watch(monitor)
				window.set_property("gdkmonitor", next_monitor)
				repaint(next_monitor)
			},
			rearrange() {
				if (!window.get_mapped()) return

				LayerShell.set_margin(window, LayerShell.Edge.LEFT, 1)
				LayerShell.set_margin(window, LayerShell.Edge.LEFT, 0)
			},
		}
	}
}

const active_gifs = new Map<string, active_gif>()
const static_images = new Map<string, { texture: Gdk.Texture; users: number }>()

function cover_size(width: number, height: number, pixels: monitor_pixels) {
	const factor = Math.max(pixels.width / width, pixels.height / height)
	if (factor <= 0 || factor >= 1) return { width, height }
	return {
		width: Math.ceil(width * factor),
		height: Math.ceil(height * factor),
	}
}

function frame_texture(
	iter: GdkPixbuf.PixbufAnimationIter,
	pixels: monitor_pixels,
) {
	const frame = iter.get_pixbuf()
	if (!frame) return null

	const { width, height } = cover_size(frame.width, frame.height, pixels)
	if (width === frame.width && height === frame.height)
		return Gdk.Texture.new_for_pixbuf(frame)

	const scaled = frame.scale_simple(
		width,
		height,
		GdkPixbuf.InterpType.BILINEAR,
	)
	if (!scaled) {
		console.error("wallpaper.paint: Failed to scale animation frame")
		return null
	}
	return Gdk.Texture.new_for_pixbuf(scaled)
}

function advance_gif(gif: active_gif) {
	if (!gif.iter.advance(null)) return
	const texture = frame_texture(gif.iter, gif.pixels)
	if (!texture) return

	gif.current = texture
	for (const picture of gif.pictures) picture.set_paintable(gif.current)
}

function schedule_gif(gif: active_gif) {
	const delay = gif.iter.get_delay_time()
	if (delay < 0) return

	gif.source_id = GLib.timeout_add(
		GLib.PRIORITY_DEFAULT,
		Math.max(10, delay),
		() => {
			gif.source_id = 0
			if (!gif.pictures.size) return GLib.SOURCE_REMOVE

			advance_gif(gif)
			schedule_gif(gif)
			return GLib.SOURCE_REMOVE
		},
	)
}

function start_gif(
	key: string,
	{ animation, pixels }: animated_image,
): active_gif {
	const iter = animation.get_iter(null)
	const gif: active_gif = {
		iter,
		pixels,
		pictures: new Set(),
		current: frame_texture(iter, pixels),
		source_id: 0,
	}

	active_gifs.set(key, gif)
	schedule_gif(gif)
	return gif
}

function play_gif(
	key: string,
	gif: active_gif,
	picture: Gtk.Picture,
): () => void {
	gif.pictures.add(picture)
	if (gif.current) picture.set_paintable(gif.current)
	return () => {
		gif.pictures.delete(picture)
		if (gif.pictures.size > 0) return

		if (gif.source_id > 0) GLib.source_remove(gif.source_id)
		active_gifs.delete(key)
	}
}

function pixels_of(monitor: Gdk.Monitor): monitor_pixels {
	const geometry = monitor.get_geometry()
	const scale = monitor.get_scale()
	return {
		width: Math.round(geometry.width * scale),
		height: Math.round(geometry.height * scale),
	}
}

function show_static_image(
	key: string,
	texture: Gdk.Texture,
	picture: Gtk.Picture,
) {
	const image = static_images.get(key) ?? { texture, users: 0 }
	image.users++
	static_images.set(key, image)
	picture.set_paintable(image.texture)
	return () => {
		if (--image.users === 0) static_images.delete(key)
	}
}

const decoding = new Map<string, Promise<result<decoded_image>>>()

async function decode_static(
	width: number,
	height: number,
	pixels: monitor_pixels,
): Promise<result<decoded_image>> {
	const size = cover_size(width, height, pixels)
	const image = await decode_scaled(wallpaper_path, size.width, size.height)
	if (!image.ok) return image
	return ok({ texture: Gdk.Texture.new_for_pixbuf(image.value) })
}

async function load_animation(
	path: string,
): Promise<result<GdkPixbuf.PixbufAnimation>> {
	const opened = await attempt_async(() =>
		Gio.File.new_for_path(path).read_async(GLib.PRIORITY_DEFAULT, null),
	)
	if (!opened.ok) return opened

	const loaded = await start_async<GdkPixbuf.PixbufAnimation>((finish) =>
		GdkPixbuf.PixbufAnimation.new_from_stream_async(
			opened.value,
			null,
			(_source, response) =>
				finish(
					attempt(() =>
						GdkPixbuf.PixbufAnimation.new_from_stream_finish(response),
					),
				),
		),
	)

	log_error(
		attempt(() => opened.value.close(null)),
		"wallpaper.paint: Failed to close animation stream",
	)
	return loaded
}

async function decode_wallpaper(
	pixels: monitor_pixels,
): Promise<result<decoded_image>> {
	const info = await read_image_info(wallpaper_path)
	if (info.ok) {
		const [format, width, height] = info.value
		const name = format?.get_name()
		if (
			name &&
			!["gif", "ani", "webp"].includes(name) &&
			width > 0 &&
			height > 0
		)
			return decode_static(width, height, pixels)
	}

	const loaded = await load_animation(wallpaper_path)
	if (!loaded.ok) return loaded

	const animation = loaded.value
	if (!animation.is_static_image()) return ok({ animation, pixels })

	const image = animation.get_static_image()
	if (!image) return err("Wallpaper decoder returned no image")
	if (
		pixels.width > 0 &&
		pixels.height > 0 &&
		image.width > pixels.width &&
		image.height > pixels.height
	)
		return decode_static(image.width, image.height, pixels)
	return ok({ texture: Gdk.Texture.new_for_pixbuf(image) })
}

async function load_image(key: string, pixels: monitor_pixels) {
	const existing = decoding.get(key)
	if (existing) return existing

	const job = guard_async(() => decode_wallpaper(pixels))
	decoding.set(key, job)
	try {
		return await job
	} finally {
		decoding.delete(key)
	}
}

function paint(
	key: string,
	picture: Gtk.Picture,
	decoded: result<decoded_image> | null,
): (() => void) | undefined {
	if (!decoded) {
		picture.set_paintable(null)
		return () => {}
	}

	const animated = guard(() => {
		if (!decoded.ok) return decoded
		if ("texture" in decoded.value)
			return ok(show_static_image(key, decoded.value.texture, picture))

		const gif = active_gifs.get(key) ?? start_gif(key, decoded.value)
		return ok(play_gif(key, gif, picture))
	})
	if (animated.ok) return animated.value

	const path = wallpaper_path
	const fallback = attempt(() => Gdk.Texture.new_from_filename(path))
	if (!fallback.ok) {
		console.error(
			`wallpaper.paint: Failed to render ${path}`,
			new Error("All wallpaper decoders failed", {
				cause: { animated: animated.err, static: fallback.err },
			}),
		)
		return
	}
	return show_static_image(key, fallback.value, picture)
}

function setup_crossfade_stack(
	stack: Gtk.Stack,
	initial_monitor: Gdk.Monitor,
	show: () => void,
) {
	const pictures = create_pictures()
	let pixels = pixels_of(initial_monitor)
	let painted_key: string | undefined
	let paint_sequence = 0
	let stop_animation: (() => void) | undefined
	const transition = create_transition(stack, pictures, show)

	function repaint(
		picture: Gtk.Picture,
		key: string,
		gif: active_gif | undefined,
		decoded: result<decoded_image> | null,
		clear_on_failure: boolean,
	) {
		const release = gif
			? play_gif(key, gif, picture)
			: paint(key, picture, decoded)
		if (!release) {
			if (!clear_on_failure) return false
			picture.set_paintable(null)
		}

		stop_animation?.()
		stop_animation = release
		painted_key = release ? key : undefined
		return true
	}

	async function refresh() {
		const sequence = ++paint_sequence
		transition.cancel()

		const revision = wallpaper_revision.peek()
		const key = `${wallpaper_path}:${revision}:${pixels.width}x${pixels.height}`
		const { initial, next, fade } = transition.target(revision)

		if (key !== painted_key) {
			const cached = static_images.get(key)
			const gif = active_gifs.get(key)
			let decoded: result<decoded_image> | null = null
			if (cached) decoded = ok({ texture: cached.texture })
			else if (!wallpaper_is_empty() && !gif)
				decoded = await load_image(key, pixels)
			if (sequence !== paint_sequence) return
			if (!repaint(pictures[next], key, gif, decoded, initial || fade)) return
		}

		if (fade) transition.crossfade_to(next, revision)
		else transition.settle(revision, initial)
	}

	const unsubscribe = wallpaper_revision.subscribe(() => void refresh())
	void refresh()
	onCleanup(() => {
		paint_sequence++
		unsubscribe()
		transition.dispose()
		stop_animation?.()
	})
	return (monitor: Gdk.Monitor) => {
		const next_pixels = pixels_of(monitor)
		if (next_pixels.width < 1 || next_pixels.height < 1) return
		if (
			next_pixels.width === pixels.width &&
			next_pixels.height === pixels.height
		)
			return

		pixels = next_pixels
		void refresh()
	}
}

function create_pictures() {
	const pictures: [Gtk.Picture, Gtk.Picture] = [
		new Gtk.Picture(),
		new Gtk.Picture(),
	]
	for (const picture of pictures) {
		picture.content_fit = Gtk.ContentFit.COVER
		picture.can_shrink = true
		picture.hexpand = true
		picture.vexpand = true
	}
	return pictures
}

function create_transition(
	stack: Gtk.Stack,
	pictures: [Gtk.Picture, Gtk.Picture],
	show: () => void,
) {
	let slot: 0 | 1 = 1
	let painted_revision: number | undefined
	let transition_timer: timer | null = null
	let fading_out: Gtk.Picture | null = null

	const release_faded = () => {
		if (!fading_out || stack.transition_running) return

		fading_out.set_paintable(null)
		fading_out = null
	}

	const transition_handler = stack.connect(
		"notify::transition-running",
		release_faded,
	)

	stack.add_named(pictures[0], slot_names[0])
	stack.add_named(pictures[1], slot_names[1])
	stack.set_transition_type(Gtk.StackTransitionType.CROSSFADE)

	function target(revision: number) {
		const initial = painted_revision === undefined
		const fade = !initial && revision !== painted_revision
		let next = slot
		if (fade) next = slot === 0 ? 1 : 0
		return { initial, next, fade }
	}

	function settle(revision: number, initial: boolean) {
		painted_revision = revision
		if (initial) {
			stack.set_transition_duration(0)
			stack.set_visible_child_name(slot_names[slot])
			stack.set_transition_duration(fade_ms)
			show()
		}
	}

	function crossfade_to(next: 0 | 1, revision: number) {
		fading_out = null
		transition_timer = idle(() => {
			transition_timer = null
			fading_out = pictures[slot]
			slot = next
			painted_revision = revision
			stack.set_visible_child_name(slot_names[next])
			release_faded()
		})
	}

	function cancel() {
		transition_timer?.cancel()
		transition_timer = null
	}

	function dispose() {
		transition_timer?.cancel()
		stack.disconnect(transition_handler)
	}
	return { target, settle, crossfade_to, cancel, dispose }
}
