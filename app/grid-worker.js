// Web Worker: decodes compact binary varint-RLE floor grids off the main thread.
self.onmessage = async (e) => {
  const { id, url, buffer, expectedLen } = e.data;
  try {
    let buf;
    if (buffer) {
      buf = new Uint8Array(buffer);
    } else {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      buf = new Uint8Array(await res.arrayBuffer());
    }
    const out = new Uint8Array(expectedLen);
    let pos = 0;
    let i = 0;
    const n = buf.length;
    while (i < n) {
      let cnt = 0;
      let shift = 0;
      for (;;) {
        const b = buf[i++];
        cnt |= (b & 0x7f) << shift;
        if (!(b & 0x80)) break;
        shift += 7;
      }
      const val = buf[i++];
      out.fill(val, pos, pos + cnt);
      pos += cnt;
    }
    if (pos !== expectedLen) {
      throw new Error(`Decoded length ${pos} != expected ${expectedLen}`);
    }
    self.postMessage({ id, ok: true, buffer: out.buffer }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
