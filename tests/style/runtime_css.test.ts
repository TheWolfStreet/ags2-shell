import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"

import {
	has_gtk_test_tools,
	available,
	xvfb_args,
	compile_styles,
	gnim,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"

type settings = {
	scheme?: string
	transparency?: number
	neumorphic?: boolean
	shadows?: boolean
	blur?: boolean
	scale?: number
	font?: string
}

function option<T>(value: T) {
	return gnim.createState(value)[0]
}

function colors(prefix: string) {
	return {
		bg: option(`#${prefix}0000`),
		fg: option(`#${prefix}1111`),
		widget: option(`#${prefix}2222`),
		border: option(`#${prefix}3333`),
		primary: { bg: option(`#${prefix}8040`), fg: option(`#${prefix}5555`) },
		error: { bg: option(`#${prefix}6666`) },
	}
}

async function render(path: string, settings: settings = {}) {
	const options = {
		scale: option(settings.scale ?? 100),
		font: option(settings.font ?? "Sans 12"),
		transition: { duration: option(200) },
		hyprland: { gaps: option(2) },
		bar: { corners: option(50) },
		theme: {
			scheme: option(settings.scheme ?? "dark"),
			dark: colors("aa"),
			light: colors("cc"),
			transparency: option(settings.transparency ?? 30),
			widget: { opacity: option(94) },
			border: { width: option(1), opacity: option(86) },
			shadows: option(settings.shadows ?? true),
			blur: option(settings.blur ?? true),
			neumorphic: option(settings.neumorphic ?? true),
			padding: option(8),
			spacing: option(6),
			roundness: option(12),
		},
	}

	const pango = {
		SCALE: 1024,
		FontDescription: {
			from_string: (font: string) => {
				const [family, size] = font.split(" ")
				return {
					get_family: () => family,
					get_size: () => Number(size) * 1024,
				}
			},
		},
	}

	const module = await load_module(path, {
		"gi://Pango": { default: pango },
		"$lib/gtk": {
			parse_font: (value: string) => {
				const description = pango.FontDescription.from_string(value)
				return {
					family: description.get_family() || "Sans",
					size: description.get_size() / pango.SCALE || 11,
				}
			},
		},
		"$shell/options": { default: options },
	})
	return module
}

function css(module) {
	return module.build_runtime_css() as string
}

test("the dark scheme renders its colors, translucency and neumorphic shadows", async () => {
	const output = css(await render("style/runtime_css.ts"))
	assert.match(
		output,
		/^@define-color window_bg_color color-mix\(in srgb, #aa0000 70%, transparent\);$/m,
	)
	assert.match(output, /^--primary-bg: #aa8040;$/m)
	assert.match(
		output,
		/^--active-gradient: linear-gradient\(to right, #aa8040, #a37b3d\);$/m,
	)
	assert.match(output, /^--shadow-color: rgba\(0, 0, 0, 0.6\);$/m)
	assert.match(
		output,
		/^--neu-button-highlight: inset 0 1px 0 0 color-mix\(in srgb, white 15%, transparent\);$/m,
	)
	assert.match(
		output,
		/^--neu-trough-inset: inset 0 1px 2px 0 color-mix\(in srgb, black 15%, transparent\), inset 0 -1px 0 0 color-mix\(in srgb, white 5%, transparent\);$/m,
	)
	assert.match(
		output,
		/^--neu-slider-highlight: inset 0 1px 0 0 color-mix\(in srgb, white 30%, transparent\);$/m,
	)

	const neu = output.match(/^--neu-[a-z-]+(?=:)/gm)
	assert.equal(neu?.length, 12)
	assert.deepEqual(
		new Set(neu),
		new Set([
			"--neu-button-highlight",
			"--neu-button-shadow",
			"--neu-button-hover-highlight",
			"--neu-button-hover-shadow",
			"--neu-button-active-highlight",
			"--neu-button-active-shadow",
			"--neu-widget-highlight",
			"--neu-widget-shadow",
			"--neu-trough-inset",
			"--neu-progress-highlight",
			"--neu-progress-shadow",
			"--neu-slider-highlight",
		]),
	)
})

test("light scheme halves opacity and tints shadows with the foreground", async () => {
	const output = css(await render("style/runtime_css.ts", { scheme: "light" }))
	assert.match(
		output,
		/^--bg: color-mix\(in srgb, #cc0000 85%, transparent\);$/m,
	)
	assert.match(output, /^--fg: #cc1111;$/m)
	assert.match(output, /^--error-bg: #cc6666;$/m)
	assert.match(
		output,
		/^--neu-button-shadow: 0 1px 2px 0 color-mix\(in srgb, #cc1111 14%, transparent\);$/m,
	)
	assert.match(output, /^--shadow-color: rgba\(0, 0, 0, 0.4\);$/m)
})

test("the blur toggle controls GTK background effect requests", async () => {
	const enabled = css(await render("style/runtime_css.ts"))
	const disabled = css(await render("style/runtime_css.ts", { blur: false }))
	assert.match(enabled, /^--backdrop-filter: blur\(30px\);$/m)
	assert.match(disabled, /^--backdrop-filter: none;$/m)
	assert.equal(
		enabled.replace(
			"--backdrop-filter: blur(30px);",
			"--backdrop-filter: none;",
		),
		disabled,
	)
})

test(
	"critical notifications keep the popup shadow and the history inset border",
	{ skip: !available("sass") },
	() => {
		const shadows: string[][] = []
		for (const rule of compile_styles().split("}")) {
			const [selectors, body] = rule.split("{")
			const shadow = body?.match(/box-shadow:\s*([^;]+)/)?.[1]
			if (!shadow) continue

			for (const selector of selectors.split(","))
				if (/\.notification(?:\.critical)?$/.test(selector.trim()))
					shadows.push([selector.trim(), shadow.replace(/\s+/g, " ")])
		}

		const relief = "var(--neu-widget-highlight), var(--neu-widget-shadow)"
		assert.deepEqual(shadows.sort(), [
			[
				"window#datemenu box.datemenu box.notifications box.notification",
				`inset 0 0 0 var(--border-width) var(--border-color), ${relief}`,
			],
			[
				"window.notifications box.notification",
				`0 0 5px 0 var(--shadow-color), ${relief}`,
			],
		])
	},
)

test(
	"native GTK limits blur to surfaces, keeps launcher scaling local and preserves critical notification shadows",
	{ skip: !has_gtk_test_tools() || !available("sass") },
	async () => {
		const compiled = compile_styles()
		const enabled = css(await render("style/runtime_css.ts"))
		const disabled = css(await render("style/runtime_css.ts", { blur: false }))

		const script = `
imports.gi.versions.Gtk = "4.0"
const { Gtk, Gdk, Gsk, GLib } = imports.gi
Gtk.init()
const display = Gdk.Display.get_default()
const base = new Gtk.CssProvider()
base.load_from_string(${JSON.stringify(compiled)})
Gtk.StyleContext.add_provider_for_display(display, base, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
const runtime = new Gtk.CssProvider()
Gtk.StyleContext.add_provider_for_display(display, runtime, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION + 1)
const cases = [
    ["settings-dialog", ["settings-dialog"], "", true, false],
    ["desktop-launcher-creator", [], "", true, false],
    ["desktop-open-with", [], "", true, false],
    ["wifi-auth", [], "", true, false],
    ["bluetooth-auth", [], "", true, false],
    ["datemenu", ["popup-window"], "datemenu", true, true],
    ["launcher", ["popup-window"], "launcher", true, true],
    ["quicksettings", ["popup-window"], "quicksettings", true, true],
    ["overview", ["popup-window"], "overview", true, true],
    ["state-display", ["popup-window"], "state-display", true, true],
    ["notifications", ["notifications"], "notification", true, true],
    ["desktop-context-menu", [], "contents", true, true],
    ["dock-bottom", [], "dock-container", true, true],
    ["dock-left", [], "dock-container", true, true],
    ["bar", [], "panel", true, true],
    ["bar", ["transparent"], "panel", false, false],
    ["powermenu", ["popup-window"], "powermenu", true, false],
    ["verification", ["popup-window"], "verification", true, false],
    ["desktop", [], "", false, false],
    ["wallpaper", [], "", false, false],
    ["empty-popup", ["popup-window"], "", false, false],
    ["dock-hotzone-bottom", [], "dock-hotzone", false, false],
    ["dock-hotzone-left", [], "dock-hotzone", false, false],
]
function settle() {
    const loop = new GLib.MainLoop(null, false)
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => { loop.quit(); return GLib.SOURCE_REMOVE })
    loop.run()
}
function render_nodes(widget, type) {
    const snapshot = new Gtk.Snapshot()
    Gtk.WidgetPaintable.new(widget).snapshot(snapshot, widget.get_width(), widget.get_height())
    const nodes = []
    function visit(node) {
        if (!node) return
        if (node.get_node_type() === type) nodes.push(node)
        if (typeof node.get_n_children === "function") {
            for (let i = 0; i < node.get_n_children(); i++) visit(node.get_child(i))
        } else if (typeof node.get_child === "function") visit(node.get_child())
    }
    visit(snapshot.to_node())
    return nodes
}
const launcher = new Gtk.Window({ name: "launcher" })
const parent = new Gtk.Box()
const local = new Gtk.Box({ css_classes: ["launcher"] })
const child = new Gtk.Box({ css_classes: ["scale-probe"] })
const sibling = new Gtk.Box({ css_classes: ["scale-probe"] })
local.append(child)
parent.append(local)
parent.append(sibling)
launcher.set_child(parent)
launcher.present()
for (const scale of [1, 1.5]) {
    runtime.load_from_string(${JSON.stringify(enabled)} + "window#launcher box.launcher { --icon-size: calc(var(--ui-icon-size) * " + scale + "); } .scale-probe { min-width: var(--icon-size); transition: none; }")
    settle()
    if (child.measure(Gtk.Orientation.HORIZONTAL, -1)[0] !== 16 * scale || sibling.measure(Gtk.Orientation.HORIZONTAL, -1)[0] !== 16)
        throw new Error("Launcher scale did not stay local: " + scale)
}
launcher.destroy()
runtime.load_from_string(${JSON.stringify(enabled)} + "\\n* { transition: none; }")
const error_color = new Gdk.RGBA()
error_color.parse("#aa6666")
for (const name of ["notifications", "datemenu"]) {
    const popup = name === "notifications"
    const window = new Gtk.Window({ name, css_classes: [popup ? "notifications" : "popup-window"] })
    const card = new Gtk.Box({ css_classes: ["notification"] })
    card.append(new Gtk.Label({ label: "Urgency" }))
    if (popup) window.set_child(card)
    else {
        const menu = new Gtk.Box({ css_classes: ["datemenu"] })
        const history = new Gtk.Box({ css_classes: ["notifications"] })
        history.append(card)
        menu.append(history)
        window.set_child(menu)
    }
    window.present()
    let normal
    for (const critical of [false, true]) {
        if (critical) card.add_css_class("critical")
        settle()
        const inset = render_nodes(window, Gsk.RenderNodeType.INSET_SHADOW_NODE)
        const outset = render_nodes(window, Gsk.RenderNodeType.OUTSET_SHADOW_NODE)
        if (!outset.length || (!popup && !inset.length) || inset.some(node => node.get_color().equal(error_color)))
            throw new Error(name + " has the wrong notification surface")
        const shadows = JSON.stringify([inset, outset].map(nodes => nodes.map(node => [
            node.get_color().to_string(), node.get_dx(), node.get_dy(), node.get_spread(), node.get_blur_radius(),
        ])))
        if (critical && shadows !== normal) throw new Error(name + " critical shadows differ: " + shadows)
        normal = shadows
    }
    window.destroy()
}
let checked = 0
for (const [name, classes, panel, should_blur, bounded] of cases) {
    const window = new Gtk.Window({ name, css_classes: classes, default_width: 1200, default_height: 900 })
    const box = new Gtk.Box({ css_classes: panel ? [panel] : [], halign: Gtk.Align.CENTER, valign: Gtk.Align.CENTER })
    box.append(new Gtk.Label({ label: "Blur region" }))
    window.set_child(box)
    window.present()
    for (const blur of [true, false, true]) {
        runtime.load_from_string((blur ? ${JSON.stringify(enabled)} : ${JSON.stringify(disabled)}) + "\\n* { transition: none; }")
        settle()
        const bounds = render_nodes(window, Gsk.RenderNodeType.PASTE_NODE).map(node => {
            const rect = node.get_bounds()
            return [rect.get_width(), rect.get_height()]
        })
        if ((bounds.length > 0) !== (blur && should_blur))
            throw new Error(name + " " + classes + " blur=" + blur + ": " + JSON.stringify(bounds))
        if (bounded && bounds.some(([width, height]) => width >= window.get_width() || height >= window.get_height()))
            throw new Error(name + " blurred its transparent margins: " + JSON.stringify(bounds))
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
		assert.equal(Number(run.stdout.trim()), 69)
	},
)

test("disabled effects become transparent and opaque backgrounds stay plain", async () => {
	const output = css(
		await render("style/runtime_css.ts", {
			neumorphic: false,
			transparency: 0,
		}),
	)
	assert.match(output, /^--bg: #aa0000;$/m)

	const neu = output.match(/^--neu-.*$/gm)!
	assert.equal(neu.length, 12)
	assert.ok(neu.every((line) => line.endsWith(": 0 0 0 0 transparent;")))

	const flat = css(await render("style/runtime_css.ts", { shadows: false }))
	assert.match(flat, /^--shadow-color: transparent;$/m)
	assert.match(flat, /^--neu-widget-shadow: 0 0 0 0 transparent;$/m)
})

test("fractional font sizes round after applying the scale", async () => {
	const output = css(
		await render("style/runtime_css.ts", { font: "Sans 10.5", scale: 200 }),
	)
	assert.match(output, /--font-size: 21pt;/)
})

test("scale multiplies layout tokens and keeps unscaled ui copies", async () => {
	const module = await render("style/runtime_css.ts", {
		scale: 150,
		font: "Inter 10",
	})
	const output = css(module)
	for (const line of [
		"--padding: 12pt;",
		"--ui-padding: 12pt;",
		"--radius: 18px;",
		"--font-size: 15pt;",
		"--icon-size: 24px;",
		"--popover-radius: 36px;",
		"--scale: 1.5;",
		'--font-name: "Inter";',
		"--screen-corner-radius: 18px;",
		"--neu-button-shadow: 0 1.5px 3px 0 color-mix(in srgb, black 20%, transparent);",
	])
		assert.ok(output.split("\n").includes(line), line)
	const overrides = module.scaled_token_overrides(2)
	const declarations = overrides.match(/--[a-z-]+: [^;]+;/g) ?? []
	assert.equal(declarations.join(""), overrides)
	const tokens = [
		"padding",
		"spacing",
		"radius",
		"border-width",
		"font-size",
		"icon-size",
		"popover-padding",
		"popover-radius",
	]
	assert.equal(declarations.length, tokens.length)
	assert.deepEqual(
		new Set(declarations),
		new Set(tokens.map((name) => `--${name}: calc(var(--ui-${name}) * 2);`)),
	)
})
