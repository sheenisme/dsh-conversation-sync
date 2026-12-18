import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

/**
 * A transport that drives the system `ssh` binary instead of the `ssh2` module.
 *
 * `ssh2` cannot be a normal dependency of a DSH plugin: pnpm 12 refuses to
 * install a package whose dependency ships a build script unless the *profile*
 * opts in via `allowBuilds`, and the profile belongs to the user. Declaring it
 * as an optional peer means it is simply absent on a clean install, where every
 * SSH machine then fails with "Cannot find package 'ssh2'" — the plugin looks
 * broken while quietly reporting nothing.
 *
 * Talking to the machine's own `ssh` is also more correct: it inherits the
 * user's real `~/.ssh/config`, agent, `ProxyJump`, `Include`, `known_hosts` and
 * any `Match` blocks, so a host that works in a terminal works here. Every
 * operation is one short command over a multiplexed connection, which keeps the
 * protocol surface small enough to be obviously correct.
 */

const SSH_TIMEOUT_MS = Number(process.env.CONVERSATION_SYNC_SSH_TIMEOUT ?? 30000)

/**
 * The largest head window a remote `inspect()` will ever return, in bytes.
 *
 * One round trip is the unit of cost over SSH — 700–900 ms on a jump host — so
 * the window is chosen to make the SECOND round trip unnecessary whenever it
 * can be. A whole small rollout fits here, and so does any realistic first line
 * (Codex's `session_meta` measured 19.7–22.3 KB), which is the record that
 * decides `thread_source` and therefore which sessions are real conversations.
 * Above this size `describe()` probes on its own, and it knows why.
 */
const WIDE_HEAD_BYTES = 262144

