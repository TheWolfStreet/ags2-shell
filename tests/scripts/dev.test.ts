import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { attempt } from "../../lib/result.ts"
import { wait } from "../helpers.ts"

const source = new URL("../../dev.sh", import.meta.url)
const bash_path = execFileSync("which", ["bash"], { encoding: "utf8" }).trim()

function dev_fixture() {
	const root = mkdtempSync(join(tmpdir(), "ags-dev-test-"))
	const state = join(root, "state")
	mkdirSync(state)
	mkdirSync(join(root, "bin"))
	mkdirSync(join(root, "style/compile"), { recursive: true })
	mkdirSync(join(root, "widget"))
	copyFileSync(source, join(root, "dev.sh"))

	writeFileSync(
		join(root, "style/compile/build.sh"),
		`#!${bash_path}\nexit 0\n`,
		{ mode: 0o755 },
	)

	writeFileSync(
		join(root, "bin/ags"),
		`#!${bash_path}
case "$1" in
  list)
    if [[ -f $TEST_STATE/owner ]]; then printf 'ags2-shell\n'; fi
    ;;
  run)
    printf '%s' "$BASHPID" > "$TEST_STATE/group"
    (
      trap 'rm -f "$TEST_STATE/owner"; exit 0' TERM INT
      printf '%s' "$BASHPID" > "$TEST_STATE/owner"
      while true; do sleep 0.1; done
    ) &
    wait "$!"
    ;;
  request)
    if [[ $# != 4 || $2 != --instance || $3 != ags2-shell || $4 != quit ]]; then
      printf 'Unexpected request arguments\n' >&2
      exit 2
    fi
    printf 'request\n' >> "$TEST_STATE/requests"
    if [[ -f $TEST_STATE/late ]]; then
      rm "$TEST_STATE/late"
      setsid ${bash_path} -c 'sleep 6.5; kill -TERM "$1"' late "$(<"$TEST_STATE/owner")" >/dev/null 2>&1 &
      exec sleep 15
    fi
    if [[ -f $TEST_STATE/hung ]]; then
      rm "$TEST_STATE/hung"
      if [[ ! -v HOLD_QUIT ]]; then touch "$TEST_STATE/no_owner"; fi
      exec sleep 15
    fi
    if [[ -f $TEST_STATE/owner ]]; then
      if [[ ! -v HOLD_QUIT ]]; then kill -TERM "$(<"$TEST_STATE/owner")"; fi
      printf 'accepted\n'
    fi
    ;;
esac
`,
		{ mode: 0o755 },
	)

	writeFileSync(
		join(root, "bin/busctl"),
		`#!${bash_path}
if [[ -f $TEST_STATE/owner && ! -f $TEST_STATE/no_owner ]]; then
  printf 'u %s\n' "$(<"$TEST_STATE/owner")"
else
  exit 1
fi
`,
		{ mode: 0o755 },
	)

	writeFileSync(
		join(root, "bin/inotifywait"),
		`#!${bash_path}
for arg in "$@"; do
  if [[ $arg == *scss* ]]; then
    if [[ -v WATCH_SCSS ]]; then
      echo "$PWD/widget/Bar/style.scss"
      until [[ -f $TEST_STATE/compiling ]]; do sleep 0.02; done
      echo "$PWD/widget/Bar/style.scss"
      touch "$TEST_STATE/corrected"
    fi
    exec sleep 60
  fi
done
echo style/compile/main.css
until [[ -f $TEST_STATE/trigger ]]; do sleep 0.02; done
rm -f "$TEST_STATE/trigger"
echo shell/main.tsx
exec sleep 60
`,
		{ mode: 0o755 },
	)
	return {
		root,
		state,
		env: {
			...process.env,
			TEST_STATE: state,
			PATH: `${join(root, "bin")}:${process.env.PATH}`,
		},
	}
}

async function until(check) {
	for (let attempt = 0; attempt < 600; attempt++) {
		if (check()) return
		await wait(25)
	}
	throw new Error("Timed out waiting for development shell")
}

function alive(pid: number) {
	return attempt(() => process.kill(pid, 0)).ok
}

function kill_group(pid: number) {
	if (pid) attempt(() => process.kill(-pid, "SIGKILL"))
}

function read_pid(state: string, name: string) {
	return Number(readFileSync(join(state, name), "utf8"))
}

function start_dev(root: string, env: NodeJS.ProcessEnv) {
	const dev = spawn("bash", [join(root, "dev.sh")], {
		cwd: root,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	})

	let output = ""
	dev.stdout.on("data", (chunk) => {
		output += chunk
	})
	dev.stderr.on("data", (chunk) => {
		output += chunk
	})
	return { dev, output: () => output }
}

async function stopped(child) {
	if (child.exitCode !== null || child.signalCode !== null) return

	await new Promise((resolve) => child.once("exit", resolve))
}

