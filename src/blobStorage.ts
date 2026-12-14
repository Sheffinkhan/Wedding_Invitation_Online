import { randomBytes } from 'node:crypto';
import { BlobNotFoundError, del, get, head, list, put } from '@vercel/blob';
import { ConflictError, StorageError, type Storage } from './storage.js';

/** The part of the Vercel Blob SDK this module uses, so tests can supply a fake. */
export interface BlobClient {
  put: typeof put;
  get: typeof get;
  head: typeof head;
  list: typeof list;
  del: typeof del;
}

/**
 * How to reach the Blob store. Older connections give a read-write token;
 * newer ones give only a store id and rely on Vercel's built-in OIDC sign-in,
 * which the Blob SDK picks up by itself.
 */
export type BlobCredentials = { token: string } | { storeId: string };

const realClient: BlobClient = { put, get, head, list, del };
const SITE = 'site/';
const VERSION_FILE = /^(.+)\/(\d{12})\.json$/;
const FIRST_COPY_FILE = /^([^/]+)\.json$/;
/** Each instance lists the store again this often, so it can never fall behind what cleaning up removes. */
const RELIST_MS = 60 * 60 * 1000;
/** Replaced versions are kept this long; must stay well above RELIST_MS. */
const KEEP_OLD_VERSIONS_MS = 24 * 60 * 60 * 1000;

/** Finds the store connection in the environment, also under a custom variable prefix. */
export function findBlobCredentials(env: Record<string, string | undefined>): BlobCredentials | null {
  const entries = Object.entries(env);
  const token =
    env.BLOB_READ_WRITE_TOKEN || entries.find(([, value]) => value?.startsWith('vercel_blob_rw_'))?.[1];
  if (token) return { token };
  const storeId =
    env.BLOB_STORE_ID || entries.find(([name, value]) => name.endsWith('STORE_ID') && value?.startsWith('store_'))?.[1];
  return storeId ? { storeId } : null;
}

/** Blob failures are almost always setup problems, so say where to look. */
function setupError(error: unknown): StorageError {
  const detail = error instanceof Error ? error.message.replace(/^Vercel Blob:\s*/, '') : String(error);
  return new StorageError(
    `Online storage refused the request (${detail}). In Vercel, check that the Blob store has Public access and is connected to this project, then redeploy.`,
  );
}

async function guarded<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    throw setupError(error);
  }
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

/** What this instance knows about a document. Version 0 is a copy from before versions were used. */
interface KnownDoc {
  version: number;
  url?: string;
  text?: string;
}

/**
 * Vercel Blob storage. The store must be public, because photos and music
 * are loaded straight from it by guests' phones.
 *
 * A public blob that is overwritten can be served stale by the CDN for up to
 * a minute, and neither `useCache: false` nor a query string gets round that.
 * So documents are never overwritten: each change is a new numbered file,
 * `site/<folder>/<name>/<version>.json`. Those contents never change, so the
 * CDN cannot serve a wrong one, and the store refuses a second file with the
 * same number, which is what stops two writers overwriting each other.
 *
 * Listing is the costly call on the free plan, so an instance lists once when
 * it starts, then checks whether the next number exists. The random folder
 * name keeps the addresses of documents from being guessed.
 */
