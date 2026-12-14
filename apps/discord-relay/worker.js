// DiscVault's Discord relay (Cloudflare Worker).
//
// Render's free instances share outgoing IP addresses, and Discord sometimes
// blocks them for an hour ("You are being blocked from accessing our API
// temporarily"). The DiscVault server sends its few Discord calls through here
// instead. Only the listed calls pass, and only with the shared relay key.
// Nothing is stored or logged.

const ROUTES = [
  ["POST", /^\/api\/v10\/oauth2\/token$/], // sign-in and Pick the channel: code exchange
  ["GET", /^\/api\/v10\/users\/@me$/], // who signed in
  ["POST", /^\/api\/v10\/webhooks\/\d{1,25}\/[\w.-]+$/], // the note posted after Pick the channel
  ["GET", /^\/api\/v10\/webhooks\/\d{1,25}\/[\w.-]+$/], // does the vault's webhook still exist (before a delete, /api/debug)
  ["GET", /^\/api\/v10\/webhooks\/\d{1,25}\/[\w.-]+\/messages\/\d{1,25}$/], // fresh link for an older vault's piece
  ["DELETE", /^\/api\/v10\/webhooks\/\d{1,25}\/[\w.-]+(\/messages\/\d{1,25})?$/], // delete a piece, or an unwanted webhook
];

const PASS_HEADERS = ["authorization", "content-type", "user-agent"];

export default {
  async fetch(request, env) {
    if (!env.RELAY_KEY || !(await sameSecret(request.headers.get("x-relay-key") ?? "", env.RELAY_KEY))) {
      return new Response("Forbidden", { status: 403 });
    }
    const url = new URL(request.url);
    if (!ROUTES.some(([m, re]) => m === request.method && re.test(url.pathname))) {
      return new Response("Not relayed", { status: 404 });
    }

    const headers = new Headers();
    for (const name of PASS_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const upstream = await fetch(`https://discord.com${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: "manual",
    });

    const out = new Headers();
    for (const [name, value] of upstream.headers) {
      if (name === "content-type" || name === "retry-after" || name.startsWith("x-ratelimit-")) out.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: out });
  },
};

// Compares two secrets without leaking their length or contents through timing.
async function sameSecret(given, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
