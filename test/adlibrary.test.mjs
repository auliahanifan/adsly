// Runs collectSearch against fixture pages in a real browser; nothing reaches the network.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import { collectSearch } from '../dist/adlibrary.js';

const SEARCH_URL = 'https://www.facebook.com/ads/library/?q=kopi&country=ID';
const LOGIN_URL = 'https://www.facebook.com/login/?next=%2Fads%2Flibrary%2F';

// What Ad Library streams for a search with no matches (`count` is not 0).
const emptyConnection = JSON.stringify({
  data: {
    ad_library_main: {
      search_results_connection: { count: 12, edges: [], page_info: { end_cursor: '', has_next_page: false } },
    },
  },
});

// The logged-out header always carries "Log in" / "Login".
const libraryPage = (loginLabel, message, ssr) =>
  `<body><a href="/login/">${loginLabel}</a><p>${message}</p>` +
  (ssr ? `<script type="application/json">${ssr}</script>` : '') +
  '</body>';

const loginForm = '<body><h1>Log in to Facebook</h1><form id="login_form"><input type="password"></form></body>';

describe('collectSearch with no ads', { concurrency: true }, () => {
  let browser;
  before(async () => {
    browser = await chromium.launch();
  });
  after(async () => {
    await browser.close();
  });

  async function search(respond) {
    const context = await browser.newContext();
    try {
      await context.route('**/*', respond);
      return await collectSearch(await context.newPage(), SEARCH_URL, { limit: 5 });
    } finally {
      await context.close();
    }
  }

  const serve = (body) => (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body });

  const emptyCases = {
    'English page': libraryPage('Log in', 'No ads match your search criteria', emptyConnection),
    'Indonesian page': libraryPage('Login', 'Tidak ada iklan yang sesuai dengan kriteria pencarian Anda.', emptyConnection),
    'SSR data only': libraryPage('Log in', '', emptyConnection),
    'English message only': libraryPage('Log in', 'No ads match your search criteria'),
    'Indonesian message only': libraryPage('Login', 'Tidak ada iklan yang sesuai dengan kriteria pencarian Anda.'),
  };
  for (const [name, html] of Object.entries(emptyCases)) {
    it(`returns 0 ads for an empty result: ${name}`, async () => {
      const res = await search(serve(html));
      assert.equal(res.ads.length, 0);
      assert.deepEqual(res.notices, []);
    });
  }

  const loginRequired = { code: 'LOGIN_REQUIRED', exitCode: 3 };

  it('throws LOGIN_REQUIRED when redirected to the login page', async () => {
    await assert.rejects(
      search((route) =>
        route.request().url() === LOGIN_URL
          ? serve('<body>Log in to continue</body>')(route)
          : // Playwright cannot fulfill a 302, so redirect from the page itself.
            serve(`<script>location.replace(${JSON.stringify(LOGIN_URL)})</script>`)(route)
      ),
      loginRequired
    );
  });

  it('throws LOGIN_REQUIRED when a login form replaces the library', async () => {
    await assert.rejects(search(serve(loginForm)), loginRequired);
  });

  it('warns when an empty result is not confirmed by the page', async () => {
    const res = await search(serve(libraryPage('Log in', 'Something went wrong')));
    assert.equal(res.ads.length, 0);
    assert.match(res.notices.join('\n'), /did not confirm an empty result/);
  });
});
