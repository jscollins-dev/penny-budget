// Prints a Web Push VAPID key pair. Paste the lines into Worker secrets.
// Nothing is written to disk.
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const rawPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));

function b64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

console.log("VAPID_PUBLIC_KEY=" + b64url(rawPublic));
console.log("VAPID_PRIVATE_KEY=" + b64url(pkcs8));
console.log("VAPID_SUBJECT=mailto:you@example.com");
