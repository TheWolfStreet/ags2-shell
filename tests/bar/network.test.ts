import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"

import { load_module } from "../load_module.ts"
import * as icons from "../../lib/icons.ts"
import {
	gnim,
	emitter,
	mount,
	create_jsx,
	make,
	nodes,
	capture_timer,
	type fake_timer,
	flush_ticks,
	Variant,
} from "../helpers.ts"

const PSK = 0x100
const SAE = 0x400
const ap_flags = { NONE: 0, PRIVACY: 1 }
const NEED_AUTH = 60
const PREPARE = 40
const ACTIVATED = 100
const FAILED = 120
const NO_SECRETS = 7
const UNKNOWN = 1
const INVALIDPROPERTY = 2

class ConnectionError extends Error {
	static INVALIDPROPERTY = INVALIDPROPERTY
	code: number

	constructor(code: number, message: string) {
		super(message)
		this.code = code
	}
}

class Cancellable {
	cancelled = false

	cancel() {
		this.cancelled = true
	}
}

function make_security(psk: string) {
	return {
		psk,
		get_psk() {
			return this.psk
		},
		set_property(name: string, value: string) {
			if (name === "psk") this.psk = value
		},
	}
}

function make_ap(ssid: string, bssid: string, rsn_flags = PSK, wpa_flags = 0) {
	return emitter({
		fields: {
			ssid,
			bssid,
			strength: 50,
			frequency: 2412,
			flags: rsn_flags || wpa_flags ? ap_flags.PRIVACY : ap_flags.NONE,
			wpaFlags: wpa_flags,
			rsnFlags: rsn_flags,
			get requiresPassword() {
				return Boolean(this.wpaFlags || this.rsnFlags)
			},
			iconName: "ap",
			get_path: () => `/ap/${bssid}`,
		},
	})
}

const primary = { UNKNOWN: 0, WIRED: 1, WIFI: 2 }

