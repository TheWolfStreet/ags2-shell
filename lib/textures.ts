import { createExternal, createState, type Accessor } from "ags"
import { Gdk } from "ags/gtk4"

import GLib from "gi://GLib"
import Gio from "gi://Gio"
import GdkPixbuf from "gi://GdkPixbuf"

import env from "$lib/env"
import {
	attempt,
	confirmed,
	err,
	guard,
	log_error,
	ok,
	unwrap_or,
	type result,
} from "$lib/result"
import {
	is_not_found_error,
	file_exists,
	local_file_uri_path,
	max_image_bytes,
	query_file_signature,
	valid_image,
	valid_image_dimensions,
	file_size,
} from "$lib/files"

const { Texture } = Gdk

type fit = "square" | "contain"

type texture_result = Gdk.Texture | null | undefined

type entry = {
	view: ReturnType<typeof texture_view>
	set: (value: Gdk.Texture | null) => void
	expires: number
}

type request = { key: string; size: number; fit: fit; entry: entry }
type local_request = request & { path: string; revision: string }
type cached_artwork = { path: string; size: number; modified: number }
type image_uri_kind = "local" | "http" | "data" | "unknown"
type local_image = { kind: "local"; path: string; revision: string }
type image_source = local_image | { kind: "http" } | { kind: "data" }

const accessor_cache = new Map<string, entry>()
const waiting = new Set<() => void>()
const decoding_paths = new Set<string>()
const fresh_seconds = 60
const pending: Array<() => void> = []
const http_jobs = new Map<string, request[]>()

const cache_dir = `${env.paths.cache}/artwork`
const artwork_name = /^[a-f0-9]{40}$/

const decode_steps = [32, 64, 128, 256, 512]
const max_download_bytes = 8 * 1024 * 1024
const max_encoded_bytes = (max_download_bytes * 4) / 3
const max_size = decode_steps.at(-1)!
const max_display_size = 8192
const max_pending = 64
const max_active = 4
const max_cached_files = 128
const max_subscribers = 128
const max_cached_textures = 64
const max_inline_queue_bytes = 16 * 1024 * 1024
const max_uri_length = 4096

let active = 0
let inline_bytes_queued = 0
let hidden_drag_texture: Gdk.Texture | null = null

export function decode_size(size: number) {
	return decode_steps.find((step) => step >= size) ?? max_size
}

export function classify_image_uri(uri: string): image_uri_kind {
	if (uri.startsWith("file://")) return "local"
	if (uri.startsWith("http://") || uri.startsWith("https://")) return "http"
	if (uri.startsWith("data:image/") || /^\s*iVBORw0KGgo/.test(uri))
		return "data"
	if (/^\s*\/9j\/[A-Za-z0-9+/\s]+={0,2}\s*$/.test(uri)) {
		if (uri.startsWith("/") && uri.length < max_uri_length && file_exists(uri))
			return "local"
		return "data"
	}
	if (uri.startsWith("/")) return "local"
	return "unknown"
}

function valid_size(size: number) {
	return Number.isInteger(size) && size >= 1
}

function sha1(text: string) {
	return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, text, -1)
}

function local_path(uri: string): string | null {
	if (uri.startsWith("/")) return uri

	const path = unwrap_or(
		local_file_uri_path(uri),
		null,
		`textures: Invalid file URI ${uri}`,
	)
	if (!path || !GLib.path_is_absolute(path)) return null
	return path
}

function file_signature(path: string) {
	const found = query_file_signature(path)
	return log_error(found, `textures: Failed to stat ${path}`)
		? found.value
		: null
}

function square_texture(
	pixbuf: GdkPixbuf.Pixbuf,
	size: number,
): result<Gdk.Texture> {
	const width = pixbuf.get_width()
	const height = pixbuf.get_height()
	if (width === size && height === size)
		return ok(Texture.new_for_pixbuf(pixbuf))

	const scale = Math.min(size / width, size / height)
	const dest_width = Math.max(1, Math.round(width * scale))
	const dest_height = Math.max(1, Math.round(height * scale))
	const scaled =
		width === dest_width && height === dest_height
			? pixbuf
			: pixbuf.scale_simple(
					dest_width,
					dest_height,
					GdkPixbuf.InterpType.BILINEAR,
				)
	if (!scaled) return err("Failed to scale image")

	const square = GdkPixbuf.Pixbuf.new(
		GdkPixbuf.Colorspace.RGB,
		true,
		8,
		size,
		size,
	)
	if (!square) return err("Failed to allocate square image")

	square.fill(0x00000000)
	scaled.copy_area(
		0,
		0,
		dest_width,
		dest_height,
		square,
		Math.floor((size - dest_width) / 2),
		Math.floor((size - dest_height) / 2),
	)
	return ok(Texture.new_for_pixbuf(square))
}

