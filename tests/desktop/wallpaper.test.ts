import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import {
	create_jsx,
	emitter,
	gnim,
	mount,
	queued_idle,
	tick,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"

type decode_mode = "static" | "animated" | "throws" | "empty" | "broken_frames"

async function wallpaper_fixture(
	t: TestContext,
	{
		decode = "static" as decode_mode,
		format = decode === "static" ? "png" : "gif",
		fallback = true,
		empty = false,
		hold = false,
	} = {},
) {
	const log: string[] = []
	const errors: unknown[][] = []
	const sources = new Map<number, () => unknown>()
	const delays: number[] = []
	const idles: (() => void)[] = []
	const stacks: any[] = []
	const windows: any[] = []
	const opened: any[] = []
	const [revision, set_revision] = gnim.createState(1)
	let filename_decodes = 0

	let next_source = 0
	let frame = 0
	let decodes = 0
	const sizes: string[] = []
	const frame_sizes: number[][] = []
	const pending: (() => void)[] = []
	const image = { width: 5120, height: 2880 }
	const logging = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)

	class Picture {
		paintable: unknown = "unset"
		texture: unknown = null

		set_paintable(value) {
			this.texture = value
			this.paintable = value?.label ?? value
		}
	}

	class Stack {
		static $gtype = "GtkStack"
		children = new Map<string, Picture>()
		visible = ""
		durations: number[] = []
		transition_type = 0
		transition_running = false
		handlers = new Map<number, { signal: string; handler: () => void }>()
		props: Record<string, any> = {}

		connect(signal, handler) {
			const id = this.handlers.size + 1
			this.handlers.set(id, { signal, handler })
			return id
		}

		disconnect(id) {
			this.handlers.delete(id)
		}

		finish_transition() {
			this.transition_running = false
			for (const { signal, handler } of this.handlers.values())
				if (signal === "notify::transition-running") handler()
		}

		add_named(child, name) {
			this.children.set(name, child)
		}

		set_transition_type(value) {
			this.transition_type = value
		}

		set_transition_duration(value) {
			this.durations.push(value)
		}

		set_visible_child_name(name) {
			this.visible = `${name}@${this.durations.at(-1)}`
			this.transition_running =
				this.durations.at(-1)! > 0 && this.transition_type !== 0
		}
	}

	let final_frame = false
	const iter = {
		get_delay_time: () => (final_frame ? -1 : 4),
		get_pixbuf: () => ({
			...image,
			toString: () => `frame${frame}`,
			scale_simple(width, height, interpolation) {
				assert.equal(interpolation, 2)
				return { width, height, toString: this.toString }
			},
		}),
		advance: () => {
			frame++
			return true
		},
	}

	const animation = {
		is_static_image: () => decode !== "animated" && decode !== "broken_frames",
		get_static_image: () => (decode === "empty" ? null : image),
		get_iter: () => {
			if (decode === "broken_frames") throw new Error("bad frame")
			return iter
		},
	}

	const make = (type, props: Record<string, any> = {}) => {
		if (type === "window") {
			const window = {
				...emitter(),
				props,
				mapped: false,
				realized: false,
				set_visible(value) {
					if (value && !this.realized) {
						this.realized = true
						this.emit("realize")
					}
					if (value && !this.mapped) this.emit("map")
					this.mapped = value
				},
				properties: [] as unknown[],
				get_mapped() {
					return this.mapped
				},
				set_property(name, value) {
					this.properties.push([name, value])
				},
			}
			windows.push(window)
			return window
		}
		if (type === Stack) {
			const stack = new Stack()
			stack.props = props
			stacks.push(stack)
			return stack
		}
		return { type, props }
	}

	const module = await load_module("widget/Wallpaper/index.tsx", {
		ags: { ...gnim },
		"ags/gtk4": {
			Astal: {
				Layer: { BACKGROUND: 0 },
				Exclusivity: { IGNORE: 2 },
				Keymode: { NONE: 0 },
				WindowAnchor: { TOP: 1, BOTTOM: 2, LEFT: 4, RIGHT: 8 },
			},
			Gdk: {
				Texture: {
					new_for_pixbuf: (pixbuf) => {
						if (decode === "animated")
							frame_sizes.push([pixbuf.width, pixbuf.height])
						return { label: `texture:${pixbuf}` }
					},
					new_from_filename: (path) => {
						filename_decodes++
						if (!fallback) throw new Error("unsupported format")
						return { label: `file:${path}` }
					},
				},
			},
			Gtk: {
				Picture,
				Stack,
				ContentFit: { COVER: 2 },
				StackTransitionType: { NONE: 0, CROSSFADE: 1 },
			},
		},
		"ags/gtk4/jsx-runtime": create_jsx(make),
		"$lib/time": { idle: queued_idle(idles) },
		"gi://GdkPixbuf": {
			default: {
				InterpType: { BILINEAR: 2 },
				PixbufAnimation: {
					new_from_stream_async(_stream, _cancel, done) {
						decodes++
						if (hold) pending.push(() => done(null, {}))
						else done(null, {})
					},
					new_from_stream_finish() {
						if (decode === "throws") throw new Error("not an image")
						return animation
					},
				},
			},
		},
		"gi://Gio": {
			default: {
				File: {
					new_for_path: () => ({
						read_async: async () => ({ close: () => log.push("closed") }),
					}),
				},
			},
		},
		"gi://GLib": {
			default: {
				PRIORITY_DEFAULT: 0,
				SOURCE_REMOVE: false,
				timeout_add: (priority, delay, callback) => {
					assert.equal(priority, 0)
					const id = ++next_source
					delays.push(delay)
					sources.set(id, callback)
					return id
				},
				source_remove: (id: number) => {
					log.push(`remove:${id}`)
					return sources.delete(id)
				},
			},
		},
		"gi://Gtk4LayerShell": {
			default: {
				Edge: { LEFT: 0 },
				set_margin: (_window, _edge, value) => log.push(`margin:${value}`),
			},
		},
		"$lib/windowing": {
			ignore_input: () => log.push("ignore_input"),
			schedule_monitor_window_release: () => log.push("release"),
		},
		"$lib/wallpaper": {
			read_image_info: async () => ({
				ok: true,
				value: [{ get_name: () => format }, image.width, image.height],
			}),
			decode_scaled: async (_path, width, height) => {
				decodes++
				const bounds =
					width === image.width && height === image.height
						? ""
						: `@${width}x${height}`
				sizes.push(bounds)
				if (hold) await new Promise<void>((resolve) => pending.push(resolve))
				if (decode === "throws")
					return { ok: false, err: new Error("not an image") }
				return { ok: true, value: "still" + bounds }
			},
			wallpaper_is_empty: () => empty,
			wallpaper_path: "/wall.gif",
			wallpaper_revision: revision,
		},
	})

	function monitor(width = 1920, height = 1200, scale = 1) {
		const handlers = new Map<number, { signal: string; handler: () => void }>()
		let next_handler = 0
		return {
			width,
			height,
			scale,
			handlers,
			get_geometry() {
				return { x: 0, y: 0, width: this.width, height: this.height }
			},
			get_scale() {
				return this.scale
			},
			connect(signal, handler) {
				const id = ++next_handler
				handlers.set(id, { signal, handler })
				return id
			},
			disconnect(id) {
				handlers.delete(id)
			},
			resize(next_width, next_height) {
				this.width = next_width
				this.height = next_height
				for (const { signal, handler } of [...handlers.values()])
					if (signal === "notify::geometry") handler()
			},
			rescale(next_scale) {
				this.scale = next_scale
				for (const { signal, handler } of [...handlers.values()])
					if (signal === "notify::scale") handler()
			},
		}
	}
	return {
		restore_log: () => logging.mock.restore(),
		log,
		errors,
		pending,
		fail_decode() {
			decode = "throws"
		},
		finish_animation() {
			final_frame = true
		},
		sources,
		delays,
		idles,
		dispose_all: () => opened.forEach((handle) => handle.dispose()),
		stacks,
		bump_revision: () => set_revision((value) => value + 1),
		clear() {
			empty = true
			set_revision((value) => value + 1)
		},
		get window() {
			return windows[0]
		},
		filename_decodes: () => filename_decodes,
		decodes: () => decodes,
		sizes,
		frame_sizes,
		image,
		tick() {
			for (const [id, fn] of [...sources]) {
				sources.delete(id)
				assert.equal(fn(), false)
			}
		},
		monitor,
		open: (gdkmonitor = monitor()) => {
			const { tree, dispose } = mount(() =>
				module.Wallpaper.Window({ gdkmonitor }),
			)
			const handle = Object.assign(tree, { dispose })
			opened.push(handle)
			return handle
		},
	}
}

