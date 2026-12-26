import assert from "node:assert/strict"
import test, { afterEach } from "node:test"
import { load_module } from "../load_module.ts"
import {
	gnim,
	mount,
	create_jsx,
	emitter,
	nodes,
	poll_clock,
	notification_widget,
	noop_timer,
	capture_kinds,
	revealer_transitions,
} from "../helpers.ts"

type notification_details = {
	image?: string
	app_name?: string
	session_start?: number
	texture?: { get_width(): number; get_height(): number }
	notification?: Record<string, unknown>
}

const disposes: (() => void)[] = []
afterEach(() => {
	for (const dispose of disposes.splice(0)) dispose()
})

async function render_notification(
	persistent,
	actions,
	details: notification_details = {},
) {
	let dnd = false
	let closes = 0
	let mounted = 0
	const live_keys = new Set(["ags2-shell:live"])
	const [key_revision, set_key_revision] = gnim.createState(0)
	const clicks: unknown[] = []
	const texture_requests: unknown[][] = []
	const clock = poll_clock()

	const notification = {
		id: 7,
		time: 1,
		urgency: 1,
		body: "First line\nSaved to /home/user/Pictures/very-long-full-original-name.png",
		summary: "Screenshot with a full descriptive summary",
		resident: true,
		get_actions: () => actions,
		get_image: () => details.image ?? "",
		get_app_icon: () => "",
		get_app_name: () => details.app_name ?? "Capture",
		get_desktop_entry: () => "",
		get_category: () => "",
		...details.notification,
	}

	let incoming = notification
	const daemon = Object.assign(emitter(), {
		get_notifications: () =>
			incoming === notification ? [notification] : [notification, incoming],
		get_notification: (id) => (id === incoming.id ? incoming : notification),
	})

	const options = {
		transition: { duration: gnim.createState(0)[0] },
		notifications: {
			position: gnim.createState("top-right")[0],
			blacklist: gnim.createState([])[0],
		},
	}

	const imports = {
		ags: gnim,
		"ags/gtk4": {
			Astal: { Exclusivity: { NORMAL: 1 }, WindowAnchor: {} },
			Gdk: {
				Paintable: {
					new_empty: (width: number, height: number) => ({ width, height }),
				},
			},
			Gtk: {
				Picture: "picture",
				Align: { START: 1, END: 2, CENTER: 3 },
				Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
				WrapMode: { WORD_CHAR: 3 },
				PolicyType: { AUTOMATIC: 1, EXTERNAL: 3 },
				RevealerTransitionType: revealer_transitions,
				EventControllerMotion: "motion",
			},
		},
		"ags/gtk4/jsx-runtime": create_jsx(notification_widget),
		"$lib/app": { default: {} },
		"ags/time": { createPoll: clock.createPoll },
		"$lib/time": {
			timeout: noop_timer,
			unix_seconds: () => Math.floor(Date.now() / 1000),
			seconds_per_minute: 60,
			seconds_per_hour: 3600,
			seconds_per_day: 86_400,
		},
		"gi://AstalNotifd": { default: { Urgency: { LOW: 0, CRITICAL: 2 } } },
		"gi://GLib": {
			default: {
				get_user_cache_dir: () => "/home/user/.cache",
			},
		},
		"gi://Pango": {
			default: {
				EllipsizeMode: { END: 3, NONE: 0 },
				WrapMode: { WORD_CHAR: 2 },
			},
		},
		"../PanelButton": {
			PanelButton: (props) => create_jsx().jsx("panel-button", props),
		},
		"$service/screen_capture": { capture_kinds },
		"$lib/textures": {
			decode_size: (size: number) =>
				[32, 64, 128, 256, 512].find((step) => step >= size) ?? 512,
			classify_image_uri: () => "file",
			create_texture_accessor: (...args) => {
				texture_requests.push(args)
				return gnim.createState(details.texture ?? null)[0]
			},
		},
		"$lib/notification_daemon": {
			notification_daemon: daemon,
			notification_action_available: (key) => {
				if (!key.startsWith("ags2-shell:")) return true
				key_revision()
				return live_keys.has(key)
			},
		},
		"$service/notification_history": {
			notification_manager: emitter({
				fields: {
					notifications: [notification],
					session_start: details.session_start ?? 0,
					get do_not_disturb() {
						return dnd
					},
					is_blacklisted: () => false,
				},
			}),
		},
		"./notification_lifecycle": {
			is_live: (item) => daemon.get_notification(item.id) === item,
			create_entry_lifecycle: () => {
				mounted++
				return {
					visible: gnim.createState(true)[0],
					is_closing: () => false,
					close: () => {
						closes++
					},
					cleanup: () => {},
					keep_alive: () => {},
					resume: () => {},
					dismiss: () => {},
					on_action_click: (id) => clicks.push(id),
					on_map: () => {},
					on_revealed_changed: () => {},
				}
			},
		},
		"$shell/options": {
			scaled: (px) => gnim.createState(px)[0],
			slide_for_position: (position: string) =>
				position.startsWith("bottom")
					? revealer_transitions.SLIDE_UP
					: revealer_transitions.SLIDE_DOWN,
			default: options,
		},
	}

	const { Notifications } = await load_module(
		"widget/Bar/components/Notifications/index.tsx",
		imports,
	)
	const { tree: root, dispose } = mount(() =>
		persistent
			? Notifications.NotificationList({ persistent: true })
			: Notifications.Window(),
	)
	disposes.push(dispose)

	return {
		nodes: nodes(root),
		clock,
		set_dnd: (value) => {
			dnd = value
			daemon.emit("notify::dont-disturb")
		},
		notify_new: (body = notification.body) => {
			incoming = { ...notification, id: 8, body }
			daemon.emit("notified", 8)
			return nodes(root)
		},
		closed: () => closes,
		mounted: () => mounted,
		set_key_available: (key, available) => {
			if (available) live_keys.add(key)
			else live_keys.delete(key)
			set_key_revision((revision) => revision + 1)
		},
		clicks,
		texture_requests,
	}
}

