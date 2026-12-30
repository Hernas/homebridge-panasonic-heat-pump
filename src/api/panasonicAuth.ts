import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import { createHash, randomBytes } from 'crypto';
import { Logger } from 'homebridge';
import { decode } from 'html-entities';
import qs from 'querystring';
import { PanasonicError } from './errors';

// Login of the Panasonic Comfort Cloud app (OAuth2 with PKCE against Auth0).
// Ported from aioaquarea-ng, which the Home Assistant Aquarea integration uses.
export const BASE_PATH_ACC = 'https://accsmart.panasonic.com';
export const BASE_PATH_AUTH = 'https://authglb.digital.panasonic.com';
export const REQUEST_TIMEOUT = 30000;

const APP_CLIENT_ID = 'Xmy6xIYIitMxngjB2rHvlm6HSDNnaMJx';
const AUTH_0_CLIENT = 'eyJuYW1lIjoiQXV0aDAuQW5kcm9pZCIsImVudiI6eyJhbmRyb2lkIjoiMzAifSwidmVyc2lvbiI6IjIuOS4zIn0=';
const REDIRECT_URI = 'panasonic-iot-cfc://authglb.digital.panasonic.com/android/com.panasonic.ACCsmart/callback';
const AUDIENCE = `https://digital.panasonic.com/${APP_CLIENT_ID}/api/v1/`;
const SCOPE = 'openid offline_access comfortcloud.control a2w.control';
const API_KEY_SALT = '521325fb2dd486bf4831b47644317fca';
const API_USER_AGENT = 'okhttp/4.10.0';
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) '
  + 'Chrome/113.0.0.0 Mobile Safari/537.36';

// Panasonic rejects app versions it considers outdated or unknown
const FALLBACK_APP_VERSIONS = ['5.1.0', '4.4.0'];
const GOOGLE_PLAY_URL = 'https://play.google.com/store/apps/details?id=com.panasonic.ACCsmart&hl=en&gl=US';
const APP_STORE_URL = 'https://itunes.apple.com/lookup?id=1348640525';
const APP_VERSION_TIMEOUT = 10000;
const CODE_TOKEN_EXPIRED = 4100;
const CODE_VERSION_REJECTED = 4106;
const CODE_AGREEMENT = 4103;

export const AGREEMENT_MESSAGE = 'Panasonic changed its terms or privacy policy: '
  + 'open the Panasonic Comfort Cloud app with this account and accept them';

// Panasonic can reject a token it has only just issued, for a few seconds
export const FRESH_TOKEN_RETRY_DELAYS = [1000, 2000, 4000, 8000];

// Without a network nobody rejected us, so there is no reason to wait long
const NETWORK_ERROR_BACKOFF = 30 * 1000;
const LOGIN_BACKOFF_INITIAL = 60 * 1000;
const LOGIN_BACKOFF_MAX = 30 * 60 * 1000;
// Renew the token a bit before it really expires
const EXPIRY_MARGIN = 60 * 1000;

class RefreshTokenRejectedError extends PanasonicError {}

export async function wait(time: number) {
  return new Promise(resolve => setTimeout(resolve, time));
}

function pad(value: number) {
  return String(value).padStart(2, '0');
}

export function buildHeaders(
  accessToken: string, appVersion: string, clientId?: string, now = new Date(),
): Record<string, string> {
  const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  // The app sends the local time, but hashes it as if it was UTC
  const timestampMs = Date.parse(`${timestamp.replace(' ', 'T')}Z`);
  const hash = createHash('sha256')
    .update(`Comfort Cloud${API_KEY_SALT}${timestampMs}Bearer ${accessToken}`)
    .digest('hex');
  const headers: Record<string, string> = {
    'accept': 'application/json; charset=utf-8',
    'content-type': 'application/json',
    'user-agent': 'G-RAC',
    'x-app-name': 'Comfort Cloud',
    'x-app-timestamp': timestamp,
    'x-app-type': '1',
    'x-app-version': appVersion,
    'x-cfc-api-key': `${hash.slice(0, 9)}cfc${hash.slice(9)}`,
    'x-user-authorization-v2': `Bearer ${accessToken}`,
  };
  if (clientId) {
    headers['x-client-id'] = clientId;
  }
  return headers;
}

