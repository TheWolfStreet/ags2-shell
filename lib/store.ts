import { readFile, writeFileAsync } from "ags/file"

import Gio from "gi://Gio"

import { ensure_file } from "$lib/files"
import { is_record } from "$lib/json"
import {
	attempt,
	attempt_async,
	confirmed,
	err,
	log_error,
	ok,
	type result,
} from "$lib/result"
import { debounce } from "$lib/time"

const save_delay_ms = 3000

function set_aside_unreadable_store(path: string): result<void> {
	const backup = `${path}.bad`
	const moved = confirmed(
		attempt(() =>
			Gio.File.new_for_path(path).move(
				Gio.File.new_for_path(backup),
				Gio.FileCopyFlags.OVERWRITE,
				null,
				null,
			),
		),
		`Could not move store to ${backup}`,
	)
	if (!log_error(moved, "store.load: Failed to set aside unreadable store"))
		return err("Store is unreadable and was not set aside")

	console.error(`store.load: Unreadable store moved to ${backup}`)
	return ok(undefined)
}

function load_cache(path: string): result<Record<string, unknown>> {
	const parsed = attempt((): unknown => JSON.parse(readFile(path) || "{}"))
	if (log_error(parsed, "store.load: Failed to load store")) {
		if (is_record(parsed.value)) return ok(parsed.value)
		console.error("store.load: Store does not contain an object")
	}

	const moved = set_aside_unreadable_store(path)
	return moved.ok ? ok({}) : moved
}

function prepare_save(path: string, prepared: result<void>): result<void> {
	const ready = ensure_file(path, { exclusive: !prepared.ok })
	if (!ready.ok && !prepared.ok) return prepared
	return ready
}

function set_nested_value(
	root: Record<string, unknown>,
	key: string,
	value: unknown,
): void {
	const parts = key.split(".")
	let node: Record<string, unknown> = root
	for (let i = 0; i < parts.length - 1; i++) {
		const part = parts[i]
		const next = node[part]
		if (is_record(next)) {
			node = next
			continue
		}

		const child: Record<string, unknown> = {}
		node[part] = child
		node = child
	}

	node[parts[parts.length - 1]] = value
}

function delete_nested_value(
	root: Record<string, unknown>,
	key: string,
): boolean {
	const parts = key.split(".")
	const chain: Record<string, unknown>[] = [root]

	for (let i = 0; i < parts.length - 1; i++) {
		const next = chain[i][parts[i]]
		if (!is_record(next)) return false
		chain.push(next)
	}

	delete chain[chain.length - 1][parts[parts.length - 1]]

	for (let i = chain.length - 1; i > 0; i--) {
		if (Object.keys(chain[i]).length > 0) break
		delete chain[i - 1][parts[i - 1]]
	}
	return true
}

export function create_store(path: string) {
	let cache: Record<string, unknown> | null = null
	let prepared: result<void> = ok(undefined)
	let backup: result<void> = ok(undefined)
	let last_save: Promise<result<void>> = Promise.resolve(ok(undefined))
	let revision = 0
	let saved_revision = 0

	function ensure_loaded() {
		if (cache !== null) return cache

		cache = {}
		prepared = ensure_file(path)
		if (!log_error(prepared, "store.load: Failed to prepare store"))
			return cache

		const read = load_cache(path)
		if (read.ok) cache = read.value
		else backup = read
		return cache
	}

	async function persist(): Promise<result<void>> {
		if (revision === saved_revision) return ok(undefined)

		const ready = backup.ok ? prepare_save(path, prepared) : backup
		if (!log_error(ready, "store.save: Failed to save store")) return ready
		prepared = ready

		const writing_revision = revision
		const written = await attempt_async(async () => {
			await writeFileAsync(path, JSON.stringify(cache, null, 2))
		})
		if (written.ok) saved_revision = writing_revision
		log_error(written, "store.save: Failed to save store")
		return written
	}

	function write(): Promise<result<void>> {
		last_save = last_save.then(persist)
		return last_save
	}

	const save = debounce(save_delay_ms, () => {
		void write()
	})

	async function flush(): Promise<result<void>> {
		while (revision !== saved_revision) {
			save.cancel()
			const saved = await write()
			if (!saved.ok) return saved
		}
		return last_save
	}

	function get(key: string): unknown {
		let node: unknown = ensure_loaded()
		for (const part of key.split(".")) {
			if (!is_record(node)) return undefined
			node = node[part]
		}
		return node
	}

	function set(key: string, value: unknown): void {
		set_nested_value(ensure_loaded(), key, value)
		revision++
		save.call()
	}

	function del(key: string): void {
		if (!delete_nested_value(ensure_loaded(), key)) return

		revision++
		save.call()
	}

	return { get, set, del, flush }
}

export type store = ReturnType<typeof create_store>