/** POSIX shell single-quote quoting: safe for any byte except NUL. */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`
}

function run(argv, { input, timeoutMs = SSH_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] })
    const out = []
    const err = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      // Keep the message short: the argv contains the control socket path and
      // possibly the key path, neither of which belongs in a user-facing error.
      const error = new Error(`ssh to ${argv[argv.length - 2] ?? 'the machine'} did not complete within ${timeoutMs}ms`)
      error.code = 'ETIMEDOUT'
      reject(error)
    }, timeoutMs)
    child.stdout.on('data', chunk => out.push(chunk))
    child.stderr.on('data', chunk => err.push(chunk))
    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString() })
    })
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

/**
 * Codes that mean the connection itself is unusable — no later command on the
 * same transport can succeed *right now*, so remembering the failure is both
 * faster and more honest than repeating the same 8-second timeout.
 *
 * Remembering must expire. A laptop that changes networks, a VPN that comes
 * back, a server that restarts: all of these turn a hard failure into a working
 * link without any user action. When the remembered error outlived the fault it
 * poisoned the transport for the whole process lifetime and the panel showed
 * the same stale "Network is unreachable" until the plugin was reloaded.
 */
const FATAL_CODES = new Set(['EAUTH', 'EHOSTKEY', 'ENOTFOUND', 'ECONNREFUSED', 'ENETUNREACH', 'ETIMEDOUT', 'ESSH'])

/** How long a remembered failure suppresses new attempts, per code. */
const FATAL_TTL_MS = {
  // Credential and host-key problems need the user to change something; retry
  // occasionally so a fix takes effect without a reload, but not every tick.
  EAUTH: 5 * 60 * 1000,
  EHOSTKEY: 5 * 60 * 1000,
  ENOTFOUND: 60 * 1000,
}
/** Anything else is a link fault: a scan is done well inside this window. */
const FATAL_TTL_DEFAULT_MS = 15 * 1000

let cachedAvailability

/** Whether the system has an `ssh` we can use at all. */
export async function systemSshAvailable() {
  if (cachedAvailability !== undefined) return cachedAvailability
  try {
    const result = await run(['ssh', '-V'], { timeoutMs: 5000 })
    // `ssh -V` prints to stderr and exits 0 on OpenSSH; some builds exit 1.
    cachedAvailability = /OpenSSH/i.test(result.stderr) || result.code === 0
  } catch {
    cachedAvailability = false
  }
  return cachedAvailability
}

export class OpenSshTransport {
  constructor({ host, port = 22, username, privateKeyPath, via = [], logger } = {}) {
    this.kind = 'ssh'
    this.host = host
    this.port = port
    this.username = username
    this.privateKeyPath = privateKeyPath
    // The system ssh handles ProxyJump itself; `via` is kept for display and so
    // the caller can still see why a machine is grouped under a jump host.
    this.via = via
    this.logger = logger
    this.closed = false
    // A machine that cannot be reached must fail once, not once per scanned
    // root. Without this a dead host costs four full connect attempts (home +
    // three tool roots) and a scan of a dozen hosts takes minutes. The memory
    // is time-boxed (see _rememberFatal) so a link that comes back heals by
    // itself instead of poisoning this transport until the plugin reloads.
    this._fatal = undefined
    this._fatalAt = 0
    this._fatalTtlMs = 0
    this._home = undefined
    this._controlPath = path.join(os.tmpdir(), `dsh-cs-ssh-${process.pid}-${Math.random().toString(36).slice(2, 10)}`)
  }

  /** Arguments shared by every invocation: identity, multiplexing, timeouts. */
  _baseArgs() {
    const args = [
      '-o', 'ControlMaster=auto',
      '-o', `ControlPath=${this._controlPath}`,
      '-o', 'ControlPersist=15',
      '-o', 'BatchMode=yes',
      // A dead host must not stall a whole scan: 8s is enough for a reachable
      // server on a slow link, and ConnectionAttempts=1 stops ssh from retrying
      // an address that already refused.
      '-o', 'ConnectTimeout=8',
      '-o', 'ConnectionAttempts=1',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
    ]
    if (this.port && Number(this.port) !== 22) args.push('-p', String(this.port))
    if (this.privateKeyPath) args.push('-i', this.privateKeyPath, '-o', 'IdentitiesOnly=yes')
    if (this.username) args.push('-l', this.username)
    return args
  }

  _target() {
    return this.host
  }

  /**
   * Remember a failure that makes every later command pointless for a while.
   *
   * The TTL is what keeps "unreachable now" from becoming "unreachable
   * forever": a scan ticks every 30 seconds, so a 15-second memory collapses a
   * burst of retries within one scan without outliving the next one.
   */
  _rememberFatal(error) {
    this._fatal = error
    this._fatalAt = Date.now()
    this._fatalTtlMs = FATAL_TTL_MS[error.code] ?? FATAL_TTL_DEFAULT_MS
  }

  /** Throw the remembered failure only while it is still fresh. */
  _throwRememberedFatal() {
    if (!this._fatal) return
    if (Date.now() - this._fatalAt < this._fatalTtlMs) throw this._fatal
    // The fault may be gone (network back, VPN reconnected, server restarted):
    // forget it and let the next command find out for real.
    this._fatal = undefined
    this._fatalAt = 0
    this._fatalTtlMs = 0
  }

  /** Whether a remembered failure is currently suppressing commands. */
  get fatal() {
    return this._fatal !== undefined && Date.now() - this._fatalAt < this._fatalTtlMs
  }

  /** Run a shell snippet on the remote host, returning stdout as a Buffer. */
  async _exec(script, options = {}) {
    if (this.closed) throw Object.assign(new Error(`SSH connection to ${this.host} is closed`), { code: 'ECLOSED' })
    this._throwRememberedFatal()
    const argv = ['ssh', ...this._baseArgs(), this._target(), script]
    const result = await run(argv, options)
    if (result.code !== 0) {
      const message = result.stderr.trim() || `ssh exited ${result.code}`
      const error = new Error(message)
      error.code = classifySshFailure(message, result.code)
      if (FATAL_CODES.has(error.code)) this._rememberFatal(error)
      // The exit status is the signal the remote shell uses for "absent" and
      // "in the way"; stderr is empty for those, so callers must be able to
      // read the code rather than pattern-match a message.
      error.exitCode = result.code
      error.stderr = result.stderr
      throw error
    }
    // A command that got through proves the link is back: drop any memory of a
    // previous fault so the next scan starts clean.
    this._fatal = undefined
    this._fatalAt = 0
    this._fatalTtlMs = 0
    return result.stdout
  }

  async home() {
    if (this.closed) throw Object.assign(new Error(`SSH connection to ${this.host} is closed`), { code: 'ECLOSED' })
    if (this._home !== undefined) return this._home
    const out = await this._exec('printf %s "$HOME"')
    const home = out.toString().trim()
    if (!home) throw new Error(`could not determine the home directory on ${this.host}`)
    this._home = home
    return home
  }

  async stat(file) {
    // GNU stat and BSD stat disagree on flags; try both rather than guessing the
    // remote's userland.
    const script =
      `f=${shellQuote(file)}; ` +
      `if [ ! -e "$f" ]; then exit 3; fi; ` +
      `if stat -c '%s %Y' "$f" >/dev/null 2>&1; then stat -c '%s %Y' "$f"; ` +
      `elif stat -f '%z %m' "$f" >/dev/null 2>&1; then stat -f '%z %m' "$f"; ` +
      `else echo "no usable stat on this host" >&2; exit 4; fi`
    try {
      const out = (await this._exec(script)).toString().trim()
      const [size, seconds] = out.split(/\s+/)
      const bytes = Number(size)
      // mtime is only used for ordering; a missing one must not break listing.
      const mtimeMs = Number(seconds) * 1000
      return { size: Number.isFinite(bytes) ? bytes : 0, mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0 }
    } catch (error) {
      if (error.exitCode === 3 || error.code === 'ENOENT') return undefined
      throw error
    }
  }

  /**
   * Everything discovery needs about one file in a single round trip.
   *
   * Counting lines used to mean reading the whole file in 256 KB chunks over
   * SSH — up to 8 MB, so ~32 round trips *per file*. With 55 rollout files on
   * one host that was ~1900 encrypted round trips and the scan never finished.
   * `wc -l`, `wc -c`, `stat` and the first few KB are all answered by one
   * command, so listing a machine costs one round trip per file instead of 35.
   *
   * The head window must be large enough to hold the file's FIRST LINE, because
   * that line is where a Codex rollout keeps its `session_meta` (thread_source,
   * id, cwd). Measured on a real machine that single line is 19.7–22.3 KB — base
   * instructions, skills catalogue and world state are all in it — so the old
   * 8 KB window stopped inside it, `thread_source` was never seen, and 12
   * automated guardian reviews listed as if the user had written them.
   *
   * With no `headBytes` the window is decided on the REMOTE side, in this same
   * round trip, because every extra read costs a full network round trip and on
   * a jump host one round trip is 700–900 ms. Measured on such a host: a scan of
   * 81 sessions issued 118 separate `read()` calls costing 35 seconds of exec
   * time, purely to fetch bytes this one command could have returned for free.
   * Two shapes are folded in: a first line longer than the window is read whole
   * (so `describe()` never has to finish it), and a file no larger than the
   * widest window is read whole (so a small rollout costs one round trip in
   * total and no probe ever runs). `head -n 1 | wc -c` runs locally on the
   * remote host, so asking costs no transfer; only the final `head -c` moves
   * bytes. An explicit `headBytes` is honoured exactly — a caller that asked for
   * 8 KB gets 8 KB.
   */
  async inspect(file, headBytes) {
    const explicit = Number.isFinite(headBytes) && Number(headBytes) > 0
    const requested = explicit ? Math.floor(Number(headBytes)) : 65536
    const script =
      `f=${shellQuote(file)}; ` +
      `if [ ! -f "$f" ]; then exit 3; fi; ` +
      `sz=$(wc -c < "$f") || exit 4; ` +
      `ln=$(wc -l < "$f") || ln=0; ` +
      `mt=$(stat -c '%Y' "$f" 2>/dev/null || stat -f '%m' "$f" 2>/dev/null || echo 0); ` +
      `want=${requested}; ` +
      (explicit
        ? ''
        : `l1=$(head -n 1 "$f" 2>/dev/null | wc -c) || l1=0; ` +
          `if [ "$l1" -gt "$want" ]; then want=$l1; fi; ` +
          `if [ "$sz" -le ${WIDE_HEAD_BYTES} ]; then want=$sz; fi; ` +
          `if [ "$want" -gt ${WIDE_HEAD_BYTES} ]; then want=${WIDE_HEAD_BYTES}; fi; `) +
      `if [ "$want" -lt 1 ]; then want=1; fi; ` +
      `printf '%s %s %s\\n' "$sz" "$mt" "$ln"; ` +
      `head -c "$want" "$f"`
    let out
    try {
      out = await this._exec(script)
    } catch (error) {
      if (error.exitCode === 3 || error.code === 'ENOENT') return undefined
      throw error
    }
    const newline = out.indexOf(0x0a)
    const header = (newline === -1 ? out : out.subarray(0, newline)).toString().trim()
    const [size, seconds, lines] = header.split(/\s+/)
    const bytes = Number(size)
    const mtimeMs = Number(seconds) * 1000
    const count = Number(lines)
    return {
      size: Number.isFinite(bytes) ? bytes : 0,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
      count: Number.isFinite(count) ? count : 0,
      head: newline === -1 ? Buffer.alloc(0) : out.subarray(newline + 1),
    }
  }

  async list(dir) {
    // `ls -1Ap` is POSIX and marks directories with a trailing slash, which
    // lets one round trip answer "what is here and which of these are dirs".
    const script = `d=${shellQuote(dir)}; if [ ! -d "$d" ]; then exit 3; fi; ls -1Ap "$d"`
    try {
      const out = (await this._exec(script)).toString()
      return out
        .split('\n')
        .filter(name => name.length > 0)
        .map(name => (name.endsWith('/')
          ? { name: name.slice(0, -1), isDirectory: true }
          : { name, isDirectory: false }))
    } catch (error) {
      if (error.exitCode === 3 || error.code === 'ENOENT') return undefined
      throw error
    }
  }

  /**
   * Every file under `dir` matching `suffix`, at most `maxDepth` levels deep, in
   * one round trip.
   *
   * `walk()` lists one directory per round trip, and each one costs an RTT over
   * the tunnel — a Codex root with a year/month/day tree meant hundreds of
   * sequential listings. `find` answers the same question in one command.
   */
  async findFiles(dir, maxDepth, suffix) {
    // `suffix` is one ending or several (a Codex session can be `.jsonl` or the
    // compressed `.jsonl.zst`), which `find` expresses as a single name group.
    const endings = (Array.isArray(suffix) ? suffix : suffix ? [suffix] : []).filter(Boolean)
    const pattern = endings.length === 1
      ? `-name ${shellQuote(`*${endings[0]}`)}`
      : endings.length > 1
        ? `\\( ${endings.map(ending => `-name ${shellQuote(`*${ending}`)}`).join(' -o ')} \\)`
        : ''
    const script =
      `d=${shellQuote(dir)}; if [ ! -d "$d" ]; then exit 3; fi; ` +
      `find "$d" -maxdepth ${Math.max(1, Number(maxDepth) || 1)} -type f ${pattern} -print 2>/dev/null`
    let out
    try {
      out = await this._exec(script)
    } catch (error) {
      if (error.exitCode === 3 || error.code === 'ENOENT') return undefined
      throw error
    }
    return out
      .toString()
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(fullPath => ({ path: fullPath, name: path.posix.basename(fullPath), isDirectory: false }))
  }

  async mkdir(dir) {
    const script = `d=${shellQuote(dir)}; if [ -d "$d" ]; then exit 0; fi; ` +
      `if [ -e "$d" ]; then echo "a file is in the way" >&2; exit 5; fi; mkdir -p "$d"`
    try {
      await this._exec(script)
    } catch (error) {
      if (error.exitCode === 5 || /a file is in the way/.test(String(error.message))) {
        throw new Error(`cannot create the directory ${dir}: a file is in the way`)
      }
      throw error
    }
  }

  async read(file, offset = 0, length) {
    const count = length === undefined ? '' : ` | head -c ${Math.max(0, Number(length))}`
    const script = `f=${shellQuote(file)}; ` +
      `if [ ! -f "$f" ]; then exit 3; fi; ` +
      `tail -c +${Math.max(1, Number(offset) + 1)} "$f"${count}`
    try {
      return await this._exec(script)
    } catch (error) {
      if (error.exitCode === 3 || error.code === 'ENOENT') {
        return Buffer.alloc(0)
      }
      throw error
    }
  }

  /**
   * A whole file AND its stat, in one round trip.
   *
   * A compressed rollout (`.jsonl.zst`) has no usable byte offsets: it must be
   * read entire, unpacked and scanned. That used to be `stat` followed by
   * `read`, two round trips for one answer — and on a jump host, where one round
   * trip measured 2.5 seconds, a host with 61 compressed rollouts spent over two
   * minutes in round-trip latency alone. The size and mtime are printed by the
   * same command that streams the bytes, so the pair costs one call.
   */
  async readWhole(file) {
    const script = `f=${shellQuote(file)}; ` +
      `if [ ! -f "$f" ]; then exit 3; fi; ` +
      `sz=$(wc -c < "$f") || exit 4; ` +
      `mt=$(stat -c '%Y' "$f" 2>/dev/null || stat -f '%m' "$f" 2>/dev/null || echo 0); ` +
      `printf '%s %s\n' "$sz" "$mt"; ` +
      `cat "$f"`
    let out
    try {
      out = await this._exec(script)
    } catch (error) {
      if (error.exitCode === 3 || error.code === 'ENOENT') return undefined
      throw error
    }
    const newline = out.indexOf(0x0a)
    if (newline === -1) return undefined
    const [size, seconds] = out.subarray(0, newline).toString().trim().split(/\s+/)
    const bytes = Number(size)
    const mtimeMs = Number(seconds) * 1000
    return {
      size: Number.isFinite(bytes) ? bytes : 0,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
      bytes: out.subarray(newline + 1),
    }
  }

  async write(file, content) {
    this._throwRememberedFatal()
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content))
    await this.mkdir(path.posix.dirname(file))
    const script = `cat > ${shellQuote(file)}`
    const result = await run(['ssh', ...this._baseArgs(), this._target(), script], { input: buffer })
    if (result.code !== 0) {
      const error = new Error(result.stderr.trim() || `ssh exited ${result.code}`)
      error.code = classifySshFailure(String(error.message), result.code)
      if (FATAL_CODES.has(error.code)) this._rememberFatal(error)
      throw error
    }
  }

  async append(file, content) {
    this._throwRememberedFatal()
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content))
    await this.mkdir(path.posix.dirname(file))
    const script = `cat >> ${shellQuote(file)}`
    const result = await run(['ssh', ...this._baseArgs(), this._target(), script], { input: buffer })
    if (result.code !== 0) {
      const error = new Error(result.stderr.trim() || `ssh exited ${result.code}`)
      error.code = classifySshFailure(String(error.message), result.code)
      if (FATAL_CODES.has(error.code)) this._rememberFatal(error)
      throw error
    }
  }

  async copyToBackup(file, backupFile) {
    await this.mkdir(path.posix.dirname(backupFile))
    const script = `cp ${shellQuote(file)} ${shellQuote(backupFile)}`
    await this._exec(script)
  }

  async rename(from, to) {
    await this._exec(`mv -f ${shellQuote(from)} ${shellQuote(to)}`)
  }

  async remove(file) {
    try { await this._exec(`rm -f ${shellQuote(file)}`) } catch { /* absence is fine */ }
  }

  close() {
    if (this.closed) return this.closing
    this.closed = true
    // The master owns its socket. Unlinking it before `-O exit` connects
    // strands the master. Wait for the control command instead.
    this.closing = run(['ssh', '-S', this._controlPath, '-O', 'exit', this._target()],
      { timeoutMs: 3000 }).catch(error => this.logger?.warn?.(String(error)))
    return this.closing
  }
}

/**
 * Turn ssh's stderr into a code the rollback diagnostics can name. Keeping the
 * mapping here means an SSH failure is explained without the caller having to
 * parse English.
 */
export function classifySshFailure(message, code) {
  const text = String(message)
  if (/Permission denied|Authentication failed|no supported authentication/i.test(text)) return 'EAUTH'
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|host key.*mismatch/i.test(text)) return 'EHOSTKEY'
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(text)) return 'ENOTFOUND'
  if (/Connection refused/i.test(text)) return 'ECONNREFUSED'
  // A host route that is missing right now (VPN down, wrong network, interface
  // asleep) is the single most common "it broke by itself" failure. It gets its
  // own code so it can be retried on a short timer instead of being lumped in
  // with the generic exit-255 fallback.
  if (/Network is unreachable|No route to host|EHOSTUNREACH/i.test(text)) return 'ENETUNREACH'
  if (/timed out|Connection timed out|Operation timed out/i.test(text)) return 'ETIMEDOUT'
  if (/No such file or directory/i.test(text)) return 'ENOENT'
  if (/Permission denied \(publickey/i.test(text)) return 'EAUTH'
  return code === 255 ? 'ESSH' : `ESSH:${code}`
}