function visible_picture(stack) {
	return stack.children.get(stack.visible.split("@")[0])
}

test("a cleared wallpaper maps black without invoking a decoder", async (t) => {
	const fixture = await wallpaper_fixture(t, { empty: true })
	fixture.open()
	await tick()
	assert.equal(fixture.window.mapped, true)
	assert.equal(fixture.decodes(), 0)
	assert.equal(fixture.filename_decodes(), 0)
	assert.equal(visible_picture(fixture.stacks[0]).paintable, null)
	assert.equal(
		fixture.log.filter((entry) => entry === "ignore_input").length,
		2,
	)
	assert.match(fixture.window.css, /background:\s*black/)
	assert.match(fixture.stacks[0].css, /background:\s*black/)
})

test("an empty revision stops shared animation and fades every monitor to black", async (t) => {
	const fixture = await wallpaper_fixture(t, { decode: "animated" })
	fixture.open()
	fixture.open()
	await tick()
	assert.equal(fixture.sources.size, 1)
	fixture.clear()
	await tick()
	assert.equal(fixture.sources.size, 0)
	assert.equal(fixture.decodes(), 1)
	assert.equal(fixture.filename_decodes(), 0)
	for (const run of fixture.idles) run()
	for (const stack of fixture.stacks) {
		assert.equal(stack.visible, "a@600")
		assert.equal(visible_picture(stack).paintable, null)
		stack.finish_transition()
		assert.equal(stack.children.get("b").paintable, null)
	}
})

