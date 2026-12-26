import app from "$lib/app"

import { Gtk, Gdk } from "ags/gtk4"
import {
	type Accessor,
	createConnection,
	createBinding,
	createComputed,
	createEffect,
	createState,
	With,
	For,
	onCleanup,
} from "ags"

import Gio from "gi://Gio"
import GLib from "gi://GLib"
import GObject from "gi://GObject"
import AstalBluetooth from "gi://AstalBluetooth"

import icons from "$lib/icons"
import { notify } from "$lib/notification_daemon"
import {
	attempt,
	attempt_async,
	err,
	log_error,
	log_error_async,
	ok,
	type result,
} from "$lib/result"
import { on_window_toggle } from "$lib/windowing"

import {
	agent_prompt_state,
	answer_prompt,
	dismiss_prompt,
	pair_device,
} from "$service/bluetooth_agent"

import options from "$shell/options"

import {
	ToggleButton,
	Menu,
	SettingsRow,
	open_gnome_settings,
	quick_settings_submenu,
} from "widget/Bar/components/QuickSettings/components/SubmenuControls"
import { Placeholder } from "widget/shared/Placeholder"

const bluetooth = AstalBluetooth.get_default()
const dbus_timeout_ms = 5000

export namespace Bluetooth {
	const menu_name = "bluetooth-selector"
	const pairing_window = "bluetooth-auth"

	const adapter = createConnection(
		bluetooth.get_adapter(),
		[bluetooth, "adapter-added", () => bluetooth.get_adapter()],
		[
			bluetooth,
			"adapter-removed",
			(removed, _current) =>
				bluetooth.get_adapters().find((item) => item !== removed) ?? null,
		],
	)

	const devices = createConnection(
		bluetooth.get_devices(),
		[bluetooth, "device-added", () => bluetooth.get_devices()],
		[
			bluetooth,
			"device-removed",
			(removed, _current) =>
				bluetooth.get_devices().filter((item) => item !== removed),
		],
	)

	adapter.subscribe(() => {})
	devices.subscribe(() => {})

	function create_discovery() {
		const scan_error = "bluetooth.discovery: Failed to change scan state"
		let owned_discovery: AstalBluetooth.Adapter | null = null
		let pending: AstalBluetooth.Adapter | null = null
		let wanted = false

		async function change_discovery(
			target: AstalBluetooth.Adapter,
			start: boolean,
		) {
			pending = target
			wanted = start

			while (true) {
				const starting = wanted
				if (starting) owned_discovery = target
				const changed = await set_discovering(target, starting)
				const failure = starting
					? scan_error
					: "bluetooth.discovery: Failed to stop scan"
				if (!log_error(changed, failure)) {
					if (starting) owned_discovery = null
					break
				}

				if (!starting) owned_discovery = null
				if (wanted === starting) break
				if (starting && !owned_discovery) break
			}

			pending = null
		}

		function stop_owned_discovery() {
			wanted = false
			if (!pending && owned_discovery)
				void change_discovery(owned_discovery, false)
		}

		onCleanup(adapter.subscribe(stop_owned_discovery))
		for (const property of ["powered", "discovering"] as const)
			createEffect(() => {
				const target = adapter()
				if (!target || createBinding(target, property)()) return
				if (owned_discovery === target) owned_discovery = null
			})

		const unsubscribe_opened = quick_settings_submenu.opened.subscribe(() => {
			if (quick_settings_submenu.opened.peek() !== menu_name)
				stop_owned_discovery()
		})

		const unsubscribe_window = on_window_toggle("quicksettings", (visible) => {
			if (!visible) stop_owned_discovery()
		})
		onCleanup(() => {
			unsubscribe_opened()
			unsubscribe_window()
			stop_owned_discovery()
		})

		async function toggle(target: AstalBluetooth.Adapter) {
			if (pending) {
				if (pending === target) wanted = !wanted
				return
			}
			if (target.discovering) return change_discovery(target, false)

			if (!target.powered) {
				const powered = attempt(() => target.set_powered(true))
				if (!log_error(powered, scan_error)) return
			}
			await change_discovery(target, true)
		}

		return { toggle }
	}

