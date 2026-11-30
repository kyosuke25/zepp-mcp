import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createHash } from 'node:crypto';
import { ZeppClient, ZeppError, encryptCredentials } from '../src/zepp-client';

const config = { ZEPP_EMAIL: 'fixture@example.invalid', ZEPP_PASSWORD: 'fixture-password-only', ZEPP_DEVICE_ID: '12345678-1234-4234-8234-123456789abc' };
const json = (body: unknown, status = 200) => Response.json(body, { status });
const mock = (fn: (url: string, init: RequestInit) => Response | Promise<Response>) =>
  ((input: string | URL | Request, init?: RequestInit) => fn(String(input), init!)) as typeof fetch;

test('encrypted credential wire format is interoperable AES-CBC/PKCS7', async () => {
  const form = new URLSearchParams({ password: 'p+a&ss=✓', emailOrPhone: 'fixture@example.invalid' });
  form.append('token', 'access'); form.append('token', 'refresh');
  const bytes = await encryptCredentials(form);
  const decipher = createDecipheriv('aes-128-cbc', Buffer.from('xeNtBVqzDc6tuNTh'), Buffer.from('MAAAYAAAAAAAAABg'));
  const plain = Buffer.concat([decipher.update(Buffer.from(bytes)), decipher.final()]).toString();
  assert.equal(plain, form.toString());
});
test('two auth POSTs + one history GET + one detail GET, cursor/source propagated; no extra login', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = new ZeppClient(config, mock((url, init) => {
    calls.push({ url, init });
    assert.equal(init.redirect, 'manual');
    if (calls.length === 1) return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access&refresh=fixture-refresh' } });
    if (calls.length === 2) return json({ token_info: { app_token: 'fixture-app-token', user_id: '42', login_token: 'fixture-login' } });
    assert.equal((init.headers as Record<string, string>).apptoken, 'fixture-app-token');
    assert.equal(new URL(url).searchParams.get('userid'), '42');
    if (calls.length === 3) {
      assert.equal(new URL(url).searchParams.get('trackid'), '1700000001');
      return json({ code: 1, data: { summary: [{ trackid: '1700000000', source: 'watch', app_token: 'must-not-return' }], next: 1699999999 } });
    }
    assert.equal(new URL(url).searchParams.get('source'), 'watch');
    return json({ code: 1, data: { trackid: 1700000000, heart_rate: '0,80' } });
  }));
  const authenticated = await Promise.all([client.authenticate(), client.authenticate()]);
  assert.equal(authenticated[0].diagnostics.user_id, '42');
  assert.equal(authenticated[1].diagnostics.user_id, '42');
  const history = await client.listWorkouts('1700000001');
  await client.workoutDetail(String(history.items[0].trackid), String(history.items[0].source));
  assert.deepEqual(calls.map(c => c.init.method), ['POST', 'POST', 'GET', 'GET']);
  assert.equal(history.pages_requested, 1);
  assert.equal(history.next_track_id, '1699999999');
  assert.equal(history.items[0].app_token, undefined);
  assert.deepEqual(client.redact([config.ZEPP_EMAIL, config.ZEPP_PASSWORD, 'fixture-app-token', 'fixture-access']), Array(4).fill('[REDACTED]'));
});
for (const ZEPP_PLATFORM of [undefined, 'invalid', 'ios']) {
  test(`ZEPP_PLATFORM=${ZEPP_PLATFORM} selects the request identity and diagnostics`, async () => {
    const ios = ZEPP_PLATFORM === 'ios';
    const phone = ios ? 'ios_phone' : 'android_phone';
    const userAgent = ios ? 'Zepp/9.12.5 (iPhone; iOS 18.6.2; Scale/3.00)'
      : 'Zepp/9.12.5 (Pixel 4; Android 12; Density/2.75)';
    const calls: { path: string; headers: Headers; params: URLSearchParams; body: RequestInit['body'] }[] = [];
    const client = new ZeppClient({ ...config, ZEPP_PLATFORM }, mock((url, init) => {
      const { pathname, searchParams } = new URL(url);
      calls.push({ path: pathname, headers: new Headers(init.headers), params: searchParams, body: init.body });
      switch (pathname) {
        case '/v2/registrations/tokens':
          return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } });
        case '/v2/client/login':
          return json({ token_info: { app_token: 'fixture-app-token', user_id: '42' } });
        case '/v1/sport/run/history.json':
          return json({ data: { summary: [] } });
        case '/v1/data/band_data.json':
          return json({ data: [] });
        default:
          throw new Error(`Unexpected request: ${pathname}`);
      }
    }));
    assert.equal((await client.listWorkouts()).diagnostics.platform, ios ? 'ios' : 'android');
    await client.dailyData('2025-09-15', '2025-09-15');
    assert.deepEqual(calls.map(call => call.path), [
      '/v2/registrations/tokens', '/v2/client/login', '/v1/sport/run/history.json', '/v1/data/band_data.json',
    ]);
    const [tokens, login, history, daily] = calls;
    assert.deepEqual(Object.fromEntries(tokens.headers), {
      app_name: 'com.huami.midong', appname: 'com.huami.midong', appplatform: phone,
      cv: ios ? '151690_9.12.5' : '151689_9.12.5', vb: ios ? '202509150930' : '202509151347',
      vn: '9.12.5', v: '2.0', 'user-agent': userAgent, 'x-hm-ekv': '1',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
    });
    assert.deepEqual(Object.fromEntries(login.headers), {
      app_name: 'com.huami.webapp', appname: 'com.huami.webapp',
      origin: 'https://user.zepp.com', referer: 'https://user.zepp.com/',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
    });
    const form = login.body as URLSearchParams;
    assert.equal(form.get('device_model'), phone);
    assert.equal(form.get('app_version'), '9.12.5');
    assert.equal(form.get('app_name'), 'com.huami.midong');
    assert.equal(form.get('source'), ios ? 'com.huami.midong:9.12.5:151690'
      : 'com.huami.watch.hmwatchmanager:9.12.5:151689');
    assert.deepEqual(Object.fromEntries(history.headers), {
      apptoken: 'fixture-app-token', appname: 'com.huami.midong', appplatform: phone, 'user-agent': userAgent,
    });
    assert.deepEqual(Object.fromEntries(daily.headers), {
      apptoken: 'fixture-app-token', appname: 'com.xiaomi.hm.health', appplatform: 'web', 'user-agent': userAgent,
    });
    assert.equal(daily.params.get('device_type'), phone);
    assert.equal(client.matches({ ...config, ZEPP_PLATFORM: 'android' }), !ios);
    assert.equal(client.matches({ ...config, ZEPP_PLATFORM: 'ios' }), ios);
  });
}

