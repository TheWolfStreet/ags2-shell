import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"

import type {
	Accessor,
	createComputed as Computed,
	createState as State,
} from "gnim"

import { load_module } from "../load_module.ts"
import { gio_uri_path, gnim } from "../helpers.ts"

const { createState, createComputed } = gnim as {
	createState: typeof State
	createComputed: typeof Computed
}

type read_request = {
	path: string
	callback: (source: unknown, result: unknown) => void
}
type async_callback = (source: unknown, result: unknown) => void
type dimensions = { get_width(): number; get_height(): number }

type file_data = {
	special?: boolean
	size?: number
	modified?: number
	usec?: number
}

const files = new Map<string, file_data>()

const reads: read_request[] = []
const decodes: async_callback[] = []
const decode_bounds: number[][] = []
const downloads: async_callback[] = []
const created: dimensions[] = []
const written_bytes: Uint8Array[] = []
const cache = new Map<string, file_data>()
const faults = new Set<string>()
const listing: { name: string; size: number; modified: number }[] = []
const deleted: string[] = []

let closed = 0
let enumerators_closed = 0
let loader_closed = 0
let dimensions = [8, 8]
let image_dimensions = [8, 8]

const pixbuf = {
	copy_area() {},
	get_width: () => image_dimensions[0],
	get_height: () => image_dimensions[1],
	scale_simple: () => (faults.has("scale") ? null : { copy_area() {} }),
}

const mocks = {
	gdk: {
		Gdk: {
			Texture: {
				new_for_pixbuf: (value) => {
					if (faults.has("texture")) throw new Error("texture upload failed")

					created.push(value)
					return { image: true }
				},
			},
		},
	},
	glib: {
		FileTest: { EXISTS: 1 },
		file_test: (path) => files.has(path),
		Error: class extends Error {
			code: number

			constructor(code: number) {
				super(`io error ${code}`)
				this.code = code
			}

			matches(_domain, code) {
				return code === this.code
			}
		},
		get_monotonic_time: () => 0,
		path_is_absolute: (path) => path.startsWith("/"),
		uuid_string_random: () => "temporary",
		compute_checksum_for_string: (_type, uri) =>
			uri.replace(/\W/g, "a").slice(0, 40).padEnd(40, "b"),
		ChecksumType: { SHA1: 1 },
		PRIORITY_DEFAULT: 0,
		mkdir_with_parents: () => (faults.has("mkdir") ? -1 : 0),
		base64_decode: (encoded) =>
			faults.has("huge-decode")
				? { length: 8 * 1024 * 1024 + 1 }
				: Buffer.from(encoded, "base64"),
		Bytes: class {
			data: Uint8Array

			constructor(data: Uint8Array) {
				this.data = data
			}
		},
	},
	gio: {
		FileType: { REGULAR: 1 },
		FileQueryInfoFlags: { NONE: 0, NOFOLLOW_SYMLINKS: 1 },
		FileCopyFlags: { OVERWRITE: 1 },
		SubprocessFlags: { STDOUT_SILENCE: 1, STDERR_SILENCE: 2 },
		io_error_quark: () => 0,
		IOErrorEnum: { NOT_FOUND: 1 },
		File: {
			new_for_uri: (uri) => ({
				get_path: () => {
					if (faults.has("uri-path")) throw new Error("path lookup failed")
					return gio_uri_path(uri)
				},
			}),
			new_for_path: (path) => ({
				enumerate_children: () => {
					if (faults.has("enumerate")) throw new Error("enumerate failed")

					const pending = listing.map((entry) => ({
						get_name: () => entry.name,
						get_size: () => entry.size,
						get_attribute_uint64: () => entry.modified,
					}))
					return {
						next_file: () => {
							if (faults.has("next-file")) throw new Error("next failed")
							return pending.shift() ?? null
						},
						close() {
							enumerators_closed++
						},
					}
				},
				query_info: () => {
					const data = files.get(path) ?? cache.get(path)
					if (!data) throw new Error("missing")
					return {
						get_file_type: () => (data.special ? 4 : 1),
						get_size: () => data.size ?? 100,
						get_attribute_uint64: () => data.modified ?? 1,
						get_attribute_uint32: () => data.usec ?? 0,
						get_attribute_string: () => "",
					}
				},
				read_async: (_priority, _cancel, callback) => {
					if (faults.has("read-start")) throw new Error("read start failed")
					if (cache.has(path) && !faults.has("hold-http"))
						return callback(null, {})

					reads.push({ path, callback })
				},
				read_finish: () => {
					if (faults.has("read-finish")) throw new Error("read failed")
					return {
						path,
						close: () => {
							closed++
							if (faults.has("stream-close"))
								throw new Error("stream close failed")
						},
					}
				},
				move: (target) => {
					if (faults.has("move-throws")) throw new Error("move failed")
					if (faults.has("move")) return false

					cache.delete(path)
					cache.set(target.path, { size: 100, modified: Date.now() / 1000 })
					return true
				},
				delete: () => {
					deleted.push(path)
					if (faults.has("delete-missing"))
						throw new mocks.glib.Error(mocks.gio.IOErrorEnum.NOT_FOUND)
					if (faults.has("delete-throws")) throw new Error("delete failed")
					if (faults.has("delete-false")) return false

					cache.delete(path)
					return true
				},
				path,
			}),
		},
		Subprocess: {
			new: () => {
				if (faults.has("spawn")) throw new Error("spawn failed")
				return {
					wait_async: (_cancel, callback) => downloads.push(callback),
					wait_finish: () => {
						if (faults.has("wait")) throw new Error("wait failed")
						return true
					},
					get_successful: () => !faults.has("curl"),
				}
			},
		},
	},
	pixbuf: {
		InterpType: { BILINEAR: 0 },
		Colorspace: { RGB: 0 },
		Pixbuf: {
			get_file_info_async: (path, _cancel, callback) => callback(null, path),
			get_file_info_finish: () => mocks.pixbuf.Pixbuf.get_file_info(),
			get_file_info: () => {
				if (faults.has("file-info")) throw new Error("file info failed")
				return [{}, ...dimensions]
			},
			new_from_stream_at_scale_async: (
				stream,
				width,
				height,
				aspect,
				_cancel,
				callback,
			) => {
				if (faults.has("decode-start")) throw new Error("decode start failed")
				const complete = (source, response) =>
					callback(source, { ...response, width, height, aspect })
				if (cache.has(stream.path) && !faults.has("hold-http"))
					return complete(null, {})

				decode_bounds.push([width, height])
				decodes.push(complete)
			},
			new_from_stream_finish: (response) => {
				if (faults.has("file-decode")) throw new Error("decode failed")
				if (faults.has("unscaled-decode")) return pixbuf

				const scale = response.aspect
					? Math.min(
							response.width / image_dimensions[0],
							response.height / image_dimensions[1],
						)
					: null
				const width = scale
					? Math.max(1, Math.round(image_dimensions[0] * scale))
					: response.width
				const height = scale
					? Math.max(1, Math.round(image_dimensions[1] * scale))
					: response.height
				return {
					...pixbuf,
					get_width: () => width,
					get_height: () => height,
				}
			},
			new: (_space, _alpha, _bits, width, height) =>
				faults.has("allocate")
					? null
					: {
							fill() {},
							get_width: () => width,
							get_height: () => height,
						},
		},
		PixbufLoader: {
			new: () => {
				let wrote = false
				let prepared: (
					loader: unknown,
					width: number,
					height: number,
				) => void = () => {}
				return {
					connect: (_signal, callback) => {
						prepared = callback
					},
					set_size() {},
					write_bytes(value) {
						if (faults.has("write")) throw new Error("write failed")
						written_bytes.push(value.data)
						wrote = true
						prepared(null, image_dimensions[0], image_dimensions[1])
					},
					close() {
						loader_closed++
						if (faults.has("close")) throw new Error("close failed")
						return true
					},
					get_pixbuf: () => (wrote && !faults.has("no-pixbuf") ? pixbuf : null),
				}
			},
		},
	},
	env: { paths: { cache: "/mock-cache" } },
}

