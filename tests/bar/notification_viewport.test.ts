import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import {
	available,
	has_gtk_test_tools,
	schema_data_dirs,
	xvfb_args,
} from "../helpers.ts"

const root = new URL("../../", import.meta.url)

test(
	"real notification header, text and previews fit calendar-sized GTK columns",
	{ skip: !has_gtk_test_tools() || !available("ags") || !available("sass") },
	() => {
		const stage = mkdtempSync(join(tmpdir(), "ags-notification-viewport-"))
		try {
			const boundary = join(stage, "boundary.ts")
			const app_boundary = join(stage, "app.ts")
			const icons_boundary = join(stage, "icons.ts")
			const entry = join(stage, "fixture.tsx")
			const output = join(stage, "viewport")
			const stylesheet = join(stage, "fixture.css")
			writeFileSync(boundary, boundary_fixture)
			writeFileSync(app_boundary, 'export { app as default } from "./boundary"')
			writeFileSync(
				icons_boundary,
				'export { icons as default, substitute_icon_name } from "./boundary"',
			)
			cpSync(
				new URL("widget/Bar/components/Notifications", root),
				join(stage, "Notifications"),
				{ recursive: true },
			)
			cpSync(
				new URL("widget/Bar/components/DateMenu", root),
				join(stage, "DateMenu"),
				{ recursive: true },
			)
			writeFileSync(
				join(stage, "PanelButton.ts"),
				"export const PanelButton = ({ children }) => children",
			)
			writeFileSync(entry, fixture)

			const css = spawnSync(
				"sass",
				["--stdin", "--load-path=.", "--no-source-map", "--quiet"],
				{
					cwd: root,
					encoding: "utf8",
					input:
						'@use "style/base"; @use "widget/Bar/components/DateMenu/style" as *; @use "widget/Bar/components/Notifications/style" as *;',
				},
			)
			assert.equal(css.status, 0, css.stderr)
			writeFileSync(stylesheet, css.stdout)

			const bundle = spawnSync(
				"ags",
				[
					"bundle",
					entry,
					output,
					"-g",
					"4",
					"-r",
					root.pathname,
					...[
						"$lib/time",
						"$lib/textures",
						"$lib/notification_daemon",
						"$lib/windowing",
						"$service/notification_history",
						"$service/screen_capture",
						"$shell/options",
						"widget/shared/PopupWindow",
						"widget/shared/Placeholder",
					].flatMap((name) => ["--alias", `${name}=${boundary}`]),
					"--alias",
					`$lib/app=${app_boundary}`,
					"--alias",
					`$lib/icons=${icons_boundary}`,
				],
				{ cwd: root, encoding: "utf8", timeout: 60_000 },
			)
			assert.equal(bundle.status, 0, bundle.stderr || bundle.stdout)

			for (const scale of [100, 150, 200]) {
				const env = {
					...process.env,
					FIXTURE_SCALE: String(scale),
					FIXTURE_CSS: stylesheet,
					XDG_RUNTIME_DIR: stage,
					GTK_A11Y: "none",
					GDK_BACKEND: "x11",
					GSK_RENDERER: "cairo",
					GSETTINGS_BACKEND: "memory",
					XDG_DATA_DIRS: schema_data_dirs(),
				}
				for (const key of [
					"WAYLAND_DISPLAY",
					"WAYLAND_SOCKET",
					"SWAYSOCK",
					"DISPLAY",
				])
					delete env[key]

				const run = spawnSync("xvfb-run", xvfb_args(output), {
					encoding: "utf8",
					env,
					timeout: 30_000,
				})
				assert.equal(run.status, 0, run.stderr || run.error?.message)
				assert.doesNotMatch(run.stderr, /Gtk-(?:WARNING|CRITICAL)|Gjs-CRITICAL/)
				const result = JSON.parse(run.stdout.slice(run.stdout.indexOf("{")))
				assert.equal(result.scale, scale)
				assert.ok(result.policy)
				assert.equal(result.columns.length, 2)
				assert.deepEqual(
					result.constrained.map((column) => column.notification_width),
					[250, 320].map((width) => Math.round((width * scale) / 100)),
				)
				for (const column of [...result.columns, ...result.constrained]) {
					assert.equal(
						column.date_width,
						column.notification_width,
						JSON.stringify(column),
					)
					assert.ok(
						column.scroll_width > 0 &&
							column.scroll_width <= column.notification_width,
					)
					assert.ok(column.horizontal_upper <= column.horizontal_page + 1)
					assert.ok(
						column.header_fit && column.header_full,
						JSON.stringify(column),
					)
					assert.deepEqual(
						column.cards.map((card) => [card.actions, card.vertical]),
						[
							[12, true],
							[3, false],
							[5, true],
						],
					)
					for (const card of column.cards) {
						assert.ok(card.fit && card.full_text, JSON.stringify(column))
						assert.ok(card.summary_lines > 1 && card.body_lines > 1)
					}
					assert.ok(
						column.preview_before === null &&
							column.preview_after &&
							column.overlay_distinct,
					)
					assert.equal(
						column.shape_height,
						Math.max(
							1,
							Math.round(
								100 *
									Math.min(
										Math.round((260 * scale) / 100) / 600,
										Math.round((160 * scale) / 100) / 100,
									),
							),
						),
					)
				}
				assert.ok(
					result.columns[0].scroll_width < result.columns[1].scroll_width,
				)
				assert.ok(
					result.constrained[0].scroll_width <
						result.constrained[1].scroll_width,
				)
				assert.equal(result.popup_width, Math.round((350 * scale) / 100))
				assert.ok(
					result.popup_horizontal_upper <= result.popup_horizontal_page + 1,
				)
				assert.ok(
					result.popup_summary_lines > 1 && result.popup_body_lines === 6,
				)
				assert.ok(result.popup_actions === 12 && result.popup_vertical_scroll)
				assert.ok(result.popup_action_fit && result.popup_text_fit)
				assert.ok(result.popup_preview_fit && result.popup_preview_height > 0)
				assert.ok(
					result.popup_long_action_lines > 1 && result.popup_action_reachable,
					JSON.stringify(result),
				)
				assert.ok(result.popup_close_fit && result.popup_time === "now")
				assert.equal(result.hidden_close_width, 0)
				assert.equal(result.hidden_card_width, result.shown_card_width)
				const [left_gap, right_gap] = result.close_gaps
				assert.ok(
					left_gap > 0 &&
						right_gap > 0 &&
						Math.abs(left_gap - right_gap) <= 1.5,
					JSON.stringify(result.close_gaps),
				)
				assert.deepEqual(result.compact_lines, [1, 1, 1])
				assert.equal(new Set(result.compact_y).size, 1)
				assert.ok(
					result.compact_actions === 3 &&
						result.compact_horizontal &&
						result.compact_full &&
						result.compact_fit,
				)
				assert.deepEqual(result.avatar_size, [
					Math.round((48 * scale) / 100),
					Math.round((48 * scale) / 100),
				])
				assert.ok(result.avatar_fit)
				assert.ok(result.avatar_left_of_text && result.avatar_text_taller)
				assert.equal(
					result.root_width_after_preview,
					result.root_width_before_preview,
				)
				assert.ok(result.disposed)
			}
		} finally {
			rmSync(stage, { recursive: true, force: true })
		}
	},
)

