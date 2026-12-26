import app from "$lib/app"

import { createState } from "ags"

import Gio from "gi://Gio"
import GLib from "gi://GLib"
import GdkPixbuf from "gi://GdkPixbuf"

import { has_program, run_command } from "$lib/subprocess"
import { debounce, interval, type timer } from "$lib/time"
import env from "$lib/env"
import {
	attempt,
	attempt_async,
	confirmed,
	err,
	log_error,
	ok,
	start_async,
	with_context,
	type result,
} from "$lib/result"
import {
	ensure_directory,
	valid_image,
	watch_file,
	max_image_bytes,
	query_file_signature,
	file_size,
	type image_info,
} from "$lib/files"

export const wallpaper_path = `${env.paths.home}/.config/background`
const preview_prefix = `${env.paths.cache}/wallpaper-preview`
const validation_size = 256
const poll_interval_ms = 1000
const refresh_delay_ms = 75
const [wallpaper_revision, set_wallpaper_revision] = createState(0)
export { wallpaper_revision }

const [wallpaper_preview, set_wallpaper_preview] = createState<string | null>(
	null,
)
export { wallpaper_preview }

let generation = 0
let signature: string | null = null
let empty = false
let signature_error: string | null = null
let monitor: Gio.FileMonitor | null = null
let poll_timer: timer | null = null

function needs_polling() {
	if (!monitor) return true
	return GLib.file_test(wallpaper_path, GLib.FileTest.IS_SYMLINK)
}

function update_polling() {
	if (!needs_polling()) {
		poll_timer?.cancel()
		poll_timer = null
		return
	}

	if (!poll_timer) poll_timer = interval(poll_interval_ms, refresh)
}

function refresh() {
	refresh_wallpaper.call()
	update_polling()
}

function read_signature(): string | null {
	const found = query_file_signature(wallpaper_path)
	if (found.ok) {
		signature_error = null
		empty = found.value === null || found.value.size === 0
		return found.value?.value ?? null
	}

	const message = String(found.err)
	if (signature_error !== message)
		log_error(found, "wallpaper: Failed to inspect wallpaper")
	signature_error = message
	return signature
}

signature = read_signature()

const refresh_wallpaper = debounce(refresh_delay_ms, () => {
	const next = read_signature()
	if (next === signature) return

	signature = next
	set_wallpaper_revision((revision) => revision + 1)
})

const watched = watch_file(wallpaper_path, Gio.FileMonitorFlags.NONE, refresh)
if (log_error(watched, "wallpaper: Failed to monitor wallpaper directory"))
	monitor = watched.value
update_polling()

export function wallpaper_is_empty(): boolean {
	return empty
}

app.connect("shutdown", () => {
	generation++
	refresh_wallpaper.cancel()
	poll_timer?.cancel()
	monitor?.cancel()
	monitor = null
})

function check_image_size(path: string): result<void> {
	const size = file_size(path)
	if (!size.ok) return size
	if (size.value <= 0 || size.value > max_image_bytes)
		return err(
			`Wallpaper must be nonempty and no larger than ${max_image_bytes} bytes`,
		)
	return ok(undefined)
}

export function read_image_info(path: string) {
	return start_async<image_info>((finish) =>
		GdkPixbuf.Pixbuf.get_file_info_async(path, null, (_source, response) =>
			finish(attempt(() => GdkPixbuf.Pixbuf.get_file_info_finish(response))),
		),
	)
}

export async function decode_scaled(
	path: string,
	width: number,
	height?: number,
) {
	const opened = await attempt_async(() =>
		Gio.File.new_for_path(path).read_async(GLib.PRIORITY_DEFAULT, null),
	)
	if (!opened.ok) return opened

	const decoded = await start_async<GdkPixbuf.Pixbuf>((finish) =>
		GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
			opened.value,
			width,
			height ?? width,
			height === undefined,
			null,
			(_source, response) => {
				const image = attempt(() =>
					GdkPixbuf.Pixbuf.new_from_stream_finish(response),
				)
				if (image.ok && !image.value)
					finish(err("Wallpaper decoder returned no image"))
				else finish(image)
			},
		),
	)

	const closed = close_stream(opened.value)
	if (closed.ok) return decoded

	log_error(decoded, "wallpaper.decode: Failed to decode wallpaper")
	return closed
}