const files_module = await load_module("lib/files.ts", {
	"gi://Gio": { default: mocks.gio },
	"gi://GLib": { default: mocks.glib },
})

const {
	classify_image_uri,
	create_display_texture,
	create_texture_accessor,
	create_texture_request,
	decode_size,
} = await load_module("lib/textures.ts", {
	ags: { createState, createExternal: gnim.createExternal },
	"ags/gtk4": { Gdk: mocks.gdk.Gdk },
	"gi://GLib": { default: mocks.glib },
	"gi://Gio": { default: mocks.gio },
	"gi://GdkPixbuf": { default: mocks.pixbuf },
	"$lib/env": { default: mocks.env },
	"$lib/files": files_module,
})

test("decode sizes snap up to a fixed step so nearby scales share one decode", () => {
	assert.deepEqual(
		[1, 16, 33, 48, 64, 65, 140, 286, 512, 900].map(decode_size),
		[32, 32, 64, 64, 64, 128, 256, 512, 512, 512],
	)
})

test("raw image prefixes are anchored and ambiguous existing paths stay local", () => {
	files.set("/9j/local", {})
	assert.equal(classify_image_uri("/9j/local"), "local")
	assert.equal(classify_image_uri("/9j/AA=="), "data")
	assert.equal(classify_image_uri(" iVBORw0KGgo="), "data")
	assert.equal(classify_image_uri("other/9j/AA"), "unknown")
	assert.equal(classify_image_uri("otheriVBORw0KGgo"), "unknown")
	assert.equal(classify_image_uri("/9j/photo.jpg"), "local")
})

test("special and empty files never enter the image queue", () => {
	files.set("/pipe", { special: true })
	files.set("/empty", { size: 0 })
	for (const path of ["/pipe", "/empty"])
		assert.equal(create_texture_accessor(path, 32)(), null)
	assert.equal(reads.length, 0)
})

test("queued square textures also clamp before decoding and caching", () => {
	files.set("/mock/direct.png", { size: 100 })
	const oversized = create_texture_accessor("/mock/direct.png", 520)
	reads.shift()!.callback(null, {})
	assert.deepEqual(decode_bounds.at(-1), [512, 512])
	decodes.shift()!(null, {})
	assert.deepEqual(oversized(), { image: true })
	assert.equal(create_texture_accessor("/mock/direct.png", 512), oversized)
	assert.equal(create_texture_accessor("/mock/direct.png", 0)(), null)
})

