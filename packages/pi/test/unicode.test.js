import assert from "node:assert/strict"
import { test } from "node:test"

import {
  displayWidth,
  padEndToWidth,
  sliceByDisplayWidth,
  truncateToWidth,
  wrapToWidth,
} from "../src/unicode.js"

test("grapheme width treats ZWJ, modifiers, variation selectors and keycaps as one glyph", () => {
  assert.equal(displayWidth("你好"), 4)
  assert.equal(displayWidth("😀"), 2)
  assert.equal(displayWidth("👨‍👩‍👧‍👦"), 2)
  assert.equal(displayWidth("👍🏽"), 2)
  assert.equal(displayWidth("1️⃣"), 2)
  assert.equal(displayWidth("❤️"), 2)
})

test("truncation and wrapping never split a grapheme", () => {
  assert.equal(truncateToWidth("👨‍👩‍👧‍👦abc", 3), "👨‍👩‍👧‍👦…")
  assert.equal(truncateToWidth("abcdef", 5), "abcd…")
  assert.equal(truncateToWidth("👍🏽x", 2), "👍🏽")
  assert.equal(truncateToWidth("👍🏽x", 1), "…")
  assert.deepEqual(wrapToWidth("ab👨‍👩‍👧‍👦cd", 2), ["ab", "👨‍👩‍👧‍👦", "cd"])
  assert.deepEqual(wrapToWidth("你好世界", 4), ["你好", "世界"])
})

test("display-cell slicing and padding preserve complete clusters", () => {
  assert.equal(sliceByDisplayWidth("ab👨‍👩‍👧‍👦cd", 2, 2), "👨‍👩‍👧‍👦")
  assert.equal(sliceByDisplayWidth("abcdef", 1, 3), "bcd")
  assert.equal(padEndToWidth("你好", 5), "你好 ")
  assert.equal(padEndToWidth("👨‍👩‍👧‍👦", 3), "👨‍👩‍👧‍👦 ")
})
