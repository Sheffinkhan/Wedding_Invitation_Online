import { BlobNotFoundError } from '@vercel/blob';
import { describe, expect, it, vi } from 'vitest';
import { blobStorage, findBlobCredentials, type BlobClient } from '../src/blobStorage.js';
import { ConflictError, StorageError, updateDoc } from '../src/storage.js';

const HOST = 'https://store.public.blob.vercel-storage.com/';
const urlOf = (pathname: string) => `${HOST}${pathname}`;

interface Stored {
  data: Buffer;
  uploadedAt: Date;
  options: Record<string, unknown>;
}

/**
 * A stand-in for the Blob service that behaves like the real one where it
 * matters. The API calls (head, list, put) are always current. Reads by URL or
 * with get go through a CDN that keeps the first copy it saw of each address
 * and ignores query strings, as the real CDN does for up to a minute after an
 * overwrite, so code that reads back an overwritten blob fails these tests.
 */
function fakeStore() {
  const blobs = new Map<string, Stored>();
  const cdn = new Map<string, Buffer>();
  let clock = 1_000_000;
  const throughCdn = (pathname: string, current: Stored) => {
    if (!cdn.has(pathname)) cdn.set(pathname, current.data);
    return cdn.get(pathname)!;
  };

  const client = {
    put: vi.fn(async (pathname: string, body: string | Buffer, options: Record<string, unknown>) => {
      if (blobs.has(pathname) && !options.allowOverwrite) throw new Error('Vercel Blob: refused');
      blobs.set(pathname, { data: Buffer.from(body), uploadedAt: new Date(++clock), options });
      return { url: urlOf(pathname), pathname };
    }),
    head: vi.fn(async (pathname: string) => {
      if (!blobs.has(pathname)) throw new BlobNotFoundError();
      return { url: urlOf(pathname), pathname };
    }),
    get: vi.fn(async (pathname: string) => {
      const found = blobs.get(pathname);
      if (!found) return null;
      return { statusCode: 200, stream: new Response(new Uint8Array(throughCdn(pathname, found))).body, blob: {} };
    }),
    list: vi.fn(async ({ prefix }: { prefix: string }) => ({
      blobs: [...blobs.entries()]
        .filter(([pathname]) => pathname.startsWith(prefix))
        .map(([pathname, blob]) => ({ pathname, url: urlOf(pathname), uploadedAt: blob.uploadedAt })),
      hasMore: false,
    })),
    del: vi.fn(async (items: string[]) => {
      for (const item of items) blobs.delete(item.replace(HOST, ''));
    }),
  };

  const cdnFetch = vi.fn(async (url: string) => {
    const pathname = url.split('?')[0].replace(HOST, '');
    const current = blobs.get(pathname);
    if (!current) return new Response('not found', { status: 404 });
    return new Response(new Uint8Array(throughCdn(pathname, current)));
  });

  return { client, blobs, cdn, cdnFetch, asClient: client as unknown as BlobClient, asFetch: cdnFetch as unknown as typeof fetch };
}

const credentials = { token: 'vercel_blob_rw_test' };
const open = (store: ReturnType<typeof fakeStore>, now?: () => number) => blobStorage(credentials, store.asClient, store.asFetch, now);
const docFiles = (store: ReturnType<typeof fakeStore>) => [...store.blobs.keys()].filter((key) => !key.endsWith('.folder'));