test("a failed GIF resize keeps playback but a corrupt replacement fades to black", async (t) => {
	const fixture = await wallpaper_fixture(t, {
		decode: "animated",
		fallback: false,
	})
	const monitor = fixture.monitor()
	fixture.open(monitor)
	await tick()
	const stack = fixture.stacks[0]
	const previous = visible_picture(stack)
	fixture.fail_decode()
	monitor.resize(2560, 1600)
	await tick()
	assert.equal(fixture.errors.length, 1)
	assert.equal(fixture.idles.length, 0)
	fixture.tick()
	assert.equal(previous.paintable, "texture:frame1")

	fixture.bump_revision()
	await tick()
	assert.equal(fixture.errors.length, 2)
	assert.equal(fixture.sources.size, 0)
	assert.strictEqual(visible_picture(stack), previous)
	assert.equal(fixture.idles.length, 1)
	fixture.idles.shift()!()
	assert.equal(stack.visible, "a@600")
	assert.equal(visible_picture(stack).paintable, null)
	assert.equal(previous.paintable, "texture:frame1")
	stack.finish_transition()
	assert.equal(previous.paintable, null)
})

test("a static wallpaper is decoded once and shared by every monitor", async (t) => {
	const fixture = await wallpaper_fixture(t)
	fixture.open()
	await tick()
	fixture.open()
	await tick()
	const [first, second] = fixture.stacks
	assert.equal(visible_picture(first).paintable, "texture:still@2134x1200")
	assert.strictEqual(
		visible_picture(first).texture,
		visible_picture(second).texture,
	)
	assert.equal(first.transition_running, false)
	assert.equal(second.transition_running, false)
	assert.equal(fixture.decodes(), 1)
})

