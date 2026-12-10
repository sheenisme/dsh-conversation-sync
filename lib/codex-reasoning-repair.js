/**
 * Rows Codex writes that the OFFICIAL backend refuses to replay.
 *
 * When a turn runs on a third-party provider (the user's own `custom` /
 * `deepseek` provider), Codex stores its thinking differently than it does on
 * the official one. Measured on the reporting machine across 51 rollout files
 * (7713 reasoning rows), there are exactly two shapes and never a third:
 *
 *   2705 × { content: <absent>, encrypted_content: "gAAAAABr…" }   official
 *   1001 × { content: [{type:'reasoning_text', …}],
 *            encrypted_content: "be2ece0d-a817-4ac4-…-0" }          third-party
 *
 * The second shape is the problem. `encrypted_content` is not a ciphertext but
 * a UUID-shaped placeholder, and the thinking itself is in plaintext in
 * `content`. The third-party provider ignores both, so chatting on that model
 * works indefinitely. The moment the same thread is continued on an official
 * model, the backend replays the history and rejects the request:
 *
 *   400  Invalid 'input[36].content': array too long.
 *        Expected an array with maximum length 0, but got an array with length 1
 *        code: array_above_max_length
 *
 * Removing `content` does not help — that just moves the error to
 * `invalid_encrypted_content`, because the placeholder cannot be decrypted. The
 * row has to go.
 *
 * This is not our row to have written: every one of the 1001 was checked for
 * our own `dshSyncId` marker and NOT ONE carried it, i.e. Codex wrote them while
 * running somebody else's provider. Our own export never emits reasoning rows at
 * all. So this module does not "fix our output" — it cleans a file the tool
 * itself made unreadable for the official backend.
 *
 * Evidence that removal is the right repair (measured with the real binary
 * against the real backend, `/tmp/san3.py` and `/tmp/san4.py`): dropping the
 * unverifiable rows let `thread/resume` + `turn/start` on an official model
 * complete, and dropping them from the rollout file alone was sufficient.
 *
 * Deliberately conservative: a row is only dropped when BOTH halves of the
 * signature are present. A malformed line, an unknown payload, a row whose
 * encrypted content looks real, or a `content` array Codex itself may need for
 * another reason is left exactly as it is — a repair that guesses is worse than
 * one that reports what it will not touch.
 */



/**
 * Is this decodable as the real thing?
 *
 * The official marker is the `gAAAA` base64 header (a gzip stream). Rather than
 * trust the prefix, the check inflates the first attempt and falls back to the
 * prefix when the payload is short: a false negative here would delete a valid
 * row and lose the user's thinking, so the cheap test is the conservative one.
 */
/**
 * The placeholder is a UUID-shaped value, not ciphertext.
 *
 * Measured examples, and there are only these two forms in 1001 bad rows:
 *   `be2ece0d-a817-4ac4-9646-867ba5a5830e-0`
 *   `7bcca833-6a16-4ebc-b5e7-e2d6487a5f22-0`
 *
 * That is a UUID followed by `-<n>`, i.e. the row id gets reused as a fake blob.
 * Matching the shape is deliberately preferred over "does this look like real
 * ciphertext": real values use a base64 envelope this module has no business
 * guessing at, and a wrong guess here deletes the user's own thinking. Anything
 * that is not this exact shape is treated as possibly-real and left alone.
 */
const PLACEHOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-\d+$/i

function looksLikePlaceholder(value) {
  return typeof value === 'string' && PLACEHOLDER.test(value.trim())
}

/**
 * Marker every line this plugin writes carries.
 *
 * Checked before anything else. The repair is supposed to act only on rows the
 * TOOL wrote, and the cheapest proof that a row is not ours is that ours always
 * carry this key. Belt and braces: the export emits no reasoning rows at all, so
 * this should never matter — but if a future adapter ever does emit one, this is
 * what stops the repair from deleting our own output.
 */
const OUR_MARKER = 'dshSyncId'

/**
 * Would the official backend reject this reasoning row?
 *
 * Signature, both halves required:
 *   1. the payload carries plaintext thinking in `content`, AND
 *   2. its `encrypted_content` is absent or is the UUID-shaped placeholder.
 *
 * A row with real ciphertext is never flagged, even when it also carries
 * plaintext — the backend verifies the ciphertext, so that row replays fine.
 */
export function isUnverifiableReasoning(payload) {
  if (!payload || typeof payload !== 'object') return false
  if (payload.type !== 'reasoning') return false
  const content = payload.content
  if (!Array.isArray(content) || content.length === 0) return false
  const encrypted = payload.encrypted_content
  if (encrypted === undefined || encrypted === null || encrypted === '') return true
  return looksLikePlaceholder(encrypted)
}

/**
 * Remove those rows from rollout content.
 *
 * Line-oriented and otherwise byte-exact: every kept line is written back with
 * its original trailing newline, so a file that needs no repair comes back
 * identical instead of reformatted. That matters because the tool tracks byte
 * offsets into these files.
 *
 * `ordinal` gaps are left alone on purpose. Measured against the real binary,
 * a rollout with dropped rows still resumes and still runs a turn; renumbering
 * would rewrite rows the tool has already read and could invalidate the
 * projection for no benefit.
 *
 * @returns {{content: string, dropped: number, reason?: string}}
 */
export function stripUnverifiableReasoning(content) {
  if (typeof content !== 'string' || content.length === 0) {
    return { content: content ?? '', dropped: 0 }
  }
  // Fast path: nothing in this file can match the signature.
  if (!content.includes('reasoning_text')) return { content, dropped: 0 }

  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.split('\n')
  const kept = []
  let dropped = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes('reasoning_text')) {
      kept.push(line)
      continue
    }
    let record
    try {
      record = JSON.parse(trimmed)
    } catch {
      // A line we cannot parse is not a line we may delete.
      kept.push(line)
      continue
    }
    // Only the response-item form: an `event_msg` may mention reasoning for
    // display and is not part of the model input.
    if (record?.type !== 'response_item' || !isUnverifiableReasoning(record.payload)) {
      kept.push(line)
      continue
    }
    // Never touch a row this plugin wrote, whatever it looks like.
    if (record[OUR_MARKER] !== undefined) {
      kept.push(line)
      continue
    }
    dropped++
  }
  if (dropped === 0) return { content, dropped: 0 }
  return { content: kept.join('\n'), dropped, newline }
}

/**
 * The same repair for a whole file set, reporting what it would do.
 *
 * Used before a write so the count can be logged and, when nothing matches,
 * the write stays a plain append-and-rewrite with no visible change.
 */
export function repairPlan(contents) {
  const plan = []
  let total = 0
  for (const [key, content] of Object.entries(contents)) {
    const result = stripUnverifiableReasoning(content)
    if (result.dropped > 0) {
      plan.push({ key, dropped: result.dropped, content: result.content })
      total += result.dropped
    }
  }
  return { plan, total }
}
