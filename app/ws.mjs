// 最小的 WebSocket 服务端实现（RFC 6455），不依赖第三方包
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 16 * 1024 * 1024;

function frame(op, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | op, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | op;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | op;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.destroy();
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  socket.setNoDelay(true);

  const ws = new EventEmitter();
  let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let frags = [];
  let fragOp = 0;
  let closed = false;

  const finishClose = () => {
    if (closed) return;
    closed = true;
    ws.emit('close');
  };

  ws.send = (data, binary = false) => {
    if (closed || socket.destroyed) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    socket.write(frame(binary ? 2 : 1, payload));
  };

  ws.close = (code = 1000) => {
    if (closed) return;
    try {
      const b = Buffer.alloc(2);
      b.writeUInt16BE(code);
      socket.write(frame(8, b));
      socket.end();
    } catch {}
    finishClose();
  };

  const parse = () => {
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return ws.close(1009);
        len = Number(big);
        off = 10;
      }
      const maskOff = off;
      if (masked) off += 4;
      if (buf.length < off + len) return;
      let payload = buf.subarray(off, off + len);
      if (masked) {
        const mask = buf.subarray(maskOff, maskOff + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      buf = buf.subarray(off + len);

      if (op === 8) return ws.close();
      if (op === 9) {
        if (!socket.destroyed) socket.write(frame(10, payload));
        continue;
      }
      if (op === 10) continue;
      if (op === 0) {
        frags.push(payload);
        if (fin) {
          const all = Buffer.concat(frags);
          frags = [];
          ws.emit('message', fragOp === 1 ? all.toString('utf8') : all, fragOp === 2);
        }
        continue;
      }
      if (op === 1 || op === 2) {
        if (fin) ws.emit('message', op === 1 ? payload.toString('utf8') : payload, op === 2);
        else {
          frags = [payload];
          fragOp = op;
        }
        continue;
      }
      return ws.close(1002);
    }
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > MAX_MESSAGE + 16) return ws.close(1009);
    parse();
  });
  socket.on('close', finishClose);
  socket.on('end', finishClose);
  socket.on('error', finishClose);
  if (buf.length) setImmediate(parse);
  return ws;
}