async function network_fixture(t: TestContext) {
	const calls: [string, unknown][] = []
	const settings_panels: string[] = []
	const errors: unknown[][] = []
	const warnings: unknown[][] = []
	const timers: fake_timer[] = []

	const fail = new Map<string, unknown>()
	const hang = new Set<string>()
	const paused = new Map<string, () => void>()
	const refuse = new Map<string, unknown>()
	const windows = { "wifi-auth": { shown: false, hides: 0 } }
	const menu = { opened: null as string | null }
	const cancellables: Record<string, Cancellable> = {}
	const hooks: Record<string, () => void> = {}
	let serial = 0

	const later = (
		name: string,
		cancellable: Cancellable,
		cb,
		source,
		value?: unknown,
	) => {
		cancellables[name] = cancellable
		hooks[name]?.()
		if (refuse.has(name)) throw refuse.get(name)
		if (hang.has(name)) {
			paused.set(name, () => cb(source, { name, value }))
			return
		}

		setImmediate(() => cb(source, { name, value }))
	}

	const finish = (name: string) => {
		if (fail.has(name)) throw fail.get(name)
	}

	const make_connection = (bssid: string, security = make_security("old")) =>
		emitter({
			fields: {
				bssid,
				security,
				get_flags: () => 0,
				get_setting_wireless: () => ({ bssid }),
				get_setting_wireless_security: () => security,
				commit_changes_async(_save, cancellable, cb) {
					calls.push(["commit", this])
					later("commit", cancellable, cb, this)
				},
				commit_changes_finish() {
					finish("commit")
					return true
				},
				delete_async(cancellable, cb) {
					calls.push(["delete", this])
					later("delete", cancellable, cb, this)
				},
				delete_finish() {
					finish("delete")
					return true
				},
			},
		})

	const make_active = (connection) => {
		const path = `/active/${++serial}`
		return { get_path: () => path, get_connection: () => connection }
	}

	const wireless_fields: string[] = []
	const added: { connection: any; device: any; path: string }[] = []
	const env = {
		state: PREPARE,
		reason: UNKNOWN,
		active_connection: null as any,
	}

	const device = {
		get_access_point_by_path: () => ({ connection_valid: () => true }),
		connection_valid: () => true,
		get_active_connection: () => env.active_connection,
		get_state_reason: () => env.reason,
	}

	const client = emitter({
		fields: {
			connections: [] as any[],
			get_connections() {
				return this.connections
			},
			activate_connection_async(connection, _device, _path, cancellable, cb) {
				calls.push(["activate", connection])
				this.last = make_active(connection)
				later("activate", cancellable, cb, this, this.last)
			},
			activate_connection_finish(res) {
				finish("activate")
				return res.value
			},
			add_and_activate_connection2(
				connection,
				device,
				path,
				options,
				cancellable,
				cb,
			) {
				added.push({ connection, device, path })
				calls.push(["add", options.value.persist?.value ?? "disk"])
				this.last = make_active(make_connection("created"))
				later("add", cancellable, cb, this, this.last)
			},
			add_and_activate_connection2_finish(res) {
				finish("add")
				return [res.value]
			},
			deactivate_connection_async(active, cancellable, cb) {
				calls.push(["deactivate", active])
				later("deactivate", cancellable, cb, this)
			},
			deactivate_connection_finish() {
				finish("deactivate")
				return true
			},
			last: null as any,
		},
	})

	const wifi = emitter({
		fields: {
			set_enabled(value: boolean) {
				calls.push(["enabled", value])
				finish("enabled")
				this.enabled = value
			},
			scan() {
				calls.push(["scan", null])
				finish("scan")
			},
			enabled: true,
			activeAccessPoint: null as any,
			accessPoints: [] as any[],
			device,
			iconName: "wifi",
			get state() {
				return env.state
			},
		},
	})

	const network: Record<string, any> = emitter({
		fields: {
			wifi,
			client,
			primary: primary.WIFI,
		},
	})
	const jsx = create_jsx((type, props) => {
		const widget = make(type, props)
		if (type === "entry") widget.grab_focus = () => {}
		if (type === "gesture") widget.reset = () => {}
		return widget
	})

	const imports = {
		"$lib/app": {
			default: {
				get_window: (name) => ({
					show: () => {
						windows[name].shown = true
					},
					hide: () => {
						windows[name].hides++
						windows[name].shown = false
					},
				}),
				connect() {},
			},
		},
		"ags/gtk4": {
			Gdk: { BUTTON_MIDDLE: 2 },
			Gtk: {
				Align: { CENTER: 3, END: 2, START: 1 },
				Orientation: { VERTICAL: 1, HORIZONTAL: 0 },
				PolicyType: { NEVER: 2 },
				ScrolledWindow: "scroll",
				Separator: "separator",
				Window: "window",
				GestureClick: "gesture",
			},
		},
		"ags/gtk4/jsx-runtime": jsx,
		"$lib/time": {
			idle: (fn) => {
				setImmediate(fn)
				return { cancel() {} }
			},
			timeout: capture_timer(timers),
		},
		ags: gnim,
		"gi://AstalNetwork": {
			default: {
				get_default: () => network,
				Primary: primary,
				DeviceState: { NEED_AUTH, FAILED, ACTIVATED },
			},
		},
		"gi://GLib": {
			default: {
				Variant,
				uuid_string_random: () => "uuid",
			},
		},
		"gi://Gio": { default: { Cancellable } },
		"gi://NM": {
			default: {
				"80211ApFlags": ap_flags,
				"80211ApSecurityFlags": { KEY_MGMT_PSK: PSK, KEY_MGMT_SAE: SAE },
				SettingsConnectionFlags: { VOLATILE: 1 },
				DeviceStateReason: {
					SUPPLICANT_DISCONNECT: 8,
					NO_SECRETS,
					UNKNOWN,
				},
				ConnectionError,
				SimpleConnection: {
					new: () => ({
						settings: [] as any[],
						add_setting(setting) {
							this.settings.push(setting)
						},
					}),
					new_clone: (connection) => ({
						get_setting_connection: () => ({ set_property() {} }),
						get_setting_wireless_security: () =>
							connection.security ? make_security("") : null,
					}),
				},
				SettingWireless: {
					new: () => ({
						kind: "wireless",
						set_property(name) {
							wireless_fields.push(name)
						},
					}),
				},
				SettingWirelessSecurity: { new: () => ({ set_property() {} }) },
			},
		},
		"widget/shared/Placeholder": {
			Placeholder: (props) => jsx.jsx("placeholder", props),
		},
		"./SubmenuControls": {
			ToggleButton: ({ on_toggle, on_arrow, ...props }) =>
				jsx.jsx("toggle", {
					...props,
					onToggle: on_toggle,
					onArrow: on_arrow,
				}),
			Menu: (props) => jsx.jsx("menu", props),
			SettingsRow: ({ on_clicked }) =>
				jsx.jsx("settings", { onClicked: on_clicked }),
			open_gnome_settings: (panel: string) => settings_panels.push(panel),
			quick_settings_submenu: {
				opened: new gnim.Accessor(() => menu.opened),
			},
		},
		"$shell/options": { default: { transition: { duration: 0 } } },
	}

	const { Network } = await load_module(
		"widget/Bar/components/QuickSettings/components/Network.tsx",
		imports,
	)

	await flush_ticks({ turns: 40 })
	const error_mock = t.mock.method(console, "error", (...args) =>
		errors.push(args),
	)
	const warn_mock = t.mock.method(console, "warn", (...args) =>
		warnings.push(args),
	)
	const window_mount = mount(() => Network.Wifi.Window())
	const selector_mount = mount(() => Network.Wifi.Selector())
	const toggle_mount = mount(() => Network.Wifi.Toggle())
	const state_mount = mount(() => Network.State())
	const restore = () => {
		state_mount.dispose()
		toggle_mount.dispose()
		selector_mount.dispose()
		window_mount.dispose()
		error_mock.mock.restore()
		warn_mock.mock.restore()
	}

	const window = nodes(window_mount.tree)
	const window_buttons = window.filter((node) => node.type === "button")
	const entry = window.find((node) => node.type === "entry")
	const status = window.find(
		(node) => node.type === "label" && "visible" in node.props,
	)
	assert.ok(entry && status)

	const items = () =>
		nodes(selector_mount.tree).filter(
			(node) =>
				node.type === "button" &&
				nodes(node).some((child) => child.type === "gesture"),
		)

	const ap = (bssid: string) =>
		wifi.accessPoints.findIndex((candidate) => candidate.bssid === bssid)

	return {
		selector: selector_mount.tree,
		toggle: toggle_mount.tree,
		state: state_mount.tree,
		window: window_mount.tree,
		entry,
		device,
		added,
		wireless_fields,
		menu,
		window_buttons,
		calls,
		settings_panels,
		errors,
		warnings,
		timers,
		fail,
		hang,
		resume(name: string) {
			const callback = paused.get(name)
			assert.ok(callback)
			paused.delete(name)
			hang.delete(name)
			callback()
		},
		refuse,
		windows,
		cancellables,
		hooks,
		env,
		wifi,
		client,
		network,
		restore,
		add_ap(ap) {
			wifi.accessPoints = [...wifi.accessPoints, ap]
			wifi.emit("notify::access-points")
			return ap
		},
		save(bssid: string, security?) {
			const connection = make_connection(bssid, security)
			client.connections = [...client.connections, connection]
			client.emit("notify::connections")
			return connection
		},
		item(bssid: string) {
			return items()[ap(bssid)]
		},
		async click(bssid: string) {
			items()[ap(bssid)].emit("clicked")
			await flush_ticks({ turns: 40 })
		},
		async forget(bssid: string) {
			const gesture = nodes(items()[ap(bssid)]).find(
				(node) => node.type === "gesture",
			)
			gesture?.emit("pressed")
			await flush_ticks({ turns: 40 })
		},
		async connect(password: string) {
			entry.text = password
			entry.emit("notify::text")
			window_buttons[1].emit("clicked")
			await flush_ticks({ turns: 40 })
		},
		status: () => status.label,
		tags: () => errors.map((args) => args[0]),
	}
}