/** The hidden inputs of the HTML form that the login answers with. */
export function parseHiddenInputs(html: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const input of html.match(/<input\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi) ?? []) {
    const attribute = (name: string) => {
      const match = input.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
      return match ? decode(match[1] ?? match[2]) : undefined;
    };
    const name = attribute('name');
    if (name && attribute('type')?.toLowerCase() === 'hidden') {
      fields[name] = attribute('value') ?? '';
    }
  }
  return fields;
}

function base64Url(buffer: Buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export class PanasonicAuth {
  private accessToken?: string;
  private refreshToken?: string;
  private scope?: string;
  private clientId?: string;
  private expiresAt = 0;
  private issuedAt = 0;
  private appVersion?: string;
  private cookies = new Map<string, string>();

  private pendingLogin?: Promise<void>;
  private failures = 0;
  private failure?: Error;
  private retryAt = 0;

  constructor(
    private readonly username: string,
    private readonly password: string,
    private readonly log?: Logger,
  ) {}

  /** Changes with every login, so a caller can tell whether somebody else logged in meanwhile. */
  get token() {
    return this.accessToken;
  }

  get tokenAge() {
    return Date.now() - this.issuedAt;
  }

  /** Forget a token that was rejected, unless it has already been replaced. */
  invalidate(token: string | undefined) {
    if (token === this.accessToken) {
      this.expiresAt = 0;
    }
  }

  async getHeaders() {
    if (!this.accessToken || !this.appVersion || Date.now() >= this.expiresAt) {
      await this.login();
    }
    return buildHeaders(this.accessToken!, this.appVersion!, this.clientId);
  }

  /**
   * Only one login runs at a time. After a failed one the error is repeated for a while without asking Panasonic:
   * the plugin polls often, and repeated logins get the account or the address blocked.
   */
  private login(): Promise<void> {
    if (!this.pendingLogin) {
      this.pendingLogin = this.loginWithBackoff().finally(() => {
        this.pendingLogin = undefined;
      });
    }
    return this.pendingLogin;
  }

  private async loginWithBackoff() {
    if (this.failure && Date.now() < this.retryAt) {
      throw this.failure;
    }
    try {
      await this.doLogin();
    } catch (e) {
      // Every answer from Panasonic that stops the login is a PanasonicError, anything else is a network problem
      const isRejected = e instanceof PanasonicError;
      const backoff = isRejected
        ? Math.min(LOGIN_BACKOFF_INITIAL * 2 ** this.failures, LOGIN_BACKOFF_MAX)
        : NETWORK_ERROR_BACKOFF;
      if (isRejected) {
        this.failures++;
      }
      this.retryAt = Date.now() + backoff;
      // Network errors carry the request including the password, so only keep the message
      this.failure = isRejected ? e as Error : new PanasonicError(`Could not reach Panasonic: ${(e as Error).message}`);
      this.log?.warn(`Login to Panasonic failed, not trying again for ${backoff / 1000} seconds`);
      throw this.failure;
    }
    this.failures = 0;
    this.failure = undefined;
    this.log?.info('Authenticated to Panasonic Comfort Cloud');
  }

  private async doLogin() {
    if (!this.appVersion) {
      this.appVersion = await this.findAppVersion();
    }
    if (this.refreshToken) {
      try {
        await this.renewToken(this.refreshToken);
        return;
      } catch (e) {
        if (!(e instanceof RefreshTokenRejectedError)) {
          throw e;
        }
        this.log?.debug('Refresh token rejected, logging in with the password');
        this.refreshToken = undefined;
      }
    }
    await this.passwordLogin();
  }

  // ---------------------------------------------------------------- login flow

  private async passwordLogin() {
    this.cookies.clear();
    const codeVerifier = base64Url(randomBytes(32));

    const authorize = await this.authRequest({
      method: 'GET',
      url: '/authorize',
      headers: { 'user-agent': API_USER_AGENT },
      params: {
        'scope': SCOPE,
        'audience': AUDIENCE,
        'protocol': 'oauth2',
        'response_type': 'code',
        'code_challenge': base64Url(createHash('sha256').update(codeVerifier).digest()),
        'code_challenge_method': 'S256',
        'auth0Client': AUTH_0_CLIENT,
        'client_id': APP_CLIENT_ID,
        'redirect_uri': REDIRECT_URI,
        'state': base64Url(randomBytes(15)),
      },
    });
    let location = this.getRedirect(authorize, 'authorize');
    if (!location.startsWith(REDIRECT_URI)) {
      location = await this.submitCredentials(location);
    }

    const { pathname, searchParams } = new URL(location, BASE_PATH_AUTH);
    const code = searchParams.get('code');
    if (!code) {
      if (pathname.startsWith('/mf')) {
        throw new PanasonicError('This Panasonic ID requires multi-factor authentication, which the plugin does not support. '
          + 'Use a separate Panasonic ID without it and share the heat pump with that account (see the README)');
      }
      throw new PanasonicError(`Login did not return an authorization code (redirected to ${pathname})`);
    }

    const response = await this.requestToken({
      'scope': 'openid',
      'client_id': APP_CLIENT_ID,
      'grant_type': 'authorization_code',
      'code': code,
      'redirect_uri': REDIRECT_URI,
      'code_verifier': codeVerifier,
    });
    this.expectStatus(response, 200, 'get_token');
    await this.useToken(response.data);
  }

  /** Returns the location the login finally redirects to. */
  private async submitCredentials(loginPage: string): Promise<string> {
    const loginPageUrl = this.authUrl(loginPage);
    const page = await this.authRequest({ method: 'GET', url: loginPageUrl });
    this.expectStatus(page, 200, 'authorize_redirect');

    const login = await this.authRequest({
      method: 'POST',
      url: '/usernamepassword/login',
      headers: { 'Auth0-Client': AUTH_0_CLIENT, 'user-agent': API_USER_AGENT },
      data: {
        'client_id': APP_CLIENT_ID,
        'redirect_uri': REDIRECT_URI,
        'tenant': 'pdpauthglb-a1',
        'response_type': 'code',
        'scope': SCOPE,
        'audience': AUDIENCE,
        '_csrf': this.cookies.get('_csrf'),
        'state': new URL(loginPageUrl).searchParams.get('state'),
        '_intstate': 'deprecated',
        'username': this.username,
        'password': this.password,
        'lang': 'en',
        'connection': 'PanasonicID-Authentication',
      },
    });
    if ([400, 401, 403].includes(login.status)) {
      throw new PanasonicError(`Panasonic rejected the email or password (status ${login.status})`);
    }
    this.expectStatus(login, 200, 'login');

    const callback = await this.authRequest({
      method: 'POST',
      url: '/login/callback',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': BROWSER_USER_AGENT },
      data: qs.stringify(parseHiddenInputs(String(login.data))),
    });
    const resume = await this.authRequest({
      method: 'GET',
      url: this.authUrl(this.getRedirect(callback, 'login_callback')),
    });
    return this.getRedirect(resume, 'login_redirect');
  }

  private async renewToken(refreshToken: string) {
    const response = await this.requestToken({
      ...(this.scope ? { 'scope': this.scope } : {}),
      'client_id': APP_CLIENT_ID,
      'grant_type': 'refresh_token',
      'refresh_token': refreshToken,
    });
    // 429 says nothing about the token: do not answer it with a password login
    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
      throw new RefreshTokenRejectedError(`Refresh token rejected (status ${response.status})`);
    }
    this.expectStatus(response, 200, 'refresh_token');
    await this.useToken(response.data);
  }

  private requestToken(data: Record<string, string>) {
    return this.authRequest({
      method: 'POST',
      url: '/oauth/token',
      headers: { 'Auth0-Client': AUTH_0_CLIENT, 'user-agent': API_USER_AGENT },
      data,
    });
  }

  private async useToken(data: { access_token: string; refresh_token?: string; expires_in: number; scope?: string }) {
    const issuedAt = Date.now();
    // Keep it even if the next step fails: the previous one may be used up
    this.refreshToken = data.refresh_token ?? this.refreshToken;
    this.scope = data.scope ?? this.scope;
    const clientId = await this.retrieveClientId(data.access_token);

    this.clientId = clientId;
    this.accessToken = data.access_token;
    this.issuedAt = issuedAt;
    this.expiresAt = issuedAt + data.expires_in * 1000 - EXPIRY_MARGIN;
  }

  private async retrieveClientId(accessToken: string): Promise<string> {
    let response = await this.accLogin(accessToken, this.appVersion!);
    if (response.data?.code === CODE_VERSION_REJECTED) {
      this.appVersion = undefined;
      this.appVersion = await this.findAppVersion();
      response = await this.accLogin(accessToken, this.appVersion);
    }
    for (const delay of FRESH_TOKEN_RETRY_DELAYS) {
      if (response.status !== 401 || String(response.data?.code) === String(CODE_AGREEMENT)) {
        break;
      }
      await wait(delay);
      response = await this.accLogin(accessToken, this.appVersion!);
    }
    if (String(response.data?.code) === String(CODE_AGREEMENT)) {
      throw new PanasonicError(AGREEMENT_MESSAGE);
    }
    this.expectStatus(response, 200, 'get_acc_client_id');
    return response.data.clientId;
  }

  private accLogin(accessToken: string, appVersion: string, timeout = REQUEST_TIMEOUT) {
    return axios({
      method: 'POST',
      url: `${BASE_PATH_ACC}/auth/v2/login`,
      headers: buildHeaders(accessToken, appVersion),
      data: { language: 0 },
      timeout,
      validateStatus: () => true,
    });
  }

  // --------------------------------------------------------------- app version

  /**
   * The version in the app stores is not always one that Panasonic accepts, so ask before using it. The version is
   * checked before the token, which makes a dummy token enough: no credentials are involved.
   */
  private async findAppVersion(): Promise<string> {
    const tried: string[] = [];
    const candidates = [
      () => this.googlePlayVersion(),
      () => this.appStoreVersion(),
      ...FALLBACK_APP_VERSIONS.map(version => async () => version),
    ];
    for (const candidate of candidates) {
      const version = await candidate().catch(() => undefined);
      if (!version || tried.includes(version)) {
        continue;
      }
      tried.push(version);
      const code = await this.accLogin('version-check', version, APP_VERSION_TIMEOUT)
        .then(response => response.data?.code, () => undefined);
      if (code === CODE_TOKEN_EXPIRED) {
        this.log?.debug(`Using app version ${version}`);
        return version;
      }
      if (code !== CODE_VERSION_REJECTED) {
        // No useful answer, so this says nothing about the version
        this.log?.debug(`Could not check the app version, using ${FALLBACK_APP_VERSIONS[0]}`);
        return FALLBACK_APP_VERSIONS[0];
      }
    }
    throw new PanasonicError(`Panasonic rejected all known app versions (${tried.join(', ')}), the plugin needs an update`);
  }

  private async googlePlayVersion(): Promise<string | undefined> {
    const { data } = await axios.get(GOOGLE_PLAY_URL, { timeout: APP_VERSION_TIMEOUT });
    return String(data).match(/\[\[\["(\d{1,3}\.\d{1,3}\.\d{1,3})"\]\]/)?.[1];
  }

  private async appStoreVersion(): Promise<string | undefined> {
    const { data } = await axios.get(APP_STORE_URL, { timeout: APP_VERSION_TIMEOUT });
    const version = data?.results?.[0]?.version;
    return /^\d{1,3}(\.\d{1,3}){2}$/.test(version) ? version : undefined;
  }

  // ------------------------------------------------------------------- helpers

  /** Send a request to the login server, and to no other host, with its cookies. */
  private async authRequest(config: AxiosRequestConfig): Promise<AxiosResponse> {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await axios({
      ...config,
      url: this.authUrl(config.url!),
      headers: { ...config.headers, ...(cookie ? { 'Cookie': cookie } : {}) },
      timeout: REQUEST_TIMEOUT,
      maxRedirects: 0,
      validateStatus: () => true,
    });
    for (const entry of response.headers?.['set-cookie'] ?? []) {
      const match = entry.match(/^\s*([^=;]+)=([^;]*)/);
      if (match) {
        this.cookies.set(match[1], match[2]);
      }
    }
    return response;
  }

  private authUrl(location: string) {
    const url = new URL(location, BASE_PATH_AUTH);
    if (url.origin !== BASE_PATH_AUTH) {
      throw new PanasonicError(`Login redirected to an unexpected host (${url.host})`);
    }
    return url.toString();
  }

  private getRedirect(response: AxiosResponse, step: string): string {
    this.expectStatus(response, 302, step);
    const location = response.headers['location'];
    if (!location) {
      throw new PanasonicError(`Login step ${step} did not redirect`);
    }
    return location;
  }

  /** The response body is left out on purpose, it can contain credentials or tokens. */
  private expectStatus(response: AxiosResponse, expected: number, step: string) {
    if (response.status !== expected) {
      throw new PanasonicError(`Login step ${step} failed with status ${response.status}`);
    }
  }
}
