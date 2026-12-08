// File-level backup and restore of DSH session logs.
//
// The persistence service has no delete or truncate API, so an appended event
// cannot be undone through it. What CAN be done safely is to copy the session's
// whole on-disk directory before the append and copy it back if the sync fails
// verification. A DSH session lives at:
//
//   <DSH_HOME>/sessions/<workspace-slug>/<session-id>/
//
// The slug is derived from the workspace path, so a session that moved between
// workspaces appears under a different slug. Locating by session id alone keeps
// the restore correct in that case.
import fs from 'node:fs/promises'
import path from 'node:path'

/** Every on-disk directory holding this session id, newest mtime first. */
export async function findSessionDirs(dshHome, sessionId) {
  const root = path.join(dshHome, 'sessions')
  let slugs = []
  try {
    slugs = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue
    const dir = path.join(root, slug.name, sessionId)
    try {
      const stat = await fs.stat(dir)
      if (stat.isDirectory()) found.push({ dir, mtimeMs: stat.mtimeMs })
    } catch {
      // Not every workspace slug holds this session.
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).map(entry => entry.dir)
}

// The kernel lease DSH holds while a session is open for writing.
//
// `dsh-session-persistence-jsonl` takes a non-blocking flock(2) on this file and
// keeps it for the life of the write handle. One consequence is not obvious from
// the file's name and it is what tore a real session log:
//
//   A POSIX lock names an INODE, not a path. Deleting the directory unlinks that
//   inode while the lock stays held on the orphan, so the next writer creates a
//   fresh `session.lock` and locks it successfully - two writers on one log.
//   DSH's own lease module says this outright: "Removing a live session's lock
//   file therefore forfeits exclusion on POSIX (nothing in the harness does so)".
//
// So the fix here is structural rather than a probe: the destructive paths below
// never unlink a session directory's files wholesale. A restore overwrites the
// log in place, which leaves the lock inode - and therefore DSH's exclusion -
// untouched, and a removal refuses when the session is still resident.
const LEASE_FILENAME = 'session.lock'

/**
 * Whether a session directory still holds a writer this plugin must not disturb.
 *
 * `resident` is the in-process answer: DSH hands out a live `Session` for every
 * conversation it has open, and that object owns the write handle. A session that
 * is not resident may still be open in a second DSH process, which is why the
 * caller also refuses to delete a directory it did not itself create.
 */
export function sessionIsResident(sessions, sessionId) {
  return Boolean(sessions?.get?.(sessionId))
}

/**
 * Copy a session's directory aside. Returns undefined when the session has not
 * been materialized yet - a session created and appended to in this same run
 * only reaches disk on flush, so "no directory" is a normal answer, not an
 * error, and the caller treats the session as newly created.
 */
export async function backupSessionDir({ dshHome, sessionId, backupRoot, label }) {
  const dirs = await findSessionDirs(dshHome, sessionId)
  if (!dirs.length) return undefined
  const target = path.join(backupRoot, 'dsh', `${label}-${sessionId}-${Date.now()}`)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.cp(dirs[0], target, { recursive: true, preserveTimestamps: true })
  return { backupPath: target, sourceDir: dirs[0], existed: true }
}

/**
 * Copy a backed-up session directory back over the live one, in place.
 *
 * In place is the whole point: the previous version removed the live directory
 * and copied the backup into a fresh one, which unlinked `session.lock` while a
 * resident DSH session still held its flock. The next append then locked a
 * brand-new inode and two writers shared one log. Overwriting the log file keeps
 * the lock inode, the lock, and therefore DSH's exclusion intact.
 *
 * Files the backup does not contain are left alone rather than deleted: the
 * session's own artifacts are the log and its lock, and anything else in the
 * directory (a checkpoint, a search index) belongs to a subsystem this plugin
 * does not understand well enough to remove.
 *
 * A resident session is refused outright. Overwriting the log of a live writer
 * is just as corrupting as deleting it, only quieter: the in-memory log keeps
 * events the file no longer has, and the writer's next flush publishes a log
 * whose seq numbers no longer match what it thinks it wrote. The user is told to
 * close the session, which is the only safe way to make the file authoritative.
 */
export async function restoreSessionDir({ dshHome, sessionId, backupPath, sessions }) {
  if (sessionIsResident(sessions, sessionId)) {
    throw Object.assign(
      new Error(`session ${sessionId} is open in DSH; close it before this rollback can restore its log`),
      { code: 'ESESSIONRESIDENT' },
    )
  }
  const dirs = await findSessionDirs(dshHome, sessionId)
  const target = dirs[0] ?? path.join(dshHome, 'sessions', '__restored__', sessionId)
  await fs.mkdir(target, { recursive: true })
  const entries = await fs.readdir(backupPath, { withFileTypes: true })
  for (const entry of entries) {
    // The lock file is never restored: its content is meaningless (flock is
    // advisory over the inode) and writing it would replace the inode DSH's
    // live writer holds.
    if (entry.name === LEASE_FILENAME) continue
    const from = path.join(backupPath, entry.name)
    const to = path.join(target, entry.name)
    if (entry.isDirectory()) {
      await fs.cp(from, to, { recursive: true, preserveTimestamps: true })
      continue
    }
    // Write through the existing file so its inode survives.
    const bytes = await fs.readFile(from)
    await fs.writeFile(to, bytes)
    await fs.utimes(to, new Date(), new Date()).catch(() => {})
  }
  return target
}

/**
 * Remove a session directory entirely - only for a session this sync created.
 *
 * Refuses while the session is resident: a live DSH session owns the write lease
 * and would keep appending to an unlinked log, which is exactly the corruption
 * this module exists to prevent. The caller passes the live-session store so the
 * check uses the same object DSH itself consults.
 */
export async function removeSessionDir({ dshHome, sessionId, sessions } = {}) {
  if (sessionIsResident(sessions, sessionId)) {
    throw Object.assign(
      new Error(`session ${sessionId} is open in DSH; refusing to remove its directory while a writer holds the lease`),
      { code: 'ESESSIONRESIDENT' },
    )
  }
  const dirs = await findSessionDirs(dshHome, sessionId)
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true })
  return dirs
}