function fitted_texture(
	pixbuf: GdkPixbuf.Pixbuf,
	size: number,
	fit: fit,
): result<Gdk.Texture> {
	return guard(() =>
		fit === "square"
			? square_texture(pixbuf, size)
			: ok(Texture.new_for_pixbuf(pixbuf)),
	)
}

function inline_too_large() {
	return err("Inline artwork exceeds 8 MiB")
}

function inline_bytes(uri: string): result<Uint8Array> {
	const is_data_uri = uri.startsWith("data:")
	const comma = uri.indexOf(",")
	const encoded = is_data_uri ? uri.slice(comma + 1) : uri
	if (encoded.length > max_encoded_bytes + 4) return inline_too_large()
	if (is_data_uri && !uri.slice(0, comma).includes(";base64"))
		return err("Unsupported inline image encoding")

	const bytes = attempt(() => GLib.base64_decode(encoded.replace(/\s/g, "")))
	if (!bytes.ok) return bytes
	if (bytes.value.length > max_download_bytes) return inline_too_large()
	return bytes
}

function inline_pixbuf(
	bytes: Uint8Array,
	size: number,
): result<GdkPixbuf.Pixbuf> {
	const loader = GdkPixbuf.PixbufLoader.new()
	let invalid = false

	loader.connect("size-prepared", (_loader, width, height) => {
		if (!valid_image_dimensions(width, height)) invalid = true
		if (invalid) {
			loader.set_size(1, 1)
			return
		}

		const scale = Math.min(size / width, size / height, 1)
		loader.set_size(
			Math.max(1, Math.round(width * scale)),
			Math.max(1, Math.round(height * scale)),
		)
	})

	const written = attempt(() => loader.write_bytes(new GLib.Bytes(bytes)))
	const closed = attempt(() => loader.close())
	if (!closed.ok) return closed
	if (!written.ok) return written
	if (invalid) return err("Invalid or oversized inline image dimensions")

	const pixbuf = loader.get_pixbuf()
	if (!pixbuf) return err("Failed to decode inline image")
	return ok(pixbuf)
}

function inline_texture(
	uri: string,
	size: number,
	fit: fit,
): result<Gdk.Texture> {
	const bytes = inline_bytes(uri)
	if (!bytes.ok) return bytes

	const pixbuf = inline_pixbuf(bytes.value, size)
	if (!pixbuf.ok) return pixbuf
	return fitted_texture(pixbuf.value, size, fit)
}

function list_cached_artwork(): cached_artwork[] {
	const files: cached_artwork[] = []
	const enumerator = Gio.File.new_for_path(cache_dir).enumerate_children(
		"standard::name,standard::size,time::modified",
		Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
		null,
	)

	try {
		while (true) {
			const info = enumerator.next_file(null)
			if (!info) break
			if (!artwork_name.test(info.get_name())) continue

			files.push({
				path: `${cache_dir}/${info.get_name()}`,
				size: info.get_size(),
				modified: info.get_attribute_uint64("time::modified"),
			})
		}
	} finally {
		enumerator.close(null)
	}
	return files
}

function evict_oldest(files: cached_artwork[]) {
	const cutoff = Date.now() / 1000 - fresh_seconds
	let total = 0
	let count = 0
	const candidates: cached_artwork[] = []

	for (const file of files) {
		if (!decoding_paths.has(file.path)) {
			if (file.modified < cutoff) {
				Gio.File.new_for_path(file.path).delete(null)
				continue
			}

			candidates.push(file)
		}

		total += file.size
		count++
	}

	if (count <= max_cached_files && total <= max_image_bytes) return

	candidates.sort((a, b) => a.modified - b.modified)
	for (const file of candidates) {
		if (count <= max_cached_files && total <= max_image_bytes) break

		Gio.File.new_for_path(file.path).delete(null)
		count--
		total -= file.size
	}
}