test('auth HTTP rejection stops once; cooldown retains only numeric code and safe reason', async () => {
  let count = 0;
  const client = new ZeppClient(config, mock(() => { count++; return json({ error_code: '0125', message: config.ZEPP_PASSWORD, access: 'DO-NOT-EMIT' }, 429); }));
  for (let n = 0; n < 2; n++) {
    await assert.rejects(client.authenticate(), error => {
      assert.ok(error instanceof ZeppError);
      assert.deepEqual(error.toJSON(), { stage: 'auth_tokens', http_status: 429, reason: 'upstream_rejected', api_code: '0125' });
      return true;
    });
  }
  assert.equal(count, 1);
});
test('non-JSON/network failures do not leak upstream secrets or retry', async () => {
  for (const response of [() => new Response(config.ZEPP_PASSWORD, { status: 500 }), () => { throw new Error(config.ZEPP_PASSWORD); }]) {
    let count = 0;
    const client = new ZeppClient(config, mock(() => { count++; return response(); }));
    await assert.rejects(client.authenticate(), error => {
      assert.ok(error instanceof ZeppError);
      assert.ok(!JSON.stringify(error).includes(config.ZEPP_PASSWORD));
      return true;
    });
    assert.equal(count, 1);
  }
});
test('missing secrets or invalid region make zero network requests', async () => {
  let count = 0;
  for (const c of [{}, { ...config, ZEPP_REGION: 'https://attacker.invalid' }]) {
    const client = new ZeppClient(c, mock(() => { count++; throw Error(); }));
    await assert.rejects(client.authenticate(), ZeppError);
  }
  assert.equal(count, 0);
});
test('empty history is valid, error code over HTTP 200 is rejected', async () => {
  let n = 0;
  const client = new ZeppClient(config, mock(() => {
    n++;
    if (n === 1) return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } });
    if (n === 2) return json({ token_info: { app_token: 'fixture-token', user_id: 42 } });
    if (n === 3) return json({ code: 1, data: { summary: [], next: -1 } });
    return json({ code: -1, message: config.ZEPP_PASSWORD });
  }));
  assert.equal((await client.listWorkouts()).count, 0);
  await assert.rejects(client.listWorkouts(), ZeppError);
  assert.equal(n, 4);
});

