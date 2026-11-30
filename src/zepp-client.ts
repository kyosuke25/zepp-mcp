import { gearData } from './gear-data';
import { decodeBandDays, decodedJsonFields, parseEmbeddedJson } from './health-data';
import { publicUpstreamData } from './upstream-data';
import { accountProfile, emptyAccountProfile } from './account-profile';
import { apiOrigin, countryCode, dataRoute, loginRouting, normalizeRegion } from './routing';
/** Independent Workers-compatible client; no MCP imports.
 * Encrypted auth protocol reference: argrento/huami-token, huami_token/{zepp,constants,helpers}.py
 * History/detail protocol reference: frankherchet/zepp-mcp, src/zepp_mcp/client.py.
 * Independently implemented with Web Crypto and fetch; no third-party login logger.
 */
export interface ZeppConfig {
  ZEPP_EMAIL?: string; ZEPP_PASSWORD?: string; ZEPP_DEVICE_ID?: string;
  ZEPP_PLATFORM?: string;
  ZEPP_SESSION?: Pick<KVNamespace, 'get' | 'put'>;
  ZEPP_REGION?: string; ZEPP_COUNTRY?: string; ZEPP_DATA_REGION?: string;
}
export type Fetcher = typeof fetch;
export type JsonObject = Record<string, unknown>;
export class ZeppError extends Error {
  constructor(public readonly stage: string, public readonly http_status: number | null,
    public readonly reason: string, public readonly api_code?: string) {
    super(`${stage}: ${reason}`);
  }
  toJSON() { return { stage: this.stage, http_status: this.http_status, reason: this.reason,
    ...(this.api_code ? { api_code: this.api_code } : {}) }; }
}
function object(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}
const identities = {
  android: {
    phone: 'android_phone',
    version: '9.12.5',
    build: '151689',
    vb: '202509151347',
    sourceApp: 'com.huami.watch.hmwatchmanager',
    userAgent: 'Zepp/9.12.5 (Pixel 4; Android 12; Density/2.75)',
  },
  ios: {
    phone: 'ios_phone',
    version: '9.12.5',
    build: '151690',
    vb: '202509150930',
    sourceApp: 'com.huami.midong',
    userAgent: 'Zepp/9.12.5 (iPhone; iOS 18.6.2; Scale/3.00)',
  },
} as const;

function platform(value: ZeppConfig['ZEPP_PLATFORM']): keyof typeof identities {
  return value === 'ios' ? 'ios' : 'android';
}

async function sessionKey(scope: string[]): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(scope)));
  return 'session:v1:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
// Public protocol constants from huami-token, NOT user secrets or encryption at rest.
const protocolKey = 'xeNtBVqzDc6tuNTh';
const protocolIV = 'MAAAYAAAAAAAAABg';
export async function encryptCredentials(form: URLSearchParams): Promise<ArrayBuffer> {
  const encode = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encode.encode(protocolKey), 'AES-CBC', false, ['encrypt']);
  // Web Crypto AES-CBC applies PKCS#7 padding itself.
  return crypto.subtle.encrypt({ name: 'AES-CBC', iv: encode.encode(protocolIV) }, key, encode.encode(form.toString()));
}

const sessionMaxAge = 21 * 86400;
const memoryMaxAge = 15 * 60000;
interface StoredSession {
  app_token: string;
  login_token?: string;
  user_id: string;
  saved_at: number;
  data_origin: string;
  route_source: string;
  auth_region?: string;
  auth_country?: string;
  redirect_region?: string;
  redirect_region_present: boolean;
  login_hint_region?: string;
  login_region_shape: string;
  login_region_present: boolean;
  login_map_present: boolean;
  routing_warnings: string[];
  profile: ReturnType<typeof emptyAccountProfile>;
}