test("overscale requests share the bounded decode and cache entry", () => {
	files.set("/mock/zoom.png", { size: 100 })
	const initial = reads.length
	const zoomed = create_texture_accessor("/mock/zoom.png", 520, "contain")
	const maximum = create_texture_accessor("/mock/zoom.png", 512, "contain")
	assert.equal(zoomed, maximum)
	assert.equal(reads.length, initial + 1)

	reads.shift()!.callback(null, {})
	assert.deepEqual(decode_bounds.at(-1), [512, 512])
	decodes.shift()!(null, {})
	assert.deepEqual(zoomed(), { image: true })
	assert.deepEqual(
		create_texture_accessor("/mock/zoom.png", 520, "contain")(),
		{ image: true },
	)
	assert.equal(reads.length, initial)
	assert.equal(create_texture_accessor("/mock/zoom.png", 0, "contain")(), null)
})

test("an accepted 6000x6000 wallpaper decodes as a thumbnail but 6400x6400 is rejected", (t) => {
	files.set("/mock/wallpaper.png", { size: 64 * 1024 * 1024 })
	const initial = reads.length
	const error_mock = t.mock.method(console, "error", () => {})
	try {
		dimensions = [6000, 6000]
		const preview = create_texture_accessor("/mock/wallpaper.png", 520)
		assert.equal(reads.length, initial + 1)
		reads.shift()!.callback(null, {})
		assert.deepEqual(decode_bounds.at(-1), [512, 512])
		decodes.shift()!(null, {})
		assert.deepEqual(preview(), { image: true })

		dimensions = [6400, 6400]
		files.set("/mock/too-many-pixels.png", { size: 100 })
		assert.equal(
			create_texture_accessor("/mock/too-many-pixels.png", 32)(),
			null,
		)
		assert.equal(reads.length, initial)
	} finally {
		dimensions = [8, 8]
		error_mock.mock.restore()
	}
})

test("HTTP requests above 512 share the same bounded subscriber", () => {
	const uri = "https://example.invalid/overscale.png"
	const zoomed = create_texture_accessor(uri, 520, "contain")
	const maximum = create_texture_accessor(uri, 512, "contain")
	assert.equal(zoomed, maximum)
	assert.equal(downloads.length, 1)

	cache.set("/mock-cache/artwork/.temporary", { size: 100 })
	downloads.shift()!(null, {})
	assert.deepEqual(zoomed(), { image: true })
})

test("absurd thumbnail dimensions are rejected before decoding", (t) => {
	const initial = reads.length
	const error_mock = t.mock.method(console, "error", () => {})
	try {
		for (const size of [
			[8193, 1],
			[1, 8193],
			[1_000_000_000, 1],
			[1, 1_000_000_000],
			[6400, 6400],
			[0, 1],
			[1, 0],
		]) {
			dimensions = size
			const path = `/mock/absurd-${size.join("x")}.png`
			files.set(path, { size: 100 })
			assert.equal(create_texture_accessor(path, 256, "contain")(), null)
			assert.equal(reads.length, initial)
		}
	} finally {
		dimensions = [8, 8]
		error_mock.mock.restore()
	}
})

test("display textures decode at the requested size without the thumbnail cap or cache", () => {
	files.set("/mock/display.png", { size: 100 })
	image_dimensions = [2560, 1600]
	try {
		const initial = reads.length
		const preview = create_display_texture("/mock/display.png", 1850)
		const again = create_display_texture("/mock/display.png", 1850)
		assert.notEqual(preview, again)
		assert.equal(reads.length, initial + 2)

		reads.shift()!.callback(null, {})
		assert.deepEqual(decode_bounds.at(-1), [1850, 1850])
		decodes.shift()!(null, {})
		assert.deepEqual(
			[created.at(-1)!.get_width(), created.at(-1)!.get_height()],
			[1850, 1156],
		)
		assert.deepEqual(preview(), { image: true })

		reads.shift()!.callback(null, {})
		decodes.shift()!(null, {})
		create_display_texture("/mock/display.png", 20000)
		reads.shift()!.callback(null, {})
		assert.deepEqual(decode_bounds.at(-1), [8192, 8192])
		decodes.shift()!(null, {})
		assert.equal(create_display_texture("/mock/display.png", 0)(), null)
		assert.equal(create_display_texture("", 1850)(), null)

		create_texture_accessor("/mock/display.png", 1850, "contain")
		reads.shift()!.callback(null, {})
		assert.deepEqual(decode_bounds.at(-1), [512, 512])
		decodes.shift()!(null, {})
		assert.equal(reads.length, initial)
	} finally {
		image_dimensions = [8, 8]
	}
})

test("notification-style preview keeps landscape dimensions without square padding", () => {
	files.set("/mock/landscape.png", { size: 100 })
	image_dimensions = [80, 45]
	try {
		const preview = create_texture_accessor(
			"/mock/landscape.png",
			80,
			"contain",
		)
		const square = create_texture_accessor("/mock/landscape.png", 80)
		assert.notEqual(preview, square)
		assert.equal(decodes.length, 0)

		reads.shift()!.callback(null, {})
		decodes.shift()!(null, {})
		assert.deepEqual(
			[created.at(-1)!.get_width(), created.at(-1)!.get_height()],
			[80, 45],
		)
		assert.deepEqual(preview(), { image: true })

		reads.shift()!.callback(null, {})
		decodes.shift()!(null, {})
		assert.deepEqual(
			[created.at(-1)!.get_width(), created.at(-1)!.get_height()],
			[80, 80],
		)
	} finally {
		image_dimensions = [8, 8]
	}
})