test('token redirect account region and country override configured global data route', async () => {
  const calls: string[] = [];
  const client = new ZeppClient({ ...config, ZEPP_REGION: 'us2', ZEPP_COUNTRY: 'US', ZEPP_DATA_REGION: 'global' }, mock((url, init) => {
    calls.push(url);
    if (calls.length === 1) return new Response(null, { status: 303, headers: {
      location: 'https://example.invalid/?access=fixture-access&region=eu-central-1&country_code=DE&refresh=fixture-refresh' } });
    if (calls.length === 2) {
      assert.equal(new URL(url).hostname, 'api-mifit-de2.zepp.com');
      const form = init.body as URLSearchParams;
      assert.equal(form.get('country_code'), 'DE');
      assert.equal(form.has('countryState'), false);
      return json({ token_info: { app_token: 'fixture-app', user_id: 42 } });
    }
    assert.equal(new URL(url).hostname, 'api-mifit-de2.zepp.com');
    if (calls.length === 3) {
      assert.deepEqual([...new URL(url).searchParams.keys()], ['userid']); // no initial trackid/type/count/source
      return json({ code: 1, data: { summary: [{ trackid: '1700000000', source: 'watch' }], next: -1 } });
    }
    return json({ data: { trackid: 1700000000 } });
  }));
  const history = await client.listWorkouts();
  await client.workoutDetail('1700000000', 'watch');
  assert.equal(calls.length, 4);
  assert.equal(history.diagnostics.resolved_region, 'de2');
  assert.equal(history.diagnostics.route_source, 'token_redirect.region');
  assert.equal(history.diagnostics.auth_country, 'DE');
  assert.equal(history.diagnostics.upstream_http_status.history, 200);
  assert.equal(client.diagnostics().upstream_http_status.detail, 200);
  const serialized = JSON.stringify(history.diagnostics);
  for (const secret of ['fixture-access', 'fixture-refresh', 'fixture-app', config.ZEPP_EMAIL, config.ZEPP_PASSWORD]) assert.ok(!serialized.includes(secret));
});

test('login routing hints take priority over redirect and configuration for BOTH history and detail', async () => {
  for (const routing of [
    { r: { 'api-mifit.zepp.com': 'api-mifit-de2.zepp.com' } },
    { r: { 'api-mifit.huami.com': 'https://api-mifit-de2.huami.com/' } },
    { region: 'eu-central-1' },
    { regist_info: { region: 'eu-central-1' } },
  ]) {
    let n = 0;
    const client = new ZeppClient({ ...config, ZEPP_DATA_REGION: 'global' }, mock(url => {
      n++;
      if (n === 1) return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access&region=us-west-2' } });
      if (n === 2) return json({ ...routing, token_info: { app_token: 'fixture-token', user_id: 42 } });
      assert.ok(new URL(url).hostname.startsWith('api-mifit-de2.'));
      return n === 3 ? json({ data: { summary: [], next: -1 } }) : json({ data: { trackid: 1700000000 } });
    }));
    const history = await client.listWorkouts();
    await client.workoutDetail('1700000000', 'watch');
    assert.equal(n, 4);
    assert.equal(history.diagnostics.resolved_region, 'de2');
    assert.ok(history.diagnostics.route_source.startsWith('login_response.'));
  }
});

