import { describe, expect, it } from 'vitest';
import { normaliseInvitation, type Invitation } from '../src/config.js';
import { escapeHtml, renderInvitation, type PageOptions } from '../src/render.js';
import { DEFAULTS } from './fixtures.js';

const OPTIONS: PageOptions = { baseUrl: 'https://wedding.example', version: 'abc', qrSvg: '<svg id="qr"></svg>', wishesAvailable: true };
const render = (change: Partial<Invitation> = {}, options: Partial<PageOptions> = {}) =>
  renderInvitation(normaliseInvitation({ ...DEFAULTS, ...change }, DEFAULTS), { ...OPTIONS, ...options });

describe('renderInvitation', () => {
  it('shows the printed card wording and every section', () => {
    const html = render();
    for (const text of [
      'With the blessings of Almighty Allah,<br>Together with their families,<br>request the pleasure of your gracious presence and blessings at the wedding ceremony of',
      'Daughter of<br>TM Salam &amp; Sumayya Salam<br>Thattuparambil House, Cheruvattoor P.O.,<br>Kothamangalam.',
      'Son of<br>Siyad K A &amp; Haseena Siyad<br>Kavanad House, Vazhakkala P.O.,<br>Kakkanad.',
      'Nikkah &amp; Wedding Ceremony',
      'بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ',
      '3rd January 2027',
      '11:30 AM',
      '(25 Rajab 1448)',
      'Parappattu Convention Centre',
      'Paipra, Muvattupuzha',
      'Your gracious presence and prayers will make our special day even more memorable.',
      'With love and regards,',
      'The Families',
      'Sunday, 3 January 2027',
    ]) {
      expect(html).toContain(text);
    }
    for (const id of ['cover', 'welcome', 'countdown', 'invitation-card', 'events', 'venue', 'blessing', 'wishes', 'closing']) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain('<svg id="qr"></svg>');
    expect(html).toContain('href="/calendar/0.ics"');
  });

  it('shows the bride first on an invitation from her family, and the groom first otherwise', () => {
    const order = (html: string) => {
      const card = html.slice(html.indexOf('id="invitation-card"'), html.indexOf('</section>', html.indexOf('id="invitation-card"')));
      const cover = html.slice(html.indexOf('<h1'), html.indexOf('</h1>'));
      return [cover, card].map((part) => part.indexOf('Sahadiya Salam') < part.indexOf('Sahal Siyad'));
    };
    const card = (html: string) => html.slice(html.indexOf('id="invitation-card"'));
    expect(order(render())).toEqual([true, true]);
    expect(order(render({ couple: { ...DEFAULTS.couple, brideFirst: false } }))).toEqual([false, false]);
    // Each person keeps their own family details, whichever comes first.
    expect(card(render())).toMatch(/Sahadiya Salam<\/p>\s*<p class="card__details">Daughter of/);
    expect(card(render({ couple: { ...DEFAULTS.couple, brideFirst: false } }))).toMatch(/Sahal Siyad<\/p>\s*<p class="card__details">Son of/);
  });

  it('signs off with the couple’s names unless someone else signs', () => {
    const closing = (html: string) => html.slice(html.indexOf('id="closing"'));
    expect(closing(render())).toContain('The Families');
    expect(closing(render())).not.toContain('Sahadiya Salam</span>');
    const couple = closing(render({ closing: { ...DEFAULTS.closing, signedBy: '' } }));
    expect(couple).toContain('Sahadiya Salam</span>');
    expect(couple).not.toContain('The Families');
  });

  it('sets full names and long event names smaller', () => {
    expect(render()).toContain('names--long');
    const short = render({ couple: { ...DEFAULTS.couple, groom: 'Sahal', bride: 'Sahadiya' }, closing: { ...DEFAULTS.closing, signedBy: '' } });
    expect(short).not.toContain('--long');
    expect(render()).toContain('class="event__title is-long-title"');
    expect(render({ events: [{ ...DEFAULTS.events[0], title: 'Nikkah' }] })).not.toContain('is-long-title');
  });

  it('escapes everything the couple types', () => {
    const html = render({ couple: { groom: '<script>alert(1)</script>', bride: 'A "B"', joiner: '', brideFirst: false } });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('A &quot;B&quot;');
    // With no joining word an ampersand is shown.
    expect(html).toContain('<span class="names__joiner">&amp;</span>');
    expect(escapeHtml(`'`)).toBe('&#39;');
  });

  it('keeps page data from closing its script tag', () => {
    const html = render({ countdown: { ...DEFAULTS.countdown, startedMessage: '</script><script>alert(1)</script>' } });
    const data = html.match(/<script type="application\/json" id="invite-data">(.*?)<\/script>/)![1];
    expect(data).not.toContain('</');
    expect(JSON.parse(data).countdown.started).toBe('</script><script>alert(1)</script>');
    expect(JSON.parse(data).countdown.start).toBe('2027-01-03T06:00:00.000Z');
    expect(JSON.parse(data).countdown.end).toBe('2027-01-03T08:00:00.000Z');
  });

  it('builds link previews with absolute addresses', () => {
    expect(render()).toContain('<meta property="og:image" content="https://wedding.example/assets/share.jpg">');
    expect(render({ cover: { ...DEFAULTS.cover, image: '/files/uploads/a.jpg' } })).toContain(
      'content="https://wedding.example/files/uploads/a.jpg"',
    );
    expect(render({ site: { ...DEFAULTS.site, shareImage: 'https://cdn.example/s.jpg' } })).toContain('content="https://cdn.example/s.jpg"');
  });

  it('leaves out switched-off sections and empty extras', () => {
    const sections = Object.fromEntries(Object.keys(DEFAULTS.sections).map((key) => [key, false])) as Invitation['sections'];
    const html = render({ sections, closing: { ...DEFAULTS.closing, footer: '' } });
    for (const id of ['welcome', 'countdown', 'invitation-card', 'events', 'venue', 'blessing', 'wishes', 'closing']) {
      expect(html).not.toContain(`id="${id}"`);
    }
    expect(html).toContain('id="cover"');
    expect(html).not.toContain('class="footer"');
    expect(html).not.toContain('data-music');
  });

  it('adds the music button only with a song', () => {
    const html = render({ music: { url: '/files/uploads/audio-a.mp3', title: 'Nasheed' } });
    expect(html).toContain('<audio data-audio src="/files/uploads/audio-a.mp3"');
    expect(html).toContain('Play music: Nasheed');
  });

  it('says when wishes cannot be stored instead of pretending', () => {
    const html = render({}, { wishesAvailable: false });
    expect(html).toContain('Wishes will open here soon.');
    expect(html).not.toContain('data-wish-form');
  });

  it('applies the chosen design', () => {
    const html = render({ theme: { design: 'emerald', navy: '#0f3b2e', ivory: '#f8f5ec', mist: '#dbe7dc', gold: '#c9a45c' } });
    expect(html).toContain('data-design="emerald"');
    expect(html).toContain('family=Cinzel');
    expect(html).toContain('--navy:#0f3b2e');
    expect(html).toContain('M0 400V175C0 105 88 70 150 0');
  });

  it('uses uploaded photos instead of the drawings', () => {
    const html = render({ venue: { ...DEFAULTS.venue, image: '/files/uploads/hall.jpg', showQr: false } });
    expect(html).toContain('<img src="/files/uploads/hall.jpg" alt="Parappattu Convention Centre" loading="lazy"');
    expect(html).not.toContain('class="qr"');
  });
});