async function verify_reload(mode: "owned" | "no_owner" | "hung" | "late") {
	const { root, state, env } = dev_fixture()
	if (mode !== "owned") writeFileSync(join(state, mode), "")
	const { dev, output } = start_dev(root, env)
	let group = 0
	let second = 0
	try {
		await until(() => existsSync(join(state, "owner"))).catch((error) => {
			throw new Error(`${error.message}: ${output()}`)
		})
		const first = read_pid(state, "owner")
		group = read_pid(state, "group")

		writeFileSync(join(state, "trigger"), "")
		await until(() => {
			const owner = attempt(() => read_pid(state, "owner"))
			if (owner.ok) return owner.value !== first
			if ((owner.err as NodeJS.ErrnoException).code === "ENOENT") return false
			throw owner.err
		})

		second = read_pid(state, "owner")
		await until(() => !alive(first))
		assert.equal(existsSync(join(state, "requests")), mode !== "no_owner")
		if (mode === "hung" || mode === "late")
			assert.match(output(), /quit request timed out \(124\)/)
		assert.doesNotMatch(output(), /preserving its running process/)
	} finally {
		dev.kill("SIGTERM")
		try {
			await Promise.race([
				stopped(dev),
				new Promise((resolve) => setTimeout(resolve, 1000)),
			])

			const latest_group = existsSync(join(state, "group"))
				? read_pid(state, "group")
				: 0
			for (const owned_group of new Set([group, latest_group]))
				kill_group(owned_group)
			if (dev.exitCode === null && dev.signalCode === null) dev.kill("SIGKILL")
			await stopped(dev)
			if (second) await until(() => !alive(second))
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	}
}

test("reload quits its own GJS child and leaves no orphan", async () => {
	await verify_reload("owned")
})

test("unavailable D-Bus ownership falls back to its own process group", async () => {
	await verify_reload("no_owner")
})

test("a timed out quit falls back to the group after losing ownership", async () => {
	await verify_reload("hung")
})

test("a quit that completes after its request timed out still reloads", async () => {
	await verify_reload("late")
})

test("a correction saved during a failed SCSS build triggers another build", async () => {
	const { root, state, env } = dev_fixture()
	writeFileSync(
		join(root, "style/compile/build.sh"),
		`#!${bash_path}
if [[ ! -f $TEST_STATE/initial ]]; then
  touch "$TEST_STATE/initial"
elif [[ ! -f $TEST_STATE/compiling ]]; then
  touch "$TEST_STATE/compiling"
  until [[ -f $TEST_STATE/corrected ]]; do sleep 0.02; done
  exit 1
else
  touch "$TEST_STATE/rebuilt"
fi
`,
	)

	const { dev, output } = start_dev(root, { ...env, WATCH_SCSS: "1" })
	try {
		await until(
			() =>
				existsSync(join(state, "rebuilt")) && existsSync(join(state, "owner")),
		)
		assert.match(output(), /SCSS compilation failed; watching for corrections/)
		assert.equal(existsSync(join(state, "requests")), false)
	} finally {
		dev.kill("SIGTERM")
		await stopped(dev)
		rmSync(root, { recursive: true, force: true })
	}
})

async function verify_preserved(mode: "accepted" | "hung") {
	const { root, state, env } = dev_fixture()
	if (mode === "hung") writeFileSync(join(state, "hung"), "")
	const { dev, output } = start_dev(root, { ...env, HOLD_QUIT: "1" })
	let group = 0
	try {
		await until(() => existsSync(join(state, "owner")))
		const owner = read_pid(state, "owner")
		group = read_pid(state, "group")

		writeFileSync(join(state, "trigger"), "")
		await until(
			() => dev.exitCode !== null || dev.signalCode !== null || !alive(owner),
		)
		assert.equal(alive(owner), true)
		assert.equal(read_pid(state, "owner"), owner)
		if (mode === "hung")
			assert.match(output(), /quit request timed out \(124\)/)
		assert.match(output(), /preserving its running process/)
		assert.doesNotMatch(output(), /Stopping unresponsive/)
	} finally {
		dev.kill("SIGTERM")
		kill_group(group)
		await stopped(dev)
		if (existsSync(join(state, "group"))) {
			const latest = read_pid(state, "group")
			if (latest !== group) kill_group(latest)
		}
		rmSync(root, { recursive: true, force: true })
	}
}

test("an acknowledged quit that cannot finish preserves the running instance", async () => {
	await verify_preserved("accepted")
})

test("a timed out quit preserves a still-owned shell with pending settings", async () => {
	await verify_preserved("hung")
})

test("an unrelated registered instance is never requested or signaled", async () => {
	const { root, state, env } = dev_fixture()
	const foreign = spawn("sleep", ["20"], { detached: true, stdio: "ignore" })
	writeFileSync(join(state, "owner"), String(foreign.pid))

	const dev = spawn("bash", [join(root, "dev.sh")], {
		cwd: root,
		env,
		stdio: "ignore",
	})
	try {
		await stopped(dev)
		assert.ok(foreign.pid)
		assert.equal(alive(foreign.pid), true)
		assert.equal(existsSync(join(state, "requests")), false)
	} finally {
		dev.kill("SIGTERM")
		foreign.kill("SIGTERM")
		await stopped(foreign)
		rmSync(root, { recursive: true, force: true })
	}
})