test('no routing hints uses explicit fallback, or auth region for auto; never probes shards', async () => {
  for (const fallback of ['auto', 'global', undefined]) {
    let n = 0;
    const client = new ZeppClient({ ...config, ZEPP_DATA_REGION: fallback }, mock(url => {
      n++;
      if (n === 1) return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } });
      if (n === 2) return json({ token_info: { app_token: 'fixture-token', user_id: 42 } });
      assert.equal(new URL(url).hostname, fallback === 'global' ? 'api-mifit.zepp.com' : 'api-mifit-us2.zepp.com');
      return json({ data: { summary: [], next: -1 } });
    }));
    assert.equal((await client.listWorkouts()).count, 0);
    assert.equal(n, 3);
  }
});

test('reject unknown/unsafe upstream routing without sending a token to it or emitting raw values', async () => {
  for (const malicious of ['https://api-mifit-de2.zepp.com.attacker.invalid', 'https://fixture-token' + '@' + 'api-mifit-de2.zepp.com',
    'https://api-mifit-de2.zepp.com/path?access=fixture-token', 'https://api-mifit-de2.zepp.com:8443', 'api-mifit-constructor.zepp.com', 'api-mifit-__proto__.zepp.com', 'fixture-token']) {
    let n = 0;
    const client = new ZeppClient(config, mock(() => {
      n++;
      if (n === 1) return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } });
      return json({ r: { 'api-mifit.zepp.com': malicious }, token_info: { app_token: 'fixture-token', user_id: 42 } });
    }));
    await assert.rejects(client.listWorkouts(), error => {
      assert.ok(error instanceof ZeppError);
      assert.equal(error.reason, 'unsupported_account_routing');
      assert.ok(!JSON.stringify({ error, diagnostics: client.diagnostics() }).includes(malicious));
      return true;
    });
    assert.equal(n, 2);
  }
});

test('unknown redirect region stops before token exchange and cursor is validated before any call', async () => {
  let n = 0;
  const client = new ZeppClient(config, mock(() => {
    n++; return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access&region=fixture-secret-region' } });
  }));
  await assert.rejects(client.listWorkouts('not-a-cursor'), ZeppError);
  assert.equal(n, 0);
  await assert.rejects(client.listWorkouts(), error => error instanceof ZeppError && error.reason === 'unsupported_account_region');
  assert.equal(n, 1);
  assert.equal(client.diagnostics().redirect_region_present, true);
  assert.ok(!JSON.stringify(client.diagnostics()).includes('fixture-secret-region'));
});

test('non-numeric account identifiers are rejected without exposing arbitrary upstream text', async () => {
  let n = 0;
  const client = new ZeppClient(config, mock(() => {
    n++;
    if (n === 1) return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } });
    return json({ token_info: { app_token: 'fixture-token', user_id: 'fixture-upstream-secret' } });
  }));
  await assert.rejects(client.authenticate(), ZeppError);
  assert.equal(client.diagnostics().user_id, null);
  assert.ok(!JSON.stringify(client.diagnostics()).includes('fixture-upstream-secret'));
  assert.equal(n, 2);
});

test('auth display-name hints do not add API calls or disclose response tokens and other profile fields', async () => {
  for (const nickname of ['Fixture Runner', 'fixture-app', 'fixture-access', 'fixture-refresh', 'fixture-login', config.ZEPP_EMAIL, config.ZEPP_PASSWORD]) {
    let n = 0;
    const client = new ZeppClient(config, mock(() => {
      n++;
      if (n === 1) return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access&refresh=fixture-refresh' } });
      return json({ token_info: { app_token: 'fixture-app', user_id: 42, login_token: 'fixture-login' },
        user_info: { nickname, email: 'fixture@example.invalid', height: 180, avatar: 'fixture-private-avatar' } });
    }));
    const auth = await client.authenticate();
    assert.equal(n, 2);
    assert.equal(auth.diagnostics.account_profile.display_name, nickname === 'Fixture Runner' ? nickname : null);
    assert.equal(auth.diagnostics.account_profile.authentication_method, 'email_password');
    for (const secret of ['fixture-app', 'fixture-access', 'fixture-refresh', 'fixture-login', config.ZEPP_EMAIL, config.ZEPP_PASSWORD, 'fixture-private-avatar']) {
      assert.ok(!JSON.stringify(auth).includes(secret));
    }
  }
});

