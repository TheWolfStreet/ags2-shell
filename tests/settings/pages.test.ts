import assert from "node:assert/strict"
import test from "node:test"

import { load_module } from "../load_module.ts"
import { create_jsx, emitter, gnim, mount, nodes } from "../helpers.ts"

function fake_option(value: unknown = "value"): any {
	const [opt] = gnim.createState(value)
	return new Proxy(opt, {
		get(target, key) {
			if (key in target) {
				const member = Reflect.get(target, key, target)
				return typeof member === "function" ? member.bind(target) : member
			}
			if (key === "get_default") return () => value
			if (key === "reset") return () => {}
			if (typeof key === "symbol") return undefined
			return fake_option()
		},
	})
}

class monitor {
	declare width: number
	declare height: number
	declare scale: number

	constructor(width: number, height: number, scale: number) {
		this.width = width
		this.height = height
		this.scale = scale
	}

	get_geometry() {
		return { width: this.width, height: this.height }
	}

	get_scale() {
		return this.scale
	}
}

async function load_pages(monitors: monitor[]) {
	const requests: unknown[][] = []
	const messages: string[] = []
	const previews: number[] = []
	const [wallpaper_preview, set_wallpaper_preview] = gnim.createState(
		"/cache/wallpaper-preview",
	)
	const [wallpaper_revision, set_wallpaper_revision] = gnim.createState(1)

	const jsx = create_jsx()
	const { create_pages } = await load_module(
		"widget/Settings/components/pages.tsx",
		{
			"$lib/app": { default: { get_monitors: () => monitors } },
			"$lib/windowing": { fallback_monitor_width: 1920 },
			"ags/gtk4": {
				Gdk: {
					BUTTON_PRIMARY: 1,
					BUTTON_MIDDLE: 2,
					Cursor: { new_from_name: () => ({}) },
					Display: {
						get_default: () => ({}),
					},
				},
				Gtk: {
					Align: { START: 1, CENTER: 3, END: 2 },
					Orientation: { VERTICAL: 1 },
					ContentFit: { COVER: 2 },
					RevealerTransitionType: { CROSSFADE: 1 },
					ScrolledWindow: "scrolled",
					GestureClick: "click",
					Picture: "picture",
					FileFilter: class {
						set_name() {}
						add_mime_type() {}
					},
					FileDialog: class {
						set_default_filter() {}
						set_initial_file() {}

						open(_parent, _cancel, done) {
							done(this, {})
						}

						open_finish() {
							return { get_path: () => null }
						}
					},
				},
			},
			"ags/gtk4/jsx-runtime": jsx,
			ags: gnim,
			"gi://Gio": { default: { File: { new_for_path: (path) => path } } },
			"./Setter": { Setter: (props) => jsx.jsx("setter", props) },
			"widget/shared/Placeholder": { Placeholder: () => null },
			"$service/asusctl": {
				asusctl: emitter({ fields: { refresh_rates: [], available: false } }),
			},
			"$lib/wallpaper": {
				clear_wallpaper() {},
				ensure_wallpaper_preview: (size: number) => previews.push(size),
				set_wallpaper: async () => ({ ok: true }),
				wallpaper_path: "/cache/wallpaper",
				wallpaper_preview,
				wallpaper_revision,
			},
			"$lib/files": {
				file_exists: () => true,
				file_size: () => ({ ok: true, value: 10 }),
			},

			"$lib/notification_daemon": {
				async notify({ body }) {
					messages.push(body)
					return { ok: true }
				},
			},
			"$lib/textures": {
				create_display_texture: (...args) => {
					requests.push(args)
					return gnim.createState(null)[0]
				},
				blank_texture: () => "hidden",
			},
			"$lib/gtk": { is_dialog_dismissed: () => false },
			"$lib/option_schema": {
				is_changed: (opt) => opt() !== opt.get_default(),
			},
			"$shell/options": {
				default: fake_option(),
				scaled: (px) => gnim.createState(px)[0],
			},
		},
	)

	const mounted = mount(() => create_pages().map((page) => page.widget))
	const pages = mounted.tree
	const picture = nodes(pages, "picture")[0]
	assert.equal(picture.paintable, "hidden")
	return {
		requests,
		messages,
		previews,
		pages,
		dispose: mounted.dispose,
		refresh: () => set_wallpaper_revision((revision) => revision + 1),
		replace(path = "/next") {
			set_wallpaper_preview(path)
		},
	}
}

test("selecting a nonlocal wallpaper explains the local path requirement", async (t) => {
	t.mock.method(console, "error", () => {})
	const f = await load_pages([])
	nodes(f.pages, "click")
		.find((node) => node.props.button === 1)
		.props.onPressed()
	assert.match(f.messages[0], /local file path/)
	f.dispose()
})

test("the wallpaper preview requests the largest monitor's pixel size", async () => {
	const { requests, previews, refresh, dispose } = await load_pages([
		new monitor(1920, 1080, 1),
		new monitor(1707, 1067, 1.5),
	])
	assert.deepEqual(previews, [2561])
	assert.deepEqual(requests, [["/cache/wallpaper-preview", 2561]])
	refresh()
	assert.deepEqual(previews, [2561, 2561])
	dispose()
	refresh()
	assert.deepEqual(previews, [2561, 2561])
})

test("a rotated monitor counts its long edge", async () => {
	const { requests, previews, replace, dispose } = await load_pages([
		new monitor(1200, 1920, 1),
	])
	assert.deepEqual(previews, [1920])
	assert.deepEqual(requests, [["/cache/wallpaper-preview", 1920]])
	replace()
	assert.deepEqual(requests.slice(1), [["/next", 1920]])
	dispose()
	replace("/later")
	assert.deepEqual(requests.slice(1), [["/next", 1920]])
})