const boundary_fixture = `
import { createComputed, createState } from "ags"
import { Gdk, Gtk } from "ags/gtk4"
import { jsx } from "ags/gtk4/jsx-runtime"
import app from "ags/gtk4/app"
import GObject from "gi://GObject"
import GLib from "gi://GLib"

const scale_number = Number(GLib.getenv("FIXTURE_SCALE"))
const [scale] = createState(scale_number)
const [position] = createState("top-right")
const [bar_position] = createState("top-center")
const [duration] = createState(0)
const scaled = (px: number) => scale.as((value) => Math.round((px * value) / 100))
const slide_for_position = (value: string) => value.startsWith("bottom")
    ? Gtk.RevealerTransitionType.SLIDE_UP : Gtk.RevealerTransitionType.SLIDE_DOWN
const options = {
    scale, bar: { position: bar_position, date: { format: createState("%a")[0] } },
    datemenu: { position: createState("center")[0] },
    transition: { duration }, notifications: { position, dismiss: createState(60000)[0],
        blacklist: createState([])[0] },
}
const icons = { ui: { close: "window-close-symbolic" }, fallback: { notification: "dialog-information-symbolic" },
    trash: { full: "user-trash-full-symbolic", empty: "user-trash-symbolic" },
    notifications: { silent: "dialog-information-symbolic" } }
const substitute_icon_name = (name: string) => name
const notification_action_available = (_id: string) => true
const capture_kinds = {}
const seconds_per_minute = 60, seconds_per_hour = 3600, seconds_per_day = 86400
const unix_seconds = () => Math.floor(Date.now() / 1000)
const timeout = (ms: number, fn: () => void) => {
    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { fn(); return GLib.SOURCE_REMOVE })
    return { cancel: () => GLib.source_remove(id) }
}
const interval = (ms: number, fn: () => void) => timeout(ms, fn)
const on_window_toggle = () => () => {}
const [texture, set_texture] = createState<Gdk.Texture | null>(null)
const classify_image_uri = (_uri: string) => "local"
const create_texture_accessor = (_uri: string, _size: number, _fit: string) => texture
const decode_size = (size: number) => size
const items: any[] = []
const handlers = new Map<number, { name: string; callback: (...args: any[]) => void }>()
let next_handler = 0
const notification_daemon = {
    get_notifications: () => items,
    get_notification: (id: number) => items.find(item => item.id === id) ?? null,
    connect: (name: string, callback: (...args: any[]) => void) => {
        const id = ++next_handler
        handlers.set(id, { name, callback })
        return id
    },
    disconnect: (id: number) => handlers.delete(id),
    emit: (name: string, id: number) => {
        for (const handler of handlers.values()) if (handler.name === name) handler.callback(notification_daemon, id)
    },
}
const Manager = GObject.registerClass({ Properties: {
    notifications: GObject.ParamSpec.jsobject("notifications", "notifications", "notifications", GObject.ParamFlags.READWRITE),
} }, class Manager extends GObject.Object {
    notifications = []
    session_start = 0
    do_not_disturb = false
    is_blacklisted(_item: unknown) { return false }
})
const notification_manager = new Manager()
const Placeholder = ({ label }: { label: string }) => jsx(Gtk.Label, { label })
const create_popup_position = (popup) => createComputed(() => options.bar.position().split("-")[0] + "-" + popup().split("-").pop())
const PopupWindow = ({ layout, attach_to_bar, ...props }) => jsx(Gtk.Window, { ...props, visible: true })
export default options
export { app, scale_number, items, notification_manager, notification_daemon, set_texture,
    scaled, slide_for_position, icons, substitute_icon_name, notification_action_available,
    seconds_per_minute, seconds_per_hour, seconds_per_day, unix_seconds, timeout, interval,
    classify_image_uri, create_texture_accessor, decode_size, capture_kinds,
    on_window_toggle, Placeholder, PopupWindow, create_popup_position }
`