test('JP account: unrecognized login metadata cannot veto a validated non-us2 redirect', async () => {
  for (const region of ['JP', { country: 'JP' }, null, 123]) {
    let n = 0;
    const client = new ZeppClient({ ...config, ZEPP_REGION: 'us2', ZEPP_DATA_REGION: 'auto', ZEPP_COUNTRY: 'US' }, mock((url, init) => {
      n++;
      if (n === 1) return new Response(null, { status: 303, headers: {
        location: 'https://example.invalid/?access=fixture-access&region=eu-central-1&country_code=JP' } });
      if (n === 2) {
        assert.equal(new URL(url).hostname, 'api-mifit-de2.zepp.com');
        assert.equal((init.body as URLSearchParams).get('country_code'), 'JP');
        return json({ region, token_info: { app_token: 'fixture-token', user_id: 42 } });
      }
      assert.equal(new URL(url).hostname, 'api-mifit-de2.zepp.com');
      return n === 3 ? json({ data: { summary: [{ trackid: 1700000000, source: 'watch' }], next: -1 } }) : json({ data: { trackid: 1700000000 } });
    }));
    const history = await client.listWorkouts();
    await client.workoutDetail('1700000000', 'watch');
    assert.equal(n, 4);
    assert.equal(history.diagnostics.auth_country, 'JP');
    assert.equal(history.diagnostics.route_source, 'token_redirect.region');
    assert.equal(history.diagnostics.resolved_region, 'de2');
    assert.equal(history.diagnostics.login_host, 'api-mifit-de2.zepp.com');
    assert.equal(history.diagnostics.token_redirect_region, 'de2');
    assert.deepEqual(history.diagnostics.routing_warnings, ['unrecognized_login_region']);
  }
});

test('recognized login route wins even when another region field is unrecognized; host wrappers are validated', async () => {
  for (const routing of [
    { region: 'JP', r: { 'api-mifit.zepp.com': ['api-mifit-us3.zepp.com'] } },
    { region: { region: 'us3' } },
    { region: 'api-mifit-us3.zepp.com' },
    { region: 'JP', regist_info: { region: 'us3' } },
    { region: 'JP', r: { 'api-mifit.zepp.com': { host: 'api-mifit-us3.zepp.com' } } },
  ]) {
    let n = 0;
    const client = new ZeppClient({ ...config, ZEPP_DATA_REGION: 'auto' }, mock(url => {
      n++;
      if (n === 1) return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access&region=us-west-2&country_code=JP' } });
      if (n === 2) return json({ ...routing, token_info: { app_token: 'fixture-token', user_id: 42 } });
      assert.equal(new URL(url).hostname, 'api-mifit-us3.zepp.com');
      return json({ data: { summary: [], next: -1 } });
    }));
    const history = await client.listWorkouts();
    assert.equal(history.diagnostics.resolved_region, 'us3');
    assert.ok(history.diagnostics.route_source.startsWith('login_response.'));
    assert.equal(n, 3);
  }
});

test('unknown login region without any usable response route cannot silently choose configured us2', async () => {
  let n = 0;
  const client = new ZeppClient(config, mock(() => {
    n++;
    if (n === 1) return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } });
    return json({ region: { opaque: 'fixture-must-not-emit' }, token_info: { app_token: 'fixture-token', user_id: 42 } });
  }));
  await assert.rejects(client.listWorkouts(), error => error instanceof ZeppError && error.reason === 'unsupported_account_routing');
  assert.equal(n, 2);
  assert.equal(client.diagnostics().login_region_shape, 'object');
  assert.equal(client.diagnostics().resolved_region, null);
  assert.ok(!JSON.stringify(client.diagnostics()).includes('fixture-must-not-emit'));
});