function prune_disk() {
	const pruned = attempt(() => evict_oldest(list_cached_artwork()))
	log_error(pruned, "textures: Failed to prune artwork cache")
}

function enqueue(job: () => void) {
	if (pending.length >= max_pending) return false

	pending.push(job)
	pump()
	return true
}

function pump() {
	while (active < max_active && pending.length) {
		active++
		pending.shift()!()
	}
}

function finished() {
	active--
	pump()

	while (waiting.size && pending.length < max_pending) {
		const retry = waiting.values().next().value!
		waiting.delete(retry)
		retry()
	}
}

function deliver({ key, entry }: request, loaded: result<Gdk.Texture | null>) {
	log_error(loaded, `textures: Failed to load ${key}`)

	const image = loaded.ok ? loaded.value : null
	if (!image && accessor_cache.get(key) === entry) accessor_cache.delete(key)
	entry.set(image)
}

function settle(request: request, loaded: result<Gdk.Texture | null>) {
	deliver(request, loaded)
	finished()
}

function queue_full(request: request) {
	deliver(request, err("Artwork queue full"))
}

function close_local_stream(path: string, stream: Gio.InputStream) {
	const closed = attempt(() => stream.close(null))
	log_error(closed, `textures: Failed to close ${path}`)
}

function probe(path: string, done: (ready: result<boolean>) => void) {
	const started = attempt(() =>
		GdkPixbuf.Pixbuf.get_file_info_async(path, null, (_source, response) => {
			const info = attempt(() =>
				GdkPixbuf.Pixbuf.get_file_info_finish(response),
			)
			if (!info.ok) return done(info)

			done(ok(valid_image(info.value)))
		}),
	)
	if (!started.ok) done(started)
}

function decode_file(
	path: string,
	job: request,
	done: (image: result<Gdk.Texture>) => void,
) {
	const file = Gio.File.new_for_path(path)
	const opened = attempt(() =>
		file.read_async(GLib.PRIORITY_DEFAULT, null, (_source, response) => {
			const stream = attempt(() => file.read_finish(response))
			if (!stream.ok) return done(stream)

			const decoded = attempt(() =>
				GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
					stream.value,
					job.size,
					job.size,
					true,
					null,
					(_source, response) => {
						const image = attempt(() =>
							GdkPixbuf.Pixbuf.new_from_stream_finish(response),
						)
						close_local_stream(path, stream.value)
						done(
							image.ok ? fitted_texture(image.value, job.size, job.fit) : image,
						)
					},
				),
			)

			if (!decoded.ok) {
				close_local_stream(path, stream.value)
				done(decoded)
			}
		}),
	)
	if (!opened.ok) done(opened)
}

function load_local(job: local_request) {
	probe(job.path, (ready) => {
		if (!ready.ok) return settle(job, ready)
		if (!ready.value)
			return settle(job, err("Invalid or oversized image dimensions"))

		decode_file(job.path, job, (image) => {
			const current = file_signature(job.path)?.value === job.revision
			settle(job, current ? image : ok(null))
		})
	})
}

function is_fresh_download(path: string): boolean {
	const info = attempt(() =>
		Gio.File.new_for_path(path).query_info(
			"standard::size,time::modified",
			Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
			null,
		),
	)
	if (!info.ok) return false

	const size = info.value.get_size()
	const age =
		Date.now() / 1000 - info.value.get_attribute_uint64("time::modified")
	return size > 0 && size <= max_download_bytes && age <= fresh_seconds
}

function start_download(
	uri: string,
	temporary: string,
): result<Gio.Subprocess> {
	if (GLib.mkdir_with_parents(cache_dir, 0o700) !== 0)
		return err("Cannot create artwork cache")
	return attempt(() =>
		Gio.Subprocess.new(
			[
				"curl",
				"--fail",
				"--silent",
				"--location",
				"--proto",
				"=http,https",
				"--proto-redir",
				"=http,https",
				"--connect-timeout",
				"5",
				"--max-time",
				"15",
				"--max-filesize",
				String(max_download_bytes),
				"--output",
				temporary,
				uri,
			],
			Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE,
		),
	)
}