test("portrait preview keeps its aspect and HTTP fit variants share the download", () => {
	const uri = "https://example.invalid/portrait.png"
	image_dimensions = [130, 260]
	try {
		const preview = create_texture_accessor(uri, 260, "contain")
		const square = create_texture_accessor(uri, 260)
		assert.equal(downloads.length, 1)
		cache.set("/mock-cache/artwork/.temporary", { size: 100 })
		downloads.shift()!(null, {})
		assert.deepEqual(preview(), { image: true })
		assert.deepEqual(square(), { image: true })
		assert.deepEqual(
			created.slice(-2).map((value) => [value.get_width(), value.get_height()]),
			[
				[130, 260],
				[260, 260],
			],
		)
	} finally {
		image_dimensions = [8, 8]
	}
})

test("file URI decoding and revision keys prevent stale async delivery", () => {
	const initial_closed = closed
	files.set("/mock/a b.png", { size: 100, usec: 1 })
	const old = create_texture_accessor("file:///mock/a%20b.png", 32)
	assert.equal(reads.at(-1)!.path, "/mock/a b.png")

	files.set("/mock/a b.png", { size: 100, usec: 2 })
	const fresh = create_texture_accessor("file:///mock/a%20b.png", 32)
	assert.notEqual(fresh, old)
	reads.shift()!.callback(null, {})
	decodes.shift()!(null, {})
	assert.equal(old(), null)
	assert.equal(closed, initial_closed + 1)

	reads.shift()!.callback(null, {})
	decodes.shift()!(null, {})
	assert.deepEqual(fresh(), { image: true })
	assert.equal(closed, initial_closed + 2)
})

test("a failed local decode publishes a terminal result and allows a retry", (t) => {
	const path = "/mock/invalid-avatar.png"
	files.set(path, { size: 100 })
	const { result, texture } = create_texture_request(path, 56)
	assert.equal(result(), undefined)
	assert.equal(texture(), null)
	const updates: unknown[] = []
	const stop = result.subscribe(() => updates.push(result.peek()))
	reads.shift()!.callback(null, {})
	assert.deepEqual(
		failures(t, ["file-decode"], () => decodes.shift()!(null, {})),
		["decode failed"],
	)
	assert.deepEqual(updates, [null])
	stop()

	const retry = create_texture_request(path, 56)
	assert.equal(retry.result(), undefined)
	reads.shift()!.callback(null, {})
	decodes.shift()!(null, {})
	assert.deepEqual(retry.result(), { image: true })
	assert.equal(retry.texture(), retry.result())
})

test("HTTP subscribers can join during sequential decoding", () => {
	const uri = "https://example.invalid/late"
	const first = create_texture_accessor(uri, 32)
	cache.set(temporary_artwork, { size: 100 })
	faults.add("hold-http")
	downloads.shift()!(null, {})
	const late = create_texture_accessor(uri, 33)
	for (const texture of [first, late]) {
		assert.equal(reads.length, 1)
		reads.shift()!.callback(null, {})
		decodes.shift()!(null, {})
		assert.deepEqual(texture(), { image: true })
	}
	faults.delete("hold-http")
	assert.equal(downloads.length, 0)
})

test("oversized local files are rejected before any stream is opened", (t) => {
	files.set("/mock/oversized-file.png", { size: 64 * 1024 * 1024 + 1 })
	const before = reads.length
	const errors: unknown[][] = []
	const error_mock = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)

	try {
		assert.equal(
			create_texture_accessor("/mock/oversized-file.png", 32)(),
			null,
		)
		assert.equal(reads.length, before)
		assert.equal(errors.length, 1)
	} finally {
		error_mock.mock.restore()
	}
})

test("a texture that fails to build settles its request and frees the decode slot", (t) => {
	const errors: unknown[][] = []
	const error_mock = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)
	faults.add("texture")

	try {
		for (let index = 0; index < 5; index++) {
			const path = `/mock/broken-${index}.png`
			files.set(path, { size: 100 })
			const texture = create_texture_accessor(path, 32, "contain")
			reads.shift()!.callback(null, {})
			decodes.shift()!(null, {})
			assert.equal(texture(), null)
		}
	} finally {
		faults.delete("texture")
		error_mock.mock.restore()
	}
	assert.equal(
		errors.filter(
			([, cause]) => (cause as Error)?.message === "texture upload failed",
		).length,
		5,
	)

	files.set("/mock/after-broken.png", { size: 100 })
	const healthy = create_texture_accessor(
		"/mock/after-broken.png",
		32,
		"contain",
	)
	reads.shift()!.callback(null, {})
	decodes.shift()!(null, {})
	assert.deepEqual(healthy(), { image: true })
})

test("only four local decodes run and the pending queue is bounded", (t) => {
	const initial = reads.length
	const textures: Accessor<unknown>[] = []
	const errors: unknown[][] = []
	const error_mock = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)

	try {
		for (let index = 0; index < 69; index++) {
			const path = `/mock/${index}.png`
			files.set(path, { size: 100 })
			textures.push(create_texture_accessor(path, 32))
		}
	} finally {
		error_mock.mock.restore()
	}
	assert.equal(reads.length - initial, 4)
	assert.deepEqual(errors, [])

	while (reads.length) {
		reads.shift()!.callback(null, {})
		decodes.shift()!(null, {})
	}

	for (const texture of textures.slice(0, 68))
		assert.deepEqual(texture(), { image: true })
	assert.equal(textures[68](), null)
})

