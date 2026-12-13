import { b64UrlToBytes, bytesToB64Url, concat } from "./bytes";

const text = new TextEncoder();

function asBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", asBuffer(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: asBuffer(salt), info: asBuffer(info) },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

async function importPublic(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", asBuffer(raw), { name: "ECDH", namedCurve: "P-256" }, true, []);
}

/** RFC 8291 aes128gcm body. Exported so tests can decrypt it. */
export async function encryptPush(payload: Uint8Array, uaPublicRaw: Uint8Array, authSecret: Uint8Array): Promise<Uint8Array> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const uaPublic = await importPublic(uaPublicRaw);
  const shared = new Uint8Array(
    (await crypto.subtle.deriveBits({ name: "ECDH", public: uaPublic } as unknown as SubtleCryptoDeriveKeyAlgorithm, pair.privateKey, 256)) as ArrayBuffer,
  );
  const keyInfo = concat([text.encode("WebPush: info"), new Uint8Array([0]), uaPublicRaw, asPublic]);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, text.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, text.encode("Content-Encoding: nonce\0"), 12);
  const padded = concat([payload, new Uint8Array([2])]);
  const rs = padded.length + 16;
  const aes = await crypto.subtle.importKey("raw", asBuffer(cek), "AES-GCM", false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: asBuffer(nonce) }, aes, asBuffer(padded)));
  const header = new Uint8Array(21 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, rs);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat([header, cipher]);
}

export async function decryptPush(body: Uint8Array, uaPrivate: CryptoKey, authSecret: Uint8Array): Promise<Uint8Array> {
  const salt = body.slice(0, 16);
  const idLen = body[20];
  const asPublicRaw = body.slice(21, 21 + idLen);
  const cipher = body.slice(21 + idLen);
  const asPublic = await importPublic(asPublicRaw);
  const shared = new Uint8Array(
    (await crypto.subtle.deriveBits({ name: "ECDH", public: asPublic } as unknown as SubtleCryptoDeriveKeyAlgorithm, uaPrivate, 256)) as ArrayBuffer,
  );
  const uaPublicRaw = new Uint8Array((await crypto.subtle.exportKey("raw", await publicFromPrivate(uaPrivate))) as ArrayBuffer);
  const keyInfo = concat([text.encode("WebPush: info"), new Uint8Array([0]), uaPublicRaw, asPublicRaw]);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);
  const cek = await hkdf(salt, ikm, text.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, text.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", asBuffer(cek), "AES-GCM", false, ["decrypt"]);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: asBuffer(nonce) }, aes, asBuffer(cipher)));
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  if (end < 0 || padded[end] !== 2) throw new Error("bad_padding");
  return padded.slice(0, end);
}

async function publicFromPrivate(privateKey: CryptoKey): Promise<CryptoKey> {
  const jwk = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey & { d?: string };
  delete jwk.d;
  jwk.key_ops = [];
  return crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, []);
}

export async function signVapid(input: {
  endpoint: string;
  privateKeyPkcs8: string;
  publicKey: string;
  subject: string;
}): Promise<string> {
  const pkcs8 = b64UrlToBytes(input.privateKeyPkcs8);
  const key = await crypto.subtle.importKey("pkcs8", asBuffer(pkcs8), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const aud = new URL(input.endpoint).origin;
  const header = bytesToB64Url(text.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = bytesToB64Url(
    text.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60, sub: input.subject })),
  );
  const signingInput = text.encode(`${header}.${payload}`);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, signingInput));
  return `${header}.${payload}.${bytesToB64Url(signature)}`;
}

export async function sendWebPush(input: {
  endpoint: string;
  p256dh: string;
  auth: string;
  payload: string;
  vapidPublicKey: string;
  vapidPrivateKey: string;
  subject: string;
  ttl: number;
}): Promise<{ status: number; gone: boolean }> {
  const body = await encryptPush(text.encode(input.payload), b64UrlToBytes(input.p256dh), b64UrlToBytes(input.auth));
  const jwt = await signVapid({
    endpoint: input.endpoint,
    privateKeyPkcs8: input.vapidPrivateKey,
    publicKey: input.vapidPublicKey,
    subject: input.subject,
  });
  const response = await fetch(input.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      Authorization: `vapid t=${jwt}, k=${input.vapidPublicKey}`,
      TTL: String(input.ttl),
      Urgency: "high",
    },
    body: asBuffer(body),
  });
  return { status: response.status, gone: response.status === 404 || response.status === 410 };
}