test("forgetting a network logs a failed delete", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		const saved = fixture.save("aa")
		const failure = new Error("delete failed")
		fixture.fail.set("delete", failure)
		await fixture.forget("aa")
		assert.deepEqual(fixture.calls, [["delete", saved]])
		assert.deepEqual(fixture.errors, [
			["network.forget: Failed to forget Wi-Fi network", failure],
		])
	} finally {
		fixture.restore()
	}
})

test("a hung NM call is canceled by its 10 s deadline", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		fixture.save("aa")
		fixture.hang.add("delete")
		await fixture.forget("aa")
		const deadline = fixture.timers.find((timer) => timer.ms === 10_000)
		assert.ok(deadline)
		assert.equal(fixture.cancellables.delete.cancelled, false)

		deadline.callback()
		assert.equal(fixture.cancellables.delete.cancelled, true)
	} finally {
		fixture.restore()
	}
})

test("a settled NM call cancels its deadline", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		fixture.save("aa")
		await fixture.forget("aa")
		const deadline = fixture.timers.find((timer) => timer.ms === 10_000)
		assert.equal(deadline?.cancelled, true)
		assert.deepEqual(fixture.errors, [])
	} finally {
		fixture.restore()
	}
})

test("a failed saved activation resets and logs", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		const saved = fixture.save("aa")
		const failure = new Error("activate failed")
		fixture.fail.set("activate", failure)
		await fixture.click("aa")
		assert.deepEqual(fixture.calls, [["activate", saved]])
		assert.deepEqual(fixture.errors, [
			["network.connect: Failed to connect to Wi-Fi", failure],
		])
		assert.equal(fixture.status(), "")
	} finally {
		fixture.restore()
	}
})

test("a rejected password shows the invalid prompt without logging", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		await fixture.click("aa")
		assert.equal(fixture.windows["wifi-auth"].shown, true)

		fixture.fail.set(
			"add",
			new ConnectionError(
				INVALIDPROPERTY,
				"802-11-wireless-security.psk: invalid",
			),
		)
		await fixture.connect("short")
		assert.equal(fixture.status(), "Incorrect password. Try again.")
		assert.deepEqual(fixture.errors, [])
	} finally {
		fixture.restore()
	}
})

test("a missing password fails the connection", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		await fixture.click("aa")
		await fixture.connect("")
		assert.equal(fixture.status(), "Could not connect. Try again.")
		assert.deepEqual(fixture.tags(), [
			"network.connect: Failed to connect to Wi-Fi",
		])
		assert.equal(
			(fixture.errors[0][1] as Error).message,
			"A password is required for this Wi-Fi network",
		)
		assert.deepEqual(fixture.calls, [])
	} finally {
		fixture.restore()
	}
})

test("a vanished access point fails the connection", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		await fixture.click("aa")
		fixture.wifi.accessPoints = []
		await fixture.connect("password")
		assert.equal(fixture.status(), "Could not connect. Try again.")
		assert.equal(
			(fixture.errors[0][1] as Error).message,
			"Wi-Fi access point is no longer available",
		)
		assert.deepEqual(fixture.calls, [])
	} finally {
		fixture.restore()
	}
})

test("a failed commit rolls back the new connection", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		await fixture.click("aa")

		const failure = new Error("commit failed")
		fixture.fail.set("commit", failure)
		fixture.hooks.add = () => {
			fixture.env.state = ACTIVATED
			fixture.env.active_connection = fixture.client.last
		}

		await fixture.connect("password")
		const active = fixture.client.last
		const created = active.get_connection()
		assert.deepEqual(fixture.calls, [
			["add", "volatile"],
			["commit", created],
			["deactivate", active],
			["delete", created],
		])
		assert.deepEqual(fixture.errors, [
			["network.settle: Failed to save Wi-Fi connection", failure],
		])
		assert.equal(fixture.status(), "Could not connect. Try again.")
	} finally {
		fixture.restore()
	}
})

