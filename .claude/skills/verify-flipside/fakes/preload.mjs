// Node preload for the app server (NODE_OPTIONS=--import this file), used ONLY by the verify stack
// (`FV_FAKES=1 fv launch`). It sends every outbound fetch to a non-loopback host to the local fake, which answers the
// hosts it knows and refuses and records every other one. Nothing reaches the
// internet. The app's own code is untouched; if FV_FAKE_URL is not set this does nothing.
const FAKE = process.env.FV_FAKE_URL
if (FAKE) {
  const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"])
  const real = globalThis.fetch
  globalThis.fetch = function fakeFetch(input, init) {
    const isReq = typeof Request !== "undefined" && input instanceof Request
    const u = new URL(isReq ? input.url : String(input))
    if (LOOPBACK.has(u.hostname)) return real(input, init)
    const to = `${FAKE}/host/${u.hostname}${u.pathname}${u.search}`
    return real(isReq ? new Request(to, input) : to, init)
  }
}