for (const stage of ['detail', 'history'] as const) {
  const status = 401;
  test(`${stage} ${status} reauthenticates once and retries with the new session and route`, async () => {
    let logins = 0, tokens = 0, gets = 0;
    const requests: URL[] = [];
    const client = new ZeppClient(config, mock((url, init) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/tokens')) {
        tokens++;
        return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } });
      }
      if (parsed.pathname.endsWith('/login')) {
        logins++;
        return json({ region: logins === 1 ? 'us2' : 'de2', token_info: { app_token: `fixture-token-${logins}`, user_id: logins === 1 ? 42 : 43 } });
      }
      gets++; requests.push(parsed);
      assert.equal((init.headers as Record<string, string>).apptoken, `fixture-token-${logins}`);
      return gets === 1 ? new Response('fixture-private-error', { status })
        : json({ data: stage === 'detail' ? { trackid: 1700000000 } : { summary: [], next: -1 } });
    }));
    await client.authenticate();
    if (stage === 'detail') assert.equal((await client.workoutDetail('1700000000', 'watch')).trackid, 1700000000);
    else assert.equal((await client.listWorkouts('1700000001')).count, 0);
    assert.deepEqual({ logins, tokens, gets }, { logins: 2, tokens: 2, gets: 2 });
    assert.equal(requests[0].hostname, 'api-mifit-us2.zepp.com');
    assert.equal(requests[1].hostname, 'api-mifit-de2.zepp.com');
    assert.equal(requests[1].searchParams.get('userid'), '43');
    assert.equal(requests[1].searchParams.get('trackid'), stage === 'detail' ? '1700000000' : '1700000001');
    if (stage === 'detail') assert.equal(requests[1].searchParams.get('source'), 'watch');
    const diagnostics = client.diagnostics();
    assert.equal(diagnostics.retry_count, 1);
    assert.equal(diagnostics.last_retry?.stage, stage);
    assert.equal(diagnostics.last_retry?.http_status, status);
    assert.ok(Number.isFinite(Date.parse(diagnostics.last_retry!.at)));
    assert.equal(diagnostics.upstream_http_status[stage], 200);
    for (const secret of ['fixture-access', 'fixture-token-1', 'fixture-token-2', 'fixture-private-error', config.ZEPP_PASSWORD]) {
      assert.ok(!JSON.stringify(diagnostics).includes(secret));
    }
  });
  test(`${stage} persistent ${status} stops after one retry without poisoning subsequent authentication`, async () => {
    let logins = 0, tokens = 0, gets = 0;
    const client = new ZeppClient(config, mock(url => {
      if (url.includes('/tokens')) { tokens++; return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } }); }
      if (url.includes('/login')) { logins++; return json({ token_info: { app_token: `fixture-token-${logins}`, user_id: 42 } }); }
      gets++; return json({ message: 'fixture-private-error' }, status);
    }));
    const request = () => stage === 'detail' ? client.workoutDetail('1700000000', 'watch') : client.listWorkouts();
    await assert.rejects(request(), e => e instanceof ZeppError && e.stage === stage && e.http_status === status && e.reason === 'upstream_rejected');
    assert.deepEqual({ logins, tokens, gets }, { logins: 2, tokens: 2, gets: 2 });
    assert.equal(client.diagnostics().retry_count, 1);
    // Both rejected tokens were cleared; a new explicit call can log in immediately.
    assert.equal((await client.authenticate()).authenticated, true);
    assert.deepEqual({ logins, tokens, gets }, { logins: 3, tokens: 3, gets: 2 });
  });
}

test('reauthentication login failure retains auth cooldown and does not retry the data request', async () => {
  let tokens = 0, logins = 0, gets = 0;
  const client = new ZeppClient(config, mock(url => {
    if (url.includes('/tokens')) {
      tokens++;
      return tokens === 1 ? new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } }) : json({ error_code: 429 }, 429);
    }
    if (url.includes('/login')) { logins++; return json({ token_info: { app_token: 'fixture-token', user_id: 42 } }); }
    gets++; return json({ code: -1 }, 401);
  }));
  for (let i = 0; i < 2; i++) {
    await assert.rejects(client.workoutDetail('1700000000', 'watch'), e => e instanceof ZeppError && e.stage === 'auth_tokens' && e.http_status === 429);
  }
  assert.deepEqual({ tokens, logins, gets }, { tokens: 2, logins: 1, gets: 1 });
});