test("a matching activation can finish on another radio", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		await fixture.click("aa")
		fixture.hooks.add = () => {
			fixture.env.state = ACTIVATED
			fixture.env.active_connection = fixture.client.last
		}
		await fixture.connect("password")
		assert.equal(fixture.calls.at(-1)?.[0], "commit")
		assert.equal(fixture.windows["wifi-auth"].shown, false)
	} finally {
		fixture.restore()
	}
})

test("reselecting the same network keeps its password prompt mapped", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		await fixture.click("aa")
		const prompt = fixture.windows["wifi-auth"]
		assert.equal(prompt.shown, true)

		await fixture.click("aa")
		assert.equal(prompt.hides, 0)
		assert.equal(prompt.shown, true)
	} finally {
		fixture.restore()
	}
})

test("selecting a different network closes the previous password prompt", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		fixture.add_ap(make_ap("open", "bb", 0))
		await fixture.click("aa")
		assert.equal(fixture.windows["wifi-auth"].shown, true)

		await fixture.click("bb")
		assert.equal(fixture.windows["wifi-auth"].shown, false)
	} finally {
		fixture.restore()
	}
})

test("a third selection waits for the previous rollback", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		fixture.add_ap(make_ap("office", "bb"))
		fixture.add_ap(make_ap("cafe", "cc"))
		const first = fixture.save("aa")
		fixture.save("bb")
		const latest = fixture.save("cc")
		await fixture.click("aa")

		fixture.hang.add("deactivate")
		await fixture.click("bb")
		await fixture.click("cc")
		assert.deepEqual(
			fixture.calls.map(([method]) => method),
			["activate", "deactivate"],
		)
		assert.deepEqual(fixture.calls[0], ["activate", first])

		fixture.resume("deactivate")
		await flush_ticks({ turns: 40 })
		assert.deepEqual(fixture.calls.at(-1), ["activate", latest])
		assert.equal(
			fixture.calls.filter(([name]) => name === "activate").length,
			2,
		)
	} finally {
		fixture.restore()
	}
})

test("a new personal profile leaves SSID unset for the selected AP", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("café", "aa"))
		await fixture.click("aa")
		await fixture.connect("password")
		assert.equal(fixture.calls[0][0], "add")
		assert.equal(fixture.added.length, 1)
		assert.equal(fixture.added[0].path, "/ap/aa")
		assert.equal(fixture.added[0].device, fixture.device)
		const wireless = fixture.added[0].connection.settings.find(
			(setting) => setting.kind === "wireless",
		)
		assert.ok(wireless)
		assert.equal(Object.hasOwn(wireless, "ssid"), false)
		assert.equal(fixture.wireless_fields.includes("ssid"), false)
	} finally {
		fixture.restore()
	}
})

test("a committed connection closes the prompt", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		await fixture.click("aa")
		fixture.hooks.add = () => {
			fixture.env.state = ACTIVATED
			fixture.env.active_connection = fixture.client.last
		}
		await fixture.connect("password")
		const created = fixture.client.last.get_connection()
		assert.deepEqual(fixture.calls.slice(1), [["commit", created]])
		assert.deepEqual(fixture.errors, [])
		assert.equal(fixture.windows["wifi-auth"].shown, false)
		assert.equal(fixture.status(), "")
	} finally {
		fixture.restore()
	}
})

async function reject_saved(
	fixture: Awaited<ReturnType<typeof network_fixture>>,
	security?,
) {
	fixture.add_ap(make_ap("home", "aa"))
	const saved = fixture.save("aa", security)
	fixture.env.state = NEED_AUTH
	fixture.env.reason = NO_SECRETS
	await fixture.click("aa")
	fixture.env.state = PREPARE
	fixture.env.reason = UNKNOWN
	return saved
}

test("a credential failure rolls back and asks for the password", async (t) => {
	const fixture = await network_fixture(t)
	try {
		const saved = await reject_saved(fixture)
		const active = fixture.client.last
		assert.deepEqual(fixture.calls, [
			["activate", saved],
			["deactivate", active],
		])
		assert.equal(fixture.windows["wifi-auth"].shown, true)
		assert.deepEqual(fixture.errors, [])
	} finally {
		fixture.restore()
	}
})

test("a failed restore is logged and still asks for the password", async (t) => {
	const fixture = await network_fixture(t)
	try {
		const failure = new Error("deactivate failed")
		fixture.fail.set("deactivate", failure)
		await reject_saved(fixture)
		assert.deepEqual(fixture.errors, [
			["network.settle: Failed to restore Wi-Fi connection", failure],
		])
		assert.equal(fixture.windows["wifi-auth"].shown, true)
	} finally {
		fixture.restore()
	}
})

test("a replaced saved password is restored when its commit fails", async (t) => {
	const fixture = await network_fixture(t)
	try {
		const saved = await reject_saved(fixture)
		fixture.calls.length = 0

		const failure = new Error("commit failed")
		fixture.fail.set("commit", failure)
		fixture.hooks.add = () => {
			fixture.env.state = ACTIVATED
			fixture.env.active_connection = fixture.client.last
		}

		await fixture.connect("new")
		const active = fixture.client.last
		assert.equal(saved.security.psk, "old")
		assert.deepEqual(fixture.calls, [
			["add", "volatile"],
			["commit", saved],
			["deactivate", active],
			["delete", active.get_connection()],
		])
		assert.deepEqual(fixture.errors, [
			["network.settle: Failed to save Wi-Fi connection", failure],
		])
		assert.equal(fixture.status(), "Could not connect. Try again.")
	} finally {
		fixture.restore()
	}
})

