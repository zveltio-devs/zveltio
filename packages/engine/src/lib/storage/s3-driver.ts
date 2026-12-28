/**
 * S3 storage driver — the existing aws4fetch path, unchanged in behaviour and
 * consolidated out of routes/storage.ts + routes/media.ts (both had their own
 * copy of `getAws()` / `s3Url()`). aws4fetch is a ~3KB fetch signer vs ~50MB for
 * the AWS SDK v3.
 */

import { AwsClient } from 'aws4fetch';
import { isInternalAddress, storageConfig } from './config.js';
import {
  assertPublicKey,
  type PutOptions,
  type ServeOverride,
  type StorageDriver,
  type StorageObject,
} from './driver.js';
import { engineFileUrl, signedEngineFileUrl } from './local-driver.js';

export class S3Driver implements StorageDriver {
  readonly kind = 's3' as const;

  isConfigured(): boolean {
    return Boolean(storageConfig().s3.endpoint);
  }

  // Built per-call from the resolved config (cheap) so a settings change is
  // picked up without recreating the driver.
  private client(retries?: number): AwsClient {
    const { accessKey, secretKey, region } = storageConfig().s3;
    return new AwsClient({
      accessKeyId: accessKey,
      secretAccessKey: secretKey,
      region: region || 'us-east-1',
      service: 's3',
      retries,
    });
  }

  private url(key: string): string {
    const { endpoint, bucket } = storageConfig().s3;
    return `${endpoint.replace(/\/$/, '')}/${bucket}/${key}`;
  }

  async put(key: string, bytes: Uint8Array, opts?: PutOptions): Promise<void> {
    const res = await this.client().fetch(this.url(key), {
      method: 'PUT',
      body: bytes as unknown as BodyInit,
      headers: {
        'Content-Type': opts?.contentType || 'application/octet-stream',
        'Content-Length': String(bytes.length),
        ...(opts?.contentDisposition ? { 'Content-Disposition': opts.contentDisposition } : {}),
      },
    });
    if (!res.ok) throw new Error(`S3 PUT failed: ${res.status}`);
  }

  async get(key: string): Promise<StorageObject | null> {
    const res = await this.client().fetch(this.url(key), { method: 'GET' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3 GET failed: ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      bytes,
      contentType: res.headers.get('content-type') || 'application/octet-stream',
      size: bytes.length,
    };
  }

  async delete(key: string): Promise<void> {
    const res = await this.client().fetch(this.url(key), { method: 'DELETE' });
    // 404/204 both mean "the object is gone"; anything else is a real failure
    // and must not be reported to the caller as a successful delete.
    if (!res.ok && res.status !== 404) throw new Error(`S3 DELETE failed: ${res.status}`);
  }

  async beginParts(key: string, opts?: PutOptions): Promise<string> {
    const res = await this.client().fetch(`${this.url(key)}?uploads=`, {
      method: 'POST',
      headers: {
        'Content-Type': opts?.contentType || 'application/octet-stream',
        ...(opts?.contentDisposition ? { 'Content-Disposition': opts.contentDisposition } : {}),
      },
    });
    const id = /<UploadId>([^<]+)<\/UploadId>/.exec(await res.text())?.[1];
    if (!res.ok || !id) throw new Error(`S3 multipart create failed: ${res.status}`);
    return id;
  }

  async putPart(
    key: string,
    uploadId: string | null,
    index: number,
    _offset: number,
    bytes: Uint8Array,
  ): Promise<string> {
    const query = new URLSearchParams({ partNumber: String(index + 1), uploadId: uploadId ?? '' });
    const res = await this.client().fetch(`${this.url(key)}?${query}`, {
      method: 'PUT',
      body: bytes as unknown as BodyInit,
      headers: { 'Content-Length': String(bytes.length) },
    });
    const tag = res.headers.get('etag');
    if (!res.ok || !tag) throw new Error(`S3 part PUT failed: ${res.status}`);
    return tag;
  }

  async completeParts(
    key: string,
    uploadId: string | null,
    tags: string[],
    size: number,
  ): Promise<void> {
    const parts = tags.map(
      (tag, i) =>
        `<Part><PartNumber>${i + 1}</PartNumber><ETag>${tag.replaceAll('"', '&quot;')}</ETag></Part>`,
    );
    const query = new URLSearchParams({ uploadId: uploadId ?? '' });
    const res = await this.client().fetch(`${this.url(key)}?${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/xml' },
      body: `<CompleteMultipartUpload>${parts.join('')}</CompleteMultipartUpload>`,
    });
    // S3 answers 200 before it is done, and a failure then is in the body.
    const failed = !res.ok || (await res.text()).includes('<Error>');
    // Completed before, the upload no longer exists: the object says whether it was.
    const head = await this.client().fetch(this.url(key), { method: 'HEAD' });
    const stored = head.ok ? Number(head.headers.get('content-length')) : null;
    if (stored !== size) {
      throw new Error(
        `S3 multipart complete failed: ${res.status}${failed ? '' : `, object has ${stored} bytes of ${size}`}`,
      );
    }
  }

  async abortParts(key: string, uploadId: string | null): Promise<void> {
    if (uploadId) {
      const query = new URLSearchParams({ uploadId });
      const res = await this.client().fetch(`${this.url(key)}?${query}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404)
        throw new Error(`S3 multipart abort failed: ${res.status}`);
    }
    await this.delete(key);
  }