	export function Toggle() {
		const is_powered = createBinding(bluetooth, "isPowered")
		const is_connected = createBinding(bluetooth, "isConnected")

		const label = createComputed(() => {
			if (!adapter()) return "No Device"
			if (!is_powered()) return "Disabled"
			if (is_connected())
				return (
					devices().find((device) => createBinding(device, "connected")())
						?.name ?? ""
				)
			return "Not Connected"
		})
		return (
			<ToggleButton
				name={menu_name}
				icon_name={is_powered.as((value) =>
					value ? icons.bluetooth.enabled : icons.bluetooth.disabled,
				)}
				label={label}
				on_arrow={() => {
					if (!is_powered.peek()) set_bluetooth_powered(true)
				}}
				on_toggle={() => set_bluetooth_powered(!is_powered.peek())}
				active={is_powered}
			/>
		)
	}

	export function Selector() {
		const discovery = create_discovery()

		const sorted_devices = devices.as((list) =>
			(list ?? [])
				.slice()
				.sort(
					(a, b) =>
						Number(b.paired) - Number(a.paired) ||
						Number(has_name(b.name)) - Number(has_name(a.name)),
				),
		)
		return (
			<Menu
				name={menu_name}
				icon_name={icons.bluetooth.disabled}
				title="Bluetooth devices"
				header_child={
					<With value={adapter}>
						{(adapter) =>
							adapter ? (
								<ScanButton adapter={adapter} toggle={discovery.toggle} />
							) : (
								<box visible={false} />
							)
						}
					</With>
				}
			>
				<With value={adapter}>
					{(adapter) =>
						adapter ? (
							<DeviceList adapter={adapter} devices={sorted_devices} />
						) : (
							<Placeholder
								icon_name={icons.bluetooth.disabled}
								label="No Device Found"
							/>
						)
					}
				</With>
			</Menu>
		)
	}

	function ScanButton({
		adapter,
		toggle,
	}: {
		adapter: AstalBluetooth.Adapter
		toggle: (adapter: AstalBluetooth.Adapter) => Promise<void>
	}) {
		const discovering = createBinding(adapter, "discovering")
		return (
			<centerbox hexpand>
				<button $type="end" onClicked={() => toggle(adapter)}>
					<label
						label={discovering.as((value) => (value ? "Cancel" : "Scan"))}
					/>
				</button>
			</centerbox>
		)
	}

	function DeviceList({
		adapter,
		devices,
	}: {
		adapter: AstalBluetooth.Adapter
		devices: Accessor<AstalBluetooth.Device[]>
	}) {
		const discovering = createBinding(adapter, "discovering")
		const has_devices = devices.as((value) => value.length > 0)
		return (
			<box orientation={VERTICAL}>
				<revealer
					halign={CENTER}
					revealChild={has_devices.as((value) => !value)}
					transitionDuration={options.transition.duration}
				>
					<Placeholder
						icon_name={icons.bluetooth.disabled}
						label={discovering.as((value) =>
							value ? "Searching for devices..." : "No devices found",
						)}
					/>
				</revealer>
				<revealer
					revealChild={has_devices}
					transitionDuration={options.transition.duration}
				>
					<Gtk.ScrolledWindow class="device-scroll" vexpand>
						<box orientation={VERTICAL} vexpand hexpand>
							<For each={devices}>{(device) => <Entry device={device} />}</For>
						</box>
					</Gtk.ScrolledWindow>
				</revealer>
				<Gtk.Separator />
				<SettingsRow on_clicked={() => open_gnome_settings("bluetooth")} />
			</box>
		)
	}

	export function State() {
		return (
			<image
				class={createBinding(bluetooth, "isConnected").as((value) =>
					value ? "bluetooth-connected" : "",
				)}
				visible={createBinding(bluetooth, "isPowered")}
				iconName={icons.bluetooth.enabled}
				useFallback
			/>
		)
	}

