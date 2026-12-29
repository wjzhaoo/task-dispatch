'use strict';

// The network can split a UTF-8 character at any byte. Count the wire bytes
// once and decode only the complete body, before it can reach a transaction.
async function readJson(req, limit = 1024 * 1024, empty = '') {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Error(limit === 32768 ? '请求超过 32 KiB' : 'Request too large');
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks, size));
  return JSON.parse(text || empty);
}

module.exports = { readJson };
