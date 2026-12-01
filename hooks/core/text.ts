/** Text helpers: the error message a person reads, where text can be cut to a budget, and a text's digest. */

/** Whether cutting `text` at `index` would split a surrogate pair, leaving half a character behind. */
export function cutsSurrogatePair(text: string, index: number): boolean {
  return /[\uD800-\uDBFF]/.test(text.charAt(index - 1))
}

/** What a person reads for an error: its message, without the class name `String(error)` puts first. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const encoder = new TextEncoder()

/** The SHA-256 of `input`'s UTF-8 bytes, in hex. */
export async function digest(input: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(input))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}
