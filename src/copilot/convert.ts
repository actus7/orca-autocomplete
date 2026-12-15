// Pure translation between the plugin's completion request (text before and after the cursor) and the
// shapes GitHub's Copilot language server speaks: a document with a position in, an inline completion
// item out. src/copilot/client.ts does the talking.

export type Position = { line: number; character: number }
export type Range = { start: Position; end: Position }

/** An item of a `textDocument/inlineCompletion` answer, as the Copilot language server sends it. */
export type CopilotItem = {
  insertText: string
  range?: Range
  command?: { title?: string; command: string; arguments?: unknown[] }
}

/** The text the server is given as the whole document, and where the cursor is in it. */
export type CopilotDocument = { text: string; position: Position; cursor: number }

/** Line and UTF-16 column of an offset, as LSP counts them. A `\r\n` ends a line like `\n`. */
export function positionAt(text: string, offset: number): Position {
  let line = 0
  let lineStart = 0
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1
      lineStart = i + 1
    }
  }
  return { line, character: offset - lineStart }
}

/** The offset of an LSP position in a text; a column past the end of its line stops at that end. */
export function offsetAt(text: string, position: Position): number {
  let offset = 0
  for (let line = 0; line < position.line; line += 1) {
    const next = text.indexOf('\n', offset)
    if (next === -1) {
      return text.length
    }
    offset = next + 1
  }
  const lineEnd = text.indexOf('\n', offset)
  const end = lineEnd === -1 ? text.length : lineEnd
  return Math.min(offset + Math.max(0, position.character), end)
}

/** The document the server sees: the text around the cursor, which is all the plugin is allowed to send. */
export function documentFor(prefix: string, suffix: string): CopilotDocument {
  return { text: prefix + suffix, position: positionAt(prefix, prefix.length), cursor: prefix.length }
}

/**
 * What to show as gray text at the cursor for an item, and how many characters of the item's text came
 * before the cursor (Copilot counts accepted length from the start of its text). Null when the item does
 * not continue the text at the cursor.
 *
 * Copilot usually answers with the whole line from its start (`    return a + b` for a cursor after
 * `    return `), so the part already typed is cut off. When its range also covers text after the cursor
 * (a closing bracket the editor already added), that text is cut off the end of the suggestion, since
 * gray text is only ever inserted, never replacing what follows.
 */
export function suggestionFrom(item: CopilotItem, doc: CopilotDocument): { text: string; lead: number } | null {
  if (typeof item.insertText !== 'string' || item.insertText === '') {
    return null
  }
  const start = item.range ? offsetAt(doc.text, item.range.start) : doc.cursor
  const end = item.range ? offsetAt(doc.text, item.range.end) : doc.cursor
  if (start > doc.cursor || end < doc.cursor) {
    return null
  }
  const typed = doc.text.slice(start, doc.cursor)
  if (!item.insertText.startsWith(typed)) {
    return null
  }
  let text = item.insertText.slice(typed.length)
  const replaced = doc.text.slice(doc.cursor, end)
  if (replaced) {
    if (!text.endsWith(replaced)) {
      return null
    }
    text = text.slice(0, text.length - replaced.length)
  }
  return text.trim() === '' ? null : { text, lead: typed.length }
}
