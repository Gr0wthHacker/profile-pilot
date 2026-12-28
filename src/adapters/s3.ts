import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { StorageAdapter } from "./types.js";

/** Any S3-compatible bucket (AWS S3, Cloudflare R2, Backblaze B2). The bucket stays private; Google gets presigned links. */
export class S3Storage implements StorageAdapter {
  private client: S3Client;

  constructor(
    private bucket: string,
    opts: { region: string; endpoint?: string; accessKeyId: string; secretAccessKey: string },
    /** How long a transfer may go without a byte. */
    silentMs = 20_000,
  ) {
    this.client = new S3Client({
      region: opts.region,
      endpoint: opts.endpoint,
      forcePathStyle: Boolean(opts.endpoint),
      // The SDK adds checksum headers of its own to every upload by default, and R2's S3 page doesn't list them as supported.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      // The SDK waits forever by default, which would hold a job slot (and the owner's photo) forever too.
      requestHandler: { connectionTimeout: 5000, requestTimeout: 20_000, socketTimeout: silentMs, throwOnRequestTimeout: true },
      credentials: { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey },
    });
  }

  async put(key: string, data: Buffer, contentType: string) {
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data, ContentType: contentType }));
  }

  async get(key: string) {
    const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!r.Body) throw new Error(`Empty object ${key}`);
    return Buffer.from(await r.Body.transformToByteArray());
  }

  async signedUrl(key: string, ttlSeconds: number) {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: ttlSeconds });
  }

  async delete(key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}
