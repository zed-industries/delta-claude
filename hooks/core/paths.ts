/**
 * Compare absolute Windows paths by separators only, and without the `\\?\` prefix Delta's
 * canonical paths carry and Claude drops; Unix spelling and case remain significant.
 */
export function pathKey(path: string, ...counterparts: string[]): string {
  const windows = (value: string) => /^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\')
  if (!windows(path) && !counterparts.some(windows)) return path
  return path.replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\//, '')
}

/**
 * `id` as part of a file name. Letters, digits, `_` and `-` stand as they are, and anything else
 * becomes `%` and its four-digit code, so two IDs never share a name.
 */
export function fileNameOf(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, (unit) => `%${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * An explicitly Windows counterpart disambiguates slash-led mixed UNC spellings.
 * This contextual comparison is not transitive; do not use it to deduplicate or persist path keys.
 */
export function samePath(left: string, right: string): boolean {
  return pathKey(left, right) === pathKey(right, left)
}

/** Whether `path` is `directory` or lies inside it, compared as {@link samePath} compares. */
export function isWithin(path: string, directory: string): boolean {
  const inner = pathKey(path, directory)
  const outer = pathKey(directory, path).replace(/\/+$/, '')
  return inner === outer || inner.startsWith(`${outer}/`)
}

/**
 * An absolute `path` with its `.` and `..` segments resolved and repeated separators collapsed, without touching
 * disk, as a shell resolves a typed path. Its root stays as written, and `..` never climbs above it.
 */
export function lexicalPath(path: string): string {
  const root = /^(?:\\\\\?\\(?:UNC\\[^\\]+\\[^\\]+\\|[a-z]:\\)|[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?|\/)/i
    .exec(path)?.[0] ?? ''
  const separator = root.includes('\\') ? '\\' : '/'
  const segments: string[] = []
  for (const segment of path.slice(root.length).split(/[\\/]+/)) {
    if (segment === '..') segments.pop()
    else if (segment && segment !== '.') segments.push(segment)
  }
  const base = /[\\/]$/.test(root) || !segments.length ? root : `${root}${separator}`
  return `${base}${segments.join(separator)}`
}

/** Whether a value names an absolute filesystem path on Unix or Windows, without touching disk. */
export function isAbsolutePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.includes('\0')) return false
  if (value.startsWith('/')) return true
  const path = pathKey(value)
  return /^[a-z]:\//i.test(path) || /^\/\/[^/]+\/[^/]+(?:\/|$)/.test(path)
}
