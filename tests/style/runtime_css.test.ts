import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import test from "node:test"
import { available } from "../helpers.ts"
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
	const read = () => value
	read.peek = () => value
	return read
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
		"$lib/ui": { read_value: (value: () => unknown) => value() },
		"$shell/options": { default: options },
	})
	return module
}

function css(module) {
	return module.build_runtime_css() as string
}

test("dark scheme colors, translucency and neumorphic shadows", async () => {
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
	const neu = output.match(/^--neu-[a-z-]+/gm)
	assert.deepEqual(neu, [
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
	])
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
	"native GTK blurs shell surfaces without blurring transparent windows or margins",
	{ skip: !available("gjs") || !available("xvfb-run") || !available("sass") },
	async () => {
		const compiled = spawnSync(
			"sass",
			["style/compile/main.scss", "--no-source-map"],
			{
				encoding: "utf8",
				timeout: 10000,
			},
		)
		assert.equal(compiled.status, 0, compiled.stderr)
		const enabled = css(await render("style/runtime_css.ts"))
		const disabled = css(await render("style/runtime_css.ts", { blur: false }))
		const script = `
imports.gi.versions.Gtk = "4.0"
const { Gtk, Gdk, Gsk, GLib } = imports.gi
Gtk.init()
const display = Gdk.Display.get_default()
const base = new Gtk.CssProvider()
base.load_from_string(${JSON.stringify(compiled.stdout)})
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
function paste_bounds(widget) {
    const snapshot = new Gtk.Snapshot()
    Gtk.WidgetPaintable.new(widget).snapshot(snapshot, widget.get_width(), widget.get_height())
    const bounds = []
    function visit(node) {
        if (!node) return
        if (node.get_node_type() === Gsk.RenderNodeType.PASTE_NODE) {
            const rect = node.get_bounds()
            bounds.push([rect.get_width(), rect.get_height()])
        }
        if (typeof node.get_n_children === "function") {
            for (let i = 0; i < node.get_n_children(); i++) visit(node.get_child(i))
        } else if (typeof node.get_child === "function") visit(node.get_child())
    }
    visit(snapshot.to_node())
    return bounds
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
        const bounds = paste_bounds(window)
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
		const run = spawnSync("xvfb-run", ["-d", "gjs", "-c", script], {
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
	assert.equal(
		neu.every((line) => line.endsWith(": 0 0 0 0 transparent;")),
		true,
	)
	const flat = css(await render("style/runtime_css.ts", { shadows: false }))
	assert.match(flat, /^--shadow-color: transparent;$/m)
	assert.match(flat, /^--neu-widget-shadow: 0 0 0 0 transparent;$/m)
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
	assert.equal(
		module.scaled_token_overrides(2),
		"--padding: calc(var(--ui-padding) * 2);--spacing: calc(var(--ui-spacing) * 2);--radius: calc(var(--ui-radius) * 2);--border-width: calc(var(--ui-border-width) * 2);--font-size: calc(var(--ui-font-size) * 2);--icon-size: calc(var(--ui-icon-size) * 2);--popover-padding: calc(var(--ui-popover-padding) * 2);--popover-radius: calc(var(--ui-popover-radius) * 2);",
	)
})
