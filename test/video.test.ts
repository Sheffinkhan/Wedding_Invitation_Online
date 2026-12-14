import { describe, expect, it } from 'vitest';
import { checkInvitation, isVideoLink, normaliseInvitation, type Invitation } from '../src/config.js';
import { createInvitationStore } from '../src/invitationStore.js';
import { renderInvitation } from '../src/render.js';
import { createUploads, detectMedia, PART_BYTES } from '../src/uploads.js';
import { DEFAULTS } from './fixtures.js';
import { memoryStorage } from './memoryStorage.js';

const VIDEO = 'https://store.public.blob.vercel-storage.com/uploads/video-a.mp4';
const options = { baseUrl: 'https://wedding.example', version: 'v', qrSvg: null, wishesAvailable: true };
const pad = (head: string) => Buffer.concat([Buffer.from(head, 'latin1'), Buffer.alloc(32)]);
const page = (change: Partial<Invitation>) => renderInvitation(checkInvitation({ ...DEFAULTS, ...change }, DEFAULTS), options);

describe('isVideoLink', () => {
  it('goes by the file extension, ignoring query strings and case', () => {
    expect(['/files/uploads/video-a.mp4', 'https://cdn.example/a.WEBM?v=1', 'https://cdn.example/a.mov#t=3', 'a.m4v'].every(isVideoLink)).toBe(true);
    expect(['/files/uploads/image-a.jpg', 'https://cdn.example/mp4/photo.png', ''].some(isVideoLink)).toBe(false);
  });
});

describe('detectMedia for videos', () => {
  it('reads the MP4 container as what was asked for', () => {
    expect(detectMedia(pad('\0\0\0\x20ftypisom'), 'video')).toMatchObject({ kind: 'video', type: 'video/mp4', extension: 'mp4' });
    expect(detectMedia(pad('\0\0\0\x20ftypqt  '), 'video')).toMatchObject({ kind: 'video', type: 'video/mp4' });
    expect(detectMedia(pad('\0\0\0\x20ftypisom'), 'audio')).toMatchObject({ kind: 'audio', type: 'audio/mp4' });
  });

  it('does not take a song or an iPhone photo for a video', () => {
    expect(detectMedia(pad('\0\0\0\x20ftypM4A '), 'video')?.kind).toBe('audio');
    expect(detectMedia(pad('\0\0\0\x18ftypheic'), 'video')).toBeNull();
  });

  it('recognises WebM', () => {
    expect(detectMedia(pad('\x1a\x45\xdf\xa3'), 'video')).toMatchObject({ kind: 'video', type: 'video/webm', extension: 'webm' });
  });
});

describe('uploading a video', () => {
  const MP4 = pad('\0\0\0\x20ftypisom');

  it('joins the parts and stores it as a video', async () => {
    const storage = memoryStorage();
    const uploads = createUploads(storage);
    const id = uploads.start();
    await uploads.part(id, 0, Buffer.concat([MP4, Buffer.alloc(PART_BYTES - MP4.length)]));
    await uploads.part(id, 1, Buffer.alloc(1000));
    const url = await uploads.finish(id, 2, 'video');
    expect(url).toMatch(/\/uploads\/video-[\w-]+\.mp4$/);
    expect(isVideoLink(url)).toBe(true);
    expect(storage.files.get(url.split('.com/')[1])?.length).toBe(PART_BYTES + 1000);
  });

  it('refuses other files and anything over 50 MB', async () => {
    const uploads = createUploads(memoryStorage());
    const photo = uploads.start();
    await uploads.part(photo, 0, pad('\xff\xd8\xff\xe0'));
    await expect(uploads.finish(photo, 1, 'video')).rejects.toThrow('MP4, MOV or WebM');

    const huge = uploads.start();
    const part = Buffer.concat([MP4, Buffer.alloc(PART_BYTES - MP4.length)]);
    for (let index = 0; index < 15; index++) await uploads.part(huge, index, part);
    await expect(uploads.finish(huge, 15, 'video')).rejects.toThrow('limit is 50 MB');
  });
});

