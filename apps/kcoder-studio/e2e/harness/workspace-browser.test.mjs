import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunContext, waitFor } from './run-context.mjs';
import { startOwnedDisplay } from './ai-verify-gateway.mjs';

test(
  'Desktop tabs retain input and local HTML accepts keys and clicks through the Studio document viewer',
  {
    skip: !process.env.KCODER_E2E_ELECTRON_BIN,
    timeout: 65000,
  },
  async (t) => {
    const run = await RunContext.create(import.meta.url, {
      tier: 'platform',
      modelPolicy: 'model-independent',
      retainSuccessLogs: true,
    });
    let failure, report;
    try {
      const display = await startOwnedDisplay(run);
      const root = fileURLToPath(new URL('../../renderer/', import.meta.url));
      const { build } = await import(createRequire(join(root, 'package.json')).resolve('vite'));
      const bundle = await build({
        root,
        configFile: false,
        logLevel: 'error',
        resolve: {
          alias: {
            '@': join(root, 'src'),
            '@extensions': join(root, 'src/extensions'),
            react: join(root, 'node_modules/react'),
            'react-dom': join(root, 'node_modules/react-dom'),
          },
        },
        build: {
          write: false,
          minify: false,
          rollupOptions: {
            input: fileURLToPath(new URL('../fixtures/workspace-browser-document.ts', import.meta.url)),
            output: { codeSplitting: false },
          },
        },
      });
      const preview = bundle.output.find((value) => value.type === 'chunk').code;
      const fixtures = async (name) => {
        const server = createServer((req, res) => {
          if (name === 'studio' && req.url === '/preview.js') {
            res.writeHead(200, { 'content-type': 'text/javascript' });
            return res.end(preview);
          }
          if (req.url === '/save') {
            res.writeHead(200, {
              'content-disposition': 'attachment; filename=example.txt',
              'content-type': 'application/octet-stream',
            });
            return res.end('sample download');
          }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(
            (name === 'studio'
              ? '<div id="preview"></div><style>[data-testid=native-browser-surface]{height:360px;width:560px}</style><script type="module" src="/preview.js"></script>'
              : '') +
              '<title>Owned page</title><input id="draft"><a id="next" target="_blank" href="/second">New</a><a href="/save" download id="save">Save</a>' +
              '<input id="choose" type="file"><form id="submitInfo" method="post" action="/submitted"><button>Submit</button></form>' +
              (req.method === 'POST' && req.url === '/submitted' ? '<output>Accepted</output>' : ''),
          );
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        run.registerPort(name, server.address().port);
        run.addCleanup(
          name,
          () =>
            new Promise((resolve) => {
              server.close(resolve);
              server.closeAllConnections();
            }),
        );
        return 'http://127.0.0.1:' + server.address().port;
      };
      const origin = await fixtures('studio');
      const page = await fixtures('website');
      const profile = run.pathInState('profile');
      const result = run.pathInArtifacts('native-page-check.json');
      const config = await run.writeStateJson('test.json', { origin, page, profile, result });
      const dirs = Object.fromEntries(
        ['home', 'tmp', 'cache', 'data', 'config', 'runtime'].map((k) => [k, run.pathInState(k)]),
      );
      for (const path of Object.values(dirs)) await mkdir(path, { recursive: true, mode: 0o700 });
      const args = [
        '--disable-gpu',
        '--ozone-platform=x11',
        '--disable-background-networking',
        '--disable-component-update',
        '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        fileURLToPath(new URL('../fixtures/workspace-browser-probe.mjs', import.meta.url)),
        '--owned-config=' + config,
      ];
      if (process.env.KCODER_E2E_CHROMIUM_NO_SANDBOX === '1')
        args.unshift('--no-sandbox', '--disable-setuid-sandbox');
      const child = run.spawnOwned('native-browser', process.env.KCODER_E2E_ELECTRON_BIN, args, {
        env: run.isolatedEnvironment({
          DISPLAY: display.display,
          XAUTHORITY: display.authority,
          HOME: dirs.home,
          USERPROFILE: dirs.home,
          TMPDIR: dirs.tmp,
          XDG_CACHE_HOME: dirs.cache,
          XDG_CONFIG_HOME: dirs.config,
          XDG_DATA_HOME: dirs.data,
          XDG_RUNTIME_DIR: dirs.runtime,
        }),
      });
      await waitFor(
        () => child.exitCode !== null || child.signalCode !== null,
        47000,
        'workspace browser',
        50,
      );
      report = JSON.parse(await readFile(result, 'utf8'));
      assert.equal(report.failure, undefined, report.step + ' ' + (report.failure ?? ''));
      assert.equal(report.keyboardFocused, true);
      assert.equal(report.storage, 'empty');
      assert.equal(child.exitCode, 0);
      assert.equal(report.passed, true);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try {
        await run.finish(failure ? 'failed' : 'passed', report, failure);
      } finally {
        t.diagnostic(run.runRoot);
      }
    }
  },
);