export function blobStorage(
  credentials: BlobCredentials,
  client: BlobClient = realClient,
  fetchFn: typeof fetch = fetch,
  now: () => number = Date.now,
): Storage {
  const docs = new Map<string, KnownDoc>();
  let folder: string | undefined;
  let listedAt = 0;
  let listing: Promise<void> | undefined;

  const prefix = () => `${SITE}${folder}/`;
  const versionPath = (name: string, version: number) => `${prefix()}${name}/${String(version).padStart(12, '0')}.json`;

  async function listSite() {
    const found: Awaited<ReturnType<typeof list>>['blobs'] = [];
    let cursor: string | undefined;
    do {
      const page = await guarded(client.list({ prefix: SITE, limit: 1000, cursor, ...credentials }));
      found.push(...page.blobs);
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return found;
  }

  const oldestFolder = (blobs: Awaited<ReturnType<typeof listSite>>) =>
    [...blobs].sort((a, b) => a.uploadedAt.getTime() - b.uploadedAt.getTime())[0]?.pathname.split('/')[1];

  /** Learns the newest version of every document and removes replaced ones that have aged out. */
  async function loadCatalogue() {
    let blobs = await listSite();
    folder = oldestFolder(blobs);
    if (!folder) {
      const created = randomBytes(18).toString('base64url');
      await guarded(
        client.put(`${SITE}${created}/.folder`, created, {
          access: 'public',
          addRandomSuffix: false,
          contentType: 'text/plain',
          ...credentials,
        }),
      );
      // If two requests created a folder at the same moment, both settle on the older one.
      blobs = await listSite();
      folder = oldestFolder(blobs) ?? created;
    }

    const newest = new Map<string, KnownDoc>();
    const versions: { name: string; version: number; url: string; uploadedAt: Date }[] = [];
    for (const blob of blobs) {
      if (!blob.pathname.startsWith(prefix())) continue;
      const file = blob.pathname.slice(prefix().length);
      const numbered = VERSION_FILE.exec(file);
      const first = FIRST_COPY_FILE.exec(file);
      const name = numbered?.[1] ?? first?.[1];
      if (!name) continue;
      const version = numbered ? Number(numbered[2]) : 0;
      versions.push({ name, version, url: blob.url, uploadedAt: blob.uploadedAt });
      if (version >= (newest.get(name)?.version ?? -1)) newest.set(name, { version, url: blob.url });
    }

    for (const [name, doc] of newest) {
      const known = docs.get(name);
      docs.set(name, known && known.version >= doc.version ? known : doc);
    }
    listedAt = now();

    const aged = versions.filter(
      (item) => item.version < newest.get(item.name)!.version && now() - item.uploadedAt.getTime() > KEEP_OLD_VERSIONS_MS,
    );
    if (aged.length) {
      await client.del(aged.map((item) => item.url), { ...credentials }).catch((error) => {
        console.error('Could not remove old versions:', error);
      });
    }
  }

  /** Makes sure the catalogue is loaded. True when it was only just read from the store. */
  async function ensureCatalogue(): Promise<boolean> {
    if (folder && now() - listedAt < RELIST_MS) return false;
    listing ??= loadCatalogue().finally(() => {
      listing = undefined;
    });
    await listing;
    return true;
  }

  async function lookUp(pathname: string) {
    try {
      return await client.head(pathname, { ...credentials });
    } catch (error) {
      if (error instanceof BlobNotFoundError) return null;
      throw setupError(error);
    }
  }

  /** Follows any versions written since this instance last looked, by any other instance. */
  async function catchUp(name: string, doc: KnownDoc): Promise<KnownDoc> {
    let latest = doc;
    for (;;) {
      const next = await lookUp(versionPath(name, latest.version + 1));
      if (!next) return latest;
      latest = { version: latest.version + 1, url: next.url };
      docs.set(name, latest);
    }
  }

  return {
    kind: 'blob',

    async readDoc(name) {
      const justListed = await ensureCatalogue();
      const known = docs.get(name);
      const doc = known && justListed ? known : await catchUp(name, known ?? { version: 0 });
      if (doc.text === undefined) {
        if (!doc.url) return undefined;
        const response = await guarded(fetchFn(doc.url, { cache: 'no-store' }));
        if (!response.ok) throw new StorageError(`Could not read ${name} from online storage (${response.status})`);
        doc.text = await response.text();
      }
      return { text: doc.text, etag: String(doc.version) };
    },

    async writeDoc(name, text, etag) {
      await ensureCatalogue();
      const version = (etag === null ? 0 : Number(etag)) + 1;
      const pathname = versionPath(name, version);
      try {
        const { url } = await client.put(pathname, text, {
          access: 'public',
          addRandomSuffix: false,
          allowOverwrite: false,
          contentType: 'application/json',
          ...credentials,
        });
        docs.set(name, { version, url, text });
      } catch (error) {
        // The store refuses a pathname that exists, so if it is there now, someone else claimed this version first.
        if (await lookUp(pathname).catch(() => null)) throw new ConflictError(`${name} changed`);
        throw setupError(error);
      }
    },

    async putFile(file, data, contentType) {
      const { url } = await guarded(
        client.put(file, data, {
          access: 'public',
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType,
          multipart: data.length > 8_000_000,
          ...credentials,
        }),
      );
      return url;
    },

    async readFile(file) {
      const found = await guarded(client.get(file, { access: 'public', useCache: false, ...credentials }));
      return found?.statusCode === 200 ? readAll(found.stream) : undefined;
    },

    async removeFiles(files) {
      if (files.length) await guarded(client.del(files, { ...credentials }));
    },

    owns(url) {
      try {
        return new URL(url).hostname.endsWith('.blob.vercel-storage.com');
      } catch {
        return false;
      }
    },
  };
}
