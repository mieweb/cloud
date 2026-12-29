import { once } from 'node:events';
import { createServer } from 'node:http';

import { createS3Bucket } from '../src/os/adapters/r2-s3.mjs';

// Exercise the SDK's serialization too. For example, passing an array as the
// Key of DeleteObject can produce a successful DELETE for a single wrong key.
export async function s3(t, ...replies) {
  const respond = typeof replies[0] === 'function' ? replies[0] : () => replies.shift();
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = {
      method: req.method,
      url: new URL(req.url, 'http://localhost'),
      headers: req.headers,
      body: Buffer.concat(chunks).toString(),
    };
    requests.push(request);
    const { status = 200, headers, body } = respond(request) ?? { status: 400 };
    res.writeHead(status, { 'content-type': 'application/xml', ...headers });
    res.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const bucket = await createS3Bucket({
    endpoint: `http://127.0.0.1:${server.address().port}`,
    bucket: 'test',
    accessKeyId: 'test',
    secretAccessKey: 'test',
    createIfMissing: false,
  });
  return { bucket, requests };
}
