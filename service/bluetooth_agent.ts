import app from "$lib/app"

import { createState } from "ags"

import Gio from "gi://Gio"
import GLib from "gi://GLib"

import {
	attempt,
	attempt_async,
	err,
	log_error,
	log_error_async,
	ok,
	type result,
} from "$lib/result"

const agent_path = "/io/Astal/ags2shell/bluetooth/agent"
const agent_capability = "DisplayYesNo"
const dbus_timeout_ms = 5000
const pair_timeout_ms = 120_000

const interface_xml = `
<node>
  <interface name="org.bluez.Agent1">
    <method name="Release"/>
    <method name="RequestPinCode">
      <arg type="o" direction="in"/>
      <arg type="s" direction="out"/>
    </method>
    <method name="DisplayPinCode">
      <arg type="o" direction="in"/>
      <arg type="s" direction="in"/>
    </method>
    <method name="RequestPasskey">
      <arg type="o" direction="in"/>
      <arg type="u" direction="out"/>
    </method>
    <method name="DisplayPasskey">
      <arg type="o" direction="in"/>
      <arg type="u" direction="in"/>
      <arg type="q" direction="in"/>
    </method>
    <method name="RequestConfirmation">
      <arg type="o" direction="in"/>
      <arg type="u" direction="in"/>
    </method>
    <method name="RequestAuthorization">
      <arg type="o" direction="in"/>
    </method>
    <method name="AuthorizeService">
      <arg type="o" direction="in"/>
      <arg type="s" direction="in"/>
    </method>
    <method name="Cancel"/>
  </interface>
</node>`

export type agent_prompt =
	| { kind: "confirm" | "display"; device: string; passkey: string }
	| { kind: "passkey" | "pin"; device: string }

type prompt_request =
	{ kind: "confirm" | "display"; passkey: string } | { kind: "passkey" | "pin" }

const [prompt, set_prompt] = createState<agent_prompt | null>(null)
export { prompt as agent_prompt_state }

type agent = {
	connection: Gio.DBusConnection
	owner: string
	id: number
	registered: boolean
}

let watch = 0
let current: agent | null = null
let pairing: { device: string } | null = null
let pending_invocation: Gio.DBusMethodInvocation | null = null

function call(
	agent: agent,
	path: string,
	iface: string,
	method: string,
	params: GLib.Variant | null = null,
	timeout_ms = dbus_timeout_ms,
) {
	return attempt_async(() =>
		agent.connection.call(
			agent.owner,
			path,
			iface,
			method,
			params,
			null,
			Gio.DBusCallFlags.NONE,
			timeout_ms,
			null,
		),
	)
}

function address_from_path(device_path: string) {
	const tail = device_path.split("/").pop() ?? ""
	if (!tail.startsWith("dev_")) return ""
	return tail.slice(4).replaceAll("_", ":").toUpperCase()
}

function initiated_by_user(path: string) {
	return Boolean(pairing?.device && pairing.device === path)
}

export async function pair_device(address: string): Promise<result<void>> {
	const agent = current
	if (!agent?.registered) return err("Bluetooth agent is not registered")
	if (pairing) return err("Bluetooth pairing is already in progress")

	const request = { device: "" }
	pairing = request
	try {
		const objects = await call(
			agent,
			"/",
			"org.freedesktop.DBus.ObjectManager",
			"GetManagedObjects",
		)
		if (!objects.ok) return objects
		if (pairing !== request) return err("Bluetooth agent disconnected")

		const wanted = address.toUpperCase()
		const managed = objects.value.get_child_value(0)
		for (let index = 0; index < managed.n_children(); index++) {
			const path = String(
				managed.get_child_value(index).get_child_value(0).get_string()[0],
			)
			if (!wanted || address_from_path(path) !== wanted) continue

			request.device = path
			const paired = await call(
				agent,
				path,
				"org.bluez.Device1",
				"Pair",
				null,
				pair_timeout_ms,
			)
			if (pairing !== request) return err("Bluetooth agent disconnected")
			return paired.ok ? ok(undefined) : paired
		}
		return err(`No bluez device for ${address}`)
	} finally {
		if (pairing === request) {
			pairing = null
			finish_prompt(null)
		}
	}
}

async function authorize(path: string, invocation: Gio.DBusMethodInvocation) {
	const agent = current
	if (!agent?.registered) return reject(invocation, "Device is not paired")

	const paired = await call(
		agent,
		path,
		"org.freedesktop.DBus.Properties",
		"Get",
		new GLib.Variant("(ss)", ["org.bluez.Device1", "Paired"]),
	)
	if (
		!log_error(paired, "bluetooth.agent: Failed to check pairing") ||
		current !== agent ||
		!paired.value.get_child_value(0).get_variant().get_boolean()
	)
		return reject(invocation, "Device is not paired")

	invocation.return_value(null)
}

function reject(invocation: Gio.DBusMethodInvocation, reason: string) {
	invocation.return_dbus_error("org.bluez.Error.Rejected", reason)
}

function finish_prompt(value: GLib.Variant | null) {
	const invocation = pending_invocation
	pending_invocation = null
	set_prompt(null)
	if (!invocation) return

	if (value) invocation.return_value(value)
	else reject(invocation, "Dismissed by the user")
}