function action_revealer(view) {
	return view.nodes.find(
		(item) =>
			item.type === "revealer" &&
			item.children.some((child) => child.props.class?.startsWith("actions ")),
	)
}

function action_buttons(view) {
	return action_revealer(view)?.children[0].children ?? []
}

test("history preserves complete text and hides expired own actions without hiding external actions", async () => {
	const view = await render_notification(true, [
		{ id: "ags2-shell:expired", label: "Dead" },
		{ id: "ags2-shell:live", label: "Open" },
		{ id: "external-id", label: "External" },
	])
	const summary = view.nodes.find((item) => item.props.class === "summary")
	const body = view.nodes.find((item) => item.props.class === "body")
	assert.equal(summary.props.lines, undefined)
	assert.equal(body.props.lines, -1)
	assert.equal(body.props.tooltipText, undefined)
	assert.equal(
		summary.props.label,
		"Screenshot with a full descriptive summary",
	)
	assert.equal(
		body.props.label,
		"First line\nSaved to /home/user/Pictures/very-long-full-original-name.png",
	)
	assert.equal(body.props.wrapMode, 2)
	assert.equal(body.ellipsize, 0)

	const buttons = action_buttons(view)
	assert.deepEqual(
		buttons
			.filter((item) => item.visible)
			.map((item) => item.children[0].props.label),
		["Open", "External"],
	)

	const expired = buttons.find(
		(item) => item.children[0].props.label === "Dead",
	)
	assert.equal(expired.visible, false)
	expired.emit("clicked")
	assert.deepEqual(view.clicks, [])

	const live = buttons.find((item) => item.children[0].props.label === "Open")
	view.set_key_available("ags2-shell:live", false)
	assert.equal(live.visible, false)
	live.emit("clicked")
	assert.deepEqual(view.clicks, [])

	view.set_key_available("ags2-shell:live", true)
	assert.equal(live.visible, true)
	live.emit("clicked")
	assert.deepEqual(view.clicks, ["ags2-shell:live"])
})

