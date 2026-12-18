import { readFile, writeFileAsync } from "ags/file"
import Gio from "gi://Gio"

import { ensure_file } from "$lib/files"
import { is_record } from "$lib/json"
import {
	attempt,
	attempt_async,
	err,
	log_error,
	ok,
	type result,
} from "$lib/result"
import { debounce } from "$lib/time"

export function create_store(path: string) {
	let cache: Record<string, unknown> | null = null
	let writes_blocked = false
	let last_save: Promise<result<void>> = Promise.resolve(ok(undefined))
	let revision = 0
	let saved_revision = 0

	function ensure_loaded() {
		if (cache !== null) return
		cache = {}
		const ready = ensure_file(path)
		if (!log_error(ready, "store.load: Failed to prepare store")) return
		const parsed = attempt(() => JSON.parse(readFile(path) || "{}") as unknown)
		if (!log_error(parsed, "store.load: Failed to load store")) {
			set_aside_unreadable_store()
			return
		}
		if (!is_record(parsed.value)) {
			console.error("store.load: Store does not contain an object")
			set_aside_unreadable_store()
			return
		}
		cache = parsed.value
	}

	function set_aside_unreadable_store() {
		const backup = `${path}.bad`
		const moved = attempt(() =>
			Gio.File.new_for_path(path).move(
				Gio.File.new_for_path(backup),
				Gio.FileCopyFlags.OVERWRITE,
				null,
				null,
			),
		)
		if (!log_error(moved, "store.load: Failed to set aside unreadable store")) {
			writes_blocked = true
			return
		}
		console.error(`store.load: Unreadable store moved to ${backup}`)
	}

	async function write_cache(): Promise<result<void>> {
		const ready = ensure_file(path)
		if (!ready.ok) return ready
		return attempt_async(async () => {
			await writeFileAsync(path, JSON.stringify(cache, null, 2))
		})
	}

	async function persist(): Promise<result<void>> {
		if (revision === saved_revision) return ok(undefined)
		if (writes_blocked)
			return err(new Error("Store is unreadable and was not set aside"))
		const writing_revision = revision
		const written = await write_cache()
		if (written.ok) saved_revision = writing_revision
		log_error(written, "store.save: Failed to save store")
		return written
	}

	function write(): Promise<result<void>> {
		last_save = last_save.then(persist)
		return last_save
	}

	const save = debounce(3000, () => {
		void write()
	})

	function flush(): Promise<result<void>> {
		if (save.pending) {
			save.cancel()
			return write()
		}
		if (revision !== saved_revision) return write()
		return last_save
	}

	function get(path_str: string): unknown {
		ensure_loaded()
		const parts = path_str.split(".")
		let node: unknown = cache
		for (const part of parts) {
			if (!is_record(node)) return undefined
			node = node[part]
		}
		return node
	}

	function set(path_str: string, value: unknown): void {
		ensure_loaded()
		const parts = path_str.split(".")
		const root = cache
		if (!root) return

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
		revision++
		save.call()
	}

	function del(path_str: string): void {
		ensure_loaded()
		const parts = path_str.split(".")
		const root = cache
		if (!root) return

		const chain: Record<string, unknown>[] = [root]
		for (let i = 0; i < parts.length - 1; i++) {
			const next = chain[i][parts[i]]
			if (!is_record(next)) return
			chain.push(next)
		}
		delete chain[chain.length - 1][parts[parts.length - 1]]
		for (let i = chain.length - 1; i > 0; i--) {
			if (Object.keys(chain[i]).length > 0) break
			delete chain[i - 1][parts[i - 1]]
		}
		revision++
		save.call()
	}

	return { get, set, del, flush }
}

export type store = ReturnType<typeof create_store>
