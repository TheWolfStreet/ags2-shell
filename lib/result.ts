export type ok<T> = { ok: true; value: T }
export type result<T> = ok<T> | { ok: false; err: unknown }

export function ok<T>(value: T): result<T> {
	return { ok: true, value }
}

export function err(reason: unknown, cause?: unknown): result<never> {
	if (typeof reason === "string")
		return { ok: false, err: new Error(reason, { cause }) }

	return { ok: false, err: reason }
}

export function attempt<T>(fn: () => T): result<T> {
	try {
		return ok(fn())
	} catch (error) {
		return err(error)
	}
}

export async function attempt_async<T>(
	fn: () => Promise<T>,
): Promise<result<T>> {
	try {
		return ok(await fn())
	} catch (error) {
		return err(error)
	}
}

export function start_async<T>(
	start: (finish: (finished: result<T>) => void) => void,
): Promise<result<T>> {
	return new Promise((resolve) => {
		const started = attempt(() => start(resolve))
		if (!started.ok) resolve(started)
	})
}

export function confirmed(
	done: result<boolean | undefined>,
	failure: string,
): result<void> {
	if (!done.ok) return done
	if (!done.value) return err(failure)
	return ok(undefined)
}

export function guard<T>(fn: () => result<T>): result<T> {
	const attempted = attempt(fn)
	return attempted.ok ? attempted.value : attempted
}

export async function guard_async<T>(
	fn: () => Promise<result<T>>,
): Promise<result<T>> {
	const attempted = await attempt_async(fn)
	return attempted.ok ? attempted.value : attempted
}

export function log_error<T>(result: result<T>, tag: string): result is ok<T> {
	if (result.ok) return true

	console.error(tag, result.err)
	return false
}

export function log_error_async(
	pending: Promise<result<unknown>>,
	tag: string,
): void {
	void pending.then((settled) => log_error(settled, tag))
}

export function unwrap_or<T>(result: result<T>, fallback: T, tag: string): T {
	if (result.ok) return result.value

	console.error(tag, result.err)
	return fallback
}

export function with_context<T>(result: result<T>, message: string): result<T> {
	if (result.ok) return result
	return err(message, result.err)
}

export function log_refusal(
	done: result<boolean>,
	tag: string,
	refusal: string,
): boolean {
	if (!done.ok) console.error(tag, done.err)
	else if (!done.value) console.error(tag, refusal)
	return done.ok && done.value
}
