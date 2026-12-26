import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { attempt } from "../../lib/result.ts"
import { available, wait, wayland_socket } from "../helpers.ts"

const sway =
	process.env.SWAY_HEADLESS_BIN ||
	(
		spawnSync("which", ["sway-unwrapped"], { encoding: "utf8" }).stdout || ""
	).trim()
const gjs = spawnSync("which", ["gjs"], { encoding: "utf8" }).stdout?.trim()

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/tXcAAAAASUVORK5CYII=",
	"base64",
)

function signal_group(pid: number, signal: NodeJS.Signals) {
	const sent = attempt(() => process.kill(-pid, signal))
	if (sent.ok) return
	if ((sent.err as NodeJS.ErrnoException).code !== "ESRCH") throw sent.err
}

test(
	"detached screenshot PNG provider survives its sender group",
	{ timeout: 20_000 },
	async (t) => {
		if (!sway) return t.skip("sway-unwrapped is not available")
		if (!gjs) return t.skip("gjs is not available")
		if (!available("ags")) return t.skip("ags is not available")

		const root = mkdtempSync(join(tmpdir(), "ags-clipboard-"))
		const runtime = join(root, "runtime")
		const home = join(root, "home")
		mkdirSync(runtime, { mode: 0o700 })
		mkdirSync(home, { mode: 0o700 })
		const config = join(root, "sway.conf")
		const image = join(root, "one-pixel.png")
		writeFileSync(config, "output HEADLESS-1 resolution 640x480\n")
		writeFileSync(image, png)
		const sender_entry = join(root, "copy.ts")
		const sender_script = join(root, "copy")
		writeFileSync(
			sender_entry,
			[
				'import GLib from "gi://GLib"',
				'import { copy_to_clipboard } from "$lib/clipboard"',
				'const copied = await copy_to_clipboard({ path: GLib.getenv("AGS_TEST_CLIPBOARD_IMAGE"), mime_type: "image/png" })',
				"print(`copy-status=${copied.ok ? 0 : 1}`)",
				"if (!copied.ok) printerr(copied.err)",
			].join("\n"),
		)
		const env: NodeJS.ProcessEnv = {
			...process.env,
			XDG_RUNTIME_DIR: runtime,
			HOME: home,
			WLR_BACKENDS: "headless",
			WLR_RENDERER: "pixman",
			WLR_LIBINPUT_NO_DEVICES: "1",
		}
		delete env.WAYLAND_DISPLAY
		delete env.WAYLAND_SOCKET
		delete env.SWAYSOCK
		delete env.HYPRLAND_INSTANCE_SIGNATURE
		delete env.DBUS_SESSION_BUS_ADDRESS
		delete env.DISPLAY

		let log = ""
		const compositor = spawn(sway, ["-c", config], {
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		})
		compositor.on("error", (error) => {
			log = (log + error).slice(-8192)
		})
		compositor.stdout.on("data", (chunk) => {
			log = (log + chunk).slice(-8192)
		})
		compositor.stderr.on("data", (chunk) => {
			log = (log + chunk).slice(-8192)
		})

		let sender
		try {
			const bundle = spawnSync(
				"ags",
				[
					"bundle",
					sender_entry,
					sender_script,
					"-g",
					"4",
					"-r",
					fileURLToPath(new URL("../../", import.meta.url)),
				],
				{ encoding: "utf8", timeout: 60_000 },
			)
			assert.equal(bundle.status, 0, bundle.stderr || bundle.stdout)

			const socket_name = () => wayland_socket(runtime)
			const deadline = Date.now() + 6000
			while (
				!socket_name() &&
				Date.now() < deadline &&
				compositor.exitCode === null
			)
				await wait(50)
			const socket = socket_name()
			assert.ok(socket, `headless Sway did not start: ${log}`)

			const isolated = {
				...env,
				WAYLAND_DISPLAY: socket,
				AGS_TEST_CLIPBOARD_IMAGE: image,
			}
			sender = spawn(
				"bash",
				["-c", '"$1"; sleep 30', "sender", sender_script],
				{ env: isolated, detached: true, stdio: ["ignore", "pipe", "pipe"] },
			)
			let sender_error = ""
			sender.stderr.on("data", (chunk) => {
				sender_error = (sender_error + chunk).slice(-4096)
			})

			const status = await new Promise((resolve, reject) => {
				let output = ""
				const deadline = setTimeout(
					() =>
						reject(
							new Error(`sender did not report its exit: ${sender_error}`),
						),
					5000,
				)

				sender.stdout.on("data", (chunk) => {
					output += chunk
					const match = /copy-status=(\d+)/.exec(output)
					if (match) {
						clearTimeout(deadline)
						resolve(Number(match[1]))
					}
				})

				sender.once("exit", () => {
					clearTimeout(deadline)
					reject(
						new Error(
							`sender exited before reporting its status: ${sender_error}`,
						),
					)
				})
			})
			assert.equal(status, 0, `clipboard copy failed: ${sender_error}`)

			const paste = () =>
				spawnSync("wl-paste", ["--type", "image/png"], {
					env: isolated,
					timeout: 2000,
					maxBuffer: 1024 * 1024,
				})
			let received
			const paste_deadline = Date.now() + 4000
			do {
				received = paste()
				if (received.status === 0) break
				await wait(50)
			} while (Date.now() < paste_deadline)
			assert.equal(
				received.status,
				0,
				`PNG paste unavailable: ${received.stderr}; ${log}`,
			)
			assert.deepEqual(received.stdout, png)

			const stopped = once(sender, "exit")
			process.kill(-sender.pid, "SIGTERM")
			await Promise.race([stopped, wait(1000)])
			assert.equal(
				sender.signalCode,
				"SIGTERM",
				"sender group did not terminate",
			)

			received = paste()
			assert.equal(
				received.status,
				0,
				`PNG provider died with sender group: ${received.stderr}`,
			)
			assert.deepEqual(received.stdout, png)
			spawnSync("wl-copy", ["--clear"], { env: isolated, timeout: 2000 })
		} finally {
			if (sender?.pid) signal_group(sender.pid, "SIGKILL")
			if (compositor.pid) {
				signal_group(compositor.pid, "SIGTERM")
				if (compositor.exitCode === null && compositor.signalCode === null)
					await Promise.race([once(compositor, "exit"), wait(1500)])
				if (compositor.exitCode === null && compositor.signalCode === null)
					signal_group(compositor.pid, "SIGKILL")
			}
			rmSync(root, { recursive: true, force: true })
		}
	},
)
