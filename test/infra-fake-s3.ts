import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** A tiny S3 with R2's rules on parts (5 MiB at least, all but the last the same size), so the real AWS client can be tested. */
export async function startFakeS3(port = 0): Promise<{ url: string; objects: Map<string, Buffer>; requests: string[]; uploads: Map<string, Map<number, Buffer>>; failNext: { match?: RegExp }; close: () => Promise<void> }> {
  const objects = new Map<string, Buffer>();
  const uploads = new Map<string, Map<number, Buffer>>();
  const requests: string[] = [];
  const failNext: { match?: RegExp } = {};
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url!, "http://x");
      const key = decodeURIComponent(u.pathname.split("/").slice(2).join("/"));
      const line = `${req.method} ${u.pathname}${u.search}`;
      requests.push(line);
      const xml = (status: number, x: string, headers: Record<string, string> = {}) => void res.writeHead(status, { "content-type": "application/xml", ...headers }).end(x);
      const refuse = (code: string, status = 400) => xml(status, `<Error><Code>${code}</Code><Message>${code}</Message></Error>`);
      if (failNext.match?.test(line)) return refuse("AccessDenied", 403);
      if (Object.keys(req.headers).some((h) => h.startsWith("x-amz-checksum") || h === "x-amz-sdk-checksum-algorithm")) return refuse("NotImplemented", 501);
      const uploadId = u.searchParams.get("uploadId");
      const etag = (b: Buffer) => `"${createHash("md5").update(b).digest("hex")}"`;
      if (req.method === "POST" && u.searchParams.has("uploads")) {
        const id = randomUUID();
        uploads.set(id, new Map());
        return xml(200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      if (req.method === "PUT" && uploadId) {
        uploads.get(uploadId)!.set(Number(u.searchParams.get("partNumber")), body);
        return xml(200, "", { etag: etag(body) });
      }
      if (req.method === "POST" && uploadId) {
        const parts = [...uploads.get(uploadId)!].sort((a, b) => a[0] - b[0]).map((p) => p[1]);
        const all = parts.slice(0, -1);
        if (all.some((p) => p.length < 5 * 1024 * 1024 || p.length !== all[0]!.length)) return refuse("InvalidPart");
        objects.set(key, Buffer.concat(parts));
        uploads.delete(uploadId);
        return xml(200, `<CompleteMultipartUploadResult><Key>${key}</Key></CompleteMultipartUploadResult>`);
      }
      if (req.method === "PUT") {
        objects.set(key, body);
        return xml(200, "", { etag: etag(body) });
      }
      if (req.method === "DELETE") {
        if (uploadId) uploads.delete(uploadId);
        else objects.delete(key);
        return void res.writeHead(204).end();
      }
      if (u.searchParams.has("list-type")) {
        const prefix = u.searchParams.get("prefix") ?? "";
        const names = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        // Two a page, so paging is tested too.
        const from = Number(u.searchParams.get("continuation-token") ?? 0);
        const more = from + 2 < names.length;
        return xml(200, `<ListBucketResult>${names.slice(from, from + 2).map((n) => `<Contents><Key>${n}</Key></Contents>`).join("")}<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ""}</ListBucketResult>`);
      }
      const o = objects.get(key);
      if (!o) return refuse("NoSuchKey", 404);
      res.writeHead(200, { "content-length": String(o.length), "content-type": "application/octet-stream" }).end(o);
    });
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, objects, requests, uploads, failNext, close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))) };
}
