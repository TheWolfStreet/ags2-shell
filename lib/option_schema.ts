import { Accessor, createState, type Setter } from "ags"

import { is_record } from "$lib/json"
import { hex_color_pattern } from "$lib/colors"
import { err, log_error, ok, type result } from "$lib/result"
import { create_store, type store } from "$lib/store"

function same_leaf(a: unknown, b: unknown): boolean {
	if (Array.isArray(a) && Array.isArray(b))
		return (
			a.length === b.length &&
			a.every((value, index) => Object.is(value, b[index]))
		)
	return Object.is(a, b)
}

function snapshot_leaf<T>(value: T): T {
	return Array.isArray(value) ? (Object.freeze([...value]) as T) : value
}

type option_rule =
	| { kind: "choice"; values: readonly (string | number)[] }
	| { kind: "range"; min: number; max: number; integer: boolean }
	| { kind: "font" }
	| { kind: "color" }
	| { kind: "icon" }

export type option_editor =
	"enum" | "font" | "color" | "icon" | "boolean" | "number" | "string"

class Ruled<T> {
	constructor(
		readonly initial: T,
		readonly rule: option_rule,
	) {}
}

export function choice<const T extends string>(
	initial: T,
	values: readonly T[],
) {
	return new Ruled<T>(initial, { kind: "choice", values })
}

export function range(
	initial: number,
	min: number,
	max: number,
	integer = true,
) {
	return new Ruled(initial, { kind: "range", min, max, integer })
}

export function font(initial: string) {
	return new Ruled(initial, { kind: "font" })
}

export function icon(initial: string) {
	return new Ruled(initial, { kind: "icon" })
}

function inferred_rule(initial: unknown): option_rule | null {
	if (typeof initial === "string" && initial.startsWith("#"))
		return { kind: "color" }
	return null
}

const default_range = { min: 0, max: 1000, integer: true }

export class Opt<T> extends Accessor<T> {
	#setter: Setter<T>
	#default: T
	#store: store
	readonly id: string
	readonly rule: option_rule | null

	constructor(
		initial: T,
		id: string,
		rule: option_rule | null,
		store: store,
		current: T = initial,
	) {
		const default_value = snapshot_leaf(initial)
		const [value, set_value] = createState(
			same_leaf(current, default_value)
				? default_value
				: snapshot_leaf(current),
		)

		super(
			() => value.peek(),
			(cb) => value.subscribe(cb),
		)

		this.#setter = set_value
		this.#default = default_value
		this.#store = store
		this.id = id
		this.rule = rule
	}

	[Symbol.toPrimitive]() {
		console.warn(
			"option.coerce: Opt implicitly converted to a primitive value",
			new Error().stack,
		)
		return this.toString()
	}

	valid(value: unknown): boolean {
		return valid_leaf(value, this.#default, this.rule)
	}

	editor(): option_editor {
		if (this.rule?.kind === "choice") return "enum"
		if (this.rule?.kind === "font") return "font"
		if (this.rule?.kind === "color") return "color"
		if (this.rule?.kind === "icon") return "icon"
		if (typeof this.#default === "boolean") return "boolean"
		if (typeof this.#default === "number") return "number"
		return "string"
	}

	choices(): readonly (string | number)[] | null {
		return this.rule?.kind === "choice" ? this.rule.values : null
	}

	bounds(): { min: number; max: number } {
		const { min, max } = this.rule?.kind === "range" ? this.rule : default_range
		return { min, max }
	}

	set(v: T): result<void> {
		if (!this.valid(v)) {
			const result = err(`Invalid value for option ${this.id}`)
			log_error(result, "option.set: Rejected value")
			return result
		}
		if (same_leaf(this.peek(), v)) return ok(undefined)

		const value = same_leaf(v, this.#default) ? this.#default : snapshot_leaf(v)
		if (value === this.#default) this.#store.del(this.id)
		else this.#store.set(this.id, value)
		this.#setter(value)
		return ok(undefined)
	}

	reset() {
		return this.set(this.#default)
	}

	get_default() {
		return this.#default
	}

	toString(): string {
		return `${this.peek()}`
	}
}

type widen_literals<T> = T extends boolean
	? boolean
	: T extends string
		? string
		: T extends number
			? number
			: T

function valid_leaf(
	value: unknown,
	initial: unknown,
	rule: option_rule | null,
): boolean {
	if (rule?.kind === "choice")
		return rule.values.some((allowed) => Object.is(allowed, value))
	if (Array.isArray(initial))
		return (
			Array.isArray(value) &&
			value.length <= 128 &&
			value.every(
				(item) =>
					typeof item === typeof initial[0] &&
					typeof item === "string" &&
					item.length <= 256,
			)
		)

	if (typeof initial === "boolean") return typeof value === "boolean"
	if (typeof initial === "string") {
		if (typeof value !== "string" || value.length > 4096) return false
		if (rule?.kind === "font")
			return /^[^\n\r\\";{}]+\s+[1-9]\d*(?:\.\d+)?$/.test(value)
		if (rule?.kind === "color") return hex_color_pattern.test(value)
		return !/[\x00-\x1f]/.test(value)
	}

	if (typeof initial === "number") {
		if (typeof value !== "number" || !Number.isFinite(value)) return false

		const bounds = rule?.kind === "range" ? rule : default_range
		return (
			value >= bounds.min &&
			value <= bounds.max &&
			(!bounds.integer || Number.isInteger(value))
		)
	}
	return false
}

type options<T> =
	T extends Ruled<infer V>
		? Opt<V>
		: T extends Record<string, unknown>
			? { [K in keyof T]: options<T[K]> }
			: Opt<widen_literals<T>>

export function create_options<T>(node: T, path: string) {
	const store = create_store(path)

	function build_options(node: unknown, key: string): unknown {
		if (is_record(node) && !(node instanceof Ruled)) {
			const built: Record<string, unknown> = {}
			for (const [name, child] of Object.entries(node))
				built[name] = build_options(child, key ? `${key}.${name}` : name)
			return built
		}

		const initial = node instanceof Ruled ? node.initial : node
		const rule = node instanceof Ruled ? node.rule : inferred_rule(initial)
		const stored = key ? store.get(key) : undefined
		if (stored === undefined) return new Opt(initial, key, rule, store)
		if (valid_leaf(stored, initial, rule))
			return new Opt(initial, key, rule, store, stored)

		store.del(key)
		return new Opt(initial, key, rule, store)
	}
	return { options: build_options(node, "") as options<T>, flush: store.flush }
}

export function collect_options(opts: unknown): Opt<any>[] {
	if (opts instanceof Opt) return [opts]
	if (!is_record(opts)) return []
	return Object.values(opts).flatMap((child) => collect_options(child))
}

export function is_changed(opt: Opt<any>): boolean {
	return opt() !== opt.get_default()
}

export function subscribe_options(
	nodes: readonly unknown[],
	callback: () => void,
): () => void {
	const disposers = nodes
		.flatMap((node) => collect_options(node))
		.map((opt) => opt.subscribe(callback))
	return () => {
		for (const dispose of disposers) dispose()
	}
}