test("subscribed overflow thumbnails retry as slots free unless disposed", (t) => {
	const textures: Accessor<unknown>[] = []
	logged(t, [], () => {
		for (let i = 0; i < 71; i++) {
			const path = `/burst/${i}`
			files.set(path, {})
			textures.push(create_texture_accessor(path, 32))
		}
	})

	const stops = textures.map((texture) => texture.subscribe(() => {}))
	stops.pop()!()
	while (reads.length) {
		assert.ok(reads.length <= 4)
		reads.shift()!.callback(null, {})
		decodes.shift()!(null, {})
	}

	assert.equal(textures.pop()!(), null)

	for (const texture of textures) assert.deepEqual(texture(), { image: true })
	for (const stop of stops) stop()
})

test("68 rendered Gnim consumers drain once even after texture cache eviction", () => {
	const views: Accessor<unknown>[] = []
	const dispose: (() => void)[] = []
	let lookups = 0

	for (let index = 0; index < 68; index++) {
		const path = `/render/${index}.png`
		files.set(path, { size: 100 })
		const selected = createComputed(() => {
			lookups++
			return create_texture_accessor(path, 32)
		})
		const rendered = createComputed(() => selected()())
		dispose.push(rendered.subscribe(() => rendered.peek()))
		views.push(rendered)
	}

	assert.equal(reads.length, 4)

	const initial_lookups = lookups
	assert.equal(initial_lookups, 136)

	while (reads.length) {
		reads.shift()!.callback(null, {})
		decodes.shift()!(null, {})
	}
	assert.equal(lookups, initial_lookups)

	for (const view of views) assert.deepEqual(view.peek(), { image: true })
	assert.equal(reads.length, 0)
	for (const unsubscribe of dispose) unsubscribe()
})

test("Gnim selection switches on URI, size, and explicit revision", () => {
	files.set("/selection/one.png", { size: 100, usec: 1 })
	files.set("/selection/two.png", { size: 100, usec: 1 })
	const [uri, set_uri] = createState("/selection/one.png")
	const [size, set_size] = createState(32)
	const [revision, set_revision] = createState(0)
	let lookups = 0

	const selected = createComputed(() => {
		revision()
		lookups++
		return create_texture_accessor(uri(), size())
	})
	const rendered = createComputed(() => selected()())
	const unsubscribe = rendered.subscribe(() => rendered.peek())

	const complete = () => {
		reads.shift()!.callback(null, {})
		decodes.shift()!(null, {})
		assert.deepEqual(rendered.peek(), { image: true })
	}

	try {
		complete()
		set_size(48)
		assert.equal(rendered.peek(), null)

		complete()

		set_uri("/selection/two.png")
		assert.equal(rendered.peek(), null)

		complete()

		files.set("/selection/two.png", { size: 100, usec: 2 })
		set_revision(1)
		assert.equal(rendered.peek(), null)

		complete()
		assert.equal(lookups, 5)
		assert.equal(reads.length, 0)
	} finally {
		unsubscribe()
	}
})

function failures(t: TestContext, active: string[], run: () => void): string[] {
	const errors: unknown[][] = []
	const error_mock = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)
	for (const fault of active) faults.add(fault)
	try {
		run()
	} finally {
		faults.clear()
		error_mock.mock.restore()
	}
	return errors.map(([, error]) => (error as Error).message)
}

function inline_failure(
	t: TestContext,
	active: string[],
	size: number,
	uri = "data:image/png;base64,iVBORw0KGgo=",
) {
	let texture: Accessor<unknown> | null = null
	const messages = failures(t, active, () => {
		texture = create_texture_accessor(uri, size)
	})
	assert.equal(texture!(), null)
	return messages
}

test("inline artwork decodes through the loader", () => {
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==",
		"base64",
	)
	const before = written_bytes.length
	const texture = create_texture_accessor(
		`data:image/png;base64,${png.toString("base64")}`,
		101,
		"contain",
	)
	assert.equal(written_bytes.length, before + 1)
	assert.deepEqual(written_bytes.at(-1), png)
	assert.equal(created.at(-1), pixbuf)
	assert.deepEqual(texture(), { image: true })
})

test("inline artwork failures carry their reason", (t) => {
	assert.deepEqual(inline_failure(t, [], 102, "data:image/png,iVBORw0KGgo="), [
		"Unsupported inline image encoding",
	])
	assert.deepEqual(
		inline_failure(
			t,
			[],
			103,
			`data:image/png;base64,${"A".repeat(11_184_820)}`,
		),
		["Inline artwork exceeds 8 MiB"],
	)
	assert.deepEqual(
		inline_failure(
			t,
			[],
			110,
			`data:image/png;base64,iVBORw0KGgo=${" ".repeat(11_184_818)}`,
		),
		["Inline artwork exceeds 8 MiB"],
	)
	assert.deepEqual(
		logged(t, [], () =>
			assert.equal(
				create_texture_accessor(`iVBORw0KGgo${"A".repeat(11_184_930)}`, 111)(),
				null,
			),
		),
		[["textures: Image URI exceeds length limit", undefined]],
	)
	assert.deepEqual(inline_failure(t, ["huge-decode"], 104), [
		"Inline artwork exceeds 8 MiB",
	])
	assert.deepEqual(inline_failure(t, ["no-pixbuf"], 105), [
		"Failed to decode inline image",
	])

	image_dimensions = [9000, 8]
	try {
		assert.deepEqual(inline_failure(t, [], 106), [
			"Invalid or oversized inline image dimensions",
		])
	} finally {
		image_dimensions = [8, 8]
	}
})