test("a wallpaper the animation decoder rejects falls back to a texture", async (t) => {
	const fixture = await wallpaper_fixture(t, { decode: "throws" })
	fixture.open()
	await tick()
	assert.equal(fixture.stacks[0].children.get("b").paintable, "file:/wall.gif")
	assert.equal(fixture.log.filter((entry) => entry === "closed").length, 1)
	fixture.restore_log()

	const empty = await wallpaper_fixture(t, { decode: "empty" })
	empty.open()
	await tick()
	assert.equal(empty.stacks[0].children.get("b").paintable, "file:/wall.gif")
	empty.restore_log()

	const broken = await wallpaper_fixture(t, { decode: "broken_frames" })
	broken.open()
	await tick()
	assert.equal(broken.stacks[0].children.get("b").paintable, "file:/wall.gif")
	assert.equal(broken.log.filter((entry) => entry === "closed").length, 1)
	assert.equal(
		fixture.errors.length + empty.errors.length + broken.errors.length,
		0,
	)
})

test("a wallpaper no decoder can read is logged with both causes", async (t) => {
	const fixture = await wallpaper_fixture(t, {
		decode: "throws",
		fallback: false,
	})
	fixture.open()
	await tick()
	assert.equal(fixture.stacks[0].children.get("b").paintable, null)
	assert.equal(fixture.errors.length, 1)
	const [tag, error] = fixture.errors[0] as [string, Error]
	assert.equal(tag, "wallpaper.paint: Failed to render /wall.gif")
	assert.equal(error.message, "All wallpaper decoders failed")
	const cause = error.cause as { animated: Error; static: Error }
	assert.equal(cause.animated.message, "not an image")
	assert.equal(cause.static.message, "unsupported format")

	fixture.open()
	await tick()
	assert.equal(fixture.decodes(), 2)
	fixture.restore_log()

	const empty = await wallpaper_fixture(t, { decode: "empty", fallback: false })
	empty.open()
	await tick()
	const empty_cause = (empty.errors[0][1] as Error).cause as {
		animated: Error
	}
	assert.equal(
		empty_cause.animated.message,
		"Wallpaper decoder returned no image",
	)
})

test("an animated wallpaper plays one shared timer until its last picture stops", async (t) => {
	const fixture = await wallpaper_fixture(t, { decode: "animated" })
	const first = fixture.open()
	await tick()
	const second = fixture.open()
	await tick()
	const pictures = fixture.stacks.map((stack) => stack.children.get("b"))
	assert.deepEqual(
		pictures.map((picture) => picture.paintable),
		["texture:frame0", "texture:frame0"],
	)
	assert.equal(fixture.decodes(), 1)
	assert.deepEqual(fixture.delays, [10])

	fixture.tick()
	assert.deepEqual(
		pictures.map((picture) => picture.paintable),
		["texture:frame1", "texture:frame1"],
	)
	assert.equal(fixture.sources.size, 1)

	first.dispose()
	assert.equal(fixture.sources.size, 1)

	second.dispose()
	assert.equal(fixture.sources.size, 0)
	assert.equal(
		fixture.log.filter((entry) => entry.startsWith("remove")).length,
		1,
	)

	fixture.open()
	await tick()
	assert.equal(fixture.decodes(), 2)
})

test("initial and advanced animation textures use each output's cover size without upscaling", async (t) => {
	const fixture = await wallpaper_fixture(t, { decode: "animated" })
	fixture.open(fixture.monitor(1920, 1080))
	fixture.open(fixture.monitor(1920, 1200, 2))
	fixture.open(fixture.monitor(7680, 4320))
	await tick()
	const expected = [
		[1920, 1080],
		[4267, 2400],
		[5120, 2880],
	]
	assert.deepEqual(fixture.frame_sizes, expected)
	fixture.tick()
	assert.deepEqual(fixture.frame_sizes, [...expected, ...expected])
	fixture.dispose_all()
	assert.equal(fixture.sources.size, 0)
})