test("a password save that throws is logged and later networks still connect", async (t) => {
	const fixture = await network_fixture(t)
	try {
		const saved = await reject_saved(fixture)
		const failure = new Error("psk is read-only")
		saved.security.set_property = () => {
			throw failure
		}
		fixture.hooks.add = () => {
			fixture.env.state = ACTIVATED
			fixture.env.active_connection = fixture.client.last
		}
		await fixture.connect("new")
		assert.deepEqual(fixture.errors.at(-1), [
			"network.settle: Failed to save Wi-Fi connection",
			failure,
		])

		fixture.calls.length = 0
		activate_on_add(fixture)
		fixture.add_ap(make_ap("cafe", "bb"))
		await fixture.click("bb")
		await fixture.connect("cafe-password")
		assert.deepEqual(fixture.calls, [
			["add", "volatile"],
			["commit", fixture.client.last.get_connection()],
		])
		assert.equal(fixture.windows["wifi-auth"].shown, false)
		assert.equal(fixture.status(), "")
	} finally {
		fixture.restore()
	}
})

test("a replaced saved password is kept when its commit succeeds", async (t) => {
	const fixture = await network_fixture(t)
	try {
		const saved = await reject_saved(fixture)
		fixture.hooks.add = () => {
			fixture.env.state = ACTIVATED
			fixture.env.active_connection = fixture.client.last
		}
		await fixture.connect("new")
		assert.equal(saved.security.psk, "new")
		assert.deepEqual(fixture.errors, [])
		assert.equal(fixture.windows["wifi-auth"].shown, false)
	} finally {
		fixture.restore()
	}
})

test("a saved connection without security settings fails", async (t) => {
	const fixture = await network_fixture(t)
	try {
		await reject_saved(fixture, null)
		fixture.calls.length = 0
		await fixture.connect("new")
		assert.equal(fixture.status(), "Could not connect. Try again.")
		assert.equal(
			(fixture.errors[0][1] as Error).message,
			"Saved Wi-Fi connection has incomplete settings",
		)
		assert.deepEqual(fixture.calls, [])
	} finally {
		fixture.restore()
	}
})

test("a failed rollback of a superseded activation is logged", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		fixture.save("aa")
		await fixture.click("aa")

		const failure = new Error("deactivate failed")
		fixture.fail.set("deactivate", failure)
		await fixture.click("aa")
		assert.deepEqual(fixture.errors, [
			[
				"network.activate: Failed to cancel superseded Wi-Fi activation",
				failure,
			],
		])
	} finally {
		fixture.fail.delete("deactivate")
		fixture.restore()
	}
})

test("a vanished Wi-Fi device rolls back the activation", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		fixture.save("aa")
		const failure = new Error("deactivate failed")
		fixture.fail.set("deactivate", failure)
		fixture.hooks.activate = () => {
			fixture.network.wifi = null
		}
		await fixture.click("aa")
		assert.deepEqual(
			fixture.calls.map(([name]) => name),
			["activate", "deactivate"],
		)
		assert.deepEqual(fixture.errors, [
			["network.activate: Failed to cancel Wi-Fi activation", failure],
		])
	} finally {
		fixture.restore()
	}
})

test("an NM call that fails to start is logged", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		fixture.save("aa")
		const failure = new Error("delete refused")
		fixture.refuse.set("delete", failure)
		await fixture.forget("aa")
		assert.deepEqual(fixture.errors, [
			["network.forget: Failed to forget Wi-Fi network", failure],
		])
	} finally {
		fixture.restore()
	}
})

async function commit_fails(
	fixture: Awaited<ReturnType<typeof network_fixture>>,
) {
	fixture.add_ap(make_ap("home", "aa"))
	await fixture.click("aa")
	fixture.fail.set("commit", new Error("commit failed"))
	fixture.hooks.add = () => {
		fixture.env.state = ACTIVATED
		fixture.env.active_connection = fixture.client.last
	}
}

test("a failed deactivate still deletes and reports the deactivate", async (t) => {
	const fixture = await network_fixture(t)
	try {
		await commit_fails(fixture)
		const failure = new Error("deactivate failed")
		fixture.fail.set("deactivate", failure)
		await fixture.connect("password")
		assert.deepEqual(
			fixture.calls.map(([name]) => name),
			["add", "commit", "deactivate", "delete"],
		)
		assert.deepEqual(fixture.errors[0], [
			"network.activate: Failed to cancel unsaved Wi-Fi connection",
			failure,
		])
	} finally {
		fixture.restore()
	}
})

test("a failed delete outranks a failed deactivate", async (t) => {
	const fixture = await network_fixture(t)
	try {
		await commit_fails(fixture)
		const failure = new Error("delete failed")
		fixture.fail.set("deactivate", new Error("deactivate failed"))
		fixture.fail.set("delete", failure)
		await fixture.connect("password")
		assert.deepEqual(fixture.errors[0], [
			"network.activate: Failed to cancel unsaved Wi-Fi connection",
			failure,
		])
	} finally {
		fixture.restore()
	}
})

