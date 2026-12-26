import Gio from "gi://Gio"
import GLib from "gi://GLib"

import { attempt, err, ok, type result } from "$lib/result"

export function communicate(
	process: Gio.Subprocess,
	input: string | null = null,
	cancellable: Gio.Cancellable | null = null,
	{
		on_finish,
		on_start_failure,
	}: {
		on_finish?: () => void
		on_start_failure?: () => void
	} = {},
): Promise<result<[string, string]>> {
	return new Promise((resolve) => {
		const started = attempt(() =>
			process.communicate_utf8_async(
				input,
				cancellable,
				(_source, response) => {
					on_finish?.()
					const finished = attempt(() =>
						process.communicate_utf8_finish(response),
					)
					if (!finished.ok) return resolve(finished)
					resolve(ok([finished.value[1], finished.value[2]]))
				},
			),
		)
		if (started.ok) return

		on_finish?.()
		on_start_failure?.()
		resolve(started)
	})
}

export function has_program(name: string): boolean {
	return GLib.find_program_in_path(name) !== null
}

export async function run_command(
	args: string[],
	{ timeout_ms = 15_000 }: { timeout_ms?: number } = {},
): Promise<result<string>> {
	const spawned = attempt(() =>
		Gio.Subprocess.new(
			args,
			Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
		),
	)
	if (!spawned.ok) return spawned

	const process = spawned.value
	let timed_out = false
	const deadline = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeout_ms, () => {
		timed_out = true
		process.force_exit()
		return GLib.SOURCE_REMOVE
	})

	const finished = await communicate(process)
	if (!timed_out) GLib.Source.remove(deadline)

	if (!finished.ok) {
		process.force_exit()
		return finished
	}

	const [stdout, stderr] = finished.value
	if (timed_out) return err(`Timed out running ${args[0]}`)
	if (!process.get_successful())
		return err(stderr.trim() || `${args[0]} failed`)
	return ok(stdout.trim())
}
