// storage.ts — private file storage with a swappable backend.
//   • local filesystem (default, for dev/self-host)
//   • Supabase private Storage (when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are set)
// Object keys + metadata always live in Postgres; only the bytes live here. The public API
// (putPrivate / getPrivate / existsPrivate / getSignedUrl) is identical for both backends, so
// no caller changes when switching. Routes stream via getPrivate (authenticated streaming);
// getSignedUrl is available when you prefer short-lived signed links.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { v2 as cloudinary } from 'cloudinary';
import { env } from '../config/env';
import { connectDb } from './db';
import { StoredFile } from '../db/models';

export interface StorageBackend {
  putPrivate(key: string, data: Buffer, contentType?: string): Promise<string>;
  getPrivate(key: string): Promise<Buffer>;
  existsPrivate(key: string): Promise<boolean>;
  getSignedUrl(key: string, expiresInSeconds?: number): Promise<string | null>;
}

// ── Local filesystem backend ──────────────────────────────────────────────
const ROOT = process.env.STORAGE_DIR ? path.resolve(process.env.STORAGE_DIR) : path.resolve(process.cwd(), 'storage');
const PRIVATE_DIR = path.join(ROOT, 'private');

function safeResolve(key: string): string {
  const normalized = path.normalize(key).replace(/^(\.\.(\/|\\|$))+/, '');
  const full = path.join(PRIVATE_DIR, normalized);
  if (!full.startsWith(PRIVATE_DIR)) throw new Error('Invalid storage key');
  return full;
}

const localBackend: StorageBackend = {
  async putPrivate(key, data) {
    const full = safeResolve(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, data);
    return key;
  },
  getPrivate: (key) => fs.readFile(safeResolve(key)),
  async existsPrivate(key) {
    try {
      await fs.access(safeResolve(key));
      return true;
    } catch {
      return false;
    }
  },
  // No signed URLs for local fs — routes stream via getPrivate instead.
  getSignedUrl: async () => null,
};

// ── Supabase private Storage backend ──────────────────────────────────────
function createSupabaseBackend(): StorageBackend {
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });
  const bucket = env.OBJECT_STORAGE_BUCKET_PRIVATE;

  return {
    async putPrivate(key, data, contentType) {
      const { error } = await client.storage.from(bucket).upload(key, data, {
        contentType: contentType ?? 'application/octet-stream',
        upsert: true,
      });
      if (error) throw new Error(`storage upload failed: ${error.message}`);
      return key;
    },
    async getPrivate(key) {
      const { data, error } = await client.storage.from(bucket).download(key);
      if (error || !data) throw new Error(`storage download failed: ${error?.message ?? 'not found'}`);
      return Buffer.from(await data.arrayBuffer());
    },
    async existsPrivate(key) {
      const { data } = await client.storage.from(bucket).download(key);
      return !!data;
    },
    async getSignedUrl(key, expiresInSeconds = 300) {
      const { data, error } = await client.storage.from(bucket).createSignedUrl(key, expiresInSeconds);
      if (error || !data) return null;
      return data.signedUrl;
    },
  };
}

// ── MongoDB backend ───────────────────────────────────────────────────────
// Stores the bytes in the `stored_files` collection, so files persist across redeploys on
// ephemeral hosts (Railway, Render, …) with no extra service. Default when Supabase isn't set.
function createMongoBackend(): StorageBackend {
  return {
    async putPrivate(key, data, contentType) {
      await connectDb();
      await StoredFile.updateOne(
        { _id: key },
        { $set: { data, contentType: contentType ?? 'application/octet-stream' } },
        { upsert: true },
      );
      return key;
    },
    async getPrivate(key) {
      await connectDb();
      const doc = await StoredFile.findById(key);
      if (!doc) throw new Error(`storage object not found: ${key}`);
      const raw = doc.data as unknown;
      return Buffer.isBuffer(raw) ? raw : Buffer.from((raw as { buffer?: ArrayBuffer }).buffer ?? (raw as ArrayBuffer));
    },
    async existsPrivate(key) {
      await connectDb();
      return !!(await StoredFile.exists({ _id: key }));
    },
    // No signed URLs — routes stream via getPrivate (same as local-fs).
    getSignedUrl: async () => null,
  };
}