test("a failed rollback of a late activation preserves the replacement prompt", async (t) => {
	const fixture = await network_fixture(t)
	try {
		fixture.add_ap(make_ap("home", "aa"))
		fixture.add_ap(make_ap("cafe", "bb"))
		const saved = fixture.save("aa")
		fixture.fail.set("deactivate", new Error("deactivate failed"))
		fixture.hang.add("deactivate")
		let first = true
		let superseded: unknown = null
		fixture.hooks.activate = () => {
			if (!first) return
			first = false
			superseded = fixture.client.last
			void fixture.click("bb")
		}

		await fixture.click("aa")
		assert.equal(fixture.windows["wifi-auth"].shown, true)
		const ssid = nodes(fixture.window).find(
			(node) => node.type === "label" && node.hexpand,
		)!
		assert.equal(ssid.label, "cafe")
		fixture.entry.text = "replacement-password"
		fixture.entry.emit("notify::text")
		assert.equal(fixture.entry.text, "replacement-password")

		fixture.resume("deactivate")
		await flush_ticks({ turns: 40 })
		assert.deepEqual(fixture.calls, [
			["activate", saved],
			["deactivate", superseded],
		])
		assert.deepEqual(fixture.errors, [
			[
				"network.activate: Failed to cancel superseded Wi-Fi activation",
				fixture.fail.get("deactivate"),
			],
		])
		assert.equal(fixture.windows["wifi-auth"].shown, true)
		assert.equal(ssid.label, "cafe")
		assert.equal(fixture.entry.text, "replacement-password")
		assert.equal(fixture.status(), "")
	} finally {
		fixture.restore()
	}
})

function activate_on_add(fixture: Awaited<ReturnType<typeof network_fixture>>) {
	fixture.hooks.add = () => {
		fixture.env.state = ACTIVATED
		fixture.env.active_connection = fixture.client.last
	}
}

test("the selector lists the strongest access point per named network", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	fixture.add_ap({ ...make_ap("home", "aa"), strength: 40, frequency: 5180 })
	fixture.add_ap({ ...make_ap("home", "ab"), strength: 70, frequency: 5955 })
	fixture.add_ap({ ...make_ap("cafe", "cc", 0), strength: 55 })
	fixture.add_ap({ ...make_ap("", "dd"), strength: 99 })
	fixture.add_ap({ ...make_ap("legacy", "ee", 0, 2), strength: 10 })
	fixture.add_ap({
		...make_ap("wep", "ff", 0),
		flags: ap_flags.PRIVACY,
		strength: 5,
	})

	fixture.save("ab")
	fixture.network.wifi.activeAccessPoint = { ssid: "cafe" }
	fixture.wifi.emit("notify::active-access-point")
	const items = nodes(fixture.selector).filter(
		(node) => node.cssClasses?.join(" ") === "wifi-item horizontal",
	)
	const rows = items.map((item) =>
		nodes(item)
			.filter((node) => node.type === "label")
			.map((node) => node.label),
	)
	assert.deepEqual(rows, [
		["home", "", "6 GHz"],
		["cafe", "Open", "2.4 GHz"],
		["legacy", "WPA", "2.4 GHz"],
		["wep", "WEP", "2.4 GHz"],
	])

	const ticks = items.map(
		(item) =>
			nodes(item).find((node) => node.iconName === icons.default.ui.tick)!
				.opacity,
	)
	assert.deepEqual(ticks, [0, 1, 0, 0])
	const buttons = nodes(fixture.selector).filter(
		(node) => node.type === "button" && "tooltipText" in node.props,
	)
	assert.deepEqual(
		buttons.map((button) => button.tooltipText),
		["Middle click to forget network", "", "", ""],
	)

	fixture.wifi.accessPoints = []
	fixture.wifi.emit("notify::access-points")
	const empty = nodes(fixture.selector)
	const placeholder = empty.find((node) => node.type === "placeholder")!
	assert.equal(placeholder.label, "Searching for Wi-Fi networks...")

	fixture.network.wifi = null
	fixture.network.emit("notify::wifi")
	const missing = nodes(fixture.selector)
	assert.equal(
		missing.find((node) => node.type === "placeholder")!.label,
		"No device found",
	)
})

test("a vanished access point click resets with a warning", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	fixture.add_ap(make_ap("home", "aa"))
	const item = nodes(fixture.selector).find(
		(node) => node.type === "button" && "tooltipText" in node.props,
	)!

	fixture.wifi.accessPoints = []
	item.emit("clicked")
	await flush_ticks({ turns: 40 })
	assert.deepEqual(fixture.warnings, [
		["network.connect: Wi-Fi access point is no longer available"],
	])
	assert.deepEqual(fixture.calls, [])
	assert.deepEqual(fixture.errors, [])
	assert.equal(fixture.windows["wifi-auth"].shown, false)
})

test("joining an open network saves its profile to disk without a second commit", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	fixture.add_ap(make_ap("cafe", "aa", 0))
	activate_on_add(fixture)
	await fixture.click("aa")
	assert.deepEqual(fixture.calls, [["add", "disk"]])
	assert.deepEqual(fixture.errors, [])
	assert.equal(fixture.windows["wifi-auth"].shown, false)
})

