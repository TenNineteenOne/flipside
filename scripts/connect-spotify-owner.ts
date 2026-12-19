/**
 * Connect the Flipside Spotify account (the owner of every user's playlist).
 * Run it once, and again before the grant expires: Spotify ends it 180 days after
 * you approve, and refreshing does not extend it.
 *
 *   npx tsx scripts/connect-spotify-owner.ts
 *
 * First add http://127.0.0.1:8888/callback as a redirect URI on the Spotify app.
 * Env (.env.local): SPOTIFY_CLIENT_ID, FLIPSIDE_SPOTIFY_ACCOUNT_ID, and production's
 * SPOTIFY_GRANT_KEY, NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 * Leave FLIPSIDE_SPOTIFY_ACCOUNT_ID out to print the account's id; nothing is stored then.
 */
import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { config as loadEnv } from "dotenv"
import { createClient } from "@supabase/supabase-js"
import { encryptUsername } from "../lib/crypto/username"
import { GRANT_KEY, spotifyApi, SPOTIFY_TOKEN_URL } from "../lib/spotify/owner"

loadEnv({ path: ".env.local" })

const REDIRECT = "http://127.0.0.1:8888/callback"
const SCOPES = "playlist-modify-public playlist-modify-private"

function need(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`Missing ${name}`)
  return v
}

/** Wait for Spotify to send the browser back, and return the code. */
function waitForCode(state: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", REDIRECT)
      if (url.pathname !== "/callback" || url.searchParams.get("state") !== state) {
        res.writeHead(404).end()
        return
      }
      const code = url.searchParams.get("code")
      res.end(code ? "Connected. You can close this tab and go back to the terminal." : "Spotify did not approve the request.")
      server.close()
      if (code) resolve(code)
      else reject(new Error(`Spotify answered: ${url.searchParams.get("error")}`))
    })
    server.on("error", reject)
    server.listen(8888, "127.0.0.1")
  })
}

async function main() {
  const clientId = need("SPOTIFY_CLIENT_ID")
  const expected = process.env.FLIPSIDE_SPOTIFY_ACCOUNT_ID
  if (expected) [GRANT_KEY, "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"].forEach(need)

  const verifier = randomBytes(48).toString("base64url")
  const state = randomBytes(16).toString("base64url")
  const code = waitForCode(state)
  console.log("Open this in a browser signed in to the Flipside Spotify account:\n")
  console.log(`https://accounts.spotify.com/authorize?${new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: REDIRECT,
    scope: SCOPES,
    state,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    show_dialog: "true",
  })}\n`)

  const res = await fetch(SPOTIFY_TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: await code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
    }),
  })
  if (!res.ok) throw new Error(`Token exchange answered ${res.status}: ${await res.text()}`)
  const t = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number }

  const me = await spotifyApi<{ id: string }>(t.access_token, "GET", "/me")
  if (!expected) {
    console.log(`This account's id is ${me.id}\nSet FLIPSIDE_SPOTIFY_ACCOUNT_ID to it (here and in Vercel), then run this again. Nothing was stored.`)
    return
  }
  if (me.id !== expected) throw new Error(`Signed in as ${me.id}, but FLIPSIDE_SPOTIFY_ACCOUNT_ID is ${expected}. Nothing was stored.`)

  const now = Date.now()
  const supabase = createClient(need("NEXT_PUBLIC_SUPABASE_URL"), need("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } })
  const { error } = await supabase.from("spotify_owner_grant").upsert({
    client_id: clientId,
    account_id: me.id,
    refresh_token: encryptUsername(t.refresh_token, GRANT_KEY),
    access_token: encryptUsername(t.access_token, GRANT_KEY),
    access_expires_at: new Date(now + t.expires_in * 1000).toISOString(),
    authorized_at: new Date(now).toISOString(),
  })
  if (error) throw new Error(`Saving failed (is migration 0046 applied?): ${error.message}`)
  console.log(`Connected ${me.id}. Run this again before ${new Date(now + 180 * 86_400_000).toDateString()}.`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
