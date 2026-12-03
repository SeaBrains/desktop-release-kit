#!/usr/bin/env node
// Minimal S3/R2 uploader (AWS SigV4) using only Node's stdlib — no aws-cli or
// SDK, so it runs on a bare self-hosted runner that only has Node. The file is
// read fully into memory: SigV4 signs a sha256 of the entire payload, so the
// body has to be materialized to hash it.
//
// Requests go through node:http(s) rather than fetch: a signed Windows app is
// ~400 MB and takes several minutes to upload from a self-hosted runner, while
// undici's default 300 s header/body timeouts cut exactly that upload short.
// The idle timeout here is per attempt and configurable; network failures are
// retried with backoff; files above the multipart threshold are uploaded in
// independently retryable parts so one dropped connection costs one part
// instead of the whole file.
//
// Env: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
// Args:
//   --file <path>       local file to upload
//   --bucket <name>     R2 bucket
//   --key <key>         object key (path inside bucket)
//   --endpoint <url>    R2 S3 endpoint (https://<acct>.r2.cloudflarestorage.com)
//   [--region auto]     signing region (R2 uses "auto")
//   [--immutable]       send If-None-Match: * (same-content 412 is skipped;
//                       different-content 412 is rejected). Forces a single
//                       PUT: multipart cannot safely express the precondition.
//   [--timeout-ms <n>]  socket idle timeout per attempt (default 15 min)
//   [--attempts <n>]    total attempts for network/5xx failures (default 3)
//   [--retry-delay-ms <n>] first retry delay, doubles on each retry (default 5000)
//   [--multipart-threshold-mb <n>] switch to multipart at this size (default 64)
//   [--part-size-mb <n>]  multipart part size (default 16; S3 requires 5+)
//   [--multipart-concurrency <n>] parts uploaded at once (default 3)

import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 5000;
const DEFAULT_MULTIPART_THRESHOLD_BYTES = 64 * 1024 * 1024;
const DEFAULT_PART_SIZE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MULTIPART_CONCURRENCY = 3;
const EMPTY_PAYLOAD_HASH = createHash("sha256").digest("hex");

const mbToBytes = (mb, { allowZero = false } = {}) => {
  const bytes = Math.floor(Number(mb) * 1024 * 1024);
  if (allowZero && bytes === 0) return 0;
  return Math.max(1, bytes);
};

function parseArgs(argv) {
  const out = {
    region: "auto",
    immutable: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    attempts: DEFAULT_ATTEMPTS,
    retryDelayMs: DEFAULT_RETRY_DELAY_MS,
    multipartThresholdBytes: DEFAULT_MULTIPART_THRESHOLD_BYTES,
    partSizeBytes: DEFAULT_PART_SIZE_BYTES,
    multipartConcurrency: DEFAULT_MULTIPART_CONCURRENCY,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--file") out.file = argv[(i += 1)];
    else if (a === "--bucket") out.bucket = argv[(i += 1)];
    else if (a === "--key") out.key = argv[(i += 1)];
    else if (a === "--endpoint") out.endpoint = argv[(i += 1)];
    else if (a === "--region") out.region = argv[(i += 1)];
    else if (a === "--immutable") out.immutable = true;
    else if (a === "--timeout-ms") out.timeoutMs = Number.parseInt(argv[(i += 1)], 10);
    else if (a === "--attempts") out.attempts = Number.parseInt(argv[(i += 1)], 10);
    else if (a === "--retry-delay-ms") out.retryDelayMs = Number.parseInt(argv[(i += 1)], 10);
    else if (a === "--multipart-threshold-mb") {
      out.multipartThresholdBytes = mbToBytes(argv[(i += 1)], { allowZero: true });
    } else if (a === "--part-size-mb") out.partSizeBytes = mbToBytes(argv[(i += 1)]);
    else if (a === "--multipart-concurrency") {
      out.multipartConcurrency = Number.parseInt(argv[(i += 1)], 10);
    }
  }
  for (const k of ["file", "bucket", "key", "endpoint"]) {
    if (!out[k]) throw new Error(`--${k} is required`);
  }
  for (const [key, label] of [
    ["timeoutMs", "--timeout-ms"],
    ["attempts", "--attempts"],
    ["retryDelayMs", "--retry-delay-ms"],
    ["partSizeBytes", "--part-size-mb"],
  ]) {
    if (!Number.isInteger(out[key]) || out[key] < (key === "retryDelayMs" ? 0 : 1)) {
      throw new Error(`${label} must be a positive integer`);
    }
  }
  if (!Number.isInteger(out.multipartThresholdBytes) || out.multipartThresholdBytes < 0) {
    throw new Error("--multipart-threshold-mb must be a non-negative number");
  }
  if (!Number.isInteger(out.multipartConcurrency) || out.multipartConcurrency < 1) {
    throw new Error("--multipart-concurrency must be at least 1");
  }
  // One gate for every call site: keys are slash-joined plain segments, never
  // traversal or an absolute path. A caller-controlled slug that reached here
  // otherwise addresses arbitrary keys in any same-account bucket.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(out.key) || out.key.includes("..")) {
    throw new Error(`--key has unsafe segments: ${out.key}`);
  }
  return out;
}

