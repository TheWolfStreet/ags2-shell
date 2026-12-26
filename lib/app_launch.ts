import type AstalApps from "gi://AstalApps"
import GioUnix from "gi://GioUnix"
import GLib from "gi://GLib"

import { hyprland_command } from "$lib/hyprland"
import { lua_string } from "$lib/lua"
import { attempt, err, ok, type result } from "$lib/result"

export async function launch_program(
	argv: readonly string[],
): Promise<result<void>> {
	if (!argv.length || !argv[0] || argv.some((arg) => arg.includes("\0")))
		return err("A program and valid arguments are required")

	const command = argv.map((arg) => GLib.shell_quote(arg)).join(" ")
	return hyprland_command(`dispatch hl.dsp.exec_cmd(${lua_string(command)})`)
}

export async function launch_app(
	app: AstalApps.Application,
): Promise<result<void>> {
	const found = attempt(() => {
		const entry = app.get_entry()
		return entry ? GioUnix.DesktopAppInfo.new(entry)?.get_filename() : null
	})
	if (!found.ok) return found
	if (found.value) return launch_program(["gio", "launch", found.value])

	const launched = attempt(() => app.launch())
	if (!launched.ok) return launched
	if (!launched.value) return err(`Could not launch ${app.get_entry()}`)
	return ok(undefined)
}