function close_stream(
	stream: Gio.InputStream | Gio.OutputStream,
): result<void> {
	const closed = attempt(() => stream.close(null))
	if (closed.ok && closed.value) return ok(undefined)
	return err(
		"Failed to close wallpaper stream",
		closed.ok ? undefined : closed.err,
	)
}

async function decode_image(
	path: string,
	size: number,
): Promise<result<GdkPixbuf.Pixbuf>> {
	const bytes = check_image_size(path)
	if (!bytes.ok) return bytes

	const info = await read_image_info(path)
	if (!info.ok) return info

	if (!valid_image(info.value))
		return err("Wallpaper format or dimensions are unsupported")

	const [, width, height] = info.value
	const target = Math.min(size, Math.max(width, height))
	return decode_scaled(path, target)
}

function remove_file(file: Gio.File): result<void> {
	return confirmed(
		attempt(() => file.delete(null)),
		"Temporary wallpaper was not removed",
	)
}

function discard_staged(staged: Gio.File, outcome: result<void>): result<void> {
	const removed = remove_file(staged)
	if (removed.ok) return outcome
	if (outcome.ok)
		return with_context(removed, "Failed to remove temporary wallpaper")

	log_error(removed, "wallpaper.set: Failed to remove temporary wallpaper")
	return outcome
}

function commit_staged(
	staged: Gio.File,
	destination: Gio.File,
	ready: result<void>,
): result<void> {
	if (!ready.ok) return discard_staged(staged, ready)

	const moved = confirmed(
		attempt(() =>
			staged.move(destination, Gio.FileCopyFlags.OVERWRITE, null, null),
		),
		"Failed to replace wallpaper",
	)
	if (!moved.ok) return discard_staged(staged, moved)
	return moved
}

let preview_building = false
let preview_wanted = 0
const preview_file = /^wallpaper-preview(-[0-9a-f]{40}-\d+\.png|\.png|\.json)$/
const preview_staged =
	/^wallpaper-preview(-[0-9a-f]{40}-\d+)?\.png\.[0-9a-f-]+$/

function list_previews(): result<string[]> {
	return attempt(() => {
		const enumerator = Gio.File.new_for_path(
			env.paths.cache,
		).enumerate_children(
			"standard::name",
			Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
			null,
		)

		const found: string[] = []
		let info = enumerator.next_file(null)

		while (info) {
			const name = info.get_name()
			const staged = !preview_building && preview_staged.test(name)
			if (staged || preview_file.test(name))
				found.push(`${env.paths.cache}/${name}`)
			info = enumerator.next_file(null)
		}

		enumerator.close(null)
		return found
	})
}

function drop_previews(keep: string | null) {
	const previews = list_previews()
	if (!log_error(previews, "wallpaper.preview: Failed to list previews")) return

	for (const path of previews.value) {
		if (path === keep) continue

		log_error(
			remove_file(Gio.File.new_for_path(path)),
			"wallpaper.preview: Failed to drop cached preview",
		)
	}
}

async function save_preview(
	path: string,
	size: number,
	is_current: () => boolean,
): Promise<result<void>> {
	const image = await decode_image(wallpaper_path, size)
	if (!is_current()) return ok(undefined)
	if (!image.ok) return image

	const staged = Gio.File.new_for_path(`${path}.${GLib.uuid_string_random()}`)
	const stream = attempt(() => staged.create(Gio.FileCreateFlags.PRIVATE, null))
	if (!stream.ok) return stream

	const encoded = await start_async<boolean>((finish) =>
		image.value.save_to_streamv_async(
			stream.value,
			"png",
			[],
			[],
			null,
			(_source, response) =>
				finish(attempt(() => GdkPixbuf.Pixbuf.save_to_stream_finish(response))),
		),
	)

	const closed = close_stream(stream.value)
	if (!is_current()) return discard_staged(staged, ok(undefined))

	let written = confirmed(encoded, "Wallpaper preview encoder failed")
	if (written.ok) written = closed
	return commit_staged(staged, Gio.File.new_for_path(path), written)
}

function cached_preview(key: string, size: number): string | null {
	const shown = wallpaper_preview.peek()
	if (shown?.startsWith(key) && Number(shown.slice(key.length, -4)) >= size)
		return shown

	const exact = `${key}${size}.png`
	if (Gio.File.new_for_path(exact).query_exists(null)) return exact
	return null
}

