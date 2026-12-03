import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./r2-put.mjs", import.meta.url));

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function runPut(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        AWS_ACCESS_KEY_ID: "test-id",
        AWS_SECRET_ACCESS_KEY: "test-secret",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function putOnce({ immutable }) {
  const dir = await mkdtemp(join(tmpdir(), "r2-put-"));
  const file = join(dir, "payload.bin");
  await writeFile(file, "hello");
  let captured;
  const server = createServer((req, res) => {
    captured = { method: req.method, headers: { ...req.headers } };
    res.writeHead(200);
    res.end();
  });
  try {
    const port = await listen(server);
    const args = [
      script,
      "--file",
      file,
      "--bucket",
      "bucket",
      "--key",
      "slug/1.0.0/file.bin",
      "--endpoint",
      `http://127.0.0.1:${port}`,
    ];
    if (immutable) args.push("--immutable");
    const result = await runPut(args);
    if (result.status !== 0) {
      throw new Error(result.stderr || `exit ${result.status}`);
    }
    if (!captured) {
      throw new Error("r2-put did not issue a request");
    }
    return captured;
  } finally {
    await close(server);
    await rm(dir, { force: true, recursive: true });
  }
}

test("r2-put --immutable sends If-None-Match: *", async () => {
  const captured = await putOnce({ immutable: true });
  assert.equal(captured.method, "PUT");
  assert.equal(captured.headers["if-none-match"], "*");
});

test("r2-put without --immutable omits If-None-Match", async () => {
  const captured = await putOnce({ immutable: false });
  assert.equal(captured.method, "PUT");
  assert.equal(captured.headers["if-none-match"], undefined);
});

async function putImmutableWithExisting({ localBody, existingBody }) {
  const dir = await mkdtemp(join(tmpdir(), "r2-put-"));
  const file = join(dir, "payload.bin");
  await writeFile(file, localBody);
  const methods = [];
  const server = createServer((req, res) => {
    methods.push(req.method);
    if (req.method === "PUT") {
      res.writeHead(412);
      res.end("Precondition Failed");
      return;
    }
    if (req.method === "GET") {
      res.writeHead(200);
      res.end(existingBody);
      return;
    }
    res.writeHead(405);
    res.end();
  });
  try {
    const port = await listen(server);
    return await runPut([
      script,
      "--file",
      file,
      "--bucket",
      "bucket",
      "--key",
      "slug/1.0.0/file.bin",
      "--endpoint",
      `http://127.0.0.1:${port}`,
      "--immutable",
    ]);
  } finally {
    await close(server);
    await rm(dir, { force: true, recursive: true });
  }
}

test("r2-put --immutable skips 412 when existing content matches", async () => {
  const result = await putImmutableWithExisting({
    localBody: "hello",
    existingBody: "hello",
  });
  assert.equal(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /already exists with identical content, skipping/);
});

test("r2-put --immutable fails 412 when existing content differs", async () => {
  const result = await putImmutableWithExisting({
    localBody: "hello",
    existingBody: "other",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /already exists/);
});

test("r2-put rejects keys with traversal or unsafe segments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r2-put-"));
  const file = join(dir, "payload.bin");
  await writeFile(file, "hello");
  try {
    for (const key of ["../../etc/passwd", "/absolute/path", "a/../b", "has space", ".."]) {
      const result = await runPut([
        script,
        "--file",
        file,
        "--bucket",
        "bucket",
        "--key",
        key,
        "--endpoint",
        "http://127.0.0.1:1",
      ]);
      assert.equal(result.status, 1, `key ${JSON.stringify(key)} must be rejected`);
      assert.match(result.stderr, /unsafe segments/);
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("r2-put reports an idle timeout with its code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r2-put-"));
  const file = join(dir, "payload.bin");
  await writeFile(file, "hello");
  const server = createServer(() => {});
  try {
    const port = await listen(server);
    const result = await runPut([
      script,
      "--file",
      file,
      "--bucket",
      "bucket",
      "--key",
      "slug/1.0.0/file.bin",
      "--endpoint",
      `http://127.0.0.1:${port}`,
      "--timeout-ms",
      "100",
      "--attempts",
      "1",
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /code=ETIMEDOUT/);
  } finally {
    server.closeAllConnections?.();
    await close(server);
    await rm(dir, { force: true, recursive: true });
  }
});

test("r2-put retries a 5xx and succeeds on the next attempt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r2-put-"));
  const file = join(dir, "payload.bin");
  await writeFile(file, "hello");
  let attempts = 0;
  const server = createServer((req, res) => {
    attempts += 1;
    req.resume();
    if (attempts === 1) {
      res.writeHead(500);
      res.end("upstream unavailable");
      return;
    }
    res.writeHead(200);
    res.end();
  });
  try {
    const port = await listen(server);
    const result = await runPut([
      script,
      "--file",
      file,
      "--bucket",
      "bucket",
      "--key",
      "slug/1.0.0/file.bin",
      "--endpoint",
      `http://127.0.0.1:${port}`,
      "--retry-delay-ms",
      "10",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(attempts, 2);
    assert.match(result.stderr, /attempt 1\/3 failed: .*HTTP 500/);
    assert.match(result.stdout, /\[r2\] uploaded/);
  } finally {
    await close(server);
    await rm(dir, { force: true, recursive: true });
  }
});

