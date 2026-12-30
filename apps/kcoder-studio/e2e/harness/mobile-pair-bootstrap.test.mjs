// Actual Gateway HTTP/session/account-owner paths with a synthetic account-entry
// subprocess. This is not SSH/Rust authentication or public-network evidence.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { mobilePairFixtureHost } from "./fixtures/mobile-pair-account-fixture.mjs";
import { RunContext } from "./run-context.mjs";
import { startGateway } from "./gateway.mjs";
import { prepareWindowsDesktopStore } from "./windows-desktop-store.mjs";
import { materializeWorkspace } from "./workspace-fixture.mjs";

test("pair bootstrap uses the newly issued owner, matches device GET and leaves old pairing compatible", { timeout: 180_000 }, async t => {
  const context = await RunContext.create(import.meta.url, { evidenceClass: "Gateway_HTTP_synthetic_account_entry" });
  context.abortSignal = t.signal;
  const onAbort = () => { void context.requestAbort(t.signal.reason).catch(() => {}); };
  t.signal.addEventListener("abort", onAbort, { once: true });
  t.after(async () => {
    if (!context.finished) {
      const failure = new Error("Mobile pairing fixture did not finish");
      try { await context.requestAbort(failure); }
      finally { await context.finish("failed", null, failure); }
    }
  });
  const startupDiagnostic = "mobile-pair-gateway-startup.json";
  const startupDiagnosticPath = context.pathInArtifacts(startupDiagnostic);
  context.registerSecret("synthetic-only-password");
  let gatewayReady = false;
  let failure;
  try {
    const { path: workspace } = await materializeWorkspace(context, "minimal", { instanceId: "mobile-pair" });
    const serversFile = await context.writeStateJson("servers.json", [
      { id: "local", label: "Local", transport: "local" },
      { id: "account", label: "Account", transport: "ssh", host: mobilePairFixtureHost,
        security: { identity: { mode: "kcoder-account" } } },
    ]);
    const requestedDataDirectory = context.pathInState("gateway-data");
    const dataDirectory = process.platform === "win32"
      ? await prepareWindowsDesktopStore(context, requestedDataDirectory)
      : requestedDataDirectory;
    const gateway = await startGateway(context, { auth: true, serversFile,
      serversStore: context.pathInState("servers-store.json"),
      workspace,
      redactedStderrDiagnostics: { artifactName: startupDiagnostic, maxBytes: 16 * 1024 },
      env: {
        KCODER_STUDIO_MOCK: "0",
        KCODER_STUDIO_DATA_DIR: dataDirectory,
        KCODER_E2E_MOBILE_PAIR_ACCOUNT_FIXTURE: "1",
        NODE_OPTIONS: `--import=${new URL("./fixtures/mobile-pair-account-fixture.mjs", import.meta.url).href}`,
      },
    });
    gatewayReady = true;
    const call = async (path, { method = "GET", body, token, cookie } = {}) => {
      const response = await fetch(gateway.baseUrl + path, { method,
        signal: AbortSignal.any([t.signal, AbortSignal.timeout(5_000)]),
        headers: { origin: gateway.baseUrl, ...(body ? { "content-type": "application/json" } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}), ...(cookie ? { cookie } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(response.status, 200, "synthetic fixture HTTP succeeds");
      return { body: await response.json(), cookie: response.headers.get("set-cookie") };
    };
    const old = await call("/api/mobile/session", { method: "POST", body: { token: gateway.authToken } });
    context.registerSecret(old.body.accessToken);
    assert.equal(old.body.initialServers, undefined);
    assert.equal(old.body.capabilities.mobileInitialServersV1, undefined);
    const cookie = old.cookie.split(";", 1)[0];
    const login = await call("/api/servers/account/account", { method: "POST", cookie,
      body: { username: "alice", password: "synthetic-only-password" } });
    assert.equal(login.body.authenticated, true);
    const hostInventory = (await call("/api/servers", { cookie })).body.servers;
    assert.equal(hostInventory.find(server => server.id === "account").accountIdentity.username, "alice");

    const paired = await call("/api/mobile/session", { method: "POST", cookie,
      body: { token: gateway.authToken, requestInitialServers: true } });
    context.registerSecret(paired.body.accessToken);
    assert.equal(paired.cookie, null, "independent host cookie is preserved");
    assert.equal(paired.body.capabilities.mobileInitialServersV1, true);
    assert.equal(paired.body.initialServers.version, 1);
    const bearerInventory = (await call("/api/servers", { token: paired.body.accessToken })).body.servers;
    assert.deepEqual(paired.body.initialServers.servers, bearerInventory);
    assert.equal(bearerInventory.find(server => server.id === "account").accountIdentity, undefined,
      "new pairing owner cannot inherit the host cookie principal");
    assert.deepEqual((await call("/api/servers", { cookie })).body.servers, hostInventory);

    const device = await call("/api/mobile/session", { method: "POST", cookie,
      body: { token: gateway.authToken, durableDeviceAuthorization: true, deviceLabel: "bootstrap review", requestInitialServers: true } });
    context.registerSecret(device.body.accessToken); context.registerSecret(device.body.refreshToken);
    assert.equal(device.body.capabilities.mobileRefreshV1, true);
    assert.equal(device.body.capabilities.mobileInitialServersV1, true);
    assert.equal(device.cookie, null);
    assert.deepEqual(device.body.initialServers.servers,
      (await call("/api/servers", { token: device.body.accessToken })).body.servers);
    const inspect = value => {
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        assert.equal(/token|password|credential|loginOwner/i.test(key), false, "inventory contains public fields only");
        inspect(child);
      }
    };
    inspect(device.body.initialServers); inspect(paired.body.initialServers);
  } catch (error) { failure = error; throw error; }
  finally {
    try { await context.finish(failure ? "failed" : "passed", undefined, failure); }
    finally {
      t.signal.removeEventListener("abort", onAbort);
      if (failure && !gatewayReady) {
        const stderr = await readFile(startupDiagnosticPath, "utf8").then(JSON.parse).catch(() => null);
        if (stderr?.text) t.diagnostic(context.redactText(stderr.text.slice(-6_000).trim()));
      }
    }
  }
});