test("a saved network activation that fails rolls back silently", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	fixture.add_ap(make_ap("home", "aa"))
	const saved = fixture.save("aa")
	fixture.env.state = FAILED
	await fixture.click("aa")
	assert.deepEqual(fixture.calls, [
		["activate", saved],
		["deactivate", fixture.client.last],
	])
	assert.deepEqual(fixture.errors, [])
	assert.equal(fixture.windows["wifi-auth"].shown, false)
	assert.equal(fixture.status(), "")
})

for (const [state, reason, asks] of [
	[FAILED, NO_SECRETS, true],
	[NEED_AUTH, 8, true],
	[NEED_AUTH, UNKNOWN, false],
	[FAILED, 8, false],
] as [number, number, boolean][])
	test(`state ${state} with reason ${reason} ${asks ? "asks" : "does not ask"} for a password`, async (t) => {
		const fixture = await network_fixture(t)
		t.after(fixture.restore)
		fixture.add_ap(make_ap("home", "aa"))
		fixture.save("aa")
		fixture.env.state = state
		fixture.env.reason = reason
		await fixture.click("aa")
		assert.equal(fixture.calls[0][0], "activate")
		assert.equal(fixture.windows["wifi-auth"].shown, asks)
		const rolled_back = fixture.calls.some(([name]) => name === "deactivate")
		assert.equal(rolled_back, state === FAILED || asks)
		if (state === NEED_AUTH && reason === UNKNOWN) {
			fixture.wifi.emit("state-changed", NEED_AUTH, PREPARE, NO_SECRETS)
			await flush_ticks({ turns: 40 })
			assert.equal(fixture.windows["wifi-auth"].shown, true)
			assert.deepEqual(
				fixture.calls.map(([name]) => name),
				["activate", "deactivate"],
			)
		}
	})

test("an open network never treats missing secrets as a password failure", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	fixture.add_ap(make_ap("cafe", "aa", 0))
	fixture.env.state = NEED_AUTH
	fixture.env.reason = NO_SECRETS
	await fixture.click("aa")
	assert.equal(fixture.windows["wifi-auth"].shown, false)
	assert.deepEqual(fixture.calls, [["add", "disk"]])
})

async function pending_prompt(
	fixture: Awaited<ReturnType<typeof network_fixture>>,
) {
	fixture.add_ap(make_ap("home", "aa"))
	await fixture.click("aa")
	await fixture.connect("password")
	assert.equal(fixture.status(), "Checking password...")
	assert.equal(fixture.window_buttons[1].sensitive, false)
}

test("disabling Wi-Fi during a prompted activation fails it", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	await pending_prompt(fixture)
	fixture.wifi.emit("notify::enabled")
	await flush_ticks({ turns: 40 })
	assert.equal(fixture.status(), "Checking password...")

	fixture.wifi.enabled = false
	fixture.wifi.emit("notify::enabled")
	await flush_ticks({ turns: 40 })
	assert.equal(fixture.status(), "Could not connect. Try again.")
	assert.deepEqual(
		fixture.calls.map(([name]) => name),
		["add", "deactivate", "delete"],
	)
	assert.equal(fixture.windows["wifi-auth"].shown, true)
})

test("a replaced Wi-Fi device fails the prompted activation", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	await pending_prompt(fixture)
	fixture.network.emit("notify::wifi")
	await flush_ticks({ turns: 40 })
	assert.equal(fixture.status(), "Checking password...")

	fixture.network.wifi = { ...fixture.wifi }
	fixture.network.emit("notify::wifi")
	await flush_ticks({ turns: 40 })
	assert.equal(fixture.status(), "Could not connect. Try again.")
})

test("a prompted activation that never settles fails after 25 s", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	await pending_prompt(fixture)
	const deadlines = fixture.timers.filter((timer) => timer.ms === 25_000)
	assert.equal(deadlines.length, 2)
	assert.equal(deadlines[0].cancelled, true)

	deadlines[1].callback()
	await flush_ticks({ turns: 40 })
	assert.equal(fixture.status(), "Could not connect. Try again.")
	assert.deepEqual(
		fixture.calls.map(([name]) => name),
		["add", "deactivate", "delete"],
	)
})

test("the activation deadline cancels a hung activation", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	fixture.add_ap(make_ap("home", "aa"))
	fixture.save("aa")
	fixture.hang.add("activate")
	await fixture.click("aa")
	const deadline = fixture.timers.find((timer) => timer.ms === 25_000)!
	assert.equal(fixture.cancellables.activate.cancelled, false)

	deadline.callback()
	assert.equal(fixture.cancellables.activate.cancelled, true)
})

test("canceling the prompt hides it, resets and rolls back the pending activation", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	await pending_prompt(fixture)
	fixture.window_buttons[0].emit("clicked")
	await flush_ticks({ turns: 40 })
	assert.equal(fixture.windows["wifi-auth"].shown, false)
	assert.equal(fixture.status(), "")
	assert.deepEqual(
		fixture.calls.map(([name]) => name),
		["add", "deactivate", "delete"],
	)
	assert.deepEqual(fixture.errors, [])
})

