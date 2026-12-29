// Lightweight stand-in for x402/paywall on Cloudflare Workers.
// The upstream paywall HTML inlines a ~3.5 MB browser bundle (React, wallet UI),
// which pushes the Worker past the 1 s startup CPU limit. API clients receive
// the same HTTP 402 status and payment requirements; only the browser HTML page
// is simplified to a plain notice.
export function getPaywallHtml({ error } = {}) {
  const msg = typeof error === "string" && error ? error : "Payment required";
  const safe = String(msg).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Payment Required</title></head><body><h1>402 Payment Required</h1><p>' + safe + '</p><p>This resource is paid over the x402 protocol. Use an x402 client to pay and retry with the X-PAYMENT header.</p></body></html>';
}