test("r2-put prints the socket error code when the connection is reset", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r2-put-"));
  const file = join(dir, "payload.bin");
  await writeFile(file, "hello");
  const server = createServer((req) => {
    req.socket.destroy();
  });
  try {
    const port = await listen(server);
    const result = await runPut([
      script,
      "--file",
      file,
      "--bucket",
      "bucket",
      "--key",
      "slug/1.0.0/file.bin",
      "--endpoint",
      `http://127.0.0.1:${port}`,
      "--attempts",
      "1",
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /code=(ECONNRESET|EPIPE)/);
  } finally {
    await close(server);
    await rm(dir, { force: true, recursive: true });
  }
});

function recordRequests(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, url, body });
      handler(req, res, url, body);
    });
  });
  return { server, requests };
}

test("r2-put uploads large files in independently retryable multipart parts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r2-put-"));
  const file = join(dir, "payload.bin");
  const payload = Buffer.alloc(3000, "x");
  await writeFile(file, payload);
  const { server, requests } = recordRequests((req, res, url) => {
    const partNumber = url.searchParams.get("partNumber");
    if (req.method === "POST" && url.searchParams.has("uploads")) {
      res.writeHead(200);
      res.end(
        "<InitiateMultipartUploadResult><UploadId>upload-123</UploadId></InitiateMultipartUploadResult>",
      );
    } else if (req.method === "PUT" && partNumber !== null) {
      res.writeHead(200, { ETag: `"etag-${partNumber}"` });
      res.end();
    } else if (req.method === "POST" && url.searchParams.has("uploadId")) {
      res.writeHead(200);
      res.end("<CompleteMultipartUploadResult/>");
    } else {
      res.writeHead(400);
      res.end("unexpected request");
    }
  });
  try {
    const port = await listen(server);
    const result = await runPut([
      script,
      "--file",
      file,
      "--bucket",
      "bucket",
      "--key",
      "slug/1.0.0/file.bin",
      "--endpoint",
      `http://127.0.0.1:${port}`,
      "--multipart-threshold-mb",
      "0",
      "--part-size-mb",
      "0.001",
    ]);
    assert.equal(result.status, 0, result.stderr);

    const creates = requests.filter(
      (r) => r.method === "POST" && r.url.searchParams.has("uploads"),
    );
    const parts = requests.filter((r) => r.method === "PUT");
    const completes = requests.filter(
      (r) => r.method === "POST" && r.url.searchParams.has("uploadId"),
    );
    assert.equal(creates.length, 1);
    assert.equal(parts.length, 3);
    assert.deepEqual(
      parts.map((p) => p.url.searchParams.get("partNumber")).sort(),
      ["1", "2", "3"],
    );
    assert.equal(parts.every((p) => p.url.searchParams.get("uploadId") === "upload-123"), true);
    assert.equal(parts.reduce((sum, p) => sum + p.body.length, 0), payload.length);
    assert.equal(completes.length, 1);
    assert.equal(completes[0].url.searchParams.get("uploadId"), "upload-123");
    const completeBody = completes[0].body.toString("utf8");
    for (const number of [1, 2, 3]) {
      assert.match(completeBody, new RegExp(`<PartNumber>${number}</PartNumber>`));
    }
    assert.match(result.stdout, /\[r2\] multipart upload: 3 parts/);
  } finally {
    await close(server);
    await rm(dir, { force: true, recursive: true });
  }
});

test("r2-put aborts the multipart upload when a part fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r2-put-"));
  const file = join(dir, "payload.bin");
  await writeFile(file, Buffer.alloc(3000, "x"));
  const { server, requests } = recordRequests((req, res, url) => {
    if (req.method === "POST" && url.searchParams.has("uploads")) {
      res.writeHead(200);
      res.end(
        "<InitiateMultipartUploadResult><UploadId>upload-123</UploadId></InitiateMultipartUploadResult>",
      );
    } else if (req.method === "PUT") {
      res.writeHead(500);
      res.end("part rejected");
    } else if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
    } else {
      res.writeHead(400);
      res.end("unexpected request");
    }
  });
  try {
    const port = await listen(server);
    const result = await runPut([
      script,
      "--file",
      file,
      "--bucket",
      "bucket",
      "--key",
      "slug/1.0.0/file.bin",
      "--endpoint",
      `http://127.0.0.1:${port}`,
      "--multipart-threshold-mb",
      "0",
      "--part-size-mb",
      "0.001",
      "--attempts",
      "1",
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /UploadPart \d+ failed: HTTP 500/);
    const aborts = requests.filter(
      (r) => r.method === "DELETE" && r.url.searchParams.get("uploadId") === "upload-123",
    );
    assert.equal(aborts.length, 1);
  } finally {
    await close(server);
    await rm(dir, { force: true, recursive: true });
  }
});

test("r2-put --immutable keeps a single PUT even above the multipart threshold", async () => {
  const dir = await mkdtemp(join(tmpdir(), "r2-put-"));
  const file = join(dir, "payload.bin");
  await writeFile(file, Buffer.alloc(3000, "x"));
  const { server, requests } = recordRequests((_req, res) => {
    res.writeHead(200);
    res.end();
  });
  try {
    const port = await listen(server);
    const result = await runPut([
      script,
      "--file",
      file,
      "--bucket",
      "bucket",
      "--key",
      "slug/1.0.0/file.bin",
      "--endpoint",
      `http://127.0.0.1:${port}`,
      "--multipart-threshold-mb",
      "0",
      "--part-size-mb",
      "0.001",
      "--immutable",
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "PUT");
    assert.equal(requests[0].url.searchParams.has("uploads"), false);
  } finally {
    await close(server);
    await rm(dir, { force: true, recursive: true });
  }
});
