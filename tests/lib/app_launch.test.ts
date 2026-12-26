import assert from "node:assert/strict"
import test from "node:test"

import { with_hyprland_command } from "../helpers.ts"
import { load_module } from "../load_module.ts"

test("launch uses argv quoting and returns dispatch failure instead of hiding it", async () => {
	const commands: string[] = []
	let response = "ok"
	const module = await load_module("lib/app_launch.ts", {
		"gi://GioUnix": { default: { DesktopAppInfo: { new: () => null } } },
		"gi://GLib": {
			default: {
				shell_quote: (value) => `'${value.replaceAll("'", "'\\''")}'`,
			},
		},
		"$lib/hyprland": with_hyprland_command({
			hyprland: {
				message_async: async (command) => {
					commands.push(command)
					return response
				},
			},
		}),
	})
	assert.equal(
		(await module.launch_program(["program", "file with space", "quote'"])).ok,
		true,
	)
	assert.equal(
		commands[0],
		`dispatch hl.dsp.exec_cmd("'program' 'file with space' 'quote'\\\\'''")`,
	)

	response = "Invalid dispatcher"
	assert.equal((await module.launch_program(["program"])).ok, false)
	assert.equal((await module.launch_program([])).ok, false)
	assert.equal(commands.length, 2)
	assert.equal(
		(
			await module.launch_app({
				get_entry: () => "missing.desktop",
				launch: () => false,
			})
		).ok,
		false,
	)
})