describe('findBlobCredentials', () => {
  it('finds a read-write token, also under a custom prefix', () => {
    expect(findBlobCredentials({ BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_abc' })).toEqual({ token: 'vercel_blob_rw_abc' });
    expect(findBlobCredentials({ WEDDING_READ_WRITE_TOKEN: 'vercel_blob_rw_xyz' })).toEqual({ token: 'vercel_blob_rw_xyz' });
  });

  it('falls back to a store id for OIDC connections', () => {
    expect(findBlobCredentials({ BLOB_STORE_ID: 'store_1' })).toEqual({ storeId: 'store_1' });
    expect(findBlobCredentials({ WEDDING_STORE_ID: 'store_2' })).toEqual({ storeId: 'store_2' });
    expect(findBlobCredentials({ OTHER: 'x' })).toBeNull();
  });
});

describe('documents', () => {
  it('saves repeatedly without false conflicts, even though the CDN never forgets', async () => {
    const store = fakeStore();
    const storage = open(store);
    for (let round = 1; round <= 5; round++) {
      await updateDoc(storage, 'invitation', () => ({ text: `saved ${round}`, result: null }));
      expect((await storage.readDoc('invitation'))?.text).toBe(`saved ${round}`);
    }
    // A new instance with nothing remembered reads the newest too.
    expect((await open(store).readDoc('invitation'))?.text).toBe('saved 5');
  });

  it('keeps guests’ wishes when they arrive one after another on different instances', async () => {
    const store = fakeStore();
    const first = open(store);
    const second = open(store);
    const add = (storage: typeof first, wish: string) =>
      updateDoc(storage, 'wishes', (text) => ({ text: JSON.stringify([...(text ? JSON.parse(text) : []), wish]), result: null }));
    await add(first, 'Aisha');
    await add(second, 'Omar');
    await add(first, 'Zara');
    await add(second, 'Sana');
    expect(JSON.parse((await first.readDoc('wishes'))!.text)).toEqual(['Aisha', 'Omar', 'Zara', 'Sana']);
    expect(JSON.parse((await second.readDoc('wishes'))!.text)).toEqual(['Aisha', 'Omar', 'Zara', 'Sana']);
  });

  it('lets only one of two writers claim a version, and the other retries', async () => {
    const store = fakeStore();
    const first = open(store);
    const second = open(store);
    await first.writeDoc('wishes', '["start"]', null);
    const a = (await first.readDoc('wishes'))!;
    const b = (await second.readDoc('wishes'))!;
    expect(a.etag).toBe(b.etag);
    await first.writeDoc('wishes', '["first"]', a.etag);
    await expect(second.writeDoc('wishes', '["second"]', b.etag)).rejects.toThrow(ConflictError);
    await expect(first.writeDoc('other', 'x', null)).resolves.toBeUndefined();
    await expect(first.writeDoc('other', 'y', null)).rejects.toThrow(ConflictError);
    await updateDoc(second, 'wishes', (text) => ({ text: JSON.stringify([...JSON.parse(text!), 'second']), result: null }));
    expect(JSON.parse((await first.readDoc('wishes'))!.text)).toEqual(['first', 'second']);
  });

  it('says a document does not exist, without listing the store every time', async () => {
    const store = fakeStore();
    const storage = open(store);
    expect(await storage.readDoc('wishes')).toBeUndefined();
    const lists = store.client.list.mock.calls.length;
    expect(await storage.readDoc('wishes')).toBeUndefined();
    expect(await storage.readDoc('templates')).toBeUndefined();
    expect(store.client.list.mock.calls.length).toBe(lists);
    expect(store.client.head).toHaveBeenCalled();
  });

  it('does not list or download again while nothing has changed', async () => {
    const store = fakeStore();
    await open(store).writeDoc('invitation', 'one', null);
    const storage = open(store);
    expect((await storage.readDoc('invitation'))?.text).toBe('one');
    const lists = store.client.list.mock.calls.length;
    const downloads = store.cdnFetch.mock.calls.length;
    for (let i = 0; i < 3; i++) expect((await storage.readDoc('invitation'))?.text).toBe('one');
    expect(store.client.list.mock.calls.length).toBe(lists);
    expect(store.cdnFetch.mock.calls.length).toBe(downloads);
  });

  it('keeps documents in one hidden folder, created on first use', async () => {
    const store = fakeStore();
    await open(store).writeDoc('wishes', '[]', null);
    const paths = [...store.blobs.keys()];
    expect(paths).toHaveLength(2);
    expect(paths.every((pathname) => /^site\/[\w-]{24}\//.test(pathname))).toBe(true);
    expect(paths.some((pathname) => /\/wishes\/000000000001\.json$/.test(pathname))).toBe(true);
    expect((await open(store).readDoc('wishes'))?.text).toBe('[]');
    expect(store.client.put.mock.calls[0][2]).toMatchObject({ token: 'vercel_blob_rw_test', access: 'public' });
    expect(store.client.put.mock.calls[1][2]).toMatchObject({ allowOverwrite: false, addRandomSuffix: false });
  });

  it('settles on the older folder when two are created together', async () => {
    const store = fakeStore();
    await store.client.put('site/older/.folder', 'older', {});
    await store.client.put('site/newer/.folder', 'newer', {});
    await store.client.put('site/newer/wishes/000000000001.json', 'ignored', {});
    const storage = open(store);
    expect(await storage.readDoc('wishes')).toBeUndefined();
    await storage.writeDoc('wishes', 'kept', null);
    expect(store.blobs.has('site/older/wishes/000000000001.json')).toBe(true);
  });

  it('carries on from documents saved before versions were used', async () => {
    const store = fakeStore();
    await store.client.put('site/abc/.folder', 'abc', {});
    await store.client.put('site/abc/invitation.json', '{"saved":"before"}', {});
    const storage = open(store);
    const before = (await storage.readDoc('invitation'))!;
    expect(before.text).toBe('{"saved":"before"}');
    expect(before.etag).toBe('0');
    await storage.writeDoc('invitation', '{"saved":"after"}', before.etag);
    expect(store.blobs.has('site/abc/invitation/000000000001.json')).toBe(true);
    expect((await open(store).readDoc('invitation'))?.text).toBe('{"saved":"after"}');
  });

  it('removes replaced versions only once they are a day old, and never the newest', async () => {
    const store = fakeStore();
    let time = 1_000_000;
    const now = () => time;
    const storage = open(store, now);
    await storage.writeDoc('wishes', 'one', null);
    await storage.writeDoc('wishes', 'two', '1');
    await storage.writeDoc('wishes', 'three', '2');

    await open(store, now).readDoc('wishes');
    expect(docFiles(store)).toHaveLength(3);
    expect(store.client.del).not.toHaveBeenCalled();

    time += 25 * 60 * 60 * 1000;
    expect((await open(store, now).readDoc('wishes'))?.text).toBe('three');
    expect(docFiles(store).map((file) => file.split('/').at(-1))).toEqual(['000000000003.json']);
  });

  it('lists again after an hour, so a long-lived instance cannot miss a version that was cleaned up', async () => {
    const store = fakeStore();
    let time = 1_000_000;
    const now = () => time;
    const longLived = open(store, now);
    await longLived.writeDoc('wishes', 'one', null);
    const lists = store.client.list.mock.calls.length;

    const other = open(store, now);
    await other.writeDoc('wishes', 'two', '1');
    await other.writeDoc('wishes', 'three', '2');
    store.blobs.delete([...store.blobs.keys()].find((key) => key.endsWith('000000000002.json'))!);

    time += 61 * 60 * 1000;
    expect((await longLived.readDoc('wishes'))?.text).toBe('three');
    expect(store.client.list.mock.calls.length).toBeGreaterThan(lists);
  });

  it('keeps working if removing old versions fails', async () => {
    const store = fakeStore();
    let time = 1_000_000;
    const storage = open(store, () => time);
    await storage.writeDoc('wishes', 'one', null);
    await storage.writeDoc('wishes', 'two', '1');
    time += 25 * 60 * 60 * 1000;
    store.client.del.mockRejectedValueOnce(new Error('busy'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await open(store, () => time).readDoc('wishes'))?.text).toBe('two');
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it('reads every page of a long listing', async () => {
    const store = fakeStore();
    await open(store).writeDoc('wishes', 'one', null);
    const everything = await store.client.list({ prefix: 'site/' });
    store.client.list
      .mockResolvedValueOnce({ blobs: everything.blobs.slice(0, 1), hasMore: true, cursor: 'next' } as never)
      .mockResolvedValueOnce({ blobs: everything.blobs.slice(1), hasMore: false } as never);
    expect((await open(store).readDoc('wishes'))?.text).toBe('one');
    expect(store.client.list.mock.calls.at(-1)![0]).toMatchObject({ cursor: 'next' });
  });
});

describe('files', () => {
  it('stores, reads and removes files', async () => {
    const store = fakeStore();
    const storage = blobStorage({ storeId: 'store_1' }, store.asClient, store.asFetch);
    const url = await storage.putFile('uploads/a.jpg', Buffer.from('jpg'), 'image/jpeg');
    expect(storage.owns(url)).toBe(true);
    expect(storage.owns('/files/a.jpg')).toBe(false);
    expect(storage.owns('https://example.com/a.jpg')).toBe(false);
    expect((await storage.readFile('uploads/a.jpg'))?.toString()).toBe('jpg');
    expect(await storage.readFile('uploads/missing.jpg')).toBeUndefined();
    await storage.removeFiles([]);
    expect(store.client.del).not.toHaveBeenCalled();
    await storage.removeFiles([url]);
    expect(store.blobs.has('uploads/a.jpg')).toBe(false);
    expect(store.client.put.mock.calls[0][2]).toMatchObject({ storeId: 'store_1', multipart: false, contentType: 'image/jpeg' });
  });

  it('uploads large files in parts', async () => {
    const store = fakeStore();
    await open(store).putFile('uploads/v.mp4', Buffer.alloc(8_000_001), 'video/mp4');
    expect(store.client.put.mock.calls[0][2]).toMatchObject({ multipart: true });
  });
});

describe('errors', () => {
  it('turns service errors into setup advice', async () => {
    const store = fakeStore();
    store.client.list.mockRejectedValue(new Error('Vercel Blob: Access denied'));
    const storage = open(store);
    await expect(storage.readDoc('wishes')).rejects.toThrow(StorageError);
    await expect(storage.readDoc('wishes')).rejects.toThrow('(Access denied). In Vercel, check that the Blob store has Public access');
  });

  it('reports failed writes and lookups as setup problems, not as conflicts', async () => {
    const store = fakeStore();
    const storage = open(store);
    await storage.writeDoc('doc', '1', null);
    store.client.put.mockRejectedValueOnce(new Error('Vercel Blob: Store suspended'));
    await expect(storage.writeDoc('doc', '2', '1')).rejects.toThrow('Store suspended');
    store.client.head.mockRejectedValueOnce(new Error('Vercel Blob: Store suspended'));
    await expect(storage.readDoc('doc')).rejects.toThrow(StorageError);
  });

  it('reports a document that cannot be downloaded', async () => {
    const store = fakeStore();
    await open(store).writeDoc('doc', '1', null);
    store.cdnFetch.mockResolvedValueOnce(new Response('gone', { status: 500 }));
    await expect(open(store).readDoc('doc')).rejects.toThrow('Could not read doc from online storage (500)');
  });
});
