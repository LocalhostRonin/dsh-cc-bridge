import path from 'node:path'

const MAX_ALLOWLIST_ENTRIES = 4

const normalizeComment = text => text
  .split('\n')
  .map(line => line.replace(/^\s*\*+\s?/, '').trim())
  .join(' ')
  .replace(/\s+/g, ' ')
  .trim()

const entrySchema = {
  type: 'object',
  properties: {
    file: { type: 'string', minLength: 1 },
    text: { type: 'string', minLength: 1 },
    reason: { type: 'string', minLength: 1 },
  },
  required: ['file', 'text', 'reason'],
  additionalProperties: false,
}

export default {
  meta: {
    type: 'problem',
    schema: [{
      type: 'object',
      properties: { allowlist: { type: 'array', items: entrySchema } },
      required: ['allowlist'],
      additionalProperties: false,
    }],
    messages: {
      unlisted: 'Comments go stale and give the next agent a place to justify a quick fix. Fix the root cause: rename, extract, or pin the behaviour in a test whose name states it. If it is exported API doc consumed by d.ts, add it to lint/comment-allowlist.json with a reason.',
      stale: 'lint/comment-allowlist.json lists a comment for this file that is not in it: "{{text}}". Remove the entry.',
      overCap: 'lint/comment-allowlist.json lists {{count}} comments; the cap is {{cap}}. The list is for exported API doc only. Raising the cap is a visible edit to lint/no-unlisted-comments.mjs, not a way to pass this rule.',
    },
  },
  create(context) {
    const { allowlist } = context.options[0]
    const file = path.relative(context.cwd, context.filename).split(path.sep).join('/')
    const unmatched = allowlist
      .filter(entry => entry.file === file)
      .map(entry => ({ ...entry, normalized: normalizeComment(entry.text) }))
    const start = { line: 1, column: 0 }

    return {
      Program() {
        if (allowlist.length > MAX_ALLOWLIST_ENTRIES) {
          context.report({ loc: start, messageId: 'overCap', data: { count: allowlist.length, cap: MAX_ALLOWLIST_ENTRIES } })
        }
      },
      'Program:exit'() {
        for (const comment of context.sourceCode.getAllComments()) {
          const text = normalizeComment(comment.value)
          const match = unmatched.findIndex(entry => entry.normalized === text)
          if (match === -1) context.report({ loc: comment.loc, messageId: 'unlisted' })
          else unmatched.splice(match, 1)
        }
        for (const entry of unmatched) context.report({ loc: start, messageId: 'stale', data: { text: entry.text } })
      },
    }
  },
}