test("literal comparisons survive notification markup removal", async () => {
	const view = await render_notification(true, [], {
		notification: { body: '2<x && x>1 <a href="link">test</a> &lt;x&gt;' },
	})
	assert.equal(
		view.nodes.find((item) => item.props.class === "body").props.label,
		"2<x && x>1 test <x>",
	)
})

test("popup and history strip HTML formatting without losing comparisons", async () => {
	for (const persistent of [false, true]) {
		const view = await render_notification(persistent, [], {
			notification: {
				body: '<strong>Build <em>failed</em></strong> in <CODE class="file">main.ts</CODE>: 2<x && x>1',
			},
		})
		assert.equal(
			view.nodes.find((item) => item.props.class === "body").props.label,
			"Build failed in main.ts: 2<x && x>1",
		)
	}
})

test("truncated notification tags do not stall popup or history rendering", async () => {
	const prefix = `<span${" ".repeat(1536)}`
	const text = `Build${" ".repeat(32_768)}finished`
	for (const persistent of [false, true]) {
		const view = await render_notification(persistent, [])
		const start = process.threadCpuUsage()
		const updated = view.notify_new(`${prefix}<b>${text}</b>`)
		const { user } = process.threadCpuUsage(start)
		assert.ok(user < 100_000, `Rendering took ${user} µs of CPU time`)
		assert.equal(
			updated.find((item) => item.props.class === "body").props.label,
			prefix + text,
		)
	}
})

test("popup and history strip the Pango markup wrapper but keep literal comparisons", async () => {
	for (const persistent of [false, true]) {
		const view = await render_notification(persistent, [], {
			notification: {
				body: "<markup><b>Build finished</b></markup> 2<x && x>1",
			},
		})
		assert.equal(
			view.nodes.find((item) => item.props.class === "body").props.label,
			"Build finished 2<x && x>1",
		)
	}
})

test("Pango notification markup renders as plain text", async () => {
	const view = await render_notification(false, [], {
		notification: { body: "<span foreground='red'>low</span> <tt>disk</tt>" },
	})
	assert.equal(
		view.nodes.find((item) => item.props.class === "body").props.label,
		"low disk",
	)
})

test("mounted notification time advances on the minute poll", async (t) => {
	let now = 60_999
	t.mock.method(Date, "now", () => now)
	const view = await render_notification(false, [])
	const label = view.nodes.find((item) => item.props.class === "time")
	assert.equal(label.label, "now")
	assert.equal(view.clock.active(), 1)

	view.clock.advance(0)
	now += 60_000
	view.clock.advance(60_000)
	assert.equal(label.label, "1m ago")
})

test("DND blocks new popups but does not close an already displayed popup", async () => {
	const view = await render_notification(false, [
		{ id: "external-id", label: "External" },
	])
	const popup_body = view.nodes.find((item) => item.props.class === "body")
	assert.equal(popup_body.props.lines, 6)
	assert.equal(
		popup_body.props.label,
		"First line Saved to /home/user/Pictures/very-long-full-original-name.png",
	)
	assert.equal(popup_body.props.tooltipText, undefined)
	assert.equal(popup_body.ellipsize, 3)

	const viewport = view.nodes.find((item) => item.type === "scrolledwindow")
	assert.equal(viewport.widthRequest, 350)
	assert.equal(viewport.props.hscrollbarPolicy, 3)
	assert.equal(viewport.props.vscrollbarPolicy, 1)
	assert.equal(viewport.props.propagateNaturalHeight, true)
	assert.equal(viewport.children[0].props.class, "notifications-stack")

	view.set_dnd(true)
	assert.equal(view.closed(), 0)

	view.notify_new()
	assert.equal(view.mounted(), 1)
})