const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Encode each path segment but keep the slashes between them.
function encodeKey(key) {
  return key
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
}

// SigV4 canonical encoding: RFC 3986, including the characters encodeURIComponent
// leaves alone.
function uriEncode(value) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalQuery(params) {
  return Object.entries(params)
    .map(([name, value]) => [uriEncode(name), uriEncode(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

function withQuery(url, params) {
  const next = new URL(url);
  next.search = canonicalQuery(params);
  return next;
}

// Sign one request. Re-running this for every attempt refreshes x-amz-date,
// which a retried signed request would otherwise carry stale.
function signedHeaders({
  method,
  url,
  accessKey,
  secretKey,
  region,
  queryParams = {},
  extraSigned = {},
  extraHeaders = {},
  payloadHash,
}) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const service = "s3";
  const signedHeaderValues = {
    host: url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...extraSigned,
  };
  const signedHeaderNames = Object.keys(signedHeaderValues).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${signedHeaderValues[name]}\n`)
    .join("");
  const signedHeaders = signedHeaderNames.join(";");
  const canonicalRequest = [
    method,
    url.pathname,
    canonicalQuery(queryParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(Buffer.from(canonicalRequest)),
  ].join("\n");

  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  return {
    Authorization:
      `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...extraHeaders,
  };
}

// Send one signed request. There is no overall deadline: large uploads may take
// many minutes, so the timeout only fires on a socket that goes idle.
function send({ method, url, headers, body, timeoutMs }) {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.setTimeout(timeoutMs, () => {
      const err = new Error(`R2 request idle for ${timeoutMs} ms`);
      err.code = "ETIMEDOUT";
      req.destroy(err);
    });
    req.on("error", reject);
    req.end(body);
  });
}

function describeError(err) {
  const parts = [err instanceof Error ? err.message : String(err)];
  const code = err && typeof err === "object" ? err.code : undefined;
  if (code) parts.push(`code=${code}`);
  if (err instanceof Error && err.cause instanceof Error) {
    const causeCode = err.cause.code ? ` code=${err.cause.code}` : "";
    parts.push(`cause=${err.cause.message}${causeCode}`);
  }
  return parts.join(" ");
}

// HTTP failures with a definitive answer (403, 404, 412…) are not retried;
// network errors and transient server responses are.
function isRetryable(err) {
  const status = err && typeof err === "object" ? err.status : undefined;
  if (status === undefined) return true;
  return status === 408 || status === 429 || status >= 500;
}

function httpFailure(label, res) {
  const err = new Error(
    `${label} failed: HTTP ${res.status} ${res.body.toString("utf8").slice(0, 300)}`,
  );
  err.status = res.status;
  return err;
}