test("inline loader is closed after a failed write and its close error wins", (t) => {
	const before = loader_closed
	assert.deepEqual(inline_failure(t, ["write"], 107), ["write failed"])
	assert.equal(loader_closed, before + 1)
	assert.deepEqual(inline_failure(t, ["close"], 108), ["close failed"])
	assert.deepEqual(inline_failure(t, ["write", "close"], 109), ["close failed"])
	assert.equal(loader_closed, before + 3)
})

test("queued square textures report scale, allocation, and dimension failures", (t) => {
	files.set("/mock/direct-fail.png", { size: 100 })
	function square(size: number) {
		faults.add("unscaled-decode")
		const texture = create_texture_accessor("/mock/direct-fail.png", size)
		reads.shift()?.callback(null, {})
		decodes.shift()?.(null, {})
		faults.delete("unscaled-decode")
		return texture()
	}
	assert.deepEqual(
		failures(t, ["scale"], () => assert.equal(square(60), null)),
		["Failed to scale image"],
	)
	assert.deepEqual(
		failures(t, ["allocate"], () => assert.equal(square(61), null)),
		["Failed to allocate square image"],
	)
	assert.deepEqual(
		failures(t, ["file-info"], () => assert.equal(square(63), null)),
		["file info failed"],
	)

	dimensions = [9000, 8]
	try {
		assert.deepEqual(
			failures(t, [], () => assert.equal(square(62), null)),
			["Invalid or oversized image dimensions"],
		)
	} finally {
		dimensions = [8, 8]
	}
})

const temporary_artwork = "/mock-cache/artwork/.temporary"

function http_failure(
	t: TestContext,
	name: string,
	start: string[],
	finish: string[],
	staged: file_data | null = { size: 100 },
) {
	const uri = `https://example.invalid/${name}`
	let texture: Accessor<unknown> | null = null
	const pending = downloads.length
	cache.set(temporary_artwork, { size: 1 })
	const started = failures(t, start, () => {
		texture = create_texture_accessor(uri, 40)
	})

	if (downloads.length === pending) {
		assert.equal(texture!(), null)
		assert.equal(cache.has(temporary_artwork), false)
		return started
	}

	if (staged) cache.set(temporary_artwork, staged)
	else cache.delete(temporary_artwork)
	const finished = failures(t, finish, () => downloads.shift()!(null, {}))
	assert.equal(texture!(), null)
	assert.equal(cache.has(temporary_artwork), false)
	return [...started, ...finished]
}

test("HTTP download failures carry their reason and remove the staged file", (t) => {
	assert.deepEqual(http_failure(t, "mkdir", ["mkdir"], []), [
		"Cannot create artwork cache",
	])
	assert.deepEqual(http_failure(t, "spawn", ["spawn"], []), ["spawn failed"])
	assert.deepEqual(http_failure(t, "wait", [], ["wait"]), ["wait failed"])
	assert.deepEqual(http_failure(t, "curl", [], ["curl"]), [
		"curl failed for https://example.invalid/curl",
	])
	assert.deepEqual(http_failure(t, "missing", [], [], null), ["missing"])
	assert.deepEqual(
		http_failure(t, "oversized", [], [], { size: 8 * 1024 * 1024 + 1 }),
		["Artwork exceeds 8 MiB"],
	)
	assert.deepEqual(http_failure(t, "move", [], ["move"]), [
		"Failed to publish downloaded artwork",
	])
	assert.deepEqual(http_failure(t, "move-throws", [], ["move-throws"]), [
		"move failed",
	])
})

test("downloaded artwork that cannot be decoded is removed from the cache", (t) => {
	const published = (name: string) =>
		`/mock-cache/artwork/${`https://example.invalid/${name}`.replace(/\W/g, "a").slice(0, 40).padEnd(40, "b")}`
	assert.deepEqual(http_failure(t, "decode-throws", [], ["file-decode"]), [
		"decode failed",
	])
	assert.equal(cache.has(published("decode-throws")), false)

	dimensions = [9000, 8]
	try {
		assert.deepEqual(http_failure(t, "decode-oversized", [], []), [
			`Invalid or oversized image dimensions: ${published("decode-oversized")}`,
		])
	} finally {
		dimensions = [8, 8]
	}
	assert.equal(cache.has(published("decode-oversized")), false)
})

function logged(
	t: TestContext,
	active: string[],
	run: () => void,
): unknown[][] {
	const errors: unknown[][] = []
	const error_mock = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)
	for (const fault of active) faults.add(fault)
	try {
		run()
	} finally {
		faults.clear()
		error_mock.mock.restore()
	}
	return errors.map(([tag, error]) => [
		tag,
		error === undefined ? undefined : (error as Error).message,
	])
}

function local_failure(
	t: TestContext,
	name: string,
	active: string[],
	steps: string[],
) {
	const path = `/mock/local-${name}.png`
	files.set(path, { size: 100 })
	let texture: Accessor<unknown> | null = null
	const messages = logged(t, active, () => {
		texture = create_texture_accessor(path, 33)
		for (const step of steps) {
			if (step === "read") reads.shift()!.callback(null, {})
			if (step === "decode") decodes.shift()!(null, {})
		}
	})
	assert.equal(texture!(), null)
	assert.equal(reads.length, 0)
	assert.equal(decodes.length, 0)
	return messages
}

