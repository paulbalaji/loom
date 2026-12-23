// D1 returns BLOBs as arrays of individual bytes. Keep packed vectors in TEXT.
const prefix = "f64:";
const littleEndian = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;

export function pack(vector: number[]) {
  const bytes = new Uint8Array(vector.length * 8);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < vector.length; i++)
    view.setFloat64(i * 8, vector[i]!, true);
  return prefix + bytes.toBase64();
}

export function unpack(
  text: string,
  dimensions: number,
): ArrayLike<number> | undefined {
  try {
    if (text.startsWith("[")) {
      const legacy: unknown = JSON.parse(text);
      if (
        Array.isArray(legacy) &&
        legacy.length === dimensions &&
        legacy.every(Number.isFinite)
      )
        return legacy;
      return;
    }
    if (!text.startsWith(prefix)) return;
    const bytes = Uint8Array.fromBase64(text.slice(prefix.length), {
      lastChunkHandling: "strict",
    });
    if (bytes.length !== dimensions * 8) return;
    const vector = new Float64Array(bytes.buffer);
    if (!littleEndian) {
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < dimensions; i++)
        vector[i] = view.getFloat64(i * 8, true);
    }
    return vector;
  } catch {
    // A malformed cached vector should not suppress the rest of the page.
    return;
  }
}
