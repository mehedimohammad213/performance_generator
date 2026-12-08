import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createH2Server } from 'node:http2';
import { pathToFileURL } from 'node:url';

const html = '<!doctype html><title>Demo store</title><button id="buy">Add to cart</button><p id="status"></p><script>document.querySelector("#buy").onclick = () => document.querySelector("#status").textContent = "Added"</script>';
const demoItemMethods = 'GET, PUT, PATCH, DELETE, HEAD, OPTIONS';

async function respondToDemoItem(req, res, respond, id) {
  if (req.method === 'OPTIONS') return res.writeHead(204, { Allow: demoItemMethods }).end();
  if (req.method === 'DELETE') return res.writeHead(204).end();
  if (req.method === 'GET' || req.method === 'HEAD') return respond(200, { id, name: 'Demo item ' + id, active: true });
  if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return res.writeHead(405, { Allow: demoItemMethods }).end();

  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes <= 4096) chunks.push(chunk);
  }
  if (bytes > 4096) return respond(413, { message: 'Expected a JSON item under 4 KB.' });
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return respond(400, { message: 'Expected a JSON item.' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return respond(400, { message: 'Expected a JSON item.' });
  if (req.method === 'POST') return respond(201, body);
  return respond(200, { ...body, id });
}

export function fixture() {
  let nextJob = 0;
  const jobs = new Map();
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    const demoItem = /^\/demo\/items\/(\d+)$/.exec(path);
    const respond = (status, object) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(object));
    };
    if (demoItem && req.method !== 'POST') {
      await respondToDemoItem(req, res, respond, Number(demoItem[1]));
    } else if (path === '/demo/items' && req.method === 'POST') {
      await respondToDemoItem(req, res, respond);
    } else if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } else if (path === '/session' && req.method === 'POST') {
      respond(200, { token: 'fixture' });
    } else if (path === '/jobs' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer fixture') return respond(401, {});
      req.resume();
      const id = String(++nextJob);
      jobs.set(id, Date.now() + 50);
      setTimeout(() => jobs.delete(id), 60000).unref();
      respond(202, { id });
    } else if (path.startsWith('/jobs/')) {
      const id = path.split('/').pop();
      const ready = jobs.get(id);
      if (ready === undefined) return respond(404, {});
      respond(200, { state: ready <= Date.now() ? 'done' : 'pending' });
    } else if (path === '/upload' && req.method === 'POST') {
      let bytes = 0;
      for await (const chunk of req) bytes += chunk.length;
      respond(200, { bytes });
    } else if (path === '/metrics') {
      respond(200, { memoryBytes: process.memoryUsage().rss, queued: [...jobs.values()].filter((time) => time > Date.now()).length });
    } else if (path === '/ready') {
      respond(200, { ready: true });
    } else {
      respond(404, {});
    }
  });
  server.on('upgrade', (request, socket) => {
    if (request.url !== '/echo' || !request.headers['sec-websocket-key']) return socket.destroy();
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    let buffer = Buffer.alloc(0);
    socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      while (buffer.length >= 6) {
        const opcode = buffer[0] & 15;
        const length = buffer[1] & 127;
        if (length >= 126 || !(buffer[1] & 128)) return socket.destroy();
        if (buffer.length < 6 + length) return;
        const payload = Buffer.from(buffer.subarray(6, 6 + length));
        for (let index = 0; index < length; index++) payload[index] ^= buffer[2 + index % 4];
        buffer = buffer.subarray(6 + length);
        const frame = Buffer.concat([Buffer.from([128 | opcode, length]), payload]);
        if (opcode === 8) return socket.end(frame);
        if (opcode === 1) socket.write(frame);
      }
    });
    socket.on('error', () => socket.destroy());
  });
  return server;
}

export function grpcFixture() {
  const server = createH2Server();
  server.on('stream', async (stream, headers) => {
    if (headers[':path'] !== '/demo.Echo/Send') {
      stream.respond({ ':status': 404 });
      stream.end();
      return;
    }
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    stream.respond({ 'content-type': 'application/grpc' }, { waitForTrailers: true });
    stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
    stream.end(Buffer.concat(chunks));
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  fixture().listen(8080, '127.0.0.1');
  grpcFixture().listen(50051, '127.0.0.1');
  console.log('HTTP/WebSocket fixture on 127.0.0.1:8080 and gRPC fixture on 127.0.0.1:50051');
}
