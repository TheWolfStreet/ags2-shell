import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import {
	gnim,
	mount,
	create_jsx,
	emitter,
	poll_clock,
	notification_widget,
	capture_timer,
	type fake_timer,
	capture_kinds,
	revealer_transitions,
} from "../helpers.ts"
import { load_module } from "../load_module.ts"

type fake_notification = {
	id: number
	time: number
	[key: string]: any
}

function find_all(tree, matches: (node) => boolean) {
	if (!tree || typeof tree !== "object") return []
	if (Array.isArray(tree))
		return tree.flatMap((node) => find_all(node, matches))

	const own = matches(tree) ? [tree] : []
	return [...own, ...tree.children.flatMap((node) => find_all(node, matches))]
}

function capture(t: TestContext) {
	const calls: unknown[][] = []
	t.mock.method(console, "error", (...args) => {
		if (String(args[0]).startsWith("notifications")) calls.push(args)
	})
	return calls
}

async function notifications_fixture({
	session_start = 0,
	notifications = [] as fake_notification[],
	position = "top-right",
	dismiss_ms = 3500,
	duration = 200,
} = {}) {
	const timers: fake_timer[] = []
	const disposes: (() => void)[] = []
	const live = new Map<number, fake_notification>()
	const blacklisted = new Set<string>()
	const [blacklist_revision, set_blacklist_revision] = gnim.createState(0)
	const dismissed: number[] = []
	const invoked: [number, string][] = []
	let dnd = false
	const [current_position, set_current_position] = gnim.createState(position)
	const clock = poll_clock()

	const timeout = capture_timer(timers)
	const daemon = Object.assign(emitter(), {
		get_notifications: () => [...live.values()],
		get_notification: (id) => live.get(id) ?? null,
	})

	const options = {
		transition: { duration: gnim.createState(duration)[0] },
		notifications: {
			position: current_position,
			dismiss: gnim.createState(dismiss_ms)[0],
			blacklist: blacklist_revision,
		},
	}
	const manager = emitter({
		fields: {
			get notifications() {
				return daemon
					.get_notifications()
					.filter((item) => !blacklisted.has(item.app_name))
					.sort((a, b) => b.time - a.time)
					.slice(0, 50)
			},
			session_start,
			get do_not_disturb() {
				return dnd
			},
			is_blacklisted: (notification) => blacklisted.has(notification.app_name),
		},
	})

	const lifecycle = await load_module(
		"widget/Bar/components/Notifications/notification_lifecycle.ts",
		{
			ags: gnim,
			"$lib/time": { timeout },
			"gi://AstalNotifd": { default: {} },
			"$lib/notification_daemon": { notification_daemon: daemon },
			"$shell/options": { default: options },
		},
	)
	const { Notifications } = await load_module(
		"widget/Bar/components/Notifications/index.tsx",
		{
			ags: gnim,
			"ags/gtk4": {
				Astal: {
					Exclusivity: { NORMAL: 1 },
					WindowAnchor: { TOP: 1, BOTTOM: 2, LEFT: 4, RIGHT: 8 },
				},
				Gdk: {
					Paintable: {
						new_empty: (width: number, height: number) => ({ width, height }),
					},
				},
				Gtk: {
					Picture: "picture",
					Align: { START: 1, END: 2, CENTER: 3 },
					Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
					PolicyType: { AUTOMATIC: 1, EXTERNAL: 3 },
					RevealerTransitionType: revealer_transitions,
					EventControllerMotion: "motion",
				},
			},
			"ags/gtk4/jsx-runtime": create_jsx(notification_widget),
			"$lib/app": { default: {} },
			"ags/time": { createPoll: clock.createPoll },
			"$lib/time": {
				timeout,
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
				default: { EllipsizeMode: { END: 3 }, WrapMode: { WORD_CHAR: 2 } },
			},
			"../PanelButton": {
				PanelButton: (props) => create_jsx().jsx("panel-button", props),
			},
			"$service/screen_capture": { capture_kinds },
			"$lib/textures": {
				decode_size: (size: number) =>
					[32, 64, 128, 256, 512].find((step) => step >= size) ?? 512,
				classify_image_uri: (uri) => (uri.startsWith("/") ? "file" : "unknown"),
				create_texture_accessor: () => gnim.createState(null)[0],
			},
			"$lib/notification_daemon": {
				notification_daemon: daemon,
				notification_action_available: () => true,
			},
			"$service/notification_history": {
				notification_manager: manager,
			},
			"./notification_lifecycle": lifecycle,
			"$shell/options": {
				scaled: (px) => gnim.createState(px)[0],
				slide_for_position: (position: string) =>
					position.startsWith("bottom")
						? revealer_transitions.SLIDE_UP
						: revealer_transitions.SLIDE_DOWN,
				default: options,
			},
		},
	)

	const notification = (id: number, time: number, extra = {}) => {
		const item: fake_notification = {
			id,
			time,
			urgency: 1,
			app_name: "App",
			summary: `summary ${id}`,
			body: `body ${id}`,
			resident: false,
			get_actions: () => [],
			get_image: () => "",
			get_app_icon: () => "",
			get_app_name: () => item.app_name,
			get_desktop_entry: () => "",
			get_category: () => "",
			dismiss: () => dismissed.push(item.id),
			invoke: (action) => invoked.push([item.id, action]),
			...extra,
		}
		return item
	}

	for (const item of notifications)
		live.set(item.id, notification(item.id, item.time, item))
	return {
		Notifications,
		clock,
		mount_list(props) {
			const { tree, dispose } = mount(() =>
				Notifications.NotificationList(props),
			)
			disposes.push(dispose)
			return tree
		},
		mount_window() {
			const { tree, dispose } = mount(() => Notifications.Window())
			disposes.push(dispose)
			return tree
		},
		timers,
		dismissed,
		invoked,
		live,
		notification,
		add(item: fake_notification) {
			live.set(item.id, item)
			manager.emit("notify::notifications")
			daemon.emit("notified", item.id)
		},
		resolve(id: number) {
			live.delete(id)
			manager.emit("notify::notifications")
			daemon.emit("resolved", id, 1)
		},
		set_dnd: (value: boolean) => {
			dnd = value
		},
		set_position: (value: string) => {
			set_current_position(value)
		},
		blacklist(name: string) {
			blacklisted.add(name)
			manager.emit("notify::notifications")
			set_blacklist_revision((revision) => revision + 1)
		},
		listener_count: () => daemon.listeners.size,
		pending: () => timers.filter((timer) => !timer.cancelled),
		fire(timer: fake_timer) {
			timer.cancelled = true
			timer.callback()
		},
		cleanup: () => {
			for (const dispose of disposes.splice(0)) dispose()
		},
	}
}

