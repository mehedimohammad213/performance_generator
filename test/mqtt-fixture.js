import { createServer } from 'node:net';

function packet(header, payload) {
  const length = [];
  let size = payload.length;
  do {
    const byte = size % 128;
    size = Math.floor(size / 128);
    length.push(byte | (size ? 128 : 0));
  } while (size);
  return Buffer.concat([Buffer.from([header, ...length]), payload]);
}

export function mqttFixture() {
  return createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let topic;
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        let offset = 1;
        let size = 0;
        for (; offset < buffer.length && offset <= 4; offset++) {
          size += (buffer[offset] & 127) * 128 ** (offset - 1);
          if (buffer[offset] < 128) break;
        }
        if (offset === buffer.length) return;
        if (offset > 4) return socket.destroy();
        const end = offset + 1 + size;
        if (buffer.length < end) return;
        const header = buffer[0];
        const payload = buffer.subarray(offset + 1, end);
        buffer = buffer.subarray(end);
        const send = (type, bytes) => socket.write(packet(type, bytes));
        switch (header >> 4) {
          case 1: // CONNECT
            send(0x20, Buffer.from([0, 0]));
            break;
          case 8: { // SUBSCRIBE
            const topicEnd = 4 + payload.readUInt16BE(2);
            topic = payload.toString('utf8', 4, topicEnd);
            send(0x90, Buffer.from([payload[0], payload[1], payload[topicEnd]]));
            break;
          }
          case 3: { // PUBLISH
            const topicEnd = 2 + payload.readUInt16BE(0);
            const qos = (header >> 1) & 3;
            if (qos === 1) send(0x40, payload.subarray(topicEnd, topicEnd + 2));
            if (topic === payload.toString('utf8', 2, topicEnd)) {
              const message = payload.subarray(topicEnd + (qos ? 2 : 0));
              send(0x30, Buffer.concat([payload.subarray(0, topicEnd), message]));
            }
            break;
          }
          case 12: // PINGREQ
            send(0xd0, Buffer.alloc(0));
            break;
          case 14: // DISCONNECT
            return socket.end();
          default:
            return socket.destroy();
        }
      }
    });
  });
}