test("popup and history actions wrap labels and stack only after three", async () => {
	const actions = ["Open", "Reply", "Dismiss", "One more option"].map(
		(label, index) => ({ id: String(index), label }),
	)
	const popup = await render_notification(false, actions)
	const row = action_revealer(popup).children[0]
	assert.equal(row.props.class, "actions vertical")
	assert.equal(row.props.orientation, 1)
	assert.equal(row.children[0].props.label, undefined)
	assert.equal(row.children[0].children[0].props.label, "Open")
	assert.equal(row.children[0].children[0].props.wrap, true)
	assert.equal(row.children[0].children[0].props.wrapMode, 2)
	assert.equal(row.children[0].children[0].props.xalign, 0.5)

	const history = await render_notification(true, actions)
	const history_row = action_revealer(history).children[0]
	assert.equal(history_row.props.class, "actions vertical")
	assert.equal(history_row.props.orientation, 1)
	assert.equal(history_row.children[0].children[0].props.label, "Open")
	assert.equal(history_row.children[0].children[0].props.wrap, true)

	for (const persistent of [false, true]) {
		const normal = await render_notification(persistent, actions.slice(0, 3))
		assert.equal(action_revealer(normal).children[0].props.orientation, 0)
	}
})

test("history reveals all five action labels in a vertical stack", async () => {
	const labels = ["Open", "Show in Files", "Reply", "Mark as read", "Dismiss"]
	const view = await render_notification(
		true,
		labels.map((label, id) => ({ id: String(id), label })),
	)
	view.nodes.find((item) => item.type === "motion").emit("enter")
	const row = action_revealer(view)
	assert.equal(row.revealChild, true)
	assert.equal(row.children[0].orientation, 1)
	assert.deepEqual(
		action_buttons(view)
			.filter((button) => button.visible)
			.map((button) => button.children[0].label),
		labels,
	)
})

test("popup hover reveals and hides the close button with the compact actions", async () => {
	const view = await render_notification(
		false,
		["Open", "Show in Files", "Dismiss"].map((label, id) => ({
			id: String(id),
			label,
		})),
	)
	const motion = view.nodes.find((item) => item.type === "motion")
	const close = view.nodes.find((item) => item.props.class === "close-button")
	const row = action_revealer(view)
	const shown = () => [close.parent.revealChild, row.revealChild]
	assert.deepEqual(shown(), [false, false])
	motion.emit("enter")
	assert.deepEqual(shown(), [true, true])
	motion.emit("leave")
	assert.deepEqual(shown(), [false, false])
})

test("archived legacy captures retain their descriptors but never offer stale UUID or command actions", async () => {
	const screenshot_path =
		"/home/user/Pictures/Screenshots/2026-09-29_12-30-00.png"
	const screenshot = await render_notification(
		true,
		[
			{ id: "4b23432a-46c1-4d96-a783-48e74891c456", label: "View" },
			{
				id: "xdg-open '/home/user/Pictures/Screenshots/'",
				label: "Show in Files",
			},
		],
		{
			app_name: "Screenshot",
			image: screenshot_path,
			session_start: 100,
			notification: { summary: "Screenshot taken", body: screenshot_path },
		},
	)
	assert.equal(
		screenshot.nodes.find((item) => item.props.class === "body").props.label,
		screenshot_path,
	)
	assert.equal(
		screenshot.nodes.find((item) => item.props.class === "preview").children[1]
			.props.tooltipText,
		screenshot_path,
	)
	assert.equal(action_revealer(screenshot), undefined)
	assert.equal(
		screenshot.nodes.some((item) => item.type === "button" && item.props.label),
		false,
	)

	const concise = await render_notification(
		true,
		[{ id: "old-uuid", label: "View" }],
		{
			app_name: "Screenshot",
			image: screenshot_path,
			session_start: 100,
			notification: {
				summary: "Screenshot taken",
				body: "Saved to Pictures/Screenshots",
			},
		},
	)
	assert.equal(
		concise.nodes.find((item) => item.props.class === "body").props.label,
		"Saved to Pictures/Screenshots",
	)
	assert.equal(action_revealer(concise), undefined)

	const recording_path =
		"/home/user/Videos/Screencasting/2026-09-29_12-30-00.mkv"
	const recording = await render_notification(
		true,
		[{ id: `xdg-open '${recording_path}'`, label: "View" }],
		{
			app_name: "Recorder",
			session_start: 100,
			notification: { summary: "Recording saved", body: recording_path },
		},
	)
	assert.equal(
		recording.nodes.find((item) => item.props.class === "body").props.label,
		recording_path,
	)
	assert.equal(action_revealer(recording), undefined)
})

