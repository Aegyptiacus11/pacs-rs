// A service worker that signs the viewer's video requests. A <video> element fetches its
// source itself and cannot send an Authorization header, and this server authorises
// requests by that header alone (RFC 6750 2.1; a token in the URL is what RFC 9700 4.3.2
// forbids). This worker adds it to the page's requests for rendered videos, and to nothing
// else: a GET for a `.../rendered` URL under the DICOMweb root, made by a media element of a
// page it controls. The token is asked of that page each time, so the worker keeps none;
// the page's answer is fresh (refreshed first when it is about to run out).
//
// Registered with `?web=<DICOMweb root path>` (lib/session.ts, startMediaAuth).

const WEB = new URL(self.location.href).searchParams.get("web") || "/dicom-web/";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

/** Whether this request is one to sign: a media element's GET of a rendered resource. */
function signed(request) {
  if (request.method !== "GET") return false;
  if (request.destination !== "video" && request.destination !== "audio") return false;
  const url = new URL(request.url);
  return url.origin === self.location.origin && url.pathname.startsWith(WEB) && url.pathname.endsWith("/rendered");
}

/** The Authorization header the page sends now, or null; null too when the page is gone. */
async function authorization(clientId) {
  const client = clientId && (await self.clients.get(clientId));
  if (!client) return null;
  const channel = new MessageChannel();
  const answer = new Promise((resolve) => {
    channel.port1.onmessage = (event) => resolve(event.data);
    // a page that does not answer leaves the request unsigned rather than waiting for ever
    setTimeout(() => resolve(null), 10_000);
  });
  client.postMessage({ type: "media-auth" }, [channel.port2]);
  return answer;
}

async function sign(event) {
  const request = event.request;
  const header = await authorization(event.clientId);
  const headers = new Headers();
  // a media element's request is no-cors, which cannot carry Authorization: the same
  // request is made again same-origin, with its Range (what lets the video start and seek)
  for (const name of ["range", "if-range", "accept"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (header) headers.set("authorization", header);
  return fetch(request.url, { headers, mode: "same-origin", credentials: "same-origin", cache: "no-store" });
}

self.addEventListener("fetch", (event) => {
  if (signed(event.request)) event.respondWith(sign(event));
});