	const { HORIZONTAL, VERTICAL } = Gtk.Orientation
	const { CENTER } = Gtk.Align
	const { BUTTON_MIDDLE, BUTTON_PRIMARY } = Gdk

	export function Window() {
		const [entry_text, set_entry_text] = createState("")
		onCleanup(agent_prompt_state.subscribe(() => set_entry_text("")))

		const device_label = agent_prompt_state.as((current) => {
			if (!current) return ""

			const match = bluetooth
				.get_devices()
				.find((candidate) => candidate.get_address() === current.device)
			return match?.name || current.device
		})

		const needs_entry = agent_prompt_state.as(
			(current) => current?.kind === "passkey" || current?.kind === "pin",
		)

		const code = agent_prompt_state.as((current) =>
			current?.kind === "confirm" || current?.kind === "display"
				? current.passkey
				: "",
		)

		const hint = agent_prompt_state.as((current) => {
			if (!current) return ""
			if (current.kind === "confirm")
				return "Make sure the same code is shown on the device"
			if (current.kind === "display") return "Enter this code on the device"
			if (current.kind === "passkey")
				return "Enter the passkey shown on the device"
			return "Enter the device PIN"
		})

		function accept() {
			answer_prompt(entry_text.peek())
		}

		function cancel() {
			dismiss_prompt()
		}
		return (
			<Gtk.Window
				title="Bluetooth Pairing"
				name={pairing_window}
				application={app}
				visible={agent_prompt_state.as((current) => current !== null)}
				hideOnClose
				onCloseRequest={() => {
					cancel()
					return true
				}}
				iconName={icons.bluetooth.enabled}
			>
				<box class="auth-content vertical" orientation={VERTICAL}>
					<box class="header horizontal" orientation={HORIZONTAL}>
						<button onClicked={cancel}>
							<label label="Cancel" />
						</button>
						<label label={device_label} hexpand halign={CENTER} />
						<button onClicked={accept}>
							<label label="Pair" />
						</button>
					</box>

					<label
						class="pairing-code"
						label={code}
						visible={code.as((value) => value.length > 0)}
						halign={CENTER}
					/>

					<box class="entry-row" visible={needs_entry} orientation={HORIZONTAL}>
						<entry
							placeholderText="Enter code"
							hexpand
							text={entry_text}
							onNotifyText={(self) => set_entry_text(self.text)}
							onActivate={accept}
						/>
					</box>

					<label
						class="auth-status"
						label={hint}
						halign={CENTER}
						justify={Gtk.Justification.CENTER}
						wrap
					/>
				</box>
			</Gtk.Window>
		)
	}

	function Entry({ device }: { device: AstalBluetooth.Device }) {
		const connecting = createBinding(device, "connecting")
		const connected = createBinding(device, "connected")
		const name = createBinding(device, "name")
		const address = createBinding(device, "address")
		const battery = createBinding(device, "batteryPercentage")
		const paired = createBinding(device, "paired")

		const label = createComputed(() => (has_name(name()) ? name() : address()))
		const detail = createComputed(() => {
			if (!paired()) return ""

			const level = battery()
			if (level != undefined && level >= 0) return `${Math.round(level * 100)}%`
			if (connected()) return "Connected"
			return "Paired"
		})
		return (
			<button
				class={connected.as((value) => (value ? "active" : ""))}
				tooltipText={paired.as((value) =>
					value ? "Middle click to forget device" : "Pair this device",
				)}
			>
				<Gtk.GestureClick
					button={0}
					onPressed={(self) => {
						const button = self.get_current_button()
						if (button === BUTTON_PRIMARY) toggle_connection(device)
						if (button === BUTTON_MIDDLE) unpair(device)
						self.reset()
					}}
				/>

				<box class="bluetooth-item horizontal">
					<image
						iconName={createBinding(device, "icon").as(
							(value) => value + "-symbolic",
						)}
					/>
					<label label={label} />
					<box hexpand />
					<label
						class="device-detail"
						valign={CENTER}
						label={detail}
						visible={detail.as((value) => value.length > 0)}
					/>
					<Gtk.Spinner spinning={connecting} visible={connecting} />
				</box>
			</button>
		)
	}