test("external actions and current capture actions remain available", async () => {
	const path = "/home/user/Pictures/Screenshots/current.png"
	const actions = [{ id: "foreign-app-key", label: "View" }]
	const external = await render_notification(true, actions, {
		app_name: "Other App",
		image: path,
		session_start: 100,
		notification: { summary: "Screenshot taken", body: path },
	})
	assert.equal(
		action_buttons(external).find(
			(item) => item.children[0].props.label === "View",
		).visible,
		true,
	)

	const other_path = await render_notification(true, actions, {
		app_name: "Screenshot",
		session_start: 100,
		notification: {
			summary: "Screenshot taken",
			body: "/elsewhere/current.png",
		},
	})
	assert.ok(action_revealer(other_path))

	const current = await render_notification(true, actions, {
		app_name: "Screenshot",
		image: path,
		session_start: 1,
		notification: { summary: "Screenshot taken", body: path },
	})
	assert.ok(action_revealer(current))
})

test("the action row closes after its last live binding expires while hovered", async () => {
	const view = await render_notification(true, [
		{ id: "ags2-shell:live", label: "View" },
	])
	const motion = view.nodes.find((item) => item.type === "motion")
	const row = action_revealer(view)
	motion.emit("enter")
	assert.equal(row.revealChild, true)

	view.set_key_available("ags2-shell:live", false)
	assert.equal(row.revealChild, false)

	view.set_key_available("ags2-shell:live", true)
	assert.equal(row.revealChild, true)
})

test("explicit message-image metadata uses compact left-side avatars independently of sender identity", async () => {
	const image = "/home/user/.cache/astal/notifd/123456.png"
	for (const persistent of [false, true])
		for (const [app_name, desktop_entry, category, app_icon] of [
			["Telegram Desktop", "org.telegram.desktop", "im.received", ""],
			["Discord", "discord", "im.received", ""],
			["Signal", "signal-desktop", "im.received", ""],
			["WhatsApp", "whatsapp", "im.received", ""],
			["Future Messenger", "unknown.app", "im.received", "brand-icon"],
			["Unrecognized App", "different.desktop.id", "im.received", ""],
		]) {
			const view = await render_notification(persistent, [], {
				image,
				app_name,
				notification: {
					get_desktop_entry: () => desktop_entry,
					get_category: () => category,
					get_app_icon: () => app_icon,
				},
			})
			const content = view.nodes.find((item) =>
				item.props.class?.startsWith("content"),
			)
			assert.equal(content.props.orientation, 0)
			assert.equal(content.children.length, 2)
			assert.equal(content.children[1].type, "box")

			const frame = content.children[0]
			const [shape, avatar] = frame.children
			assert.equal(frame.props.class, "avatar", app_name)
			assert.equal(shape.widthRequest, 48)
			assert.equal(shape.heightRequest, 48)
			assert.equal(frame.props.halign, 1)
			assert.equal(avatar.props.tooltipText, image)
			assert.deepEqual(frame.overlays, [avatar])
			assert.equal(avatar.get_parent(), frame)
			assert.deepEqual(view.texture_requests, [[image, 128, "contain"]])
		}
})