// ── Cloudinary backend ─────────────────────────────────────────────────────
// Stores media in Cloudinary as PRIVATE (authenticated) assets — not publicly guessable. The
// storage key maps to a Cloudinary public_id; the file extension picks image vs raw delivery.
// getPrivate fetches the bytes through a short-lived signed download URL, so the existing
// streaming routes keep working unchanged; getSignedUrl hands back that signed URL directly.
const CLOUDINARY_IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp', 'tiff', 'svg']);
function createCloudinaryBackend(): StorageBackend {
  if (env.CLOUDINARY_URL) {
    cloudinary.config({ secure: true }); // SDK reads CLOUDINARY_URL from the environment
  } else {
    cloudinary.config({
      cloud_name: env.CLOUDINARY_CLOUD_NAME,
      api_key: env.CLOUDINARY_API_KEY,
      api_secret: env.CLOUDINARY_API_SECRET,
      secure: true,
    });
  }
  const split = (key: string) => {
    const dot = key.lastIndexOf('.');
    const ext = dot >= 0 ? key.slice(dot + 1).toLowerCase() : '';
    const publicId = dot >= 0 ? key.slice(0, dot) : key;
    const resourceType: 'image' | 'raw' = ext && CLOUDINARY_IMAGE_EXT.has(ext) ? 'image' : 'raw';
    return { publicId, ext, resourceType };
  };
  const signedUrl = (key: string, expiresInSeconds: number) => {
    const { publicId, ext, resourceType } = split(key);
    // 'private' delivery: the asset has no public URL; it is fetched only via this signed download
    // link. Unlike 'authenticated', private delivery of PDF/raw files is not blocked by Cloudinary's
    // restricted-delivery gate, so PDFs/Word docs download correctly while staying non-public.
    return cloudinary.utils.private_download_url(publicId, ext || '', {
      resource_type: resourceType,
      type: 'private',
      expires_at: Math.floor(Date.now() / 1000) + expiresInSeconds,
    });
  };
  return {
    async putPrivate(key, data, contentType) {
      const { publicId, ext, resourceType } = split(key);
      const dataUri = `data:${contentType ?? 'application/octet-stream'};base64,${data.toString('base64')}`;
      await cloudinary.uploader.upload(dataUri, {
        public_id: publicId,
        resource_type: resourceType,
        type: 'private',
        overwrite: true,
        invalidate: true,
        ...(ext ? { format: ext } : {}),
      });
      return key;
    },
    async getPrivate(key) {
      const res = await fetch(signedUrl(key, 300));
      if (!res.ok) throw new Error(`storage object not found: ${key} (${res.status})`);
      const buf = Buffer.from(await res.arrayBuffer());
      // Cloudinary returns a 200 with a JSON error body when delivery is blocked
      // (e.g. {"error":{"message":"...","code":"show_original_..."}}). Never hand that
      // back as if it were the file — surface it as an error instead.
      const ctype = res.headers.get('content-type') ?? '';
      if (ctype.includes('application/json') || buf.subarray(0, 9).toString('latin1') === '{"error":') {
        let why = buf.subarray(0, 300).toString('latin1');
        try { why = JSON.parse(buf.toString('latin1')).error?.message ?? why; } catch { /* keep raw */ }
        throw new Error(`Cloudinary refused to deliver ${key}: ${why}`);
      }
      return buf;
    },
    async existsPrivate(key) {
      const { publicId, resourceType } = split(key);
      try {
        await cloudinary.api.resource(publicId, { resource_type: resourceType, type: 'private' });
        return true;
      } catch {
        return false;
      }
    },
    async getSignedUrl(key, expiresInSeconds = 600) {
      return signedUrl(key, expiresInSeconds);
    },
  };
}

const useSupabase = !!(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
const useCloudinary = !!(
  env.CLOUDINARY_URL ||
  (env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET)
);
// Default to MongoDB (durable, always available). CLOUDINARY_*/SUPABASE_* opt in; STORAGE_DRIVER overrides.
const driver = env.STORAGE_DRIVER ?? (useCloudinary ? 'cloudinary' : useSupabase ? 'supabase' : 'mongodb');
const backend: StorageBackend =
  driver === 'local'
    ? localBackend
    : driver === 'supabase'
      ? createSupabaseBackend()
      : driver === 'cloudinary'
        ? createCloudinaryBackend()
        : createMongoBackend();

export const putPrivate = (key: string, data: Buffer, contentType?: string) => backend.putPrivate(key, data, contentType);
export const getPrivate = (key: string) => backend.getPrivate(key);
export const existsPrivate = (key: string) => backend.existsPrivate(key);
export const getSignedUrl = (key: string, expiresInSeconds?: number) => backend.getSignedUrl(key, expiresInSeconds);
export const storageBackendName = driver === 'local' ? 'local-fs' : driver;