function summaries(list) {
	return list.children.map(
		(row) =>
			find_all(row, (node) => node.props.class === "summary")[0].props.label,
	)
}

test("popup list shows session notifications newest first and reports counts", async () => {
	const fixture = await notifications_fixture({
		session_start: 4,
		notifications: [
			{ id: 1, time: 5 },
			{ id: 2, time: 3 },
			{ id: 3, time: 8 },
		],
	})
	const counts: number[] = []
	const list = fixture.mount_list({
		on_count_changed: (count) => counts.push(count),
	})
	assert.equal(list.props.class, "notifications-stack")
	assert.deepEqual(summaries(list), ["summary 3", "summary 1"])

	fixture.add(fixture.notification(4, 6))
	assert.deepEqual(summaries(list), ["summary 3", "summary 4", "summary 1"])

	fixture.add(fixture.notification(5, 8))
	assert.deepEqual(summaries(list), [
		"summary 5",
		"summary 3",
		"summary 4",
		"summary 1",
	])
	assert.deepEqual(counts, [1, 2, 3, 4])

	fixture.cleanup()
	assert.deepEqual(counts, [1, 2, 3, 4, 0])
	assert.equal(fixture.listener_count(), 0)
	assert.deepEqual(list.children, [])
})

test("mapped popups reveal, auto hide after the dismiss delay and exit after the transition", async () => {
	const fixture = await notifications_fixture({
		dismiss_ms: 1234,
		duration: 30,
	})
	const counts: number[] = []
	const list = fixture.mount_list({
		on_count_changed: (count) => counts.push(count),
	})
	fixture.add(fixture.notification(1, 1))
	const [revealer] = list.children
	assert.equal(revealer.revealChild, false)

	revealer.emit("map")
	assert.equal(revealer.revealChild, true)
	assert.deepEqual(
		fixture.pending().map((timer) => timer.ms),
		[1234],
	)

	const motion = find_all(revealer, (node) => node.type === "motion")[0]
	motion.emit("enter")
	assert.deepEqual(fixture.pending(), [])

	motion.emit("leave")
	assert.deepEqual(
		fixture.pending().map((timer) => timer.ms),
		[1234],
	)

	fixture.fire(fixture.pending()[0])
	assert.equal(revealer.revealChild, false)
	assert.deepEqual(
		fixture.pending().map((timer) => timer.ms),
		[100],
	)

	revealer.emit("notify::child-revealed")
	assert.deepEqual(list.children, [])
	assert.equal(revealer.get_parent(), null)
	assert.deepEqual(counts, [1, 0])
	assert.deepEqual(fixture.pending(), [])
	fixture.cleanup()
})