test('cached authentication identifies cache use and labels upstream statuses as last observed', async () => {
  let n = 0;
  const client = new ZeppClient(config, mock(() => ++n === 1
    ? new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } })
    : json({ token_info: { app_token: 'fixture-token', user_id: 42 } })));
  assert.equal((await client.authenticate()).diagnostics.authentication_source, 'login');
  const cached = await client.authenticate();
  assert.equal(cached.diagnostics.authentication_source, 'cache');
  assert.equal(cached.diagnostics.upstream_status_scope, 'last_observed');
  assert.equal(cached.diagnostics.retry_count, 0);
  assert.equal(cached.diagnostics.last_retry, null);
  assert.equal(n, 2);
});

test('history preserves all gearId forms and omits absent keys while removing nested secrets', async () => {
  let n = 0;
  const summary = [
    { trackid: '1700000000', gearId: 'fixture-gear-a' },
    { trackid: '1700000001', gearId: 7 },
    { trackid: '1700000002', gearId: null },
    { trackid: '1700000003' },
    { trackid: '1700000004', gearId: { token: 'fixture-private' } },
  ];
  const client = new ZeppClient(config, mock(() => {
    n++;
    if (n === 1) return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } });
    if (n === 2) return json({ token_info: { app_token: 'fixture-token', user_id: 42 } });
    return json({ data: { summary, next: -1 } });
  }));
  const history = await client.listWorkouts();
  assert.deepEqual(history.items, summary.map((item, i) => i === 4 ? { trackid: item.trackid, gearId: {} } : item));
  assert.equal(n, 3);
});

test('full history surface keeps unknown fields, compound values, nulls and sport-specific metrics', async () => {
  let n = 0;
  const entry = { trackid: '1700000000', source: 'watch', gearId: 'fixture-gear', newScore: 0,
    hyrox: { stations: [{ label: 'fixture-row', score: 7, access_token: 'fixture-private' }] },
    strength: [{ reps: 12, weight: 30 }], nullable: null, active: false, training_sessions: 2,
    session_id: 'fixture-private', token_info: { value: 'fixture-private' }, password: 'fixture-private',
    shoeName: 'Fixture shoe', profile: { birthday: '2000-01-01', refresh: 'fixture-private' } };
  const client = new ZeppClient(config, mock(() => {
    if (++n === 1) return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } });
    if (n === 2) return json({ token_info: { app_token: 'fixture-token', user_id: 42 } });
    return json({ data: { summary: [entry], next: -1 } });
  }));
  const result = await client.listWorkouts();
  assert.deepEqual(result.items[0], { trackid: entry.trackid, source: 'watch', gearId: 'fixture-gear', newScore: 0,
    hyrox: { stations: [{ label: 'fixture-row', score: 7 }] }, strength: [{ reps: 12, weight: 30 }],
    nullable: null, active: false, training_sessions: 2, shoeName: 'Fixture shoe', profile: { birthday: '2000-01-01' } });
  assert.equal(JSON.stringify(result).includes('fixture-private'), false);
  assert.equal(n, 3);
});