export function ensure_wallpaper_preview(size: number): void {
	if (!Number.isInteger(size) || size < 1) return
	if (preview_building) {
		preview_wanted = Math.max(preview_wanted, size)
		return
	}

	const expected = signature
	const source = file_size(wallpaper_path)
	if (!expected || !source.ok || source.value <= 0) {
		if (wallpaper_preview.peek() === null) return
		set_wallpaper_preview(null)
		drop_previews(null)
		return
	}

	const hash = GLib.compute_checksum_for_string(
		GLib.ChecksumType.SHA1,
		expected,
		-1,
	)
	const key = `${preview_prefix}-${hash}-`
	const cached = cached_preview(key, size)
	if (cached) {
		set_wallpaper_preview(cached)
		return
	}

	preview_building = true
	const generation_at_start = generation
	const is_current = () =>
		signature === expected && generation === generation_at_start
	const path = `${key}${size}.png`
	void save_preview(path, size, is_current).then((saved) => {
		preview_building = false
		const wanted = preview_wanted
		preview_wanted = 0

		const built = log_error(saved, "wallpaper.preview: Failed to build preview")
		if (!is_current()) {
			ensure_wallpaper_preview(Math.max(size, wanted))
			return
		}

		if (built) {
			set_wallpaper_preview(path)
			drop_previews(path)
		} else {
			const shown = wallpaper_preview.peek()
			if (shown && !shown.startsWith(key)) set_wallpaper_preview(null)
		}

		if (wanted > 0) ensure_wallpaper_preview(wanted)
	})
}

export function clear_wallpaper(): result<void> {
	generation++
	const file = Gio.File.new_for_path(wallpaper_path)
	const cleared = confirmed(
		attempt(
			() =>
				file.replace_contents(
					"",
					null,
					false,
					Gio.FileCreateFlags.REPLACE_DESTINATION,
					null,
				)[0],
		),
		"Failed to clear wallpaper",
	)
	if (!log_error(cleared, "wallpaper.clear: Failed to clear wallpaper"))
		return cleared

	set_wallpaper_preview(null)
	drop_previews(null)
	refresh()
	return cleared
}

function staging_directory(destination: Gio.File): result<string> {
	const directory = destination.get_parent()
	if (!directory) return err("Wallpaper destination has no parent directory")

	const path = directory.get_path()
	if (!path) return err("Wallpaper destination is not a local directory")

	const ready = ensure_directory(path)
	if (!ready.ok) return ready
	return ok(path)
}

function conversion_command(path: string, output: string): result<string[]> {
	const lower = path.toLowerCase()

	if (lower.endsWith(".heic")) {
		if (!has_program("heif-dec")) return err("heif-dec not found")
		return ok(["heif-dec", path, output])
	}

	if (lower.endsWith(".webp")) {
		if (!has_program("dwebp")) return err("dwebp not found")
		return ok(["dwebp", path, "-o", output])
	}
	return ok(["cp", "--", path, output])
}

async function stage_wallpaper(
	path: string,
	stream: Gio.OutputStream,
	staged_path: string,
	generation_at_start: number,
): Promise<result<void>> {
	const closed = confirmed(
		attempt(() => stream.close(null)),
		"Failed to close temporary wallpaper",
	)
	if (!closed.ok) return closed

	const size = check_image_size(path)
	if (!size.ok) return size

	const command = conversion_command(path, staged_path)
	if (!command.ok) return command

	const converted = await run_command(command.value, { timeout_ms: 60_000 })
	if (!converted.ok) return converted
	if (generation_at_start !== generation) return ok(undefined)

	const decoded = await decode_image(staged_path, validation_size)
	if (!decoded.ok) return decoded
	return ok(undefined)
}

export async function set_wallpaper(path: string): Promise<result<void>> {
	const generation_at_start = ++generation
	const destination = Gio.File.new_for_path(wallpaper_path)
	const directory = staging_directory(destination)
	if (!directory.ok) return directory

	const staged_path = `${directory.value}/.background-${GLib.uuid_string_random()}.png`
	const staged = Gio.File.new_for_path(staged_path)
	const stream = attempt(() => staged.create(Gio.FileCreateFlags.PRIVATE, null))
	if (!stream.ok) return stream

	const ready = await stage_wallpaper(
		path,
		stream.value,
		staged_path,
		generation_at_start,
	)
	if (generation_at_start !== generation) return discard_staged(staged, ready)

	const committed = commit_staged(staged, destination, ready)
	if (committed.ok) refresh()
	return committed
}
