import { describe, expect, it } from "vitest";
import { decryptPush, encryptPush } from "../src/webpush";

describe("web push encryption", () => {
  it("round-trips a payload with the subscription keys", async () => {
    const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const rawPublic = new Uint8Array((await crypto.subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer);
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const message = "Move $15 soon. Water drafts in 2 days.";
    const body = await encryptPush(new TextEncoder().encode(message), rawPublic, auth);
    const clear = await decryptPush(body, ua.privateKey, auth);
    expect(new TextDecoder().decode(clear)).toBe(message);
  });
});
