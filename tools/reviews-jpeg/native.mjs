// Benchmark control. Use the native byte search only after a short scalar span
// so that dense stuffing cannot cause an indexOf call per byte.
export function endOfEntropyData(bytes, start) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let nextSearch = start;
  for (let pos = start; pos + 1 < data.length;) {
    if (pos >= nextSearch) {
      pos = data.indexOf(255, pos);
      if (pos < 0 || pos + 1 >= data.length) return -1;
    } else if (data[pos] !== 255) {
      pos++;
      continue;
    }
    const next = data[pos + 1];
    if (next === 0 || (next >= 208 && next <= 215)) pos += 2;
    else if (next === 255) pos++;
    else return pos;
    nextSearch = pos + 24;
  }
  return -1;
}