test("the exit timer uses twice the transition and removes the entry", async () => {
	const fixture = await notifications_fixture({ duration: 400 })
	const list = fixture.mount_list({})
	fixture.add(fixture.notification(1, 1))
	list.children[0].emit("map")
	fixture.fire(fixture.pending()[0])
	const [exit] = fixture.pending()
	assert.equal(exit.ms, 800)

	fixture.fire(exit)
	assert.deepEqual(list.children, [])
	fixture.cleanup()
})

test("a single popup replacement never publishes zero", async () => {
	const fixture = await notifications_fixture()
	const counts: number[] = []
	const list = fixture.mount_list({
		on_count_changed: (n) => counts.push(n),
	})
	fixture.add(fixture.notification(1, 1))
	fixture.add(fixture.notification(1, 2, { summary: "replacement" }))
	assert.deepEqual(summaries(list), ["replacement"])
	assert.equal(counts.includes(0), false)
	fixture.cleanup()
})

test("a replaced notification closes the old row and mounts the new object after it exits", async () => {
	const fixture = await notifications_fixture()
	const list = fixture.mount_list({})
	fixture.add(fixture.notification(1, 1))
	fixture.add(fixture.notification(2, 2))
	for (const row of list.children) row.emit("map")

	const replacement = fixture.notification(1, 3, { summary: "replaced" })
	fixture.add(replacement)
	assert.deepEqual(summaries(list), ["summary 2", "summary 1"])
	assert.equal(list.children[1].revealChild, false)

	list.children[1].emit("notify::child-revealed")
	assert.deepEqual(summaries(list), ["replaced", "summary 2"])
	fixture.cleanup()
})

test("a replacement that is itself replaced before the exit is skipped", async () => {
	const fixture = await notifications_fixture()
	const list = fixture.mount_list({})
	fixture.add(fixture.notification(1, 1))
	list.children[0].emit("map")
	fixture.add(fixture.notification(1, 2, { summary: "first" }))
	fixture.live.set(1, fixture.notification(1, 3, { summary: "second" }))
	list.children[0].emit("notify::child-revealed")
	assert.deepEqual(summaries(list), [])
	fixture.cleanup()
})

test("resolving an unmapped popup removes it at once and unknown ids are ignored", async () => {
	const fixture = await notifications_fixture()
	const counts: number[] = []
	const list = fixture.mount_list({
		on_count_changed: (count) => counts.push(count),
	})
	fixture.add(fixture.notification(1, 1))
	fixture.resolve(99)
	fixture.resolve(1)
	assert.deepEqual(list.children, [])
	assert.deepEqual(counts, [1, 0])
	fixture.cleanup()
})

