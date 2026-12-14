import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * Create a directory one path component at a time.
 *
 * Deliberately not `fs.mkdir(dir, {recursive: true})`. Node's recursive
 * implementation answers ENOENT by walking up to the parent, creating that, and
 * then retrying the *same* component. When a filesystem reports ENOENT for a
 * parent that actually exists, the retry sees ENOENT again and the loop never
 * ends. Linux `/proc` does exactly that: `mkdir('/proc/anything')` returns
 * ENOENT even though `/proc` is there.
 *
 * Measured on Linux, both paths starting at `/proc/definitely-not-writable/x`:
 *
 *   fs.mkdir(..., {recursive: true})  never returns
 *   this function                     raises ENOENT on the second component
 *
 * That difference is the whole reason this module exists. A wedged mkdir does
 * not fail an operation, it freezes the process: the CI unit suite hung for six
 * hours on a test that writes a scan cache into an unwritable directory, and
 * every test after it in the file simply never ran. macOS has no `/proc`, so
 * the same suite passed locally in four seconds and the bug only existed on
 * Linux.
 *
 * Every path this plugin touches can be user-supplied — a data root, an SSH key
 * path, a scan-cache location — so the walk is the default everywhere, not a
 * special case for one call site.
 */
export async function mkdirp(dir, { mkdir = fs.mkdir, stat = fs.stat } = {}) {
  const absolute = path.resolve(dir)
  const { root } = path.parse(absolute)
  let current = root
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    try {
      await mkdir(current)
    } catch (error) {
      if (error?.code === 'EEXIST') {
        // Somebody else created it, or it was already there. Only a directory
        // counts as success: a regular file in the way is a real error, and
        // reporting it as "exists" would turn a broken path into a silent one.
        const info = await stat(current).catch(() => undefined)
        if (info?.isDirectory()) continue
        throw new Error(`cannot create the directory ${current}: a file is in the way`)
      }
      throw error
    }
  }
}