	function has_name(name: string) {
		return Boolean(name?.trim())
	}

	function failure_text(error: unknown) {
		const text = String(error)
		const reason = /GDBus\.Error:[\w.]+: (.+)/s.exec(text)
		return reason ? reason[1] : text.replace(/^Error: /, "")
	}

	const pairing = new Set<string>()

	function pair(device: AstalBluetooth.Device) {
		const address = device.get_address()
		if (pairing.has(address)) return

		pairing.add(address)
		void pair_device(address)
			.then((paired) => {
				if (log_error(paired, "bluetooth.device: Failed to pair")) {
					connect(device)
					return
				}

				log_error_async(
					notify({
						app_name: "Bluetooth",
						summary: `Could not pair ${device.name || address}`,
						body: failure_text(paired.err),
						urgency: "critical",
					}),
					"bluetooth.device: Failed to report pairing failure",
				)
			})
			.finally(() => pairing.delete(address))
	}

	function connect(device: AstalBluetooth.Device) {
		const trusted = attempt(() => device.set_trusted(true))
		log_error(trusted, "bluetooth.device: Failed to trust")

		const started = attempt(() =>
			device.connect_device((_source, response) =>
				log_error(
					attempt(() => device.connect_device_finish(response)),
					"bluetooth.device: Failed to connect",
				),
			),
		)
		log_error(started, "bluetooth.device: Failed to start connection")
	}

	function disconnect(device: AstalBluetooth.Device) {
		const started = attempt(() =>
			device.disconnect_device((_source, response) =>
				log_error(
					attempt(() => device.disconnect_device_finish(response)),
					"bluetooth.device: Failed to disconnect",
				),
			),
		)
		log_error(started, "bluetooth.device: Failed to start disconnect")
	}

	function toggle_connection(device: AstalBluetooth.Device) {
		if (device.get_connected()) disconnect(device)
		else if (!device.get_paired()) pair(device)
		else connect(device)
	}

	function unpair(device: AstalBluetooth.Device) {
		if (!device.paired) return

		log_error_async(remove_device(device), "bluetooth.device: Failed to unpair")
	}

	function set_bluetooth_powered(on: boolean) {
		const adapter = bluetooth.get_adapter()
		if (!adapter) return

		log_error(
			attempt(() => adapter.set_powered(on)),
			"bluetooth.power: Failed to change power",
		)
	}
}

function object_path(object: GObject.Object, property: string) {
	const value = new GObject.Value()
	value.init(GObject.TYPE_STRING)
	object.get_property(property, value)
	return value.get_string()
}

function bluez_path(object: GObject.Object, property: string): result<string> {
	const path = attempt(() => object_path(object, property))
	if (!path.ok) return path
	if (!path.value) return err("Missing Bluetooth object path")
	return ok(path.value)
}

function adapter_call(
	adapter_path: string,
	method: string,
	args: GLib.Variant | null = null,
) {
	return attempt_async(() =>
		Gio.DBus.system.call(
			"org.bluez",
			adapter_path,
			"org.bluez.Adapter1",
			method,
			args,
			null,
			Gio.DBusCallFlags.NONE,
			dbus_timeout_ms,
			null,
		),
	)
}

function set_discovering(adapter: AstalBluetooth.Adapter, on: boolean) {
	const path = bluez_path(adapter, "object-path")
	if (!path.ok) return Promise.resolve(path)
	return adapter_call(path.value, on ? "StartDiscovery" : "StopDiscovery")
}

function remove_device(device: AstalBluetooth.Device) {
	const adapter = bluez_path(device, "adapter")
	if (!adapter.ok) return Promise.resolve(adapter)
	const path = bluez_path(device, "object-path")
	if (!path.ok) return Promise.resolve(path)

	const args = attempt(() => new GLib.Variant("(o)", [path.value]))
	if (!args.ok) return Promise.resolve(args)
	return adapter_call(adapter.value, "RemoveDevice", args.value)
}
