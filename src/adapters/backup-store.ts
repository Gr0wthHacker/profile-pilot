import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client, UploadPartCommand } from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";
import type { BackupStore } from "./types.js";

const PREFIX = "backups/";
/** S3 and R2 want at least 5 MiB a part, and R2 wants every part but the last the same size. One part is in memory at a time. */
const PART_BYTES = 5 * 1024 * 1024;

/** Where database copies go: any S3-compatible bucket, ideally with a key of its own that nothing else uses. */
export class S3BackupStore implements BackupStore {
  private client: S3Client;

  constructor(
    private bucket: string,
    opts: { region: string; endpoint?: string; accessKeyId: string; secretAccessKey: string },
  ) {
    this.client = new S3Client({
      region: opts.region,
      endpoint: opts.endpoint,
      forcePathStyle: Boolean(opts.endpoint),
      // R2's S3 page doesn't list the SDK's own checksum headers as supported. We read every copy back and check it anyway.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      requestHandler: { connectionTimeout: 5000, requestTimeout: 120_000, socketTimeout: 120_000, throwOnRequestTimeout: true },
      credentials: { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey },
    });
  }

  async put(name: string, data: AsyncIterable<Buffer>): Promise<number> {
    const at = { Bucket: this.bucket, Key: PREFIX + name };
    let uploadId: string | undefined;
    const parts: Array<{ ETag?: string; PartNumber: number }> = [];
    let total = 0;
    const send = async (body: Buffer) => {
      uploadId ??= (await this.client.send(new CreateMultipartUploadCommand({ ...at, ContentType: "application/octet-stream" }))).UploadId;
      const PartNumber = parts.length + 1;
      const r = await this.client.send(new UploadPartCommand({ ...at, UploadId: uploadId, PartNumber, Body: body }));
      parts.push({ ETag: r.ETag, PartNumber });
    };
    try {
      let held: Buffer[] = [];
      let size = 0;
      for await (const chunk of data) {
        held.push(chunk);
        size += chunk.length;
        total += chunk.length;
        if (size < PART_BYTES) continue;
        let all = Buffer.concat(held);
        for (; all.length >= PART_BYTES; all = all.subarray(PART_BYTES)) await send(all.subarray(0, PART_BYTES));
        held = [Buffer.from(all)];
        size = all.length;
      }
      const rest = Buffer.concat(held);
      if (!uploadId) await this.client.send(new PutObjectCommand({ ...at, Body: rest, ContentType: "application/octet-stream" }));
      else {
        if (rest.length) await send(rest);
        await this.client.send(new CompleteMultipartUploadCommand({ ...at, UploadId: uploadId, MultipartUpload: { Parts: parts } }));
      }
      return total;
    } catch (e) {
      // Parts of an upload that never finished are billed until they go. R2 drops them after 7 days by itself.
      if (uploadId) await this.client.send(new AbortMultipartUploadCommand({ ...at, UploadId: uploadId })).catch(() => undefined);
      throw e;
    }
  }

  async get(name: string): Promise<Readable> {
    const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: PREFIX + name }));
    if (!r.Body) throw new Error("empty database copy");
    return r.Body as Readable;
  }

  async list(): Promise<string[]> {
    const out: string[] = [];
    let token: string | undefined;
    do {
      const r = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: PREFIX, ContinuationToken: token }));
      for (const o of r.Contents ?? []) if (o.Key) out.push(o.Key.slice(PREFIX.length));
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return out.sort();
  }

  async delete(name: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: PREFIX + name }));
  }
}
