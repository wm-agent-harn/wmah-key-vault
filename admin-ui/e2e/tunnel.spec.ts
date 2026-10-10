import { LOGOUT_PATH } from "../src/lib/constants.ts"
import { KEYLESS_COOKIE_SECURE, SESSION_COOKIE_NAME } from "./lane.ts"
import { expect, signIn, test } from "./fixtures.ts"

// The SSH tunnel's shape: plain http, on either loopback name. The session has to survive
// with the default cookie (keyed backend) and with Secure on (keyless backend), because
// the public-port deployment turns Secure on and its tunnel fallback is the same process.
// Chromium keeps a Secure cookie on http loopback; WebKit drops it (kv#80), and this lane
// does not run WebKit — README "Reaching it".

const backends = [
  { name: "keyed", secure: false },
  { name: "keyless", secure: KEYLESS_COOKIE_SECURE },
] as const

for (const backend of backends) {
  for (const hostname of ["localhost", "127.0.0.1"]) {
    test(`over http://${hostname}, the ${backend.name} backend's session (Secure ${backend.secure ? "on" : "off"}) survives a reload and signs out with its CSRF token`, async ({
      page,
      context,
      lane,
    }) => {
      const url = new URL(
        backend.name === "keyed" ? lane.keyedUrl : lane.keylessUrl
      )
      url.hostname = hostname
      await signIn(page, url.origin, "alice")
      const session = (await context.cookies()).find(
        (cookie) => cookie.name === SESSION_COOKIE_NAME
      )
      expect(session?.secure).toBe(backend.secure)

      // The reload has only the cookie to go on (GET /auth/session).
      await page.reload()
      await expect(page.getByTestId("signed-in-user")).toHaveText("alice")

      // Sign-out changes state: it needs the cookie and the CSRF header (the fixture
      // checks the header on every state change).
      const signedOut = page.waitForResponse(
        (response) => new URL(response.url()).pathname === LOGOUT_PATH
      )
      await page.getByRole("button", { name: "로그아웃" }).click()
      expect((await signedOut).status()).toBe(204)
      expect(
        (await context.cookies()).some(
          (cookie) => cookie.name === SESSION_COOKIE_NAME
        )
      ).toBe(false)
    })
  }
}