  /**
   * No browser reaches the object store, only the engine does (SeaweedFS on this
   * server, or in the next container): the engine's `/files` serves the bytes,
   * under the same rules as the local driver's.
   */
  servedByEngine(): boolean {
    return isInternalAddress(storageConfig().s3.endpoint);
  }

  /**
   * The object as the store answers it, unread, so a large one is streamed on.
   * The key comes from a request, so each segment is escaped: left as it is,
   * `public/%2e%2e/uploads/x` names a private object once a URL is made of it.
   */
  async open(key: string, range?: string): Promise<Response> {
    // Asked once: a person waits for the answer, and a store in trouble needs no eleven requests for it.
    return this.client(0).fetch(this.url(key.split('/').map(encodeURIComponent).join('/')), {
      headers: range ? { Range: range } : {},
    });
  }

  publicUrl(key: string): string {
    // Private by default: a bare URL for a private key is what stripping the
    // X-Amz-* query off a presigned link gives. Stored keys are authoritative,
    // so a legacy flat key (`uploads/…`) stays private and reachable via signedUrl.
    assertPublicKey(key);
    const { endpoint, bucket, publicUrl } = storageConfig().s3;
    if (this.servedByEngine() && (!publicUrl || isInternalAddress(publicUrl))) {
      return engineFileUrl(key);
    }
    // publicUrl may already include the bucket; endpoint does not.
    if (publicUrl) return `${publicUrl.replace(/\/$/, '')}/${key}`;
    return `${endpoint.replace(/\/$/, '')}/${bucket}/${key}`;
  }

  async signedUrl(key: string, expiresInSec: number, served?: ServeOverride): Promise<string> {
    if (this.servedByEngine()) return signedEngineFileUrl(key, expiresInSec);
    const target = new URL(this.url(key));
    target.searchParams.set('X-Amz-Expires', String(expiresInSec));
    // Signed into the URL: an object stored before its metadata said so (or by
    // another path) is still served as a download through it.
    if (served?.disposition) {
      target.searchParams.set('response-content-type', served.contentType);
      target.searchParams.set('response-content-disposition', served.disposition);
    }
    const signed = await this.client().sign(target, {
      method: 'GET',
      aws: { signQuery: true },
    });
    return signed.url;
  }

  /** Same signing as `signedUrl`, for a PUT. See the interface for why. */
  async signedPutUrl(key: string, expiresInSec: number): Promise<string | null> {
    if (!this.isConfigured()) return null;
    const target = new URL(this.url(key));
    target.searchParams.set('X-Amz-Expires', String(expiresInSec));
    const signed = await this.client().sign(target, {
      method: 'PUT',
      aws: { signQuery: true },
    });
    return signed.url;
  }
}