function finish_download(
	process: Gio.Subprocess,
	response: Gio.AsyncResult,
	uri: string,
	temporary: string,
	path: string,
): result<void> {
	const waited = attempt(() => process.wait_finish(response))
	if (!waited.ok) return waited
	if (!process.get_successful()) return err(`curl failed for ${uri}`)

	const file = Gio.File.new_for_path(temporary)
	const size = file_size(temporary)
	if (!size.ok) return size
	if (!size.value || size.value > max_download_bytes)
		return err("Artwork exceeds 8 MiB")

	return confirmed(
		attempt(() =>
			file.move(
				Gio.File.new_for_path(path),
				Gio.FileCopyFlags.OVERWRITE,
				null,
				null,
			),
		),
		"Failed to publish downloaded artwork",
	)
}

function remove_temporary(path: string) {
	const removed = attempt(() => Gio.File.new_for_path(path).delete(null))
	const tag = `textures: Failed to remove temporary artwork ${path}`
	if (removed.ok) {
		if (!removed.value) console.error(tag)
		return
	}

	if (is_not_found_error(removed.err)) return

	log_error(removed, tag)
}

function deliver_download(uri: string, path: string) {
	const subscribers = http_jobs.get(uri)!
	let index = 0
	let invalid = false
	decoding_paths.add(path)

	probe(path, (ready) => {
		if (ready.ok && ready.value) return next()

		const failure = ready.ok
			? err(`Invalid or oversized image dimensions: ${path}`)
			: ready
		for (const subscriber of subscribers) deliver(subscriber, failure)
		invalid = true
		complete()
	})

	function next() {
		if (index === subscribers.length) return complete()

		const subscriber = subscribers[index++]
		decode_file(path, subscriber, (image) => {
			if (!image.ok) invalid = true
			deliver(subscriber, image)
			next()
		})
	}

	function complete() {
		if (invalid) {
			const removed = attempt(() => Gio.File.new_for_path(path).delete(null))
			log_error(removed, `textures: Failed to remove invalid artwork ${path}`)
		}

		decoding_paths.delete(path)
		http_jobs.delete(uri)
		finished()
	}
}

function fail_download(uri: string, temporary: string, failure: result<never>) {
	remove_temporary(temporary)
	for (const subscriber of http_jobs.get(uri)!) deliver(subscriber, failure)
	http_jobs.delete(uri)
	finished()
}

function download(uri: string, path: string) {
	const temporary = `${cache_dir}/.${GLib.uuid_string_random()}`
	const process = start_download(uri, temporary)
	if (!process.ok) {
		fail_download(uri, temporary, process)
		return
	}

	process.value.wait_async(null, (_source, response) => {
		const downloaded = finish_download(
			process.value,
			response,
			uri,
			temporary,
			path,
		)
		if (!downloaded.ok) {
			fail_download(uri, temporary, downloaded)
			return
		}

		decoding_paths.add(path)
		prune_disk()
		deliver_download(uri, path)
	})
}

function load_http(uri: string) {
	const path = `${cache_dir}/${sha1(uri)}`
	if (is_fresh_download(path)) deliver_download(uri, path)
	else download(uri, path)
}

function request_http(uri: string, request: request) {
	const subscribers = http_jobs.get(uri)
	if (subscribers) {
		if (subscribers.length >= max_subscribers)
			deliver(request, err("Artwork subscriber queue full"))
		else subscribers.push(request)
		return
	}

	http_jobs.set(uri, [request])
	if (enqueue(() => load_http(uri))) return

	http_jobs.delete(uri)
	queue_full(request)
}

function decode_inline(uri: string, request: request) {
	deliver(request, inline_texture(uri, request.size, request.fit))
	inline_bytes_queued -= uri.length
	finished()
}

function request_inline(uri: string, request: request) {
	if (inline_bytes_queued + uri.length > max_inline_queue_bytes) {
		deliver(request, err("Inline artwork queue full"))
		return
	}

	inline_bytes_queued += uri.length
	if (enqueue(() => decode_inline(uri, request))) return

	inline_bytes_queued -= uri.length
	queue_full(request)
}

function request_local(image: local_image, request: request) {
	const job = { ...request, path: image.path, revision: image.revision }
	if (!enqueue(() => load_local(job))) queue_full(request)
}