test("a rejected password shakes the entry once then settles", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	fixture.add_ap(make_ap("home", "aa"))
	await fixture.click("aa")
	fixture.env.state = NEED_AUTH
	fixture.env.reason = NO_SECRETS
	await fixture.connect("wrong")
	assert.equal(fixture.status(), "Incorrect password. Try again.")

	const entry = nodes(fixture.window).find((node) => node.type === "entry")!
	assert.deepEqual(entry.cssClasses, ["shake"])
	assert.equal(entry.text, "")

	const shake = fixture.timers.find((timer) => timer.ms === 450)!
	shake.callback()
	assert.deepEqual(entry.cssClasses, [])
	assert.deepEqual(fixture.errors, [])
})

test("the toggle enables, scans and disables Wi-Fi", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	const toggle = () =>
		nodes(fixture.toggle).find((node) => node.type === "toggle")!
	fixture.wifi.enabled = false
	fixture.network.wifi.activeAccessPoint = null
	assert.equal(toggle().label, "Not Connected")

	toggle().emit("toggle")
	assert.deepEqual(fixture.calls, [["enabled", true]])

	const scan = fixture.timers.find((timer) => timer.ms === 100)!
	scan.callback()
	assert.deepEqual(fixture.calls.at(-1), ["scan", null])

	toggle().emit("arrow")
	assert.equal(fixture.calls.length, 2)

	fixture.menu.opened = "wifi-selector"
	toggle().emit("arrow")
	assert.deepEqual(fixture.calls.at(-1), ["enabled", true])

	fixture.wifi.enabled = false
	fixture.timers.at(-1)!.callback()
	assert.equal(fixture.calls.length, 3)

	fixture.wifi.enabled = true
	fixture.network.wifi = { ...fixture.wifi }
	fixture.timers.at(-1)!.callback()
	assert.equal(fixture.calls.length, 3)

	fixture.network.wifi = fixture.wifi
	toggle().emit("toggle")
	assert.deepEqual(fixture.calls.at(-1), ["enabled", false])

	const failure = new Error("rfkill")
	fixture.fail.set("enabled", failure)
	toggle().emit("toggle")
	toggle().emit("toggle")
	assert.equal(fixture.timers.filter((timer) => timer.ms === 100).length, 2)

	fixture.fail.delete("enabled")
	fixture.wifi.enabled = false
	toggle().emit("toggle")
	const scan_failure = new Error("busy")
	fixture.fail.set("scan", scan_failure)
	fixture.timers.at(-1)!.callback()
	assert.deepEqual(fixture.errors, [
		["network.wifi: Failed to enable Wi-Fi", failure],
		["network.wifi: Failed to enable Wi-Fi", failure],
		["network.wifi: Failed to scan", scan_failure],
	])

	fixture.wifi.enabled = true
	fixture.fail.set("enabled", failure)
	toggle().emit("toggle")
	assert.deepEqual(fixture.errors.at(-1), [
		"network.wifi: Failed to disable Wi-Fi",
		failure,
	])

	fixture.network.wifi = null
	fixture.network.emit("notify::wifi")
	assert.equal(toggle().label, "No device")
})

test("the Wi-Fi toggle exposes its active state and settings row opens Wi-Fi settings", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	const toggle = nodes(fixture.toggle).find((node) => node.type === "toggle")!
	assert.equal(toggle.active, true)
	fixture.wifi.enabled = false
	fixture.wifi.emit("notify::enabled")
	assert.equal(toggle.active, false)

	const row = nodes(fixture.selector).find((node) => node.type === "settings")!
	row.emit("clicked")
	assert.deepEqual(fixture.settings_panels, ["wifi"])
})

test("the state icon follows the primary adapter", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	const state = () => nodes(fixture.state)
	const box = state()[0]
	assert.equal(box.visible, true)
	assert.equal(state().find((node) => node.type === "image")!.iconName, "wifi")

	fixture.network.primary = primary.WIRED
	fixture.network.wired = emitter({ fields: { iconName: "wired" } })
	fixture.network.emit("notify::primary")
	assert.strictEqual(state()[0], box)
	assert.equal(box.visible, true)
	assert.equal(state().find((node) => node.type === "image")!.iconName, "wired")

	fixture.network.primary = primary.UNKNOWN
	fixture.network.emit("notify::primary")
	assert.strictEqual(state()[0], box)
	assert.equal(box.visible, false)
	assert.equal(
		state().some((node) => node.type === "image"),
		false,
	)
})

test("a click superseded before its activation starts never activates", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	fixture.add_ap(make_ap("home", "aa"))
	fixture.add_ap(make_ap("office", "bb"))
	fixture.save("aa")
	const latest = fixture.save("bb")
	fixture.item("aa").emit("clicked")
	fixture.item("bb").emit("clicked")
	await flush_ticks({ turns: 40 })
	assert.deepEqual(fixture.calls, [["activate", latest]])
	assert.deepEqual(fixture.errors, [])
})

test("a Wi-Fi device vanishing during a prompted activation fails it", async (t) => {
	const fixture = await network_fixture(t)
	t.after(fixture.restore)
	fixture.add_ap(make_ap("home", "aa"))
	await fixture.click("aa")
	fixture.hooks.add = () => {
		fixture.network.wifi = null
	}
	await fixture.connect("password")
	assert.deepEqual(
		fixture.calls.map(([name]) => name),
		["add", "deactivate", "delete"],
	)
	assert.equal(fixture.status(), "Could not connect. Try again.")
	assert.deepEqual(fixture.errors, [])
})