describe('videos on the invitation', () => {
  it('can go in every photo field, with the drawing behind', () => {
    const html = page({
      cover: { ...DEFAULTS.cover, image: VIDEO },
      intro: { ...DEFAULTS.intro, image: '/files/uploads/video-b.webm' },
      venue: { ...DEFAULTS.venue, image: 'https://cdn.example/hall.mov' },
      closing: { ...DEFAULTS.closing, image: 'https://cdn.example/end.mp4' },
    });
    expect(html.match(/<video class="video" data-video/g)).toHaveLength(4);
    for (const src of [VIDEO, '/files/uploads/video-b.webm', 'https://cdn.example/hall.mov', 'https://cdn.example/end.mp4']) {
      expect(html).toContain(`src="${src}"`);
    }
    // Silent, looping, and able to play inline on phones.
    expect(html).toMatch(/<video [^>]*muted loop playsinline/);
    expect(html.match(/class="scene/g)!.length).toBeGreaterThanOrEqual(4);
  });

  it('loads the opening video straight away and the rest only when reached', () => {
    const html = page({
      cover: { ...DEFAULTS.cover, image: VIDEO },
      venue: { ...DEFAULTS.venue, image: 'https://cdn.example/hall.mp4' },
    });
    expect(html).toMatch(/<video [^>]*video-a\.mp4[^>]*preload="auto"/);
    expect(html).toMatch(/<video [^>]*hall\.mp4[^>]*preload="none"/);
  });

  it('reuses the couple video where other fields are empty, and photos stay photos', () => {
    expect(page({ cover: { ...DEFAULTS.cover, image: VIDEO } }).match(/<video class="video"/g)).toHaveLength(3);
    const photos = page({ cover: { ...DEFAULTS.cover, image: '/files/uploads/image-a.jpg' } });
    expect(photos).not.toContain('<video');
    expect(photos).toContain('<img src="/files/uploads/image-a.jpg"');
  });

  it('never uses a video as the link preview image', () => {
    const fromCover = page({ cover: { ...DEFAULTS.cover, image: VIDEO } });
    expect(fromCover).toContain('<meta property="og:image" content="https://wedding.example/assets/share.jpg">');
    const chosen = page({ cover: { ...DEFAULTS.cover, image: VIDEO }, site: { ...DEFAULTS.site, shareImage: '/files/uploads/image-s.jpg' } });
    expect(chosen).toContain('content="https://wedding.example/files/uploads/image-s.jpg"');
  });

  it('escapes video addresses and names', () => {
    const html = page({
      cover: { ...DEFAULTS.cover, image: 'https://cdn.example/a"b.mp4' },
      couple: { groom: '<b>', bride: 'A', joiner: 'with', brideFirst: false },
    });
    expect(html).toContain('src="https://cdn.example/a&quot;b.mp4"');
    expect(html).toContain('aria-label="&lt;b&gt; and A"');
  });
});

describe('checkInvitation', () => {
  it.each([
    ['cover', 'image', 'Couple photo or video'],
    ['intro', 'image', 'Background photo or video'],
    ['venue', 'image', 'Venue photo or video'],
    ['closing', 'image', 'Closing photo or video'],
    ['site', 'shareImage', 'Preview image'],
  ])('refuses YouTube links in %s.%s', (group, key, label) => {
    const input = { ...DEFAULTS, [group]: { ...(DEFAULTS as unknown as Record<string, object>)[group], [key]: 'https://youtu.be/dQw4w9WgXcQ' } };
    expect(() => checkInvitation(input, DEFAULTS)).toThrow(`${label}: YouTube videos cannot be used here`);
  });

  it('keeps the link preview to photos', () => {
    const input = { ...DEFAULTS, site: { ...DEFAULTS.site, shareImage: VIDEO } };
    expect(() => checkInvitation(input, DEFAULTS)).toThrow('Preview image must be a photo');
  });

  it('keeps a saved copy loading even if its links break a newer rule', async () => {
    const stored = { ...DEFAULTS, couple: { ...DEFAULTS.couple, groom: 'Saved' }, cover: { ...DEFAULTS.cover, image: 'https://youtu.be/dQw4w9WgXcQ' } };
    expect(normaliseInvitation(stored, DEFAULTS).couple.groom).toBe('Saved');
    const storage = memoryStorage();
    storage.docs.set('invitation', { text: JSON.stringify(stored), etag: 'e' });
    expect((await createInvitationStore(storage, DEFAULTS).load()).couple.groom).toBe('Saved');
  });
});