test("a GIF keeps its timer when a pending resize returns to the painted size", async (t) => {
	const fixture = await wallpaper_fixture(t, { decode: "animated", hold: true })
	const monitor = fixture.monitor()
	const handle = fixture.open(monitor)
	await tick()
	fixture.pending.shift()!()
	await tick()
	const picture = fixture.stacks[0].children.get("b")
	assert.equal(picture.paintable, "texture:frame0")
	const [source_id, source] = [...fixture.sources][0]

	monitor.resize(2560, 1600)
	await tick()
	assert.equal(fixture.pending.length, 1)

	monitor.resize(1920, 1200)
	monitor.resize(1920, 1200)
	fixture.pending.shift()!()
	await tick()
	assert.equal(fixture.decodes(), 2)
	assert.strictEqual(fixture.sources.get(source_id), source)

	fixture.tick()
	assert.equal(picture.paintable, "texture:frame1")
	assert.equal(fixture.sources.size, 1)

	handle.dispose()
	assert.equal(fixture.sources.size, 0)
})

test("a terminal GIF delay leaves the last frame without another timer", async (t) => {
	const fixture = await wallpaper_fixture(t, { decode: "animated" })
	fixture.open()
	await tick()
	fixture.finish_animation()
	fixture.tick()
	assert.equal(fixture.sources.size, 0)
	assert.equal(fixture.stacks[0].children.get("b").paintable, "texture:frame1")
})

test("detaching before the next GIF frame cancels its only source", async (t) => {
	const fixture = await wallpaper_fixture(t, { decode: "animated" })
	const handle = fixture.open()
	await tick()
	assert.equal(fixture.sources.size, 1)
	const [late_frame] = fixture.sources.values()
	const picture = visible_picture(fixture.stacks[0])
	const frame = picture.paintable
	handle.dispose()
	assert.equal(fixture.sources.size, 0)
	assert.equal(late_frame(), false)
	assert.equal(fixture.sources.size, 0)
	assert.equal(fixture.frame_sizes.length, 1)
	assert.equal(picture.paintable, frame)
})

test("a new revision paints the other slot and crossfades on idle", async (t) => {
	const fixture = await wallpaper_fixture(t)
	fixture.open()
	await tick()
	const stack = fixture.stacks[0]
	const first_picture = visible_picture(stack)
	const first_texture = first_picture.texture
	fixture.bump_revision()
	await tick()
	assert.strictEqual(visible_picture(stack), first_picture)
	const next_picture = [...stack.children.values()].find(
		(picture) => picture !== first_picture,
	)
	assert.notStrictEqual(next_picture.texture, first_texture)
	assert.equal(next_picture.paintable, "texture:still@2134x1200")

	fixture.bump_revision()
	await tick()
	assert.equal(fixture.idles.length, 1)
	fixture.idles.shift()!()
	assert.strictEqual(visible_picture(stack), next_picture)
	assert.equal(stack.transition_type, 1)
	assert.equal(stack.transition_running, true)
	assert.equal(stack.durations.at(-1), 600)

	fixture.bump_revision()
	await tick()
	assert.notStrictEqual(first_picture.texture, first_texture)
	fixture.idles.shift()!()
	assert.strictEqual(visible_picture(stack), first_picture)
	assert.equal(stack.transition_type, 1)
	assert.equal(fixture.decodes(), 4)
})

test("cleanup stops the stack and releases the window", async (t) => {
	const fixture = await wallpaper_fixture(t, { decode: "animated" })
	fixture.open()
	await tick()
	fixture.bump_revision()
	await tick()
	fixture.dispose_all()
	assert.equal(fixture.idles.length, 0)
	const decodes = fixture.decodes()
	fixture.bump_revision()
	await tick()
	assert.equal(fixture.decodes(), decodes)
	assert.equal(fixture.sources.size, 0)
	assert.ok(fixture.log.includes("release"))
})

