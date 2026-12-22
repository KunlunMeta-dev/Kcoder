import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveDesktopPort } from "./desktop-port.mjs";

test("persists one randomly selected loopback port across desktop launches", async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), "kcoder-desktop-port-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const first = await resolveDesktopPort({ userDataDir });
  const second = await resolveDesktopPort({ userDataDir });

  assert.equal(second, first);
  assert.equal((await readFile(join(userDataDir, "gateway-port"), "utf8")).trim(), String(first));
  assert.ok(first >= 42_000 && first < 55_000);
});

test("an occupied persisted port is replaced without changing an explicit port", async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), "kcoder-desktop-port-"));
  const server = createServer(socket => socket.destroy());
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(userDataDir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const file = join(userDataDir, "gateway-port");
  await writeFile(file, `${port}\n`);
  assert.equal(await resolveDesktopPort({ userDataDir, configuredPort: port }), port);
  const pending = await resolveDesktopPort({ userDataDir, deferPersistence: true });
  assert.notEqual(pending, port);
  assert.equal(await readFile(file, "utf8"), `${port}\n`);
  const recovered = await resolveDesktopPort({ userDataDir });
  assert.notEqual(recovered, port);
  assert.equal(await readFile(file, "utf8"), `${recovered}\n`);
  assert.equal(await resolveDesktopPort({ userDataDir }), recovered);
});

test("validates an explicit stable desktop port", async () => {
  assert.equal(
    await resolveDesktopPort({ userDataDir: "/unused", configuredPort: "45123" }),
    45_123,
  );
  await assert.rejects(
    resolveDesktopPort({ userDataDir: "/unused", configuredPort: "not-a-port" }),
    /KCODER_STUDIO_DESKTOP_PORT/,
  );
});