test("do not disturb blocks new popups but not history", async () => {
	const fixture = await notifications_fixture()
	const popup = fixture.mount_list({})
	const history = fixture.mount_list({
		persistent: true,
	})
	assert.equal(history.props.class, "notification-list vertical")
	fixture.set_dnd(true)
	fixture.add(fixture.notification(1, 1))
	assert.deepEqual(summaries(popup), [])
	assert.deepEqual(summaries(history), ["summary 1"])
	fixture.cleanup()
})

test("blacklisting closes matching rows and history reconciles to the newest fifty", async () => {
	const fixture = await notifications_fixture({
		notifications: Array.from({ length: 52 }, (_value, index) => ({
			id: index + 1,
			time: index + 1,
		})),
	})
	const history = fixture.mount_list({
		persistent: true,
	})
	assert.equal(history.children.length, 50)
	assert.equal(fixture.Notifications.pending_count(), 50)
	assert.equal(summaries(history)[0], "summary 52")
	assert.equal(summaries(history)[49], "summary 3")

	fixture.add(fixture.notification(60, 60, { app_name: "Noise" }))
	assert.equal(history.children.length, 50)
	assert.equal(summaries(history)[0], "summary 60")
	assert.equal(summaries(history)[49], "summary 4")

	fixture.blacklist("Noise")
	assert.equal(summaries(history)[0], "summary 52")
	assert.equal(history.children.length, 50)
	assert.equal(summaries(history)[49], "summary 3")
	fixture.cleanup()
})

test("history refills from the backlog when a shown entry exits", async () => {
	const fixture = await notifications_fixture({
		notifications: Array.from({ length: 51 }, (_value, index) => ({
			id: index + 1,
			time: index + 1,
		})),
	})
	const history = fixture.mount_list({
		persistent: true,
	})
	assert.equal(summaries(history).at(-1), "summary 2")

	fixture.resolve(51)
	assert.equal(history.children.length, 50)
	assert.equal(summaries(history).at(-1), "summary 1")
	fixture.cleanup()
})

test("a pending replacement is dropped when it stops being accepted", async () => {
	const fixture = await notifications_fixture()
	const list = fixture.mount_list({})
	fixture.add(fixture.notification(1, 1))
	list.children[0].emit("map")

	const replacement = fixture.notification(1, 2, { summary: "replaced" })
	fixture.add(replacement)
	fixture.set_dnd(true)
	fixture.add(replacement)
	fixture.set_dnd(false)
	list.children[0].emit("notify::child-revealed")
	assert.deepEqual(summaries(list), [])
	fixture.cleanup()
})

test("history reconciles after a resolved entry exits", async () => {
	const fixture = await notifications_fixture({
		notifications: [
			{ id: 1, time: 1 },
			{ id: 2, time: 2 },
		],
	})
	const history = fixture.mount_list({
		persistent: true,
	})
	for (const row of history.children) row.emit("map")
	fixture.resolve(2)
	assert.deepEqual(summaries(history), ["summary 2", "summary 1"])

	history.children[0].emit("notify::child-revealed")
	assert.deepEqual(summaries(history), ["summary 1"])

	fixture.live.set(3, fixture.notification(3, 3))
	fixture.resolve(42)
	assert.deepEqual(summaries(history), ["summary 3", "summary 1"])
	fixture.cleanup()
})