test("retarget moves the window and rearrange nudges a mapped layer", async (t) => {
	const fixture = await wallpaper_fixture(t)
	const handle = fixture.open()
	await tick()

	const hdmi = fixture.monitor()
	handle.retarget(hdmi)
	await tick()
	assert.deepEqual(fixture.window.properties, [["gdkmonitor", hdmi]])

	fixture.log.length = 0
	handle.rearrange()
	assert.deepEqual(fixture.log, ["margin:1", "margin:0"])

	fixture.window.mapped = false
	handle.rearrange()
	assert.equal(fixture.log.length, 2)
})

test("the wallpaper is decoded just large enough to cover its monitor", async (t) => {
	const fixture = await wallpaper_fixture(t)
	fixture.open(fixture.monitor(1920, 1200, 2))
	await tick()
	fixture.open(fixture.monitor(1920, 1080))
	await tick()
	fixture.open(fixture.monitor(0, 0))
	await tick()
	assert.deepEqual(fixture.sizes, ["@4267x2400", "@1920x1080", ""])

	fixture.image.width = 1280
	fixture.image.height = 720
	fixture.open(fixture.monitor(1920, 1200))
	await tick()
	assert.equal(fixture.sizes.at(-1), "")
	assert.equal(
		fixture.stacks.at(-1).children.get("b").paintable,
		"texture:still",
	)
})

test("non-PNG static wallpapers and single-frame animations use monitor cover bounds", async (t) => {
	for (const format of [
		"jpeg",
		"bmp",
		"tiff",
		"svg",
		"avif",
		"jxl",
		"gif",
		"webp",
		"ani",
	]) {
		const fixture = await wallpaper_fixture(t, { format })
		fixture.open()
		await tick()
		assert.deepEqual(fixture.sizes, ["@2134x1200"], format)
		assert.equal(
			fixture.stacks[0].children.get("b").paintable,
			"texture:still@2134x1200",
			format,
		)
		assert.equal(
			fixture.decodes(),
			["gif", "webp", "ani"].includes(format) ? 2 : 1,
			format,
		)
		assert.equal(fixture.sources.size, 0)
		fixture.restore_log()
	}
})

test("resize and retarget retain the painted wallpaper until a replacement succeeds", async (t) => {
	const fixture = await wallpaper_fixture(t, { hold: true, fallback: false })
	const monitor = fixture.monitor()
	const handle = fixture.open(monitor)
	await tick()
	fixture.pending.shift()!()
	await tick()
	const stack = fixture.stacks[0]
	const picture = stack.children.get("b")

	monitor.resize(2560, 1600)
	await tick()
	assert.equal(picture.paintable, "texture:still@2134x1200")

	fixture.pending.shift()!()
	await tick()
	assert.equal(picture.paintable, "texture:still@2845x1600")

	handle.retarget(fixture.monitor(3840, 2160))
	await tick()
	assert.equal(picture.paintable, "texture:still@2845x1600")

	fixture.fail_decode()
	fixture.pending.shift()!()
	await tick()
	assert.equal(fixture.errors.length, 1)
	assert.equal(picture.paintable, "texture:still@2845x1600")
	assert.equal(stack.visible, "b@0")
	assert.equal(fixture.idles.length, 0)
})

