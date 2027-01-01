// verify.ts (shared with the Node server) reads `globalThis.crypto.subtle`.
// @types/node's web-globals/crypto.d.ts declines to declare `var crypto` when
// globalThis looks like a worker (has `onmessage`), which is exactly what
// @cloudflare/workers-types sets up. Result: neither package contributes
// `crypto` to `typeof globalThis`. Force it in ourselves.
// eslint-disable-next-line no-var
declare var crypto: Crypto;
