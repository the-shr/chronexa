'use strict';
class ByteCache extends Map {
  constructor(maxBytes, maxItems) { super(); this.maxBytes = maxBytes; this.maxItems = maxItems; this.bytes = 0; }
  set(key, value) {
    this.delete(key);
    const size = Buffer.byteLength(value || '');
    if (size > this.maxBytes) return this;
    while (this.size && (this.bytes + size > this.maxBytes || this.size >= this.maxItems)) this.delete(this.keys().next().value);
    super.set(key, value); this.bytes += size; return this;
  }
  delete(key) { if (!this.has(key)) return false; this.bytes -= Buffer.byteLength(super.get(key) || ''); return super.delete(key); }
  clear() { super.clear(); this.bytes = 0; }
}
module.exports = { ByteCache };