test("a monitor that grows or moves to a larger output re-decodes in place", async (t) => {
	const fixture = await wallpaper_fixture(t)
	const laptop = fixture.monitor()
	const handle = fixture.open(laptop)
	await tick()
	const stack = fixture.stacks[0]
	laptop.resize(1920, 1200)
	await tick()
	assert.equal(fixture.decodes(), 1)

	laptop.resize(2560, 1600)
	await tick()
	assert.equal(stack.children.get("b").paintable, "texture:still@2845x1600")
	assert.equal(stack.visible, "b@0")

	const external = fixture.monitor(3840, 2160)
	handle.retarget(external)
	await tick()
	assert.equal(laptop.handlers.size, 0)
	assert.equal(stack.children.get("b").paintable, "texture:still@3840x2160")
	assert.equal(fixture.decodes(), 3)
	laptop.resize(3000, 1800)
	laptop.rescale(2)
	await tick()
	assert.equal(fixture.decodes(), 3)

	external.rescale(2)
	await tick()
	assert.equal(stack.children.get("b").paintable, "texture:still")
	assert.equal(fixture.decodes(), 4)
	external.resize(2560, 1600)
	await tick()
	assert.equal(stack.children.get("b").paintable, "texture:still")
	assert.equal(fixture.decodes(), 5)

	handle.dispose()
	assert.equal(external.handlers.size, 0)
	external.resize(3840, 2160)
	external.rescale(1)
	await tick()
	assert.equal(fixture.decodes(), 5)
})

test("a monitor reporting no size yet keeps its decode until the real size arrives", async (t) => {
	const fixture = await wallpaper_fixture(t)
	const laptop = fixture.monitor()
	fixture.open(laptop)
	await tick()
	const stack = fixture.stacks[0]
	laptop.resize(0, 0)
	await tick()
	assert.equal(fixture.decodes(), 1)
	assert.equal(stack.children.get("b").paintable, "texture:still@2134x1200")

	laptop.resize(2560, 1600)
	await tick()
	assert.equal(fixture.decodes(), 2)
	assert.equal(stack.children.get("b").paintable, "texture:still@2845x1600")
})

test("the faded-out picture lets go of its texture once the crossfade ends", async (t) => {
	const fixture = await wallpaper_fixture(t)
	const handle = fixture.open()
	await tick()
	const stack = fixture.stacks[0]
	const first = visible_picture(stack)
	const first_texture = first.texture

	fixture.bump_revision()
	await tick()
	fixture.idles.shift()!()
	const second = visible_picture(stack)
	assert.notStrictEqual(second, first)
	assert.strictEqual(first.texture, first_texture)
	assert.equal(stack.transition_running, true)

	stack.finish_transition()
	assert.equal(first.paintable, null)
	assert.equal(second.paintable, "texture:still@2134x1200")

	fixture.bump_revision()
	await tick()
	fixture.idles.shift()!()
	assert.strictEqual(visible_picture(stack), first)

	fixture.bump_revision()
	await tick()
	stack.finish_transition()
	assert.equal(first.paintable, "texture:still@2134x1200")

	fixture.idles.shift()!()
	assert.strictEqual(visible_picture(stack), second)
	stack.finish_transition()
	assert.equal(first.paintable, null)
	assert.equal(second.paintable, "texture:still@2134x1200")

	handle.dispose()
	assert.equal(stack.handlers.size, 0)
})

test("overlapping wallpaper reads share work and only the current result can paint", async (t) => {
	const fixture = await wallpaper_fixture(t, { hold: true })
	const laptop = fixture.monitor()
	fixture.open(laptop)
	fixture.open()
	await tick()
	assert.equal(fixture.pending.length, 1)
	assert.equal(fixture.window.mapped, false)

	const stack = fixture.stacks[0]
	laptop.resize(2560, 1600)
	await tick()
	fixture.pending[1]()
	await tick()
	assert.equal(stack.visible, "b@0")
	assert.equal(stack.children.get("b").paintable, "texture:still@2845x1600")

	fixture.pending[0]()
	await tick()
	assert.equal(stack.children.get("b").paintable, "texture:still@2845x1600")

	fixture.bump_revision()
	await tick()
	assert.equal(fixture.idles.length, 0)

	fixture.dispose_all()
	for (const finish of fixture.pending.slice(2)) finish()
	await tick()
	assert.equal(fixture.idles.length, 0)
})