test("actions invoke only the live notification and close unless resident in history", async (t) => {
	const fixture = await notifications_fixture()
	const errors = capture(t)
	const actions = [{ id: "open", label: "Open" }]
	const popup = fixture.mount_list({})
	const history = fixture.mount_list({
		persistent: true,
	})

	fixture.add(
		fixture.notification(1, 1, { resident: true, get_actions: () => actions }),
	)
	for (const row of [...popup.children, ...history.children]) row.emit("map")
	const button = (list) =>
		find_all(list, (node) => node.type === "button" && !node.props.class)[0]
	button(history).emit("clicked")
	assert.deepEqual(fixture.invoked, [[1, "open"]])
	assert.equal(history.children[0].revealChild, true)

	button(popup).emit("clicked")
	assert.deepEqual(fixture.invoked, [
		[1, "open"],
		[1, "open"],
	])
	assert.equal(popup.children[0].revealChild, false)

	fixture.live.get(1)!.invoke = () => {
		throw new Error("gone")
	}
	button(history).emit("clicked")
	assert.equal(errors.length, 1)
	assert.equal(
		errors[0][0],
		"notifications.action: Failed to invoke notification action",
	)

	fixture.live.set(1, fixture.notification(1, 1))
	button(history).emit("clicked")
	assert.equal(errors.length, 1)
	assert.deepEqual(fixture.invoked, [
		[1, "open"],
		[1, "open"],
	])

	fixture.add(
		fixture.notification(2, 2, { resident: false, get_actions: () => actions }),
	)
	const nonresident = history.children[0]
	nonresident.emit("map")
	button(nonresident).emit("clicked")
	assert.deepEqual(fixture.invoked, [
		[1, "open"],
		[1, "open"],
		[2, "open"],
	])
	assert.equal(nonresident.revealChild, false)
	fixture.cleanup()
})

test("the close button dismisses only the live notification and always closes", async () => {
	const fixture = await notifications_fixture()
	const list = fixture.mount_list({
		persistent: true,
	})
	fixture.add(fixture.notification(1, 1))
	fixture.add(fixture.notification(2, 2))
	for (const row of list.children) row.emit("map")
	const close = (row) =>
		find_all(row, (node) => node.props.class === "close-button")[0]

	fixture.live.set(1, fixture.notification(1, 1))
	close(list.children[1]).emit("clicked")
	close(list.children[0]).emit("clicked")
	assert.deepEqual(fixture.dismissed, [2])
	assert.deepEqual(
		list.children.map((row) => row.revealChild),
		[false, false],
	)
	fixture.cleanup()
})

test("dismiss all walks newest first every fifty milliseconds and skips replaced objects", async (t) => {
	const fixture = await notifications_fixture({
		notifications: [
			{ id: 1, time: 1 },
			{ id: 2, time: 3 },
			{ id: 3, time: 2 },
		],
	})
	t.mock.method(Math, "random", () => 0.25)
	fixture.Notifications.animate_dismiss_all()
	assert.deepEqual(
		fixture.pending().map((timer) => timer.ms),
		[25],
	)

	fixture.fire(fixture.pending()[0])
	assert.deepEqual(
		fixture.pending().map((timer) => timer.ms),
		[50],
	)

	fixture.live.set(3, fixture.notification(3, 2))
	fixture.fire(fixture.pending()[0])
	assert.deepEqual(
		fixture.pending().map((timer) => timer.ms),
		[50],
	)

	fixture.fire(fixture.pending()[0])
	assert.deepEqual(fixture.pending(), [])
	assert.deepEqual(fixture.dismissed, [2, 1])
})

test("dismiss all with nothing pending schedules nothing", async () => {
	const fixture = await notifications_fixture()
	fixture.Notifications.animate_dismiss_all()
	assert.deepEqual(fixture.timers, [])
})

test("the popup window anchors and slides from the configured corner", async () => {
	const expected = {
		"top-left": [5, 5],
		"top-center": [1, 5],
		"top-right": [9, 5],
		"bottom-left": [6, 4],
		"bottom-center": [2, 4],
		"bottom-right": [10, 4],
	}

	for (const [position, [anchor, transition]] of Object.entries(expected)) {
		const fixture = await notifications_fixture({ position })
		const window = fixture.mount_window()
		assert.equal(window.anchor, anchor, position)
		const list = window.children[0].children[0]
		fixture.add(fixture.notification(1, 1))
		assert.equal(list.children[0].transitionType, transition, position)
		assert.equal(window.visible, true)
		fixture.cleanup()
	}

	const fixture = await notifications_fixture()
	const window = fixture.mount_window()
	assert.equal(window.visible, false)

	fixture.set_position("bottom-left")
	assert.equal(window.anchor, 6)
	fixture.cleanup()
})

