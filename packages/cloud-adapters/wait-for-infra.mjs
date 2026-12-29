import { pathToFileURL } from 'node:url';

// Compose only checks container startup for the two images without health probes.
export const minioEndpoint = 'http://localhost:9000';

export async function waitForInfra() {
  await Promise.all([
    waitForUrl('http://localhost:8080/health', 30_000, 'libSQL'),
    waitForUrl(`${minioEndpoint}/minio/health/ready`, 30_000, 'MinIO'),
  ]);
}

async function waitForUrl(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      await res.body?.cancel();
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timed out waiting for ${label} at ${url}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await waitForInfra();
  console.log('libSQL and MinIO are ready.');
}
