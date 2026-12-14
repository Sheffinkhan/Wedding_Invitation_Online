import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import QRCode from 'qrcode';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { checkInvitation, type Invitation } from '../src/config.js';
import { resolveEvents, venueMapsLink } from '../src/events.js';
import { renderInvitation } from '../src/render.js';
import { createSite } from '../src/site.js';
import { DEFAULTS } from './fixtures.js';
import { memoryStorage } from './memoryStorage.js';

const HALL = 'https://maps.app.goo.gl/4HVVS9VhbDUfKYd19?g_st=ic';
const CONVENTION_CENTRE = 'https://maps.app.goo.gl/JSFtdxYx7cQzWyFV8';

/** The live setup that sent Get Directions to the wrong place: both events have venues of their own. */
const SETUP: Invitation = checkInvitation(
  {
    ...DEFAULTS,
    venue: { ...DEFAULTS.venue, name: 'Padamugal Madrassa Hall', address: 'Padamugal, Kakkanad,\nErnakulam, Kerala', mapsUrl: HALL },
    events: [
      { ...DEFAULTS.events[0], venue: 'Parappattu Convention Center, Paipra, Pezhakkappilly', mapsUrl: CONVENTION_CENTRE },
      { ...DEFAULTS.events[0], title: 'Reception', venue: 'Padamugal Masjid Hall, 287M+R82, Masjid Rd, Padamughal, Vazhakkala, Kakkanad', mapsUrl: HALL },
    ],
  },
  DEFAULTS,
);

const venueSection = (html: string) => html.slice(html.indexOf('id="venue"'), html.indexOf('</section>', html.indexOf('id="venue"')));

let server: Server | undefined;
afterEach(async () => {
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  server = undefined;
});

describe('the Venue section', () => {
  it('uses its own map link, not the first event’s', () => {
    expect(venueMapsLink(SETUP)).toBe(HALL);
    const html = renderInvitation(SETUP, { baseUrl: 'https://wedding.example', version: 'v', qrSvg: '<svg></svg>', wishesAvailable: true });
    const venue = venueSection(html);
    expect(venue).toContain('Padamugal Madrassa Hall');
    // Get Directions, and tapping the QR code.
    expect(venue.match(/href="https:[^"]+"/g)).toEqual([`href="${HALL}"`, `href="${HALL}"`]);
    expect(venue).not.toContain(CONVENTION_CENTRE);
  });

  it('still lets each event card lead to its own venue', () => {
    expect(resolveEvents(SETUP).map((event) => event.maps)).toEqual([CONVENTION_CENTRE, HALL]);
  });

  it('searches by the venue’s name and address when it has no link, even if the events do', () => {
    const noLink = checkInvitation({ ...SETUP, venue: { ...SETUP.venue, mapsUrl: '' } }, DEFAULTS);
    expect(venueMapsLink(noLink)).toBe(
      'https://www.google.com/maps/search/?api=1&query=Padamugal%20Madrassa%20Hall%2C%20Padamugal%2C%20Kakkanad%2C%20Ernakulam%2C%20Kerala',
    );
  });

  it('puts the venue’s own link in the QR code', async () => {
    const storage = memoryStorage();
    const site = createSite(storage, DEFAULTS);
    await site.invitations.save(SETUP);
    const app = createApp({ ...site, storage, publicDir: path.join(process.cwd(), 'public'), online: false, version: 't' });
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const html = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)).text();
    const expected = await QRCode.toString(HALL, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: SETUP.theme.navy, light: '#ffffff' },
    });
    expect(venueSection(html)).toContain(expected);
  });

  it('allows a long venue name with its address on an event', () => {
    const long = 'x'.repeat(160);
    expect(checkInvitation({ ...SETUP, events: [{ ...SETUP.events[0], venue: long }] }, DEFAULTS).events[0].venue).toBe(long);
    expect(() => checkInvitation({ ...SETUP, events: [{ ...SETUP.events[0], venue: `${long}x` }] }, DEFAULTS)).toThrow('160 characters');
  });
});