async function withRetry(args, label, fn) {
  for (let attempt = 1; attempt <= args.attempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!isRetryable(err) || attempt === args.attempts) throw err;
      const delay = args.retryDelayMs * 2 ** (attempt - 1);
      console.warn(
        `[r2] ${label} attempt ${attempt}/${args.attempts} failed: ${describeError(err)}; retrying in ${delay} ms`,
      );
      await sleep(delay);
    }
  }
}

async function getExistingBody({ url, accessKey, secretKey, region, timeoutMs }) {
  const headers = signedHeaders({
    method: "GET",
    url,
    accessKey,
    secretKey,
    region,
    payloadHash: EMPTY_PAYLOAD_HASH,
  });
  const res = await send({ method: "GET", url, headers, body: undefined, timeoutMs });
  if (!res.ok) return null;
  return res.body;
}

async function uploadSingle({ args, url, body, accessKey, secretKey }) {
  const payloadHash = sha256Hex(body);
  const extraSigned = {};
  const extraHeaders = { "content-length": String(body.length) };
  if (args.immutable) {
    extraSigned["if-none-match"] = "*";
    extraHeaders["If-None-Match"] = "*";
  }

  await withRetry(args, "PUT", async () => {
    const headers = signedHeaders({
      method: "PUT",
      url,
      accessKey,
      secretKey,
      region: args.region,
      extraSigned,
      extraHeaders,
      payloadHash,
    });
    const res = await send({
      method: "PUT",
      url,
      headers,
      body,
      timeoutMs: args.timeoutMs,
    });
    if (res.ok) return;

    if (args.immutable && res.status === 412) {
      const existing = await getExistingBody({
        url,
        accessKey,
        secretKey,
        region: args.region,
        timeoutMs: args.timeoutMs,
      });
      if (existing && sha256Hex(existing) === payloadHash) {
        console.warn(`[r2] ${args.key} already exists with identical content, skipping`);
        return;
      }
      const rejected = new Error(`R2 PUT rejected (If-None-Match): ${args.key} already exists`);
      rejected.status = 412;
      throw rejected;
    }
    throw httpFailure("R2 PUT", res);
  });
}

function escapeXml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function createMultipartUpload({ args, url, accessKey, secretKey }) {
  const createUrl = withQuery(url, { uploads: "" });
  const headers = signedHeaders({
    method: "POST",
    url: createUrl,
    accessKey,
    secretKey,
    region: args.region,
    queryParams: { uploads: "" },
    payloadHash: EMPTY_PAYLOAD_HASH,
    extraHeaders: { "content-length": "0" },
  });
  const res = await send({
    method: "POST",
    url: createUrl,
    headers,
    body: undefined,
    timeoutMs: args.timeoutMs,
  });
  if (!res.ok) throw httpFailure("CreateMultipartUpload", res);
  const match = /<UploadId>([^<]+)<\/UploadId>/.exec(res.body.toString("utf8"));
  if (!match) throw new Error("CreateMultipartUpload response has no UploadId");
  return match[1];
}

async function uploadPart({ args, url, uploadId, number, body, accessKey, secretKey }) {
  const params = { partNumber: String(number), uploadId };
  const partUrl = withQuery(url, params);
  const payloadHash = sha256Hex(body);
  const headers = signedHeaders({
    method: "PUT",
    url: partUrl,
    accessKey,
    secretKey,
    region: args.region,
    queryParams: params,
    payloadHash,
    extraHeaders: { "content-length": String(body.length) },
  });
  const res = await send({
    method: "PUT",
    url: partUrl,
    headers,
    body,
    timeoutMs: args.timeoutMs,
  });
  if (!res.ok) throw httpFailure(`UploadPart ${number}`, res);
  const etag = res.headers.etag;
  if (!etag) throw new Error(`UploadPart ${number} response has no ETag`);
  return etag;
}