test("file images are attachments and cached image data sits beside the text", async () => {
	for (const details of [
		{
			app_name: "Telegram Desktop",
			image: "/pictures/attachment.png",
			notification: {
				get_desktop_entry: () => "org.telegram.desktop",
				get_category: () => "im.received",
			},
		},
		{
			app_name: "Signal",
			image: "/pictures/attachment.png",
			notification: {
				get_category: () => "im.received",
			},
		},
		{
			app_name: "Unrecognized App",
			image: "/home/user/.cache/astal/notifd/../../attachment.png",
		},
		{
			app_name: "Signal",
			image: "/home/user/.cache/astal/notifd/avatar.png",
			notification: {
				get_category: () => "im.received",
			},
		},
	]) {
		const view = await render_notification(true, [], details)
		const content = view.nodes.find(
			(item) => item.props.class === "content history",
		)
		assert.equal(content.props.orientation, 1)
		const frame = content.children[1]
		assert.equal(frame.props.class, "preview")
		assert.equal(frame.children[0].heightRequest, 160)
	}

	for (const details of [
		{
			app_name: "Transfer",
			image: "/home/user/.cache/astal/notifd/123456.png",
			notification: {
				get_category: () => "transfer.complete",
			},
		},
		{ app_name: "Signal", image: "/home/user/.cache/astal/notifd/123456.png" },
		{
			app_name: "LibreWolf",
			image: "/home/user/.cache/astal/notifd/123456.png",
		},
		{
			app_name: "Discord",
			image: "/home/user/.cache/astal/notifd/123456.png",
			notification: {
				get_app_icon: () => "discord",
				get_desktop_entry: () => "discord",
			},
		},
	]) {
		const view = await render_notification(true, [], details)
		const content = view.nodes.find(
			(item) => item.props.class === "content history",
		)
		assert.equal(content.props.orientation, 0)
		const frame = content.children[0]
		assert.equal(frame.props.class, "preview")
		assert.equal(frame.children[0].heightRequest, 75)
		assert.deepEqual(frame.overlays, [frame.children[1]])
		assert.equal(frame.children[1].get_parent(), frame)
	}
})

function view_texture_size(view) {
	return view.texture_requests.at(-1)[1]
}

test("previews beside the text take their fitted size and previews below it keep their natural size", async () => {
	const texture = (width: number, height: number) => ({
		get_width: () => width,
		get_height: () => height,
	})
	for (const [persistent, size, natural, height] of [
		[true, texture(520, 200), [260, 100], 100],
		[true, texture(100, 400), [65, 260], 160],
		[true, texture(1, 1000), [0, 260], 160],
		[true, texture(10000, 1), [260, 0], 1],
		[false, texture(300, 150), [75, 38], 38],
		[false, texture(10, 10000), [0, 75], 75],
	] as const) {
		const view = await render_notification(persistent, [], {
			image: "/pictures/attachment.png",
			texture: size,
		})
		const frame = view.nodes.find((item) => item.props.class === "preview")
		const [shape, picture] = frame.children
		if (persistent) {
			const { width, height: natural_height } = shape.paintable
			assert.deepEqual([width, natural_height], natural)
			assert.equal(shape.props.widthRequest, undefined)
			assert.equal(shape.props.canShrink, true)
		} else {
			assert.equal(shape.type, "box")
			assert.equal(shape.widthRequest, Math.max(1, natural[0]))
		}
		assert.equal(shape.heightRequest, height)
		assert.equal(picture.paintable, size)
		assert.equal(frame.visible, true)
	}
	assert.equal(
		view_texture_size(
			await render_notification(true, [], {
				image: "/pictures/attachment.png",
				texture: texture(1, 1),
			}),
		),
		512,
	)
})
