import assert from 'node:assert/strict'
import { test } from 'node:test'
import { documentFor, offsetAt, positionAt, suggestionFrom } from './convert.ts'

test('positions and offsets agree, in UTF-16 columns', () => {
  const text = 'ab\ncé😀d\n\nx'
  for (let offset = 0; offset <= text.length; offset += 1) {
    if (text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff) continue
    assert.equal(offsetAt(text, positionAt(text, offset)), offset)
  }
  assert.deepEqual(positionAt(text, 7), { line: 1, character: 4 })
  assert.equal(offsetAt(text, { line: 0, character: 99 }), 2)
  assert.equal(offsetAt(text, { line: 9, character: 0 }), text.length)
})

test('the document is the text around the cursor, with the cursor after the prefix', () => {
  const doc = documentFor('def add(a, b):\n    return ', '\n')
  assert.deepEqual(doc.position, { line: 1, character: 11 })
  assert.equal(doc.cursor, 26)
  assert.equal(doc.text, 'def add(a, b):\n    return \n')
})

test('a whole-line answer is cut down to what follows the cursor, and the cut is remembered', () => {
  const doc = documentFor('def add(a, b):\n    return ', '\n')
  const item = {
    insertText: '    return a + b',
    range: { start: { line: 1, character: 0 }, end: { line: 1, character: 11 } }
  }
  assert.deepEqual(suggestionFrom(item, doc), { text: 'a + b', lead: 11 })
})

test('text after the cursor that the answer also writes is not shown twice', () => {
  const doc = documentFor('print(', ')\n')
  const item = { insertText: 'print("hi")', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } } }
  assert.deepEqual(suggestionFrom(item, doc), { text: '"hi"', lead: 6 })
})

test('an answer that does not continue the text at the cursor is dropped', () => {
  const doc = documentFor('let x = ', '\n')
  const elsewhere = { insertText: 'const y = 2', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } } }
  assert.equal(suggestionFrom(elsewhere, doc), null)
  const after = { insertText: 'z', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } } }
  assert.equal(suggestionFrom(after, doc), null)
  const blank = { insertText: 'let x =   ', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } } }
  assert.equal(suggestionFrom(blank, doc), null)
  const rewritesTail = { insertText: 'let x = 1;', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 9 } } }
  assert.equal(suggestionFrom(rewritesTail, documentFor('let x = ', ')')), null)
})

test('an item without a range is inserted at the cursor', () => {
  assert.deepEqual(suggestionFrom({ insertText: '42;' }, documentFor('x = ', '')), { text: '42;', lead: 0 })
})