async function completeMultipartUpload({ args, url, uploadId, parts, accessKey, secretKey }) {
  const params = { uploadId };
  const completeUrl = withQuery(url, params);
  const xml = Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?>' +
      "<CompleteMultipartUpload>" +
      parts
        .map(
          (part) =>
            `<Part><PartNumber>${part.number}</PartNumber><ETag>${escapeXml(part.etag)}</ETag></Part>`,
        )
        .join("") +
      "</CompleteMultipartUpload>",
  );
  const payloadHash = sha256Hex(xml);
  const headers = signedHeaders({
    method: "POST",
    url: completeUrl,
    accessKey,
    secretKey,
    region: args.region,
    queryParams: params,
    payloadHash,
    extraHeaders: {
      "content-length": String(xml.length),
      "content-type": "application/xml",
    },
  });
  const res = await send({
    method: "POST",
    url: completeUrl,
    headers,
    body: xml,
    timeoutMs: args.timeoutMs,
  });
  if (!res.ok) throw httpFailure("CompleteMultipartUpload", res);
  // S3-compatible services can answer 200 with an error document.
  const text = res.body.toString("utf8");
  if (/<Error>/.test(text)) {
    const err = new Error(`CompleteMultipartUpload failed: ${text.slice(0, 300)}`);
    err.status = 500;
    throw err;
  }
}

async function abortMultipartUpload({ args, url, uploadId, accessKey, secretKey }) {
  const params = { uploadId };
  const abortUrl = withQuery(url, params);
  const headers = signedHeaders({
    method: "DELETE",
    url: abortUrl,
    accessKey,
    secretKey,
    region: args.region,
    queryParams: params,
    payloadHash: EMPTY_PAYLOAD_HASH,
  });
  await send({
    method: "DELETE",
    url: abortUrl,
    headers,
    body: undefined,
    timeoutMs: args.timeoutMs,
  });
}

async function uploadMultipart({ args, url, body, accessKey, secretKey }) {
  const partCount = Math.ceil(body.length / args.partSizeBytes);
  console.log(
    `[r2] multipart upload: ${partCount} parts x ${args.partSizeBytes} bytes, concurrency ${args.multipartConcurrency}`,
  );

  const uploadId = await withRetry(
    args,
    "CreateMultipartUpload",
    () => createMultipartUpload({ args, url, accessKey, secretKey }),
  );

  try {
    const parts = new Array(partCount);
    let nextPart = 1;
    const worker = async () => {
      for (;;) {
        const number = nextPart;
        nextPart += 1;
        if (number > partCount) return;
        const start = (number - 1) * args.partSizeBytes;
        const chunk = body.subarray(start, Math.min(start + args.partSizeBytes, body.length));
        const etag = await withRetry(args, `UploadPart ${number}`, () =>
          uploadPart({ args, url, uploadId, number, body: chunk, accessKey, secretKey }),
        );
        parts[number - 1] = { number, etag };
      }
    };
    const workers = Array.from(
      { length: Math.min(args.multipartConcurrency, partCount) },
      worker,
    );
    await Promise.all(workers);

    await withRetry(args, "CompleteMultipartUpload", () =>
      completeMultipartUpload({ args, url, uploadId, parts, accessKey, secretKey }),
    );
  } catch (err) {
    await abortMultipartUpload({ args, url, uploadId, accessKey, secretKey }).catch((abortErr) => {
      console.warn(`[r2] abort multipart upload failed: ${describeError(abortErr)}`);
    });
    throw err;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const accessKey = process.env.AWS_ACCESS_KEY_ID;
  const secretKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (!accessKey || !secretKey) {
    throw new Error("AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY env vars are required");
  }

  const body = await readFile(args.file);
  const url = new URL(`${args.endpoint.replace(/\/$/, "")}/${args.bucket}/${encodeKey(args.key)}`);

  console.log(`[r2] uploading ${args.key} (${body.length} bytes)`);
  const useMultipart =
    !args.immutable &&
    body.length > args.partSizeBytes &&
    body.length >= args.multipartThresholdBytes;
  if (useMultipart) {
    await uploadMultipart({ args, url, body, accessKey, secretKey });
  } else {
    await uploadSingle({ args, url, body, accessKey, secretKey });
  }
  console.log(`[r2] uploaded ${args.key} (${body.length} bytes)`);
}

main().catch((err) => {
  console.error(`::error ::${describeError(err)}`);
  process.exit(1);
});