export function answer_prompt(value: string) {
	const shown = prompt.peek()
	if (!shown) return

	if (shown.kind === "confirm" || shown.kind === "display") {
		finish_prompt(null_variant())
		return
	}

	if (shown.kind === "passkey") {
		if (!/^[0-9]{1,6}$/.test(value)) {
			finish_prompt(null)
			return
		}

		finish_prompt(new GLib.Variant("(u)", [Number(value)]))
		return
	}

	finish_prompt(new GLib.Variant("(s)", [value]))
}

export function dismiss_prompt() {
	if (pairing) pairing.device = ""
	finish_prompt(null)
}

function null_variant() {
	return new GLib.Variant("()", [])
}

function ask(
	invocation: Gio.DBusMethodInvocation,
	device_path: string,
	request: prompt_request,
) {
	if (!initiated_by_user(device_path)) {
		reject(invocation, "No pairing was started from the shell")
		return
	}

	finish_prompt(null)
	pending_invocation = invocation
	set_prompt({ ...request, device: address_from_path(device_path) })
}

function passkey_text(passkey: number) {
	return String(passkey).padStart(6, "0")
}

function handle(
	method: string,
	params: GLib.Variant,
	invocation: Gio.DBusMethodInvocation,
) {
	if (method === "Release" || method === "Cancel") {
		if (method === "Release") unexport_agent()
		else dismiss_prompt()
		invocation.return_value(null)
		return
	}

	const device_path = String(params.get_child_value(0).get_string()[0])

	if (method === "AuthorizeService") {
		if (initiated_by_user(device_path)) invocation.return_value(null)
		else void authorize(device_path, invocation)
		return
	}

	if (method === "RequestAuthorization") {
		if (!initiated_by_user(device_path)) {
			reject(invocation, "No pairing was started from the shell")
			return
		}

		invocation.return_value(null)
		return
	}

	if (method === "RequestConfirmation") {
		const passkey = params.get_child_value(1).get_uint32()
		ask(invocation, device_path, {
			kind: "confirm",
			passkey: passkey_text(passkey),
		})
		return
	}

	if (method === "DisplayPasskey") {
		const passkey = params.get_child_value(1).get_uint32()
		ask(invocation, device_path, {
			kind: "display",
			passkey: passkey_text(passkey),
		})
		return
	}

	if (method === "DisplayPinCode") {
		const pin = String(params.get_child_value(1).get_string()[0])
		ask(invocation, device_path, {
			kind: "display",
			passkey: pin,
		})
		return
	}

	if (method === "RequestPasskey") {
		ask(invocation, device_path, { kind: "passkey" })
		return
	}

	if (method === "RequestPinCode") {
		ask(invocation, device_path, { kind: "pin" })
		return
	}

	reject(invocation, `Unsupported agent method: ${method}`)
}

function call_manager(agent: agent, method: string) {
	const params =
		method === "RegisterAgent"
			? new GLib.Variant("(os)", [agent_path, agent_capability])
			: new GLib.Variant("(o)", [agent_path])
	return call(agent, "/org/bluez", "org.bluez.AgentManager1", method, params)
}

function export_agent(connection: Gio.DBusConnection): result<number> {
	const info = attempt(
		() => Gio.DBusNodeInfo.new_for_xml(interface_xml).interfaces[0],
	)
	if (!info.ok) return info
	return attempt(() =>
		connection.register_object(
			agent_path,
			info.value,
			(_connection, _sender, _path, _iface, method, params, invocation) =>
				handle(method, params, invocation),
			null,
			null,
		),
	)
}

function unexport_agent() {
	const agent = current
	current = null
	pairing = null
	finish_prompt(null)

	if (agent)
		log_error(
			attempt(() => agent.connection.unregister_object(agent.id)),
			"bluetooth.agent: Failed to unexport",
		)
}

async function register(
	connection: Gio.DBusConnection,
	_name: string,
	owner: string,
) {
	unexport_agent()
	const exported = export_agent(connection)
	if (!log_error(exported, "bluetooth.agent: Failed to export")) return
	if (!exported.value) {
		console.error("bluetooth.agent: Agent object was not exported")
		return
	}

	const agent: agent = {
		connection,
		owner,
		id: exported.value,
		registered: false,
	}
	current = agent

	const registered = await call_manager(agent, "RegisterAgent")
	if (current !== agent) return
	if (!log_error(registered, "bluetooth.agent: Failed to register"))
		return unexport_agent()

	agent.registered = true
	const preferred = await call_manager(agent, "RequestDefaultAgent")
	if (current === agent)
		log_error(preferred, "bluetooth.agent: Failed to become the default agent")
}

function unwatch_bluez() {
	Gio.bus_unwatch_name(watch)
	watch = 0
}

export function stop_bluetooth_agent() {
	if (!watch) return

	unwatch_bluez()

	if (current?.registered)
		log_error_async(
			call_manager(current, "UnregisterAgent"),
			"bluetooth.agent: Failed to unregister",
		)

	unexport_agent()
}

export function start_bluetooth_agent(): result<void> {
	if (watch) return ok(undefined)
	return attempt(() => {
		watch = Gio.bus_watch_name(
			Gio.BusType.SYSTEM,
			"org.bluez",
			Gio.BusNameWatcherFlags.NONE,
			register,
			(connection: Gio.DBusConnection | null) => {
				if (!connection) {
					unwatch_bluez()
					console.error("bluetooth.agent: System bus unavailable")
				}
				unexport_agent()
			},
		)
	})
}

app.connect("shutdown", stop_bluetooth_agent)
