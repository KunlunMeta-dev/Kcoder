import assert from "node:assert/strict";
import test from "node:test";
import { access, lstat, readFile, readlink, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import * as realModel from "./real-model.mjs";
import { RunContext } from "./run-context.mjs";
import { credentialEnvNames, realModelPreflight } from "./real-model.mjs";

const providerConfig = {
  api_format: "openai_chat_completions",
  endpoint: "https://example.invalid/v1",
  default_model: "test-model",
  context_window_tokens: 32_768,
  output_headroom_tokens: 4_096,
  max_output_tokens: 2_048,
};

test("真实模型隔离配置仅保存选中公开 profile，凭据链接清理不改变原文件", async () => {
  const approved = await RunContext.create(import.meta.url, {
    testId: "approved-fake-credentials",
  });
  const context = await RunContext.create(import.meta.url, {
    testId: "isolated-model-config",
  });
  let outcome = "failed";
  try {
    const source = await approved.writeStateJson("credentials.json", {
      target: "FAKE_CREDENTIAL_FOR_ISOLATION_TEST",
    });
    const sourceBytes = await readFile(source);
    context.addCleanup("verify credential source bytes after isolated cleanup", async () => {
      assert.deepEqual(await readFile(source), sourceBytes);
    });
    await approved.writeStateJson("settings.json", {
      providers: { other: providerConfig },
    });
    assert.equal(typeof realModel.prepareIsolatedRealModelConfig, "function");
    const isolated = await realModel.prepareIsolatedRealModelConfig(
      context,
      {
        provider: "target",
        providerConfig,
        configDir: approved.stateDir,
        credentialEnv: [],
      },
      { env: {} },
    );
    assert.equal(isolated.configDir, context.pathInState("real-model-config"));
    const dotenv = await readFile(resolve(isolated.configDir, ".env"), "utf8");
    assert.doesNotMatch(dotenv, /^KUNLUNMETA_BASE_(URL|MODEL)=/m);
    const link = resolve(isolated.configDir, "credentials.json");
    assert.equal((await lstat(link)).isSymbolicLink(), true);
    assert.equal(await readlink(link), source);
    assert.deepEqual(
      JSON.parse(await readFile(isolated.settingsFile, "utf8")),
      {
        active_provider: "target",
        providers: { target: providerConfig },
        tools: { disabled: ["*"] },
      },
    );
    assert.deepEqual(await readFile(source), sourceBytes);
    outcome = "passed";
  } finally {
    await context.finish(outcome, { ok: outcome === "passed" });
    await approved.finish(outcome, { ok: outcome === "passed" });
  }
});

test("真实模型隔离配置允许已声明的环境凭据且不生成凭据文件", async () => {
  const context = await RunContext.create(import.meta.url, {
    testId: "isolated-model-env",
  });
  let outcome = "failed";
  try {
    const isolated = await realModel.prepareIsolatedRealModelConfig(
      context,
      {
        provider: "target",
        providerConfig,
        configDir: context.pathInState("absent-approved-store"),
        credentialEnv: ["CUSTOM_API_KEY"],
      },
      { env: { CUSTOM_API_KEY: "FAKE_ENV_CREDENTIAL" } },
    );
    await assert.rejects(
      access(resolve(isolated.configDir, "credentials.json")),
      { code: "ENOENT" },
    );
    assert.equal(context.redactValue("FAKE_ENV_CREDENTIAL"), "[REDACTED]");
    outcome = "passed";
  } finally {
    await context.finish(outcome, { ok: outcome === "passed" });
  }
});

test("压缩测试预算有界且摘要沿用同一真实模型", async () => {
  const context = await RunContext.create(import.meta.url, {
    testId: "isolated-summary-budget",
  });
  let outcome = "failed";
  try {
    const model = {
      provider: "target",
      providerConfig,
      configDir: context.pathInState("absent-approved-store"),
      credentialEnv: ["CUSTOM_API_KEY"],
    };
    for (const summaryMaxTokens of [0, -1, 8193, "4096", Infinity]) {
      await assert.rejects(
        realModel.prepareIsolatedRealModelConfig(context, model, {
          summaryMaxTokens,
        }),
        /summary token budget/,
      );
    }
    const isolated = await realModel.prepareIsolatedRealModelConfig(
      context,
      model,
      {
        env: { CUSTOM_API_KEY: "FAKE_ENV_CREDENTIAL" },
        summaryMaxTokens: 4096,
      },
    );
    const config = JSON.parse(await readFile(isolated.settingsFile, "utf8"));
    assert.equal(config.summary_max_tokens, 4096);
    for (const field of [
      "summary_provider",
      "summary_profile",
      "summary_model",
    ])
      assert.equal(config[field], null);
    assert.deepEqual(Object.keys(config.providers), ["target"]);
    outcome = "passed";
  } finally {
    await context.finish(outcome, { ok: outcome === "passed" });
  }
});

test("真实模型隔离配置拒绝缺失凭据以及目录或符号链接凭据源", async () => {
  for (const kind of ["missing", "directory", "symlink"]) {
    const context = await RunContext.create(import.meta.url, {
      testId: `isolated-model-reject-${kind}`,
    });
    let outcome = "failed";
  try {
      const approvedDir = context.pathInState("approved");
      const original = await context.writeStateJson("approved/original.json", {
        target: "FAKE_SECRET",
      });
      if (kind === "directory")
        await context.writeStateJson(
          "approved/credentials.json/child.json",
          {},
        );
      if (kind === "symlink")
        await symlink(
          original,
          resolve(approvedDir, "credentials.json"),
          "file",
        );
      await assert.rejects(
        realModel.prepareIsolatedRealModelConfig(
          context,
          {
            provider: "target",
            providerConfig,
            configDir: approvedDir,
            credentialEnv: ["CUSTOM_API_KEY"],
          },
          { env: { UNRELATED_API_KEY: "FAKE_UNRELATED_SECRET" } },
        ),
        kind === "missing"
          ? /no available approved credential/
          : /regular file/,
      );
      outcome = "passed";
  } finally {
      await context.finish(outcome, { ok: outcome === "passed" });
    }
  }
});

test("真实模型预检通过 CLI 读取合并后的 Provider，并且不直接解析配置文件", async () => {
  const calls = [];
  const result = await realModelPreflight("custom.profile", {
    env: {
      KCODER_E2E_REAL_MODEL: "1",
      KCODER_E2E_KCODER_BIN: process.execPath,
      KCODER_CONFIG_DIR: "/approved/config",
    },
    execute: async (command, args) => {
      calls.push({ command, args });
      if (args.includes("providers")) {
        return {
          stdout: JSON.stringify({ "custom.profile": providerConfig }),
          stderr: "",
        };
      }
      return {
        stdout:
          "kcoder auth\n==============\ncredential store: /approved/config/credentials.json\ncustom.profile: configured\n",
        stderr: "",
      };
    },
  });

  assert.equal(result.provider, "custom.profile");
  assert.equal(result.model, "test-model");
  assert.deepEqual(result.providerConfig, providerConfig);
  assert.equal(result.configDir, resolve("/approved/config"));
  assert.deepEqual(calls[0].args.slice(-3), ["config", "get", "providers"]);
  assert.deepEqual(calls[1].args.slice(-2), ["auth", "status"]);
});

test("真实模型预检只接受目标 Provider 的 configured 状态", async () => {
  await assert.rejects(
    realModelPreflight("target", {
      env: {
        KCODER_E2E_REAL_MODEL: "1",
        KCODER_E2E_KCODER_BIN: process.execPath,
      },
      execute: async (_command, args) =>
        args.includes("providers")
          ? { stdout: JSON.stringify({ target: providerConfig }), stderr: "" }
          : {
              stdout: "other: configured\ntarget: not configured\n",
              stderr: "",
            },
    }),
    /profile target has no configured credential/,
  );
});

test("explicit no-auth real-model profile needs consent but never reads credentials", async () => {
  const calls = [];
  const noAuth = { ...providerConfig, endpoint: "http://127.0.0.1:12345/v1", authentication: { mode: "none" } };
  const env = { KCODER_E2E_REAL_MODEL: "1", KCODER_E2E_KCODER_BIN: process.execPath };
  const execute = async (_command, args) => {
    calls.push(args);
    assert.ok(args.includes("providers"), "no-auth profiles must not query credential status");
    return { stdout: JSON.stringify({ local: noAuth }), stderr: "" };
  };
  const result = await realModelPreflight("local", { env, execute });
  assert.deepEqual(result.providerConfig, noAuth);
  assert.deepEqual(result.credentialEnv, []);
  assert.equal(calls.length, 1);
  await assert.rejects(realModelPreflight("local", {
    env: { ...env, KCODER_E2E_REAL_MODEL: "0" }, execute,
  }), /set KCODER_E2E_REAL_MODEL=1/);
  assert.equal(calls.length, 1, "consent is checked before configuration or credentials");
});

test("真实模型预检不会把 CLI 的 stderr 或凭据内容带入错误", async () => {
  const secret = "super-secret-api-key";
  const failure = Object.assign(new Error(`command failed: ${secret}`), {
    stderr: `provider rejected ${secret}`,
    stdout: secret,
    code: 2,
  });
  await assert.rejects(
    realModelPreflight("target", {
      env: {
        KCODER_E2E_REAL_MODEL: "1",
        KCODER_E2E_KCODER_BIN: process.execPath,
      },
      execute: async () => {
        throw failure;
      },
    }),
    (error) => {
      assert.doesNotMatch(error.message, new RegExp(secret));
      assert.match(error.message, /configuration loader failed/);
      return true;
    },
  );
});

test("真实模型预检拒绝非法 Provider ID，且未授权时不调用 CLI", async () => {
  let called = false;
  await assert.rejects(
    realModelPreflight("bad\nprovider", {
      env: {
        KCODER_E2E_REAL_MODEL: "1",
        KCODER_E2E_KCODER_BIN: process.execPath,
      },
      execute: async () => {
        called = true;
      },
    }),
    /invalid real-model provider ID/,
  );
  await assert.rejects(
    realModelPreflight("target", {
      env: { KCODER_E2E_KCODER_BIN: process.execPath },
      execute: async () => {
        called = true;
      },
    }),
    /set KCODER_E2E_REAL_MODEL=1/,
  );
  assert.equal(called, false);
});

test("真实模型只选择目标 Provider 声明或内置的凭据环境变量", () => {
  assert.deepEqual(
    credentialEnvNames("custom", {
      ...providerConfig,
      credential_env: ["CUSTOM_API_KEY", "bad-name"],
    }),
    ["CUSTOM_API_KEY"],
  );
  assert.deepEqual(credentialEnvNames("kunlunmeta", providerConfig), [
    "KUNLUNMETA_BASE_API_KEY",
  ]);
  assert.deepEqual(credentialEnvNames("unmapped", providerConfig), []);
});

test("真实模型预检拒绝无效或与保护环境错配的 Provider 目标", async () => {
  const executeFor = (config) => async (_command, args) =>
    args.includes("providers")
      ? { stdout: JSON.stringify({ target: config }), stderr: "" }
      : { stdout: "target: configured\n", stderr: "" };
  const baseEnv = {
    KCODER_E2E_REAL_MODEL: "1",
    KCODER_E2E_KCODER_BIN: process.execPath,
  };

  await assert.rejects(
    realModelPreflight("target", {
      env: baseEnv,
      execute: executeFor({
        ...providerConfig,
        endpoint: "file:///tmp/provider",
      }),
    }),
    /invalid endpoint/,
  );
  await assert.rejects(
    realModelPreflight("target", {
      env: baseEnv,
      execute: executeFor({
        ...providerConfig,
        api_format: "unknown_wire_format",
      }),
    }),
    /unsupported api_format/,
  );
  await assert.rejects(
    realModelPreflight("target", {
      env: { ...baseEnv, KCODER_E2E_MODEL_NAME: "different-model" },
      execute: executeFor(providerConfig),
    }),
    /model does not match/,
  );
  await assert.rejects(
    realModelPreflight("target", {
      env: { ...baseEnv, KCODER_E2E_MODEL_PROFILE: "other" },
      execute: executeFor(providerConfig),
    }),
    /profile does not match/,
  );
});

test("真实模型仅允许 HTTPS 或明确的 loopback HTTP endpoint", async () => {
  const executeFor = (config) => async (_command, args) =>
    args.includes("providers")
      ? { stdout: JSON.stringify({ kunlunmeta: config }), stderr: "" }
      : { stdout: "kunlunmeta: configured\n", stderr: "" };
  const env = {
    KCODER_E2E_REAL_MODEL: "1",
    KCODER_E2E_KCODER_BIN: process.execPath,
  };
  await assert.rejects(
    realModelPreflight("kunlunmeta", {
      env,
      execute: executeFor({
        ...providerConfig,
        endpoint: "http://models.example.invalid/v1",
      }),
    }),
    /insecure remote endpoint/,
  );
  const remoteResult = await realModelPreflight("kunlunmeta", {
    env: {
      ...env,
      KCODER_E2E_ALLOW_INSECURE_REMOTE: "1",
      KCODER_E2E_MODEL_ENDPOINT: "http://models.example.invalid/v1",
    },
    execute: executeFor({
      ...providerConfig,
      endpoint: "http://models.example.invalid/v1",
    }),
  });
  assert.equal(
    remoteResult.providerConfig.endpoint,
    "http://models.example.invalid/v1",
  );
  for (const endpoint of [
    "http://127.0.0.1:8000/v1",
    "http://localhost:8000/v1",
    "http://[::1]:8000/v1",
  ]) {
    const result = await realModelPreflight("kunlunmeta", {
      env: { ...env, KCODER_E2E_MODEL_ENDPOINT: endpoint },
      execute: executeFor({ ...providerConfig, endpoint }),
    });
    assert.equal(result.providerConfig.endpoint, endpoint);
  }
});

test("真实模型预检按 Provider 声明接受 CUSTOM_API_KEY selector", async () => {
  const customConfig = {
    ...providerConfig,
    credential_env: ["CUSTOM_API_KEY"],
  };
  const result = await realModelPreflight("custom", {
    env: {
      KCODER_E2E_REAL_MODEL: "1",
      KCODER_E2E_KCODER_BIN: process.execPath,
      KCODER_E2E_MODEL_CREDENTIAL_ENV: "CUSTOM_API_KEY",
      CUSTOM_API_KEY: "custom-secret-value",
    },
    execute: async (_command, args) =>
      args.includes("providers")
        ? { stdout: JSON.stringify({ custom: customConfig }), stderr: "" }
        : { stdout: "custom: configured\n", stderr: "" },
  });
  assert.deepEqual(result.credentialEnv, ["CUSTOM_API_KEY"]);
});

test("JSON credential status validates the requested profile in the isolated workspace", async () => {
  const calls = [];
  const result = await realModelPreflight("custom.profile", {
    cwd: "/isolated/workspace",
    env: {
      KCODER_E2E_REAL_MODEL: "1",
      KCODER_E2E_KCODER_BIN: process.execPath,
      KCODER_CONFIG_DIR: "/approved/config",
    },
    execute: async (_command, args) => {
      calls.push(args);
      return {
        stdout: args.includes("providers")
          ? JSON.stringify({ "custom.profile": providerConfig })
          : JSON.stringify({
              providers: [
                {
                  id: "custom.profile",
                  configured: true,
                  source: "file (plaintext)",
                },
              ],
            }),
        stderr: "",
      };
    },
  });
  assert.equal(result.profile, "custom.profile");
  assert.equal(calls[0][1], "/isolated/workspace");
  assert.ok(calls[1].includes("--json"));
});

test("explicit protocol comparisons use an in-memory credential alias and retain the approved origin", async () => {
  const approved = await RunContext.create(import.meta.url, {
    testId: "comparison-approved",
  });
  const context = await RunContext.create(import.meta.url, {
    testId: "comparison-profile",
  });
  let outcome = "failed";
  try {
    const key = "FAKE_COMPARISON_SECRET";
    const path = await approved.writeStateJson("credentials.json", {
      kunlunmeta: { type: "api", key },
    });
    const before = await readFile(path);
    const model = {
      provider: "kunlunmeta",
      profile: "kunlunmeta",
      model: "original",
      credentialEnv: [],
      configDir: approved.stateDir,
      providerConfig: { ...providerConfig, api_format: "anthropic_messages" },
    };
    const selected = await realModel.selectWorkflowModel(context, model, {
      KCODER_E2E_WORKFLOW_MODEL: "comparison",
      KCODER_E2E_WORKFLOW_PROTOCOL: "openai_chat_completions",
      KCODER_E2E_WORKFLOW_ENDPOINT: "https://example.invalid/v2",
    });
    assert.equal(selected.model.profile, "workflow-comparison");
    assert.equal(selected.model.model, "comparison");
    assert.equal(
      selected.credentialEnv.KCODER_E2E_WORKFLOW_COMPARISON_KEY,
      key,
    );
    assert.ok(!JSON.stringify(selected.model).includes(key));
    assert.equal(context.redactValue(key), "[REDACTED]");
    assert.deepEqual(await readFile(path), before);
    await assert.rejects(
      realModel.selectWorkflowModel(context, model, {
        KCODER_E2E_WORKFLOW_ENDPOINT: "https://other.invalid/v1",
      }),
      /approved origin/,
    );
    outcome = "passed";
  } finally {
    await context.finish(outcome, { ok: outcome === "passed" });
    await approved.finish(outcome, { ok: outcome === "passed" });
  }
});

test("office environment-only credentials never inspect or link an approved credential path", async () => {
  const context = await RunContext.create(import.meta.url, { testId: "office-env-only-credential" });
  let outcome = "failed";
  try {
    const model = { provider: "target", providerConfig, configDir: context.pathInState("absent-approved-store"), credentialEnv: ["OFFICE_PROTECTED_KEY"] };
    const isolated = await realModel.prepareIsolatedRealModelConfig(context, model, { env: { OFFICE_PROTECTED_KEY: "SYNTHETIC_ENV_ONLY_KEY" }, credentialSource: "environment-only" });
    await assert.rejects(access(resolve(isolated.configDir, "credentials.json")), { code: "ENOENT" });
    assert.equal(context.redactValue("SYNTHETIC_ENV_ONLY_KEY"), "[REDACTED]");
    outcome = "passed";
  } finally { await context.finish(outcome, {ok:outcome === "passed"}); }
});

test("an explicitly keyless profile never inspects or links a credential store", async () => {
  const context = await RunContext.create(import.meta.url, { testId: "keyless-real-model-config" });
  try {
    await context.writeStateJson("approved/credentials.json/poison.json", { notACredentialStore: true });
    const selected = { ...providerConfig, authentication: { mode: "none" } };
    const model = { provider: "selfhosted", providerConfig: selected,
      configDir: context.pathInState("approved"), credentialEnv: [] };
    const isolated = await realModel.prepareIsolatedRealModelConfig(context, model,
      { env: {}, credentialSource: "environment-only" });
    await assert.rejects(access(resolve(isolated.configDir, "credentials.json")), { code: "ENOENT" });
    const settings = JSON.parse(await readFile(isolated.settingsFile, "utf8"));
    assert.deepEqual(settings.providers, { selfhosted: selected });
  } finally { await context.finish("passed", { ok: true }); }
});

test("keyless preflight still requires consent and the authoritative declared profile", async () => {
  const env = { KCODER_E2E_REAL_MODEL: "1", KCODER_E2E_KCODER_BIN: process.execPath,
    KCODER_CONFIG_DIR: "/approved/config" };
  const calls = [];
  const execute = async (_command, args) => {
    calls.push(args);
    assert.ok(args.includes("providers"), "a keyless profile must not inspect credential status");
    return { stdout: JSON.stringify({ selfhosted: { ...providerConfig, authentication: { mode: "none" } } }) };
  };
  const selected = await realModelPreflight("selfhosted", { env, execute });
  assert.equal(selected.provider, "selfhosted");
  assert.equal(calls.length, 1);
  await assert.rejects(realModelPreflight("selfhosted", { env: { ...env, KCODER_E2E_REAL_MODEL: "0" }, execute }),
    /authorize a real provider request/);
  await assert.rejects(realModelPreflight("absent", { env, execute }), /not declared/);
});

test('model CA is explicit, absolute and never disables TLS', async () => {
  const ca = import.meta.filename;
  assert.deepEqual(await realModel.modelTrustEnvironment({}), {});
  await assert.rejects(realModel.modelTrustEnvironment({KCODER_E2E_MODEL_CA_FILE: 'relative'}));
  await assert.rejects(realModel.modelTrustEnvironment({KCODER_E2E_MODEL_CA_FILE: resolve(".")}));
  assert.deepEqual(await realModel.modelTrustEnvironment({KCODER_E2E_MODEL_CA_FILE: ca}), { SSL_CERT_FILE: ca });
});
