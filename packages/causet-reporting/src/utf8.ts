// Strings as the other ports see them: UTF-8 bytes. JavaScript strings are
// UTF-16, so lengths and orders that the hashes and the aggregates read are
// computed here as they would be on the UTF-8 encoding. A lone surrogate,
// which UTF-8 cannot hold, counts as the replacement character U+FFFD that
// `TextEncoder` writes for it.

/** The length of `s` encoded as UTF-8. */
export function utf8Length(s: string): number {
  const n = s.length;
  let length = n;
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) continue;
    if (c < 0x800) {
      length += 1;
      continue;
    }
    // Three bytes for one code unit, or four for a surrogate pair's two.
    length += 2;
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < n) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
  }
  return length;
}

/**
 * Compares two strings as their UTF-8 bytes compare, which is the order of
 * their code points, as Rust and OCaml compare strings. JavaScript's `<`
 * compares UTF-16 code units, which puts a character above U+FFFF before
 * U+E000..U+FFFF; this corrects that one case.
 */
export function compareUtf8(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    const xs = x >= 0xd800 && x <= 0xdfff;
    const ys = y >= 0xd800 && y <= 0xdfff;
    // A surrogate stands for a code point above U+FFFF, which sorts after
    // every other code unit from U+E000 up.
    if (xs && !ys && y >= 0xe000) return 1;
    if (ys && !xs && x >= 0xe000) return -1;
    return x < y ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}
