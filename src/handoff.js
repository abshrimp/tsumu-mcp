import { allowedBrowserOrigin } from "./origin.js";
import { sha256 } from "./pair-code.js";
import { ISSUER } from "./mcp-metadata.js";

const cookieName = "__Host-tsumu-receiver";
function receiver(request) {
  const entry = (request.headers.get("Cookie") || "").split(";").map(s => s.trim())
    .find(s => s.startsWith(cookieName + "="));
  const value = entry?.slice(cookieName.length + 1);
  return /^[a-f0-9]{64}$/.test(value || "") ? value : null;
}

export async function bindReceiver(request, headers) {
  const value = receiver(request) || crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  headers.append("Set-Cookie", cookieName + "=" + value + "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000");
  return sha256("tsumu-receiver:" + value);
}

export function requireReceiver(key) {
  if (!/^[a-f0-9]{64}$/.test(key || "")) throw new Error("Reconnect Tsumu with OAuth in your browser and retry.");
}

function aesKey(key) {
  return crypto.subtle.importKey("raw", Uint8Array.from(key.match(/../g), x => parseInt(x, 16)),
    "AES-GCM", false, ["encrypt", "decrypt"]);
}

function params(id, iv) {
  return { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) };
}

// The public ID only locates ciphertext. The browser binding stays in OAuth props.
export async function handoff(env, key, target, expiresAt) {
  requireReceiver(key);
  const id = crypto.randomUUID();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(params(id, iv), await aesKey(key), new TextEncoder().encode(target));
  const res = await env.IMPORT_DRAFTS.getByName("handoff:" + id).fetch("https://internal/link", {
    method: "POST", body: JSON.stringify({ iv: [...iv], data: [...new Uint8Array(data)], expiresAt }),
  });
  if (!res.ok) throw new Error("Could not prepare browser handoff");
  return ISSUER + "/open/" + id;
}

export async function openHandoff(request, env) {
  const url = new URL(request.url);
  const id = /^\/open\/([a-f0-9-]{36})$/.exec(url.pathname)?.[1];
  const value = receiver(request);
  const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'", "Content-Type": "text/plain; charset=utf-8" };
  const unavailable = () => new Response("OAuthを許可したブラウザで開いてください。期限切れの場合は再作成してください。\nOpen in the browser used for OAuth. If expired, request a new link.", { status: 404, headers });
  if (!value || !id || url.origin !== ISSUER || request.method !== "GET") return unavailable();
  const res = await env.IMPORT_DRAFTS.getByName("handoff:" + id).fetch("https://internal/open", { method: "POST" });
  if (!res.ok) return unavailable();
  try {
    const { iv, data, expiresAt } = await res.json();
    if (!(expiresAt > Date.now())) return unavailable();
    const key = await sha256("tsumu-receiver:" + value);
    const plain = await crypto.subtle.decrypt(params(id, new Uint8Array(iv)), await aesKey(key), new Uint8Array(data));
    const target = new URL(new TextDecoder().decode(plain));
    const draft = allowedBrowserOrigin(target.origin) && target.pathname === "/" && target.hash.startsWith("#tsumu-import=");
    const invite = target.origin === "https://tsumu.ebii.net" && target.pathname === "/mcp/choose" && target.hash.startsWith("#invite=");
    if (target.username || target.password || target.search || !(draft || invite)) return unavailable();
    return new Response(null, { status: 303, headers: { ...headers, Location: target.href } });
  } catch { return unavailable(); }
}
