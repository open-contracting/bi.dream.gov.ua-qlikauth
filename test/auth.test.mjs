import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

// Fake Google OAuth 2.0 and Qlik proxy service endpoints.
let requests = [];
let ticket = "TICKET";
const fake = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    requests.push({ method: req.method, url: req.url, body });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/token") {
      res.end(JSON.stringify({ access_token: "ACCESS", token_type: "Bearer" }));
    } else if (req.url.startsWith("/userinfo?")) {
      res.end(JSON.stringify({ sub: "123", name: "Ada Lovelace", picture: "https://example.com/ada.png" }));
    } else if (req.url.startsWith("/qlik/ticket")) {
      res.end(JSON.stringify(ticket ? { Ticket: ticket } : {}));
    } else if (req.url.startsWith("/qlik/user/")) {
      res.end(JSON.stringify(req.method === "GET" ? [{ SessionId: "S1" }] : {}));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
});

let app;
let base;
let fakeBase;

before(async () => {
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  fakeBase = `http://127.0.0.1:${fake.address().port}`;

  // qlik.mjs reads its configuration and certificates on import. The certificates are only used for HTTPS.
  const certs = fs.mkdtempSync(path.join(os.tmpdir(), "qlikauth-"));
  for (const name of ["root.pem", "client_key.pem", "client.pem"]) {
    fs.writeFileSync(path.join(certs, name), "");
  }
  process.env.QLIK_CERTS_PATH = certs;
  process.env.QLIK_PROXY_SERVICE = `${fakeBase}/qlik/`;
  process.env.SESSION_SECRET = "secret";
  process.env.GOOGLE_CLIENT_ID = "id";
  process.env.GOOGLE_CLIENT_SECRET = "secret";

  const { default: createApp } = await import("../src/app.mjs");
  const server = createApp({
    strategyOptions: {
      authorizationURL: `${fakeBase}/authorize`,
      tokenURL: `${fakeBase}/token`,
      userProfileURL: `${fakeBase}/userinfo`,
    },
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.on("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/api/auth`;
  app = server;
});

after(() => {
  app.close();
  fake.close();
});

beforeEach(() => {
  requests = [];
  ticket = "TICKET";
});

/** Request a path as if behind an HTTPS proxy, so that the secure session cookie is set. */
async function get(urlPath, cookie) {
  const headers = { "X-Forwarded-Proto": "https" };
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${base}${urlPath}`, { headers, redirect: "manual" });
  const setCookie = response.headers.get("set-cookie");
  return { response, cookie: setCookie ? setCookie.split(";")[0] : cookie };
}

/** Log in with Google and return the session cookie and the final redirect location. */
async function login(redirect) {
  let { response, cookie } = await get(`/login/google?redirect=${encodeURIComponent(redirect)}`);
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get("location"));
  assert.equal(`${location.origin}${location.pathname}`, `${fakeBase}/authorize`);
  assert.equal(location.searchParams.get("scope"), "profile");
  const state = location.searchParams.get("state");
  assert.ok(state);

  ({ response, cookie } = await get(`/google_auth_callback?code=CODE&state=${state}`, cookie));
  return { response, cookie };
}

describe("security", () => {
  test("omits X-Powered-By", async () => {
    const { response } = await get("/failed");
    assert.equal(response.headers.get("x-powered-by"), null);
  });
});

describe("anonymous", () => {
  test("/failed returns 401", async () => {
    const { response } = await get("/failed");
    assert.equal(response.status, 401);
  });

  test("/login/google requires redirect", async () => {
    const { response } = await get("/login/google");
    assert.equal(response.status, 400);
  });

  test("/logout requires redirect", async () => {
    const { response } = await get("/logout/google/test;123");
    assert.equal(response.status, 400);
  });

  test("/logout redirects without calling Qlik", async () => {
    const { response } = await get("/logout/google/test;123?redirect=https://example.com/");
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "https://example.com/");
    assert.deepEqual(requests, []);
  });

  test("/user returns an empty list", async () => {
    const { response } = await get("/user/google/test;123");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), []);
    assert.deepEqual(requests, []);
  });

  test("unknown route returns 404", async () => {
    const { response } = await get("/nonexistent");
    assert.equal(response.status, 404);
  });
});

describe("google callback", () => {
  test("access_denied redirects to /failed", async () => {
    const { response } = await get("/google_auth_callback?error=access_denied");
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "/api/auth/failed");
  });

  test("invalid state redirects to /failed", async () => {
    const { response } = await get("/google_auth_callback?code=CODE&state=invalid");
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "/api/auth/failed");
  });

  test("missing ticket returns 401", async () => {
    ticket = null;
    const { response } = await login("https://example.com/");
    assert.equal(response.status, 401);
  });
});

describe("authenticated", () => {
  test("login, user, logout", async () => {
    // Login appends the ticket to the redirect URL.
    let { response, cookie } = await login("https://example.com/sense/app?x=1");
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "https://example.com/sense/app?x=1&qlikTicket=TICKET");

    const user = encodeURIComponent("Ada Lovelace;123");
    const qlik = requests.filter((r) => r.url.startsWith("/qlik/"));
    assert.equal(qlik.length, 2);
    assert.equal(qlik[0].method, "DELETE");
    assert.match(qlik[0].url, new RegExp(`^/qlik/user/google/${user}\\?xrfkey=`));
    assert.equal(qlik[1].method, "POST");
    assert.deepEqual(JSON.parse(qlik[1].body), {
      UserDirectory: "google",
      UserId: "Ada Lovelace;123",
      Attributes: [{ photo: "https://example.com/ada.png" }, { userName: "Ada Lovelace" }],
    });

    // The session identifies the user.
    requests = [];
    ({ response } = await get("/user/google/x", cookie));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [{ SessionId: "S1" }]);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "GET");
    assert.match(requests[0].url, new RegExp(`^/qlik/user/google/${user}\\?xrfkey=`));

    // Logout deletes the user's Qlik sessions and ends the session.
    requests = [];
    ({ response } = await get("/logout/google/x?redirect=https://example.com/", cookie));
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "https://example.com/");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "DELETE");

    requests = [];
    ({ response } = await get("/user/google/x", cookie));
    assert.deepEqual(await response.json(), []);
    assert.deepEqual(requests, []);
  });

  test("login without a query string in redirect", async () => {
    const { response } = await login("https://example.com/");
    assert.equal(response.headers.get("location"), "https://example.com/?qlikTicket=TICKET");
  });
});