const fixture = `
import { Gdk, Gtk } from "ags/gtk4"
import app from "ags/gtk4/app"
import GLib from "gi://GLib"
import { scale_number, items, notification_daemon, notification_manager, set_texture } from "./boundary"
import { DateMenu } from "./DateMenu"
import { Notifications } from "./Notifications"

function synthetic() {
    return { id: 1, time: GLib.DateTime.new_now_local().to_unix(), urgency: 1, resident: true,
        summary: "A long notification summary that must wrap inside a calendar column",
        body: "/home/user/Pictures/Screenshots/very-long-original-screenshot-file-name-without-breaks.png ".repeat(8),
        get_actions: () => Array.from({ length: 12 }, (_, index) => ({ id: String(index),
            label: index === 0 ? "SyntheticActionLabel".repeat(5) : "Option " + index })),
        get_image: () => "/sample/screenshot.png", get_app_icon: () => "dialog-information-symbolic",
        get_app_name: () => "Screenshot", get_desktop_entry: () => "", get_category: () => "",
        dismiss: () => {}, invoke: () => {} }
}
function children(widget: Gtk.Widget): Gtk.Widget[] {
    const result = []
    for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) result.push(child)
    return result
}
function walk(widget: Gtk.Widget): Gtk.Widget[] { return [widget, ...children(widget).flatMap(walk)] }
function one(root: Gtk.Widget, name: string) {
    const found = walk(root).find(widget => widget.has_css_class(name))
    if (!found) throw new Error("Missing " + name)
    return found
}
function bounds(widget: Gtk.Widget, ancestor: Gtk.Widget) {
    const [valid, rect] = widget.compute_bounds(ancestor)
    if (!valid) throw new Error("No bounds for " + widget.get_css_classes())
    return { x: rect.origin.x, y: rect.origin.y, width: rect.size.width, height: rect.size.height }
}
function fits(widget: Gtk.Widget, ancestor: Gtk.Widget) {
    const box = bounds(widget, ancestor)
    return widget.get_width() > 0 && widget.get_height() > 0 &&
        box.x >= -1 && box.x + box.width <= ancestor.get_width() + 1
}
function full_label(label: Gtk.Label, expected: string) {
    const layout = label.get_layout()
    return label.get_label() === expected && layout.get_text() === expected && !layout.is_ellipsized()
}
function measure_card(card: Gtk.Widget, scroll: Gtk.ScrolledWindow, notification) {
    const title = one(card, "summary") as Gtk.Label
    const body = one(card, "body") as Gtk.Label
    const actions = one(card, "actions") as Gtk.Box
    const buttons = children(actions) as Gtk.Button[]
    const expected = notification.get_actions()
    return { actions: buttons.length, vertical: actions.get_orientation() === Gtk.Orientation.VERTICAL,
        fit: walk(card).every(widget => fits(widget, scroll)),
        summary_lines: title.get_layout().get_line_count(), body_lines: body.get_layout().get_line_count(),
        full_text: full_label(title, notification.summary) && full_label(body, notification.body) &&
            full_label(one(card, "app-name"), "SCREENSHOT") && full_label(one(card, "time"), "now") &&
            buttons.every((button, index) => full_label(button.get_child(), expected[index].label)) }
}
const delay = (ms: number) => new Promise<void>(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { resolve(); return GLib.SOURCE_REMOVE })
})
app.start({ instanceName: "private-notification-viewport-" + scale_number, main() {
    app.apply_css(GLib.getenv("FIXTURE_CSS")!)
    const size = scale_number / 100
    app.apply_css("* { --bg: #171717; --fg: #eeeeee; --widget-bg: #303030; --hover-bg: #404040; " +
        "--border-color: #555555; --popover-border-color: #555555; --primary-bg: #51a4e7; " +
        "--primary-fg: #141414; --error-bg: #e55f86; --shadow-color: transparent; " +
        "--neu-widget-highlight: 0 0 0 0 transparent; --neu-widget-shadow: 0 0 0 0 transparent; " +
        "--neu-button-highlight: 0 0 0 0 transparent; --neu-button-shadow: 0 0 0 0 transparent; " +
        "--transition: 0ms; --font-name: sans; --font-size: " + Math.round(11 * size) + "pt; " +
        "--icon-size: " + Math.round(16 * size) + "px; --padding: " + 8 * size + "pt; " +
        "--spacing: " + 6 * size + "pt; --popover-padding: " + 12.8 * size + "pt; " +
        "--radius: " + 12 * size + "px; --popover-radius: " + 24 * size + "px; " +
        "--border-width: " + size + "px; }")
    const current = synthetic()
    notification_manager.session_start = current.time
    items.push(current)
    const history_actions = [["View", "ShowInFilesWithoutAnyBreaks", "Dismiss"],
        ["Open", "Show in Files", "Reply", "Mark as read", "Dismiss"]]
    for (const [index, labels] of history_actions.entries())
        items.push({ ...current, id: 4 + index, time: current.time - index - 1,
            get_actions: () => labels.map((label, id) => ({ id: String(id), label })) })
    notification_manager.notifications = [...items]
    const window = DateMenu.Window()
    const popup = Notifications.Window()
    window.present()
    popup.present()
    void (async () => {
        await delay(300)
        const outer = one(window, "datemenu")
        const columns = outer.get_first_child()
        const date = columns.get_last_child()
        const left = columns.get_first_child()
        const scroll = one(window, "notification-scrollable") as Gtk.ScrolledWindow
        const card = one(window, "notification")
        const preview = one(card, "preview") as Gtk.Overlay
        const shape = preview.get_child() as Gtk.Picture
        const picture = preview.get_last_child() as Gtk.Picture
        const preview_before = picture.get_paintable()
        const root_width_before_preview = outer.measure(Gtk.Orientation.HORIZONTAL, -1)[1]
        const bytes = new GLib.Bytes(new Uint8Array(600 * 100 * 4).fill(255))
        set_texture(Gdk.MemoryTexture.new(600, 100, Gdk.MemoryFormat.R8G8B8A8, bytes, 600 * 4))
        await delay(200)
        const root_width_after_preview = outer.measure(Gtk.Orientation.HORIZONTAL, -1)[1]
        const cards = walk(scroll).filter(widget => widget.has_css_class("notification"))
        for (const history_card of cards) {
            const motion = history_card.observe_controllers().get_item(0) as Gtk.EventControllerMotion
            motion.emit("enter", 0, 0)
        }
        const header = one(window, "notifications-header")
        const header_labels = walk(header).filter(widget => widget instanceof Gtk.Label)
        async function measure_columns() {
            const measurements = []
            for (const width of [250, 320]) {
                date.set_size_request(Math.round(width * size), -1)
                window.set_default_size(Math.round(width * 2 * size), Math.round(420 * size))
                await delay(160)
                measurements.push({ date_width: date.get_width(), notification_width: left.get_width(),
                    scroll_width: scroll.get_width(), horizontal_upper: scroll.get_hadjustment().get_upper(),
                    horizontal_page: scroll.get_hadjustment().get_page_size(),
                    header_fit: walk(header).every(widget => fits(widget, left)),
                    header_full: full_label(header_labels[0], "Notifications") && full_label(header_labels[1], "Clear"),
                    cards: cards.map((widget, index) => measure_card(widget, scroll, items[index])),
                    preview_before, preview_after: picture.get_paintable() !== null,
                    overlay_distinct: picture !== shape, shape_height: shape.height_request })
            }
            return measurements
        }
        const columns_result = await measure_columns()
        one(date, "calendar").set_visible(false)
        const constrained = await measure_columns()
        one(date, "calendar").set_visible(true)
        const popup_scroll = walk(popup).find(widget => widget instanceof Gtk.ScrolledWindow) as Gtk.ScrolledWindow
        popup_scroll.set_size_request(-1, 400)
        const popup_card = one(popup, "notification")
        const popup_close = one(popup_card, "close-button")
        const popup_time = one(popup_card, "time") as Gtk.Label
        const motion = popup_card.observe_controllers().get_item(0) as Gtk.EventControllerMotion
        motion.emit("leave")
        await delay(140)
        const hidden_close_width = popup_close.get_parent().get_width()
        const hidden_card_width = popup_card.get_width()
        motion.emit("enter", 0, 0)
        await delay(180)
        const shown_card_width = popup_card.get_width()
        const close_box = bounds(popup_close, popup_scroll)
        const time_box = bounds(popup_time, popup_scroll)
        const card_box = bounds(popup_card, popup_scroll)
        const close_gaps = [close_box.x - time_box.x - time_box.width,
            card_box.x + card_box.width - close_box.x - close_box.width]
        const popup_title = one(popup_card, "summary") as Gtk.Label
        const popup_body = one(popup_card, "body") as Gtk.Label
        const popup_preview = one(popup_card, "preview") as Gtk.Overlay
        const popup_actions = one(popup_card, "actions")
        const popup_buttons = children(popup_actions)
        items.push({ ...synthetic(), id: 2, get_category: () => "im.chat",
            get_image: () => GLib.get_user_cache_dir() + "/astal/notifd/42.png" })
        notification_manager.notifications = [...items]
        notification_daemon.emit("notified", 2)
        await delay(140)
        const avatar = one(window, "avatar")
        const avatar_text = avatar.get_next_sibling()
        const avatar_bounds = bounds(avatar, avatar.get_parent())
        const avatar_text_bounds = bounds(avatar_text, avatar.get_parent())
        const compact_labels = ["Open", "Show in Files", "Dismiss"]
        items.push({ ...synthetic(), id: 3, summary: "Screenshot taken",
            body: "Saved to Pictures/Screenshots", get_image: () => "",
            get_actions: () => compact_labels.map((label, index) =>
                ({ id: String(index), label })) })
        notification_manager.notifications = [...items]
        notification_daemon.emit("notified", 3)
        await delay(140)
        const compact_card = walk(popup).find(widget => widget.has_css_class("notification") &&
            walk(widget).some(child => child.has_css_class("summary") && child.get_label() === "Screenshot taken"))
        if (!compact_card) throw new Error("Missing compact popup")
        const compact_motion = compact_card.observe_controllers().get_item(0) as Gtk.EventControllerMotion
        compact_motion.emit("enter", 0, 0)
        await delay(140)
        const compact_actions = one(compact_card, "actions") as Gtk.Box
        const compact_buttons = children(compact_actions) as Gtk.Button[]
        const compact_lines = compact_buttons.map(button => button.get_child().get_layout().get_line_count())
        const compact_y = compact_buttons.map(button => bounds(button, compact_actions).y)
        const vertical = popup_scroll.get_vadjustment()
        vertical.set_value(vertical.get_upper() - vertical.get_page_size())
        await delay(100)
        vertical.set_value(vertical.get_upper() - vertical.get_page_size())
        await delay(100)
        const last_action_bounds = bounds(popup_buttons.at(-1), popup_scroll)
        const result = { scale: scale_number, policy: scroll.get_policy()[0] === Gtk.PolicyType.NEVER,
            columns: columns_result, constrained, avatar_size: [avatar.get_width(), avatar.get_height()],
            avatar_fit: fits(avatar, scroll), avatar_left_of_text: avatar_bounds.x + avatar_bounds.width <= avatar_text_bounds.x,
            avatar_text_taller: avatar_text.get_height() > avatar.get_height(),
            root_width_before_preview, root_width_after_preview,
            compact_actions: compact_buttons.length,
            compact_horizontal: compact_actions.get_orientation() === Gtk.Orientation.HORIZONTAL,
            compact_lines, compact_y,
            compact_full: compact_buttons.every((widget, index) => full_label(widget.get_child(), compact_labels[index])),
            compact_fit: compact_buttons.every(widget => fits(widget, popup_scroll) && fits(widget.get_child(), popup_scroll)),
            popup_width: popup.get_width(), popup_horizontal_upper: popup_scroll.get_hadjustment().get_upper(),
            popup_horizontal_page: popup_scroll.get_hadjustment().get_page_size(),
            popup_summary_lines: popup_title.get_layout().get_line_count(),
            popup_body_lines: popup_body.get_layout().get_line_count(), popup_actions: popup_buttons.length,
            popup_long_action_lines: (popup_buttons[0].get_child() as Gtk.Label).get_layout().get_line_count(),
            popup_action_reachable: last_action_bounds.y >= -1 &&
                last_action_bounds.y + last_action_bounds.height <= popup_scroll.get_height() + 1,
            hidden_close_width, hidden_card_width, shown_card_width, close_gaps,
            popup_close_fit: fits(popup_close, popup_scroll), popup_time: popup_time.get_label(),
            popup_vertical_scroll: popup_scroll.get_vadjustment().get_upper() > popup_scroll.get_vadjustment().get_page_size(),
            popup_action_fit: popup_buttons.every(widget => fits(widget, popup_scroll) && fits(widget.get_child(), popup_scroll)),
            popup_text_fit: [popup_title, popup_body].every(widget => fits(widget, popup_scroll)),
            popup_preview_fit: fits(popup_preview, popup_scroll), popup_preview_height: popup_preview.get_height() }
        window.set_child(null)
        outer.remove(columns)
        popup.destroy()
        result.disposed = columns.get_first_child() === null
        window.destroy()
        print(JSON.stringify(result))
        app.quit()
    })().catch(error => { console.error(error); app.quit(1) })
} })
`
