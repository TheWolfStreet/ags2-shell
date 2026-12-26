import app from "$lib/app"

import type { Gdk } from "ags/gtk4"

import Hyprland from "gi://AstalHyprland"
import GLib from "gi://GLib"

import {
	attempt,
	attempt_async,
	err,
	log_error,
	ok,
	type result,
} from "$lib/result"
import { timeout, type timer } from "$lib/time"

export type query_reply = { data: unknown; raw: string }

const monitor_retry_ms = 250
const monitor_retry_limit = 40

function create_hyprland() {
	const critical = GLib.LogLevelFlags.LEVEL_CRITICAL
	const known_messages = [
		"json_node_get_string: assertion 'JSON_NODE_IS_VALID (node)' failed",
		"astal_hyprland_hyprland_get_client: assertion 'address != NULL' failed",
	]

	const ignore_known_warnings = (
		domain: string | null,
		level: GLib.LogLevelFlags,
		message: string,
	) => {
		if (!known_messages.some((known) => message.includes(known)))
			GLib.log_default_handler(domain, level, message, null)
	}

	const json_handler = GLib.log_set_handler(
		"Json",
		critical,
		ignore_known_warnings,
	)
	const default_handler = GLib.log_set_handler(
		"",
		critical,
		ignore_known_warnings,
	)

	try {
		return Hyprland.get_default()
	} finally {
		GLib.log_remove_handler("Json", json_handler)
		GLib.log_remove_handler("", default_handler)
	}
}

export const hyprland = create_hyprland()

function check_hyprland_reply(message: string, reply: string): result<void> {
	const replies = reply
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "")
	if (replies.length > 0 && replies.every((line) => line === "ok"))
		return ok(undefined)
	return err(`Hyprland rejected ${message}: ${reply}`)
}

export async function hyprland_command(message: string): Promise<result<void>> {
	const response = await attempt_async(() => hyprland.message_async(message))
	if (!response.ok) return response
	return check_hyprland_reply(message, response.value)
}

export async function hyprland_query(
	request: string,
): Promise<result<query_reply>> {
	const reply = await attempt_async(() =>
		hyprland.message_async(`j/${request}`),
	)
	if (!reply.ok) return reply

	const raw = reply.value
	return attempt(() => ({ data: JSON.parse(raw) as unknown, raw }))
}

function monitor_names(monitors: unknown): result<Set<string>> {
	if (!Array.isArray(monitors)) return err("Unexpected monitor reply")
	return attempt(
		() =>
			new Set(
				monitors
					.map((monitor) => monitor.name)
					.filter((name): name is string => typeof name === "string"),
			),
	)
}

function live_monitors(live_connectors: Set<string>): Gdk.Monitor[] {
	return app.get_monitors().filter((monitor) => {
		const connector = monitor.get_connector()
		return connector == null || live_connectors.has(connector)
	})
}

export function watch_live_monitors(
	sync: (monitors: Gdk.Monitor[]) => void,
	failed?: () => void,
): () => void {
	let retry: timer | null = null
	let failures = 0
	let stopped = false
	let busy = false
	let rerun = false

	const cancel_retry = () => {
		retry?.cancel()
		retry = null
	}

	const run = () => {
		cancel_retry()
		if (stopped) return
		if (busy) {
			rerun = true
			return
		}

		busy = true
		void hyprland_query("monitors").then(apply)
	}

	function apply(queried: result<query_reply>) {
		busy = false
		if (stopped) return

		const live = queried.ok ? monitor_names(queried.value.data) : queried
		if (!live.ok && failed)
			log_error(attempt(failed), "hyprland.monitors: Failure callback failed")

		if (rerun) {
			rerun = false
			run()
			return
		}

		if (live.ok) {
			failures = 0
			log_error(
				attempt(() => sync(live_monitors(live.value))),
				"hyprland.monitors: Failed to sync monitors",
			)
			return
		}

		failures += 1
		if (failures <= monitor_retry_limit) {
			retry = timeout(monitor_retry_ms, run)
			return
		}

		failures = 0
		log_error(live, "hyprland.monitors: Failed to query monitors")
	}

	const app_handler = app.connect("notify::monitors", run)
	const hyprland_handlers = [
		hyprland.connect("monitor-added", run),
		hyprland.connect("monitor-removed", run),
	]

	run()
	return () => {
		stopped = true
		cancel_retry()
		app.disconnect(app_handler)
		for (const handler of hyprland_handlers) hyprland.disconnect(handler)
	}
}