export class ZeppClient {
  #config: ZeppConfig;
  #fetch: Fetcher;
  readonly #platform: keyof typeof identities;
  readonly #identity: typeof identities[keyof typeof identities];
  #token?: string;
  #userId?: string;
  #access?: string;
  #expires = 0;
  #rejectedToken?: string;
  #sessionKey?: string;
  #profile = emptyAccountProfile();
  #redactionSecrets: string[] = [];
  #dataOrigin?: string;
  #resolvedRegion?: string;
  #routeSource = 'not_authenticated';
  #authRegion?: string;
  #authCountry?: string;
  #redirectRegionPresent = false;
  #loginRegionPresent = false;
  #loginMapPresent = false;
  #statuses: Record<string, number | null> = {};
  #historyCursor: string | null = null;
  #loginHost?: string;
  #redirectRegion?: string;
  #loginHintRegion?: string;
  #loginRegionShape = 'missing';
  #routingWarnings: string[] = [];
  #pending?: Promise<void>;
  #authSource = 'not_authenticated';
  #retryCount = 0;
  #lastRetry: { stage: string; at: string; http_status: number } | null = null;
  #failure?: { until: number; error: ZeppError };
  constructor(config: ZeppConfig, fetcher: Fetcher = fetch) {
    this.#config = { ...config };
    this.#platform = platform(config.ZEPP_PLATFORM);
    this.#identity = identities[this.#platform];
    // A native Workers fetch must not be called with this client as its receiver.
    this.#fetch = (input, init) => fetcher(input, init);
  }
  matches(c: ZeppConfig): boolean {
    return this.#platform === platform(c.ZEPP_PLATFORM) &&
      (['ZEPP_EMAIL', 'ZEPP_PASSWORD', 'ZEPP_DEVICE_ID', 'ZEPP_SESSION', 'ZEPP_REGION', 'ZEPP_COUNTRY', 'ZEPP_DATA_REGION'] as const)
      .every(k => c[k] === this.#config[k]);
  }
  diagnostics() {
    return { platform: this.#platform, implementation_version: '0.2.16', user_id: this.#userId ?? null,
      authentication_source: this.#authSource, upstream_status_scope: 'last_observed',
      retry_count: this.#retryCount, last_retry: this.#lastRetry ? { ...this.#lastRetry } : null,
      account_profile: { ...this.#profile },
      configured: { auth_region: normalizeRegion(this.#config.ZEPP_REGION ?? 'us2') ?? 'invalid',
        data_region: this.#config.ZEPP_DATA_REGION === 'auto' || !this.#config.ZEPP_DATA_REGION ? 'auto' : normalizeRegion(this.#config.ZEPP_DATA_REGION) ?? 'invalid',
        country: countryCode(this.#config.ZEPP_COUNTRY ?? 'US') ?? 'invalid' },
      resolved_region: this.#resolvedRegion ?? null,
      history_host: this.#dataOrigin ? new URL(this.#dataOrigin).hostname : null,
      route_source: this.#routeSource, auth_region: this.#authRegion ?? null,
      auth_country: this.#authCountry ?? null,
      login_host: this.#loginHost ?? null,
      token_redirect_region: this.#redirectRegion ?? null,
      login_hint_region: this.#loginHintRegion ?? null,
      login_region_shape: this.#loginRegionShape,
      routing_warnings: [...this.#routingWarnings],
      redirect_region_present: this.#redirectRegionPresent,
      login_region_present: this.#loginRegionPresent, login_route_map_present: this.#loginMapPresent,
      upstream_http_status: { ...this.#statuses, auth_tokens: this.#statuses.auth_tokens ?? null, auth_login: this.#statuses.auth_login ?? null,
        history: this.#statuses.history ?? null, detail: this.#statuses.detail ?? null } as Record<string, number | null>,
      history_request: { cursor_track_id: this.#historyCursor, cursor_mode: this.#historyCursor === null ? 'omitted_first_page' : 'explicit',
        source_filter: null, type_filter: null, count_filter: null } };
  }
  /** All strings from upstream or tools pass this filter before MCP output. */
  redact(value: unknown): unknown {
    if (typeof value === 'string') {
      for (const secret of [this.#config.ZEPP_EMAIL, this.#config.ZEPP_PASSWORD, this.#token, this.#rejectedToken, this.#access, ...this.#redactionSecrets]) {
        if (secret) value = (value as string).split(secret).join('[REDACTED]');
      }
      const parsed = parseEmbeddedJson(value as string);
      if (parsed) {
        const redacted = this.redact(parsed.value);
        if (JSON.stringify(parsed.value) !== JSON.stringify(redacted)) {
          const json = JSON.stringify(redacted);
          return parsed.encoding === 'json' ? json : btoa(Array.from(new TextEncoder().encode(json), b => String.fromCharCode(b)).join(''));
        }
      }
      return value;
    }
    if (Array.isArray(value)) return value.map(v => this.redact(v));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.redact(v)]));
    return value;
  }
  async #request(stage: string, url: string, init: RequestInit): Promise<Response> {
    try {
      // No redirects (including auth redirects); retry policy belongs to #get. Hard deadline.
      this.#statuses[stage] = null;
      const response = await this.#fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(20000) });
      this.#statuses[stage] = response.status;
      return response;
    } catch { throw new ZeppError(stage, null, 'network_or_timeout'); }
  }
  async #json(stage: string, response: Response, allowEmptyObject = false): Promise<JsonObject> {
    let raw: unknown;
    try { raw = await response.json(); }
    catch { throw new ZeppError(stage, response.status, 'non_json_response'); }
    const data = object(raw);
    const code = data.error_code ?? data.code;
    // Never emit upstream free-text messages, URLs, headers or bodies.
    const safeCode = typeof code === 'number' || typeof code === 'string' ? String(code) : '';
    const apiCode = /^\d{1,8}$/.test(safeCode) ? safeCode : undefined;
    if (!response.ok || data.error_code !== undefined || (data.code !== undefined && ![0, 1, 200, '0', '1', '200'].includes(data.code as number))) {
      throw new ZeppError(stage, response.status, 'upstream_rejected', apiCode);
    }
    if ((!allowEmptyObject || raw === null || typeof raw !== 'object' || Array.isArray(raw)) && Object.keys(data).length === 0) {
      throw new ZeppError(stage, response.status, 'invalid_json_shape');
    }
    return data;
  }
  async authenticate() {
    if (this.#token && Date.now() < this.#expires) {
      this.#authSource = 'cache';
      return { authenticated: true as const, diagnostics: this.diagnostics() };
    }
    this.#authSource = this.#pending ? 'shared_login' : 'login';
    if (this.#failure && Date.now() < this.#failure.until) {
      this.#authSource = 'failure_cache';
      throw this.#failure.error;
    }
    this.#pending ??= this.#loadSession().catch(error => {
      const safe = error instanceof ZeppError ? error : new ZeppError('auth', null, 'unexpected_failure');
      if (['auth_tokens', 'auth_login'].includes(safe.stage)) {
        this.#failure = { until: Date.now() + 300000, error: safe };
      }
      throw safe;
    }).finally(() => { this.#pending = undefined; });
    await this.#pending;
    return { authenticated: true as const, diagnostics: this.diagnostics() };
  }
  async #loadSession(): Promise<void> {
    const c = this.#config;
    if (!c.ZEPP_EMAIL || !c.ZEPP_PASSWORD) throw new ZeppError('config', null, 'missing_zepp_secrets');
    const deviceId = c.ZEPP_DEVICE_ID;
    if (!deviceId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deviceId)) {
      throw new ZeppError('config', null, 'missing_or_invalid_device_id');
    }
    const kv = c.ZEPP_SESSION;
    if (kv) {
      const scope = [c.ZEPP_EMAIL, deviceId, c.ZEPP_REGION ?? 'us2',
        c.ZEPP_COUNTRY ?? 'US', c.ZEPP_DATA_REGION || 'auto'];
      this.#sessionKey ??= await sessionKey([...scope, this.#platform]);
      let session: StoredSession | null;
      try {
        session = await kv.get<StoredSession>(this.#sessionKey, 'json');
        // Sessions written before platform scoping were all Android sessions.
        if (!session && this.#platform === 'android') {
          session = await kv.get<StoredSession>(await sessionKey(scope), 'json');
        }
      } catch { throw new ZeppError('session', null, 'kv_read_failed'); }
      if (session && this.#restoreSession(session)) return;
    }

    const session = await this.#login(deviceId);
    if (kv) {
      try { await kv.put(this.#sessionKey!, JSON.stringify(session), { expirationTtl: sessionMaxAge }); }
      catch {
        this.#token = undefined;
        this.#expires = 0;
        const error = new ZeppError('session', null, 'kv_write_failed');
        this.#failure = { until: Date.now() + 300000, error };
        throw error;
      }
    }
    this.#expires = session.saved_at + memoryMaxAge;
  }
  #restoreSession(session: StoredSession): boolean {
    const route = dataRoute(session.data_origin);
    const now = Date.now();
    const expiration = session.saved_at + sessionMaxAge * 1000;
    if (!route || typeof session.app_token !== 'string' || !session.app_token ||
      session.app_token === this.#rejectedToken || typeof session.user_id !== 'string' || !/^\d{1,30}$/.test(session.user_id) ||
      !Number.isFinite(session.saved_at) || session.saved_at > now || expiration <= now ||
      !session.profile || !Array.isArray(session.routing_warnings)) return false;

    this.#token = session.app_token;
    this.#userId = session.user_id;
    this.#access = undefined;
    this.#redactionSecrets = typeof session.login_token === 'string' ? [session.login_token] : [];
    this.#dataOrigin = route.origin;
    this.#resolvedRegion = route.region;
    this.#routeSource = session.route_source;
    this.#authRegion = normalizeRegion(session.auth_region);
    this.#authCountry = countryCode(session.auth_country);
    this.#loginHost = this.#authRegion ? new URL(apiOrigin('api-mifit', this.#authRegion)).hostname : undefined;
    this.#redirectRegion = session.redirect_region;
    this.#redirectRegionPresent = session.redirect_region_present;
    this.#loginHintRegion = session.login_hint_region;
    this.#loginRegionShape = session.login_region_shape;
    this.#loginRegionPresent = session.login_region_present;
    this.#loginMapPresent = session.login_map_present;
    this.#routingWarnings = session.routing_warnings;
    this.#profile = session.profile;
    this.#failure = undefined;
    this.#expires = Math.min(now + memoryMaxAge, expiration);
    this.#authSource = 'kv_cache';
    return true;
  }
  async #login(deviceId: string): Promise<StoredSession> {
    this.#token = this.#userId = this.#access = undefined;
    this.#profile = emptyAccountProfile();
    this.#redactionSecrets = [];
    this.#loginHost = this.#redirectRegion = this.#loginHintRegion = undefined;
    this.#loginRegionShape = 'missing';
    this.#routingWarnings = [];
    const c = this.#config;
    if (!c.ZEPP_EMAIL || !c.ZEPP_PASSWORD) throw new ZeppError('config', null, 'missing_zepp_secrets');
    this.#dataOrigin = this.#resolvedRegion = this.#authRegion = this.#authCountry = undefined;
    this.#routeSource = 'not_authenticated';
    this.#statuses = {};
    this.#redirectRegionPresent = this.#loginRegionPresent = this.#loginMapPresent = false;
    let country = c.ZEPP_COUNTRY ?? 'US';
    if (!/^[A-Z]{2}$/.test(country)) throw new ZeppError('config', null, 'invalid_country');
    const configuredRegion = normalizeRegion(c.ZEPP_REGION ?? 'us2');
    const fallbackRegion = c.ZEPP_DATA_REGION && c.ZEPP_DATA_REGION !== 'auto' ? normalizeRegion(c.ZEPP_DATA_REGION) : undefined;
    if (!configuredRegion || (c.ZEPP_DATA_REGION && c.ZEPP_DATA_REGION !== 'auto' && !fallbackRegion)) throw new ZeppError('config', null, 'invalid_region');
    const authHost = apiOrigin('api-user', configuredRegion);
    const form = new URLSearchParams({ emailOrPhone: c.ZEPP_EMAIL, state: 'REDIRECTION', client_id: 'HuaMi',
      password: c.ZEPP_PASSWORD, redirect_uri: 'https://s3-us-west-2.amazonaws.com/hm-registration/successsignin.html',
      region: c.ZEPP_REGION === 'de2' ? 'eu-central-1' : c.ZEPP_REGION === 'cn' ? 'cn-north-1' : 'us-west-2',
      country_code: country });
    form.append('token', 'access'); form.append('token', 'refresh');
    const identity = this.#identity;
    const response = await this.#request('auth_tokens', `${authHost}/v2/registrations/tokens`, {
      method: 'POST', body: await encryptCredentials(form), headers: {
        app_name: 'com.huami.midong', appname: 'com.huami.midong', cv: `${identity.build}_${identity.version}`, v: '2.0',
        appplatform: identity.phone, vb: identity.vb, vn: identity.version, 'user-agent': identity.userAgent,
        'x-hm-ekv': '1', 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' } });
    if (response.status !== 303) {
      if (!response.ok) await this.#json('auth_tokens', response);
      throw new ZeppError('auth_tokens', response.status, 'expected_303_redirect');
    }
    let access: string | null;
    let redirectParams: URLSearchParams;
    try { redirectParams = new URL(response.headers.get('location') ?? '').searchParams; access = redirectParams.get('access'); }
    catch { throw new ZeppError('auth_tokens', response.status, 'invalid_redirect'); }
    if (!access) throw new ZeppError('auth_tokens', response.status, 'missing_access_token');
    this.#access = access;
    const refresh = redirectParams.get('refresh');
    if (refresh) this.#redactionSecrets.push(refresh);
    this.#redirectRegionPresent = redirectParams.has('region');
    const redirectRegion = normalizeRegion(redirectParams.get('region')) ?? dataRoute(redirectParams.get('region'))?.region;
    this.#redirectRegion = redirectRegion;
    if (this.#redirectRegionPresent && !redirectRegion) throw new ZeppError('auth_tokens', response.status, 'unsupported_account_region');
    country = countryCode(redirectParams.get('country_code')) ?? country;
    this.#authCountry = country;
    this.#authRegion = redirectRegion ?? configuredRegion;
    const loginHost = apiOrigin('api-mifit', this.#authRegion);
    this.#loginHost = new URL(loginHost).hostname;
    const login = new URLSearchParams({ code: access, device_id: deviceId, device_model: identity.phone,
      app_version: identity.version, dn: 'api-mifit.zepp.com,api-user.zepp.com,api-watch.zepp.com,app-analytics.zepp.com,auth.zepp.com,api-analytics.zepp.com',
      third_name: 'huami', source: `${identity.sourceApp}:${identity.version}:${identity.build}`, app_name: 'com.huami.midong',
      country_code: country, grant_type: 'access_token', allow_registration: 'false', lang: 'en' });
    if (country === 'US') login.set('countryState', 'US-NY');
    const loginResponse = await this.#request('auth_login', `${loginHost}/v2/client/login`, {
      method: 'POST', body: login, headers: { app_name: 'com.huami.webapp', appname: 'com.huami.webapp',
        origin: 'https://user.zepp.com', referer: 'https://user.zepp.com/', 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' } });
    const result = await this.#json('auth_login', loginResponse);
    const info = object(result.token_info);
    if (typeof info.app_token !== 'string' || !info.app_token || !['string', 'number'].includes(typeof info.user_id) || !/^\d{1,30}$/.test(String(info.user_id))) {
      throw new ZeppError('auth_login', loginResponse.status, 'missing_session_fields');
    }
    const routing = loginRouting(result);
    this.#loginRegionPresent = routing.regionPresent;
    this.#loginMapPresent = routing.mapPresent;
    this.#loginHintRegion = routing.route?.region ?? routing.region;
    this.#loginRegionShape = routing.regionShape;
    // Unknown metadata must not veto a validated response route. Never guess a
    // host from a country (JP != an API shard), nor fall back to config in this case.
    if (routing.regionPresent && !routing.regionRecognized) this.#routingWarnings.push('unrecognized_login_region');
    if (routing.mapPresent && !routing.mapRecognized) this.#routingWarnings.push('unrecognized_login_route_map');
    if (this.#routingWarnings.length && !routing.route && !routing.region && !redirectRegion) {
      throw new ZeppError('auth_login', loginResponse.status, 'unsupported_account_routing');
    }
    this.#authCountry = routing.country ?? country;
    this.#resolvedRegion = routing.route?.region ?? routing.region ?? redirectRegion ?? fallbackRegion ?? configuredRegion;
    this.#dataOrigin = routing.route?.origin ?? apiOrigin('api-mifit', this.#resolvedRegion);
    this.#routeSource = routing.route ? routing.routeSource! : routing.region ? 'login_response.region'
      : redirectRegion ? 'token_redirect.region' : fallbackRegion ? 'configured_data_region_fallback' : 'configured_auth_region_fallback';
    this.#token = info.app_token; this.#userId = String(info.user_id);
    const loginToken = typeof info.login_token === 'string' && info.login_token ? info.login_token : undefined;
    if (loginToken) this.#redactionSecrets.push(loginToken);
    this.#profile = accountProfile(result, value => this.redact(value) as string);
    this.#failure = undefined;
    return { app_token: this.#token, login_token: loginToken, user_id: this.#userId, saved_at: Date.now(),
      data_origin: this.#dataOrigin, route_source: this.#routeSource, auth_region: this.#authRegion,
      auth_country: this.#authCountry, redirect_region: this.#redirectRegion,
      redirect_region_present: this.#redirectRegionPresent, login_hint_region: this.#loginHintRegion,
      login_region_shape: this.#loginRegionShape, login_region_present: this.#loginRegionPresent,
      login_map_present: this.#loginMapPresent, routing_warnings: this.#routingWarnings, profile: this.#profile };
  }
  async #get(stage: string, path: string | ((userId: string) => string), params: Record<string, string>,
    options: { web?: boolean; includeUserId?: boolean; allowEmptyObject?: boolean } = {}): Promise<JsonObject> {
    // Each data request gets at most two attempts, including its initial request.
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.authenticate();
      const token = this.#token!;
      // Rebuild routing and userid after reauthentication; either may have changed.
      const url = new URL(typeof path === 'function' ? path(this.#userId!) : path, this.#dataOrigin!);
      url.search = new URLSearchParams({ ...params, ...(options.includeUserId === false ? {} : { userid: this.#userId! }) }).toString();
      const response = await this.#request(stage, url.toString(), { method: 'GET', headers: {
        apptoken: token, appname: options.web ? 'com.xiaomi.hm.health' : 'com.huami.midong',
        appplatform: options.web ? 'web' : this.#identity.phone, 'user-agent': this.#identity.userAgent } });
      if (response.status === 401) {
        // A concurrent request may already have obtained a newer session.
        if (this.#token === token) {
          this.#rejectedToken = token;
          this.#token = undefined;
          this.#expires = 0;
        }
        if (attempt === 0) {
          this.#retryCount++;
          this.#lastRetry = { stage, at: new Date().toISOString(), http_status: response.status };
          await response.body?.cancel();
          continue;
        }
      }
      return this.#json(stage, response, options.allowEmptyObject);
    }
    throw new ZeppError(stage, null, 'retry_limit_exceeded');
  }

  #dateRange(from: string, to: string) {
    const valid = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
    if (!valid(from) || !valid(to) || from > to || Date.parse(to) - Date.parse(from) > 30 * 86400000) {
      throw new ZeppError('health', null, 'invalid_date_range_max_31_days');
    }
  }
  async dailyData(fromDate: string, toDate: string, queryType: 'summary' | 'detail' = 'detail') {
    this.#dateRange(fromDate, toDate);
    if (!['summary', 'detail'].includes(queryType)) throw new ZeppError('health', null, 'invalid_query_type');
    const payload = await this.#get('band_data', '/v1/data/band_data.json', { query_type: queryType,
      device_type: this.#identity.phone, from_date: fromDate, to_date: toDate }, { web: true });
    const encoded = publicUpstreamData(payload) as JsonObject;
    // Primary response is structured; retain the encoded wire form explicitly.
    return { upstream: decodedJsonFields(encoded), encoded_upstream: encoded,
      ...decodeBandDays(encoded), diagnostics: this.diagnostics() };
  }
  async healthEvents(eventType: string, from: number, to: number, subType?: string, version: 'v1' | 'v2' = 'v1', limit = 200) {
    const validType = (v: string) => /^[A-Za-z0-9_.:-]{1,100}$/.test(v);
    if (!validType(eventType) || (subType !== undefined && !validType(subType)) || !['v1', 'v2'].includes(version) ||
      !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || to > 8640000000000000 ||
      to - from > 31 * 86400000 || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new ZeppError('health', null, 'invalid_event_query');
    }
    const path = version === 'v2' ? '/v2/users/me/events' : (id: string) => `/users/${id}/events`;
    const payload = await this.#get('health_events', path, { eventType, from: String(from), to: String(to),
      limit: String(limit), ...(subType === undefined ? {} : { subType }) }, { web: true, includeUserId: false });
    const upstream = publicUpstreamData(payload);
    return { upstream, decoded: decodedJsonFields(upstream), pages_requested: 1, diagnostics: this.diagnostics() };
  }
  async sportStatistics(metric: string, fromDate: string, toDate: string, limit = 200) {
    this.#dateRange(fromDate, toDate);
    if (!/^[A-Z_]{1,64}$/.test(metric) || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw new ZeppError('health', null, 'invalid_statistics_query');
    const payload = await this.#get('sport_statistics', id => `/v2/watch/users/${id}/WatchSportStatistics/${metric}`,
      { startDay: fromDate, endDay: toDate, limit: String(limit), isReverse: 'true' }, { web: true, includeUserId: false });
    return { upstream: publicUpstreamData(payload), diagnostics: this.diagnostics() };
  }
  async profile(section: 'profile' | 'properties' = 'profile', propertyNames?: string[], propertyMode?: 'BATCH' | 'RANGE') {
    if (!['profile', 'properties'].includes(section)) throw new ZeppError('health', null, 'invalid_profile_section');
    if (section === 'properties') {
      // Only BATCH accepts multiple comma-separated property keys.
      // Default is the app's observed watch-settings RANGE query, not "all properties".
      const names = propertyNames ?? ['huami.watch'];
      const mode = propertyMode ?? (propertyNames === undefined ? 'RANGE' : 'BATCH');
      if (!Array.isArray(names) || names.length < 1 || names.length > 100 ||
        names.some(name => typeof name !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(name)) ||
        !['BATCH', 'RANGE'].includes(mode) || (mode === 'RANGE' && names.length !== 1)) {
        throw new ZeppError('profile', null, 'invalid_properties_query');
      }
      const payload = await this.#get('properties', id => `/users/${id}/properties`,
        { propertyName: names.join(','), mode }, { includeUserId: false, allowEmptyObject: true });
      const upstream = publicUpstreamData(payload);
      return { section, property_names: names, property_mode: mode, upstream,
        decoded: decodedJsonFields(upstream), diagnostics: this.diagnostics() };
    }
    if (propertyNames !== undefined || propertyMode !== undefined) throw new ZeppError('profile', null, 'property_options_require_properties');
    const payload = await this.#get('profile', '/huami.health.getUserInfo.json', {});
    return { upstream: publicUpstreamData(payload), diagnostics: this.diagnostics() };
  }
  async listGear(gearType?: number) {
    if (gearType !== undefined && (!Number.isInteger(gearType) || gearType < 0 || gearType > 2147483647)) {
      throw new ZeppError('gear', null, 'invalid_gear_type');
    }
    // Exactly the two app query shapes; no guessed pagination or write endpoints.
    const params: Record<string, string> = gearType === undefined ? { status: '1', limit: '100' }
      : { gearType: String(gearType), limit: '100' };
    const payload = await this.#get('gear', id => `/users/${id}/gears`, params, { includeUserId: false });
    return { ...gearData(payload), pages_requested: 1, request: { scope: gearType === undefined ? 'enabled' : 'gear_type', ...params },
      diagnostics: this.diagnostics() };
  }
  async deviceSettings(deviceSources: string) {
    if (!/^[A-Za-z0-9_,.-]{1,200}$/.test(deviceSources)) throw new ZeppError('health', null, 'invalid_device_sources');
    const payload = await this.#get('device_settings', '/device/settings/meta', { deviceSources }, { web: true, includeUserId: false });
    return { upstream: publicUpstreamData(payload), diagnostics: this.diagnostics() };
  }
  async listWorkouts(cursor?: string) {
    if (cursor !== undefined && !/^\d{1,12}$/.test(cursor)) throw new ZeppError('history', null, 'invalid_cursor');
    this.#historyCursor = cursor ?? null;
    this.#statuses.history = this.#statuses.detail = null;
    // Initial page has no cursor or source/type filter. Continue only with server's next.
    const payload = await this.#get('history', '/v1/sport/run/history.json', cursor === undefined ? {} : { trackid: cursor });
    const data = object(payload.data);
    if (!Array.isArray(data.summary)) throw new ZeppError('history', 200, 'missing_summary_list');
    // Full summary surface: remove authentication material, never select metric keys.
    const items: JsonObject[] = data.summary.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ZeppError('history', 200, 'invalid_summary_item');
      return publicUpstreamData(item) as JsonObject;
    });
    const next = data.next;
    return { items, count: items.length, pages_requested: 1, diagnostics: this.diagnostics(),
      next_track_id: (typeof next === 'string' || typeof next === 'number') && !['0', '-1', ''].includes(String(next)) ? String(next) : null };
  }
  async workoutDetail(trackid: string, source: string): Promise<JsonObject> {
    const payload = await this.#get('detail', '/v1/sport/run/detail.json', { trackid, source });
    if (!payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) throw new ZeppError('detail', 200, 'missing_detail_object');
    return object(payload.data);
  }
}