test("local load failures carry their reason and close what they opened", (t) => {
	const failure = (
		name: string,
		active: string[],
		steps: string[],
		reason: string,
	) => {
		const messages = local_failure(t, name, active, steps)
		assert.equal(messages.length, 1)
		assert.match(String(messages[0][0]), /^textures: Failed to load /)
		assert.equal(messages[0][1], reason)
	}
	failure("start", ["read-start"], [], "read start failed")
	failure("finish", ["read-finish"], ["read"], "read failed")

	const before = closed
	failure("decode", ["decode-start"], ["read"], "decode start failed")
	assert.equal(closed, before + 1)
	const close_messages = local_failure(
		t,
		"decode-close",
		["decode-start", "stream-close"],
		["read"],
	)
	assert.deepEqual(close_messages[0], [
		"textures: Failed to close /mock/local-decode-close.png",
		"stream close failed",
	])
	assert.match(String(close_messages[1][0]), /^textures: Failed to load /)
	assert.equal(close_messages[1][1], "decode start failed")

	dimensions = [9000, 8]
	try {
		failure("giant", [], [], "Invalid or oversized image dimensions")
	} finally {
		dimensions = [8, 8]
	}

	failure("info", ["file-info"], [], "file info failed")

	files.set("/mock/local-closing.png", { size: 100 })
	const messages = logged(t, [], () => {
		const texture = create_texture_accessor("/mock/local-closing.png", 34)
		reads.shift()!.callback(null, {})
		faults.add("stream-close")
		decodes.shift()!(null, {})
		assert.deepEqual(texture(), { image: true })
	})
	assert.deepEqual(messages, [
		[
			"textures: Failed to close /mock/local-closing.png",
			"stream close failed",
		],
	])
})

test("unusable file URIs are refused without reading and lookup failures are logged", (t) => {
	const pending = reads.length
	assert.deepEqual(
		logged(t, [], () =>
			assert.equal(create_texture_accessor("file:///bad%xx", 32)(), null),
		),
		[],
	)
	assert.equal(reads.length, pending)
	assert.deepEqual(
		logged(t, ["uri-path"], () =>
			assert.equal(
				create_texture_accessor("file:///mock/lookup.png", 32)(),
				null,
			),
		),
		[
			[
				"textures: Invalid file URI file:///mock/lookup.png",
				"path lookup failed",
			],
		],
	)
	assert.equal(reads.length, pending)
	assert.deepEqual(
		logged(t, [], () =>
			assert.equal(
				create_texture_accessor(`https://x.invalid/${"a".repeat(4096)}`, 32)(),
				null,
			),
		),
		[["textures: Image URI exceeds length limit", undefined]],
	)
	files.set("/mock/x.png", {})
	assert.equal(create_texture_accessor("file://remote/mock/x.png", 32)(), null)
	assert.equal(reads.length, pending)
	files.delete("/mock/x.png")
	assert.equal(create_texture_accessor("ftp://x/y.png", 32)(), null)
	assert.equal(create_texture_accessor("", 32)(), null)
	assert.deepEqual(
		logged(t, [], () =>
			assert.equal(create_texture_accessor("/mock/absent.png", 32)(), null),
		),
		[["textures: Failed to stat /mock/absent.png", "missing"]],
	)
	assert.equal(create_texture_accessor("/mock/absent.png", 1.5)(), null)
})

test("temporary artwork removal ignores a missing file and logs other failures", (t) => {
	const remove = (active: string[]) =>
		logged(t, active, () => {
			create_texture_accessor(`https://example.invalid/remove-${active}`, 40)
		})
	faults.clear()
	const tag =
		"textures: Failed to remove temporary artwork /mock-cache/artwork/.temporary"
	const missing = remove(["spawn", "delete-missing"])
	assert.equal(missing.length, 1)
	assert.match(String(missing[0][0]), /^textures: Failed to load /)
	assert.equal(missing[0][1], "spawn failed")
	for (const [fault, cause] of [
		["delete-false", undefined],
		["delete-throws", "delete failed"],
	] as const) {
		const messages = remove(["spawn", fault])
		assert.deepEqual(messages[0], [tag, cause])
		assert.equal(messages.length, 2)
		assert.match(String(messages[1][0]), /^textures: Failed to load /)
		assert.equal(messages[1][1], "spawn failed")
	}
})

test("pruning protects the published path and drops expired artwork", () => {
	const uri = "https://example.invalid/oldest"
	const path = "a".repeat(40)
	const hash = mocks.glib.compute_checksum_for_string
	mocks.glib.compute_checksum_for_string = () => path
	const texture = create_texture_accessor(uri, 33)
	mocks.glib.compute_checksum_for_string = hash

	listing.push(
		{ name: path, size: 1, modified: 1 },
		{ name: "b".repeat(40), size: 1, modified: 2 },
	)
	deleted.length = 0
	cache.set(temporary_artwork, { size: 100 })
	downloads.shift()!(null, {})
	assert.deepEqual(texture(), { image: true })
	assert.deepEqual(deleted, [`/mock-cache/artwork/${"b".repeat(40)}`])
	listing.length = 0
})