test('KV restores the routed session across clients and replaces it after a 401 using the same device ID', async () => {
  const records = new Map<string, string>();
  const kv = {
    async get(key: string) { return JSON.parse(records.get(key) ?? 'null'); },
    async put(key: string, value: string, options: KVNamespacePutOptions) {
      assert.equal(options.expirationTtl, 21 * 86400);
      records.set(key, value);
    },
  } as NonNullable<ConstructorParameters<typeof ZeppClient>[0]['ZEPP_SESSION']>;
  const settings = { ...config, ZEPP_SESSION: kv };
  let registrations = 0;
  const deviceIds: string[] = [];
  const requests: { token: string | null; host: string; user: string | null }[] = [];
  let status = 200;
  const fetcher = mock((url, init) => {
    const target = new URL(url);
    if (target.pathname.endsWith('/tokens')) {
      registrations++;
      return new Response(null, { status: 303, headers: { location: 'https://example.invalid/?access=fixture-access' } });
    }
    if (target.pathname.endsWith('/login')) {
      deviceIds.push((init.body as URLSearchParams).get('device_id')!);
      return json({ region: registrations === 1 ? 'de2' : 'us3',
        token_info: { app_token: `fixture-app-${registrations}`, login_token: 'fixture-login-secret', user_id: 40 + registrations } });
    }
    requests.push({ token: new Headers(init.headers).get('apptoken'), host: target.hostname, user: target.searchParams.get('userid') });
    return registrations === 1 && status !== 200 ? json({ message: 'rejected' }, status) : json({ data: { summary: [] } });
  });

  await new ZeppClient(settings, fetcher).authenticate();
  const restored = new ZeppClient(settings, fetcher);
  assert.equal((await restored.listWorkouts()).diagnostics.authentication_source, 'kv_cache');
  assert.equal(restored.redact('fixture-login-secret'), '[REDACTED]');
  assert.equal(registrations, 1);

  status = 403;
  await assert.rejects(restored.listWorkouts(), error => error instanceof ZeppError && error.http_status === 403);
  assert.equal(registrations, 1);
  assert.equal(restored.diagnostics().retry_count, 0);

  status = 401;
  await restored.listWorkouts();
  assert.equal(restored.diagnostics().retry_count, 1);
  assert.deepEqual(deviceIds, [config.ZEPP_DEVICE_ID, config.ZEPP_DEVICE_ID]);
  assert.deepEqual(requests, [
    ...Array.from({ length: 3 }, () => ({ token: 'fixture-app-1', host: 'api-mifit-de2.zepp.com', user: '41' })),
    { token: 'fixture-app-2', host: 'api-mifit-us3.zepp.com', user: '42' },
  ]);
  assert.equal((await new ZeppClient(settings, fetcher).authenticate()).diagnostics.authentication_source, 'kv_cache');
  assert.equal(registrations, 2);

  // An expired record can still be returned by an eventually consistent cache.
  const [key, value] = [...records.entries()][0];
  records.set(key, JSON.stringify({ ...JSON.parse(value), saved_at: Date.now() - 22 * 86400000 }));
  assert.equal((await new ZeppClient(settings, fetcher).authenticate()).diagnostics.authentication_source, 'login');
  assert.equal(registrations, 3);

  // Simulate a deployment with only the original, unscoped Android record.
  const legacyScope = [config.ZEPP_EMAIL, config.ZEPP_DEVICE_ID, 'us2', 'US', 'auto'];
  const legacyKey = 'session:v1:' + createHash('sha256').update(JSON.stringify(legacyScope)).digest('hex');
  records.set(legacyKey, records.get(key)!);
  records.delete(key);
  assert.equal((await new ZeppClient(settings, fetcher).authenticate()).diagnostics.authentication_source, 'kv_cache');
  const iosSettings = { ...settings, ZEPP_PLATFORM: 'ios' };
  assert.equal((await new ZeppClient(iosSettings, fetcher).authenticate()).diagnostics.authentication_source, 'login');
  assert.equal((await new ZeppClient(iosSettings, fetcher).authenticate()).diagnostics.user_id, '44');
  assert.equal((await new ZeppClient(settings, fetcher).authenticate()).diagnostics.user_id, '43');
  assert.equal(registrations, 4);
});

test('missing or invalid device IDs fail before contacting Zepp', async () => {
  for (const ZEPP_DEVICE_ID of [undefined, 'invalid']) {
    let calls = 0;
    const client = new ZeppClient({ ...config, ZEPP_DEVICE_ID }, mock(() => { calls++; return json({}); }));
    await assert.rejects(client.authenticate(), error => error instanceof ZeppError && error.reason === 'missing_or_invalid_device_id');
    assert.equal(calls, 0);
  }
});
