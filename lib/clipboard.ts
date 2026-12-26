import Gio from "gi://Gio"

import { attempt, err, ok, type result } from "$lib/result"
import { communicate } from "$lib/subprocess"
import { timeout } from "$lib/time"

export type clipboard_content = string | { path: string; mime_type: string }

const clipboard_timeout_ms = 5000

export async function copy_to_clipboard(
	content: clipboard_content,
): Promise<result<void>> {
	const is_text = typeof content === "string"
	const launcher = new Gio.SubprocessLauncher({
		flags: is_text ? Gio.SubprocessFlags.STDIN_PIPE : Gio.SubprocessFlags.NONE,
	})

	const args = ["setsid", "wl-copy"]
	if (!is_text) {
		launcher.set_stdin_file_path(content.path)
		args.push("--type", content.mime_type)
	}

	const spawned = attempt(() => launcher.spawnv(args))
	if (!spawned.ok) return spawned

	const process = spawned.value
	const cancellable = new Gio.Cancellable()
	const deadline = timeout(clipboard_timeout_ms, () => {
		cancellable.cancel()
		process.force_exit()
	})

	const finished = await communicate(
		process,
		is_text ? content : null,
		cancellable,
		{
			on_finish: () => deadline.cancel(),
			on_start_failure: () => process.force_exit(),
		},
	)
	if (!finished.ok) return finished
	if (!process.get_successful()) return err("wl-copy failed")
	return ok(undefined)
}