test("the artwork cache evicts the oldest entries beyond its count and size limits", (t) => {
	const now = Date.now() / 1000
	const hash = (index: number) => index.toString(16).padStart(40, "0")
	listing.length = 0
	for (let index = 0; index < 130; index++)
		listing.push({ name: hash(index), size: 1, modified: now - index / 10 })
	listing.push({ name: "not-a-hash", size: 1, modified: 0 })
	deleted.length = 0
	const closed_before = enumerators_closed

	const uri = "https://example.invalid/prune-count"
	const texture = create_texture_accessor(uri, 40)
	cache.set(temporary_artwork, { size: 100 })
	downloads.shift()!(null, {})
	assert.deepEqual(texture(), { image: true })
	assert.deepEqual(deleted, [
		`/mock-cache/artwork/${hash(129)}`,
		`/mock-cache/artwork/${hash(128)}`,
	])
	assert.equal(enumerators_closed, closed_before + 1)

	listing.length = 0
	listing.push(
		{ name: hash(1), size: 40 * 1024 * 1024, modified: now - 5 },
		{ name: hash(2), size: 30 * 1024 * 1024, modified: now - 9 },
		{ name: hash(3), size: 1, modified: now - 1 },
	)
	deleted.length = 0
	const sized = create_texture_accessor(
		"https://example.invalid/prune-size",
		40,
	)
	cache.set(temporary_artwork, { size: 100 })
	downloads.shift()!(null, {})
	assert.deepEqual(sized(), { image: true })
	assert.deepEqual(deleted, [`/mock-cache/artwork/${hash(2)}`])

	listing.length = 0

	for (const [fault, message] of [
		["enumerate", "enumerate failed"],
		["next-file", "next failed"],
	]) {
		const before = enumerators_closed
		const messages = logged(t, [], () => {
			create_texture_accessor(`https://example.invalid/prune-${fault}`, 40)
			cache.set(temporary_artwork, { size: 100 })
			faults.add(fault)
			downloads.shift()!(null, {})
		})
		assert.deepEqual(messages, [
			["textures: Failed to prune artwork cache", message],
		])
		assert.equal(enumerators_closed, before + (fault === "next-file" ? 1 : 0))
	}
})

test("queued work respects the inline byte budget and the shared queue bound", (t) => {
	const inline = (length: number) =>
		`data:image/png;base64,${"A".repeat(length)}`
	const textures: Accessor<unknown>[] = []
	let first_inline: Accessor<unknown> | null = null
	const messages = logged(t, [], () => {
		for (let index = 0; index < 4; index++) {
			files.set(`/queue/${index}.png`, { size: 100 })
			textures.push(create_texture_accessor(`/queue/${index}.png`, 32))
		}
		first_inline = create_texture_accessor(inline(9_000_000), 201)
		create_texture_accessor(inline(9_000_000), 202)
		for (let index = 4; index < 67; index++) {
			files.set(`/queue/${index}.png`, { size: 100 })
			textures.push(create_texture_accessor(`/queue/${index}.png`, 32))
		}
		create_texture_accessor("https://example.invalid/queued", 40)
		create_texture_accessor("https://example.invalid/queued", 41)
		create_texture_accessor(inline(7_000_000), 203)
	})
	assert.deepEqual(
		messages.map(([, message]) => message),
		[
			"Inline artwork queue full",
			"Artwork queue full",
			"Artwork queue full",
			"Artwork queue full",
		],
	)
	assert.equal(reads.length, 4)

	while (reads.length) {
		reads.shift()!.callback(null, {})
		decodes.shift()!(null, {})
	}
	for (const texture of textures) assert.deepEqual(texture(), { image: true })
	assert.deepEqual(first_inline!(), { image: true })
	assert.deepEqual(create_texture_accessor(inline(10_000_000), 204)(), {
		image: true,
	})
	assert.equal(downloads.length, 0)
})

test("one pending download accepts at most 128 subscribers", (t) => {
	const uri = "https://example.invalid/crowded"
	const textures: Accessor<unknown>[] = []
	const messages = logged(t, [], () => {
		for (let size = 1; size <= 129; size++)
			textures.push(create_texture_accessor(uri, size))
	})
	assert.deepEqual(
		messages.map(([, message]) => message),
		["Artwork subscriber queue full"],
	)
	assert.equal(downloads.length, 1)

	cache.set(temporary_artwork, { size: 100 })
	downloads.shift()!(null, {})
	for (const texture of textures.slice(0, 128))
		assert.deepEqual(texture(), { image: true })
	assert.equal(textures[128](), null)
})

test("a fresh cached download is reused without fetching again", () => {
	const uri = "https://example.invalid/fresh"
	const first = create_texture_accessor(uri, 40)
	cache.set(temporary_artwork, { size: 100 })
	downloads.shift()!(null, {})
	assert.deepEqual(first(), { image: true })
	assert.deepEqual(create_texture_accessor(uri, 41)(), { image: true })
	assert.equal(downloads.length, 0)

	const published = [...cache.keys()].find((path) => path.includes("fresh"))!
	cache.set(published, { size: 100, modified: Date.now() / 1000 - 61 })
	create_texture_accessor(uri, 42)
	assert.equal(downloads.length, 1)

	cache.set(temporary_artwork, { size: 100 })
	downloads.shift()!(null, {})

	cache.set(published, {
		size: 8 * 1024 * 1024 + 1,
		modified: Date.now() / 1000,
	})
	create_texture_accessor(uri, 43)
	assert.equal(downloads.length, 1)

	cache.set(temporary_artwork, { size: 100 })
	downloads.shift()!(null, {})
})