function request_texture(uri: string, source: image_source, request: request) {
	if (source.kind === "http") request_http(uri, request)
	else if (source.kind === "data") request_inline(uri, request)
	else request_local(source, request)
}

function exceeds_uri_limit(uri: string, kind: image_uri_kind) {
	if (kind === "data") return uri.length > max_encoded_bytes + 128
	if (kind === "http") return uri.length > max_uri_length
	return false
}

function resolve_local(uri: string): local_image | null {
	const path = local_path(uri)
	if (!path) return null

	const signature = file_signature(path)
	if (!signature || signature.size <= 0) return null
	if (signature.size > max_image_bytes) {
		console.error("textures: Local image exceeds 64 MiB")
		return null
	}
	return { kind: "local", path, revision: signature.value }
}

function image_source(uri: string): image_source | null {
	const kind = classify_image_uri(uri)
	if (kind === "unknown") return null
	if (exceeds_uri_limit(uri, kind)) {
		console.error("textures: Image URI exceeds length limit")
		return null
	}

	if (kind === "local") return resolve_local(uri)
	return { kind }
}

function texture_key(
	uri: string,
	source: image_source,
	size: number,
	fit: fit,
) {
	const identifier = source.kind === "data" ? sha1(uri) : uri
	const revision = source.kind === "local" ? source.revision : ""
	return `${fit}:${size}:${identifier}:${revision}`
}

function texture_view(result: Accessor<texture_result>) {
	return { result, texture: result.as((image) => image ?? null) }
}

const empty = texture_view(createState<texture_result>(null)[0])

function new_request(key: string, size: number, fit: fit, expires = Infinity) {
	const [image, set] = createState<texture_result>(undefined)
	return { key, size, fit, entry: { view: texture_view(image), set, expires } }
}

export function create_texture_accessor(
	uri: string,
	size: number,
	fit: fit = "square",
): Accessor<Gdk.Texture | null> {
	return create_texture_request(uri, size, fit).texture
}

export function create_texture_request(
	uri: string,
	size: number,
	fit: fit = "square",
) {
	if (!uri || !valid_size(size)) return empty

	const source = image_source(uri)
	if (!source) return empty

	const bounded = Math.min(size, max_size)
	const key = texture_key(uri, source, bounded, fit)
	const now = GLib.get_monotonic_time()
	const cached = accessor_cache.get(key)
	if (cached && now <= cached.expires) return cached.view

	if (source.kind === "local" && pending.length >= max_pending) {
		const queued = createExternal<texture_result>(undefined, (set) => {
			let stop: (() => void) | undefined

			const retry = () => {
				const { result } = create_texture_request(uri, bounded, fit)
				const update = () => set(result.peek())
				stop = result.subscribe(update)
				update()
			}

			if (pending.length >= max_pending) waiting.add(retry)
			else retry()
			return () => {
				waiting.delete(retry)
				stop?.()
			}
		})
		return texture_view(queued)
	}

	const expires =
		source.kind === "http" ? now + fresh_seconds * 1_000_000 : Infinity
	const request = new_request(key, bounded, fit, expires)

	for (const [key, item] of accessor_cache)
		if (item.expires < now) accessor_cache.delete(key)
	accessor_cache.set(key, request.entry)
	if (accessor_cache.size > max_cached_textures)
		accessor_cache.delete(accessor_cache.keys().next().value!)

	request_texture(uri, source, request)
	return request.entry.view
}

export function create_display_texture(
	uri: string,
	size: number,
): Accessor<Gdk.Texture | null> {
	if (!uri || !valid_size(size)) return empty.texture

	const source = image_source(uri)
	if (!source) return empty.texture

	const bounded = Math.min(size, max_display_size)
	const key = texture_key(uri, source, bounded, "contain")
	const request = new_request(key, bounded, "contain")
	request_texture(uri, source, request)
	return request.entry.view.texture
}

export function blank_texture(): Gdk.Texture {
	if (!hidden_drag_texture)
		hidden_drag_texture = Gdk.MemoryTexture.new(
			1,
			1,
			Gdk.MemoryFormat.R8G8B8A8,
			new Uint8Array([0, 0, 0, 0]),
			4,
		)
	return hidden_drag_texture
}
