import { createHash, createHmac } from "node:crypto";

export interface S3StorageConfig {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

interface S3PutInput extends S3StorageConfig {
  readonly key: string;
  readonly contentType: string;
  readonly body: Uint8Array;
  readonly now: Date;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: string | Uint8Array, data: string) {
  return createHmac("sha256", key).update(data).digest();
}

// AWS encodes all but RFC 3986 unreserved bytes within each path segment.
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Path-style PUT with an explicit payload digest for S3 and R2. */
export function signS3PutRequest(input: S3PutInput) {
  const { endpoint, bucket, key, region, accessKeyId, secretAccessKey, now } = input;
  if (
    !key ||
    key.startsWith("/") ||
    key.includes("\\") ||
    /\p{Cc}/u.test(key) ||
    key.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new Error("Invalid S3 object key");
  }

  const url = URL.parse(endpoint);
  if (
    !url ||
    url.username ||
    url.password ||
    endpoint.includes("?") ||
    endpoint.includes("#") ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    ) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(bucket) ||
    !/^[a-zA-Z0-9-]+$/.test(region) ||
    !/^[a-zA-Z0-9_-]+$/.test(accessKeyId) ||
    !secretAccessKey
  ) {
    throw new Error("Invalid S3 configuration");
  }
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${bucket}/${key.split("/").map(encodeSegment).join("/")}`;

  const contentType = input.contentType.trim().replace(/[ \t]+/g, " ");
  if (!contentType || /\p{Cc}/u.test(contentType)) throw new Error("Invalid S3 content type");
  const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = timestamp.slice(0, 8);
  const payloadHash = sha256(input.body);
  const headers = {
    "content-type": contentType,
    host: url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": timestamp,
  };
  const signedHeaders = Object.keys(headers).join(";");
  const canonicalHeaders = Object.entries(headers)
    .map(([name, value]) => `${name}:${value}\n`)
    .join("");
  const canonical = ["PUT", url.pathname, "", canonicalHeaders, signedHeaders, payloadHash].join(
    "\n",
  );
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", timestamp, scope, sha256(canonical)].join("\n");
  const dateKey = hmac(`AWS4${secretAccessKey}`, date);
  const signingKey = hmac(hmac(hmac(dateKey, region), "s3"), "aws4_request");
  const signature = hmac(signingKey, toSign).toString("hex");
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url: url.href, headers: { ...headers, authorization } };
}

export interface S3GetInput extends S3StorageConfig {
  readonly key: string;
  readonly now: Date;
}

/** Path-style GET with empty-payload digest for reading stored media blobs from S3/R2. */
export function signS3GetRequest(input: S3GetInput) {
  const { endpoint, bucket, key, region, accessKeyId, secretAccessKey, now } = input;
  if (
    !key ||
    key.startsWith("/") ||
    key.includes("\\") ||
    /\p{Cc}/u.test(key) ||
    key.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new Error("Invalid S3 object key");
  }

  const url = URL.parse(endpoint);
  if (
    !url ||
    url.username ||
    url.password ||
    endpoint.includes("?") ||
    endpoint.includes("#") ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    ) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(bucket) ||
    !/^[a-zA-Z0-9-]+$/.test(region) ||
    !/^[a-zA-Z0-9_-]+$/.test(accessKeyId) ||
    !secretAccessKey
  ) {
    throw new Error("Invalid S3 configuration");
  }
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${bucket}/${key.split("/").map(encodeSegment).join("/")}`;

  const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = timestamp.slice(0, 8);
  const payloadHash = sha256("");
  const headers = {
    host: url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": timestamp,
  };
  const signedHeaders = Object.keys(headers).join(";");
  const canonicalHeaders = Object.entries(headers)
    .map(([name, value]) => `${name}:${value}\n`)
    .join("");
  const canonical = ["GET", url.pathname, "", canonicalHeaders, signedHeaders, payloadHash].join(
    "\n",
  );
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", timestamp, scope, sha256(canonical)].join("\n");
  const dateKey = hmac(`AWS4${secretAccessKey}`, date);
  const signingKey = hmac(hmac(hmac(dateKey, region), "s3"), "aws4_request");
  const signature = hmac(signingKey, toSign).toString("hex");
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url: url.href, headers: { ...headers, authorization } };
}