test("headers name the app, pick an icon and show a relative time", async (t) => {
	t.mock.method(Date, "now", () => 100_000_999)
	const fixture = await notifications_fixture()
	const list = fixture.mount_list({
		persistent: true,
	})

	const cases = [
		[{ time: 99_990 }, "APP", "dialog-information-symbolic", "now"],
		[{ time: 99_941 }, "APP", "dialog-information-symbolic", "now"],
		[{ time: 99_940 }, "APP", "dialog-information-symbolic", "1m ago"],
		[
			{ time: 99_000, get_app_icon: () => "audio-card-analog" },
			"APP",
			"audio-card-symbolic",
			"16m ago",
		],
		[
			{
				time: 90_000,
				app_name: "",
				get_desktop_entry: () => "org.app",
			},
			"ORG.APP",
			"org.app",
			"2h ago",
		],
		[
			{ time: 1_000, app_name: "", get_image: () => "image-name" },
			"NOTIFICATION",
			"image-name",
			"1d ago",
		],
		[
			{ time: -5, get_image: () => "/tmp/picture.png" },
			"APP",
			"dialog-information-symbolic",
			"1d ago",
		],
	] as const

	for (const [index, [extra, name, icon, time]] of cases.entries()) {
		fixture.add(fixture.notification(index + 1, 0, extra))
		const header = find_all(
			list.children.find(
				(row) =>
					find_all(row, (node) => node.props.label === `summary ${index + 1}`)
						.length,
			),
			(node) => node.props.class === "header",
		)[0]
		const [app_icon, app_name, clock] = header.children
		assert.equal(app_name.props.label, name)
		assert.equal(app_name.ellipsize, 3)
		assert.equal(app_icon.props.iconName, icon)
		assert.equal(clock.label, time)
		assert.equal(clock.halign, 2)
	}
	fixture.cleanup()
})

test("mounted header time updates each minute and stops polling on disposal", async (t) => {
	let now = 100_000_999
	t.mock.method(Date, "now", () => now)
	const fixture = await notifications_fixture()
	const list = fixture.mount_list({ persistent: true })
	fixture.add(fixture.notification(1, 99_941))
	const label = find_all(list, (node) => node.props.class === "time")[0]
	assert.equal(label.label, "now")
	assert.equal(fixture.clock.active(), 1)

	fixture.clock.advance(0)
	now += 60_000
	fixture.clock.advance(60_000)
	assert.equal(label.label, "1m ago")

	fixture.cleanup()
	assert.equal(fixture.clock.active(), 0)
	now += 60_000
	fixture.clock.advance(60_000)
	assert.equal(label.label, "1m ago")
})

test("bodies drop markup, keep image alt text and decode entities safely", async () => {
	const fixture = await notifications_fixture()
	const list = fixture.mount_list({
		persistent: true,
	})

	const cases = [
		[
			"<b>Bold</b> &amp; &lt;tag&gt; &quot;q&quot; &apos;a&apos;",
			`Bold & <tag> "q" 'a'`,
		],
		["one<br>two<br/>three<BR />four", "one\ntwo\nthree\nfour"],
		[`<img src="x" alt="cat"> <img alt='dog' /> <img src=y>`, "cat dog "],
		["&#65;&#x42;&#X43;&#9;&#10;&#13;", "ABC\t\n\r"],
		["&#0;&#x1F;&#1114112;&#x110000;", "����"],
		["&#128512; &unknown; &amp", "😀 &unknown; &amp"],
		["<a href='x'>link</a>", "link"],
		["<i></i>", ""],
	]

	for (const [index, [body]] of cases.entries())
		fixture.add(fixture.notification(index + 1, index + 1, { body }))
	for (const [index, [, expected]] of cases.entries()) {
		const row = list.children.find(
			(candidate) =>
				find_all(
					candidate,
					(node) => node.props.label === `summary ${index + 1}`,
				).length,
		)
		const body = find_all(row, (node) => node.props.class === "body")[0]
		assert.equal(body?.props.label ?? "", expected, cases[index][0])
	}
	fixture.cleanup()
})
