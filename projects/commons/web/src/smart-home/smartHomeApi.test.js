import { afterEach, expect, it, vi } from 'vitest';
import { fetchHomeState } from './smartHomeApi.js';

vi.mock('../api.js', () => ({ getUrl: () => 'https://api.example.test' }));
afterEach(() => vi.unstubAllGlobals());

const as = (id) => ({ auth: { getSession: async () => ({ data: { session: { access_token: `token-${id}`, user: { id } } } }) } });
const home = (name) => ({ ok: true, status: 200, headers: new Headers({ etag: `"${name}"` }), json: async () => ({ name }) });
const sentEtag = () => fetch.mock.lastCall[1].headers['If-None-Match'];

it('reuses the cached home for one account only, even when an answer arrives after a switch', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => home('ana')));
  await fetchHomeState(as('ana'));
  fetch.mockResolvedValue({ ok: false, status: 304 });
  expect(await fetchHomeState(as('ana'))).toEqual({ name: 'ana' });
  expect(sentEtag()).toBe('"ana"');

  let answerAna;
  fetch.mockReturnValueOnce(new Promise((resolve) => { answerAna = resolve; }));
  const late = fetchHomeState(as('ana'));
  await vi.waitFor(() => expect(answerAna).toBeDefined());
  fetch.mockResolvedValue(home('ben'));
  await fetchHomeState(as('ben'));
  expect(sentEtag()).toBeUndefined();
  answerAna(home('ana'));
  await late;
  await fetchHomeState(as('ben'));
  expect(sentEtag()).toBe('"ben"');
});
