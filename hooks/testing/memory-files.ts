import type { Host } from '../core/host'

/**
 * The file and command calls `core/files.ts` and what is built on it make, over files held in
 * memory. With `engine: 'old'` the engine has no `rename` or `remove`, as before Claude Code 2.1.333.
 */
export function memoryHost(options: { engine?: 'old'; windows?: boolean } = {}) {
  const files = new Map<string, string>()
  const fail = { read: false, write: false, rename: false }
  /** Each write's text, and each command's arguments and input. */
  const written: string[] = []
  const commands: { argv: string[]; stdin?: string }[] = []
  const missing = (name: string) => () => {
    throw new TypeError(`$.fs.${name} is not a function`)
  }
  const below = (folder: string) => [...files.keys()].filter((path) => path.startsWith(`${folder}/`))

  const fs = {
    exists: async (path: string) => files.has(path) || below(path).length > 0,
    list: async (folder: string) => {
      const names = new Set(below(folder).map((path) => path.slice(folder.length + 1)))
      return [...new Set([...names].map((name) => name.split('/')[0]!))].map((name) =>
        ({ name, kind: names.has(name) ? 'file' : 'dir', size: 1, mtimeMs: 0, isLink: false }))
    },
    read: async (path: string) => {
      const text = files.get(path)
      if (text === undefined) throw new Error(`ENOENT: ${path}`)
      if (fail.read) throw new Error('permission denied')
      return text
    },
    write: async (path: string, text: string) => {
      if (fail.write) throw new Error('disk full')
      written.push(text)
      files.set(path, text)
    },
    rename: options.engine ? missing('rename') : async (from: string, to: string) => {
      if (fail.rename) throw new Error('rename refused')
      files.set(to, files.get(from)!)
      files.delete(from)
    },
    remove: options.engine ? missing('remove') : async (path: string) => {
      if (below(path).length) throw new Error(`ENOTEMPTY: ${path}`)
      files.delete(path)
    },
  }
  const process = {
    run: async (argv: string[], init?: { stdin?: string }) => {
      commands.push({ argv, stdin: init?.stdin })
      const paths: string[] = init?.stdin ? JSON.parse(init.stdin) : argv.slice(argv.indexOf('--') + 1)
      if (argv[0] === 'mv' || argv.at(-1)!.includes('::Move')) {
        files.set(paths[1]!, files.get(paths[0]!)!)
        files.delete(paths[0]!)
      } else {
        for (const path of paths) {
          files.delete(path)
          for (const file of below(path)) files.delete(file)
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  }
  const env = { os: async () => options.windows ? 'Windows_NT' : undefined }
  return { host: { fs, process, env } as unknown as Host, files, fail, written, commands }
}
