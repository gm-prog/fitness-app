"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { after, afterEach, before, beforeEach, test } = require("node:test");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

// Pin the router configuration for deterministic HTTP tests. Ollama is mocked;
// this suite never needs a locally installed model or an Ollama daemon.
process.env.JWT_SECRET = "unit-test-only-jwt-secret";
process.env.OLLAMA_BASE_URL = "http://127.0.0.1:11434";
process.env.OLLAMA_MODEL = "qwen3:4b-instruct";
process.env.OLLAMA_NUM_PREDICT = "2000";
process.env.OLLAMA_TEMPERATURE = "0.7";
process.env.OLLAMA_TIMEOUT_MS = "50";

const express = require("express");
const HealthPlan = require("../models/HealthPlan");
const { generateToken } = require("../middleware/auth");
const aiRouter = require("../routers/ai");

const app = express();
app.use(express.json());
app.use("/ai", aiRouter);

let server;
let originalFetch;
let originalSave;
let fetchCalls;
let persistedPlans;

const HEALTH_PROFILE_MARKER = "PROFILE_MARKER_MUST_NOT_APPEAR_IN_LOGS_OR_ERRORS";
const token = generateToken("64b000000000000000000001");

function response(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return typeof payload === "string" ? payload : JSON.stringify(payload);
    },
  };
}

function mockOllama(implementation) {
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    fetchCalls.push({ url, options, body });
    return implementation(url, options, body);
  };
}

function captureConsoleLogs() {
  const originalLog = console.log;
  const entries = [];
  console.log = (...args) => {
    entries.push(
      args
        .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
        .join(" ")
    );
  };

  return {
    read: () => entries.join("\n"),
    restore: () => {
      console.log = originalLog;
    },
  };
}

function postGenerate(prompt = HEALTH_PROFILE_MARKER, { authorized = true } = {}) {
  const body = JSON.stringify({ prompt });
  const port = server.address().port;
  const headers = {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  };
  if (authorized) headers.Authorization = `Bearer ${token}`;

  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/ai/generate",
        method: "POST",
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json;
          try {
            json = JSON.parse(raw);
          } catch {
            reject(new Error(`Expected JSON response, received HTTP ${res.statusCode}`));
            return;
          }
          resolve({ status: res.statusCode, body: json, raw });
        });
      }
    );

    request.on("error", reject);
    request.end(body);
  });
}

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
});

after(async () => {
  if (!server) return;
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  fetchCalls = [];
  persistedPlans = [];
  originalFetch = global.fetch;
  originalSave = HealthPlan.prototype.save;

  HealthPlan.prototype.save = async function saveForTest() {
    persistedPlans.push(this);
    return this;
  };

  mockOllama(async () => response(200, { message: { content: "Mock Ollama section" } }));
});

afterEach(() => {
  global.fetch = originalFetch;
  HealthPlan.prototype.save = originalSave;
});

test("the existing AI generation route still requires JWT authentication", async () => {
  const result = await postGenerate(HEALTH_PROFILE_MARKER, { authorized: false });

  assert.equal(result.status, 401);
  assert.equal(result.body.error, "Unauthorized. No token provided.");
  assert.equal(fetchCalls.length, 0);
  assert.equal(persistedPlans.length, 0);
});

test("successful Ollama responses preserve request configuration and API contract", async () => {
  mockOllama(async () =>
    response(200, {
      message: { content: `Mocked content for section ${fetchCalls.length}` },
      done: true,
    })
  );

  const logs = captureConsoleLogs();
  let result;
  try {
    result = await postGenerate();
  } finally {
    logs.restore();
  }

  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.body).sort(), ["message", "plan"]);
  assert.equal(result.body.message, "Health plan generated and saved successfully");
  assert.equal(result.body.plan.id, String(persistedPlans[0]._id));
  assert.equal(result.body.plan.sections, 5);
  assert.equal(result.body.plan.generatedSections, 5);
  assert.equal(typeof result.body.plan.content, "string");
  assert.equal(typeof result.body.plan.generatedAt, "string");
  assert.ok(Number.isFinite(Date.parse(result.body.plan.generatedAt)));
  assert.equal(persistedPlans.length, 1);

  const sections = ["Introduction", "Dietary Plan", "Exercise Plan", "Sleep Cycle", "Monitoring"];
  const promptTopics = [
    "overview and context",
    "personalized dietary recommendation",
    "tailored exercise program",
    "sleep and recovery strategy",
    "systematic approach for tracking progress",
  ];
  for (const section of sections) {
    assert.ok(result.body.plan.content.includes(`**${section}**`));
  }

  assert.equal(fetchCalls.length, 5, "all five sections are requested sequentially");
  for (const [index, call] of fetchCalls.entries()) {
    assert.equal(call.url, "http://127.0.0.1:11434/api/chat");
    assert.equal(call.options.method, "POST");
    assert.equal(call.options.headers["Content-Type"], "application/json");
    assert.equal(call.body.model, "qwen3:4b-instruct");
    assert.equal(call.body.stream, false);
    assert.deepEqual(call.body.options, {
      temperature: 0.7,
      top_p: 0.8,
      num_predict: 2000,
    });
    assert.deepEqual(call.body.messages.map((message) => message.role), ["system", "user"]);
    assert.match(call.body.messages[1].content, new RegExp(HEALTH_PROFILE_MARKER));
    assert.ok(call.body.messages[1].content.toLowerCase().includes(promptTopics[index]));
    assert.equal(call.options.signal instanceof AbortSignal, true);
    assert.equal(call.options.signal.aborted, false);
  }

  assert.equal(logs.read().includes(HEALTH_PROFILE_MARKER), false, "profile prompt is never logged");
  assert.equal(result.raw.includes(HEALTH_PROFILE_MARKER), false, "profile prompt is never echoed to the caller");
});

test("empty model content returns 502 and never persists a plan", async () => {
  mockOllama(async () => response(200, { message: { content: "   " }, done: true }));

  const result = await postGenerate();

  assert.equal(result.status, 502);
  assert.equal(result.body.code, "OLLAMA_EMPTY_RESPONSE");
  assert.match(result.body.error, /empty response/i);
  assert.equal(persistedPlans.length, 0);
  assert.equal(result.body.plan, undefined);
  assert.equal(fetchCalls.length, 1);
});

test("malformed response JSON returns a safe 502 and never persists a plan", async () => {
  mockOllama(async () => response(200, "{ this is not JSON"));

  const result = await postGenerate();

  assert.equal(result.status, 502);
  assert.equal(result.body.code, "OLLAMA_INVALID_RESPONSE");
  assert.match(result.body.error, /malformed JSON/i);
  assert.equal(persistedPlans.length, 0);
  assert.equal(result.body.error.includes(HEALTH_PROFILE_MARKER), false);
});

test("Ollama connection failure returns actionable 503 without leaking the prompt", async () => {
  mockOllama(async () => {
    throw new TypeError(`fetch failed while processing ${HEALTH_PROFILE_MARKER}`);
  });

  const logs = captureConsoleLogs();
  let result;
  try {
    result = await postGenerate();
  } finally {
    logs.restore();
  }

  assert.equal(result.status, 503);
  assert.equal(result.body.code, "OLLAMA_UNAVAILABLE");
  assert.match(result.body.error, /start the Ollama application/i);
  assert.equal(result.body.error.includes(HEALTH_PROFILE_MARKER), false);
  assert.equal(result.raw.includes(HEALTH_PROFILE_MARKER), false);
  assert.equal(logs.read().includes(HEALTH_PROFILE_MARKER), false);
  assert.equal(persistedPlans.length, 0);
  assert.equal(fetchCalls.length, 1);
});

test("missing Ollama model returns 503 with the exact pull command", async () => {
  mockOllama(async () =>
    response(404, { error: "model 'qwen3:4b-instruct' not found, try pulling it first" })
  );

  const result = await postGenerate();

  assert.equal(result.status, 503);
  assert.equal(result.body.code, "OLLAMA_MODEL_NOT_FOUND");
  assert.match(result.body.error, /ollama pull qwen3:4b-instruct/);
  assert.equal(persistedPlans.length, 0);
  assert.equal(result.body.plan, undefined);
});

test("request timeout aborts the Ollama fetch and returns 504", async () => {
  let observedSignal;
  mockOllama(async (_url, options) =>
    new Promise((_resolve, reject) => {
      observedSignal = options.signal;
      const onAbort = () => {
        const error = new Error("simulated abort");
        error.name = "AbortError";
        reject(error);
      };
      if (observedSignal.aborted) onAbort();
      else observedSignal.addEventListener("abort", onAbort, { once: true });
    })
  );

  const result = await postGenerate();

  assert.equal(result.status, 504);
  assert.equal(result.body.code, "OLLAMA_TIMEOUT");
  assert.match(result.body.error, /OLLAMA_TIMEOUT_MS/i);
  assert.equal(observedSignal.aborted, true, "AbortController cancels the timed-out request");
  assert.equal(persistedPlans.length, 0);
  assert.equal(result.body.plan, undefined);
});

test("a later section failure never persists earlier generated sections", async () => {
  let calls = 0;
  mockOllama(async () => {
    calls += 1;
    if (calls < 3) {
      return response(200, { message: { content: `Generated section ${calls}` }, done: true });
    }
    return response(500, { error: "internal response must not be exposed" });
  });

  const result = await postGenerate();

  assert.equal(result.status, 503);
  assert.equal(result.body.code, "OLLAMA_SERVICE_ERROR");
  assert.equal(result.body.sectionsRequested, 5);
  assert.equal(result.body.sectionsGenerated, 2);
  assert.deepEqual(result.body.failedSections, ["Exercise Plan"]);
  assert.equal(calls, 3, "generation stops at the first failed section");
  assert.equal(persistedPlans.length, 0);
  assert.equal(result.body.plan, undefined);
  assert.equal(result.raw.includes("internal response must not be exposed"), false);
});

test("database persistence errors do not expose prompt or internal error details", async () => {
  mockOllama(async () => response(200, { message: { content: "Valid generated section" } }));
  HealthPlan.prototype.save = async function failSave() {
    throw new Error(`database failure containing ${HEALTH_PROFILE_MARKER}`);
  };

  const logs = captureConsoleLogs();
  let result;
  try {
    result = await postGenerate();
  } finally {
    logs.restore();
  }

  assert.equal(result.status, 500);
  assert.match(result.body.error, /database connection/i);
  assert.equal(result.body.details, undefined);
  assert.equal(result.body.plan, undefined);
  assert.equal(result.raw.includes(HEALTH_PROFILE_MARKER), false);
  assert.equal(logs.read().includes(HEALTH_PROFILE_MARKER), false);
  assert.equal(persistedPlans.length, 0);
});

test("other non-2xx Ollama responses are surfaced as a safe gateway error", async () => {
  mockOllama(async () => response(400, { error: "raw upstream detail" }));

  const result = await postGenerate();

  assert.equal(result.status, 502);
  assert.equal(result.body.code, "OLLAMA_REQUEST_REJECTED");
  assert.match(result.body.error, /HTTP 400/);
  assert.equal(result.raw.includes("raw upstream detail"), false);
  assert.equal(persistedPlans.length, 0);
});

test("default Ollama configuration loads without an API key or Ollama connection", () => {
  const backendDir = path.resolve(__dirname, "..");
  const env = {
    PATH: process.env.PATH || "",
    HOME: process.env.HOME || "",
    NODE_ENV: "test",
  };
  const child = spawnSync(
    process.execPath,
    [
      "-e",
      "require('dotenv').config = () => ({}); global.fetch = () => { throw new Error('unexpected startup request'); }; require('./routers/ai');",
    ],
    { cwd: backendDir, env, encoding: "utf8", timeout: 10000 }
  );

  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /model: 'qwen3:4b-instruct'/);
  assert.match(child.stdout, /numPredict: 2000/);
  assert.match(child.stdout, /timeoutMs: 180000/);
  assert.doesNotMatch(`${child.stdout}\n${child.stderr}`, /unexpected startup request/);
});

test("invalid numeric Ollama configuration fails with clear messages", () => {
  const backendDir = path.resolve(__dirname, "..");
  const cases = [
    ["OLLAMA_NUM_PREDICT", "not-a-number"],
    ["OLLAMA_TEMPERATURE", "NaN"],
    ["OLLAMA_TIMEOUT_MS", "0"],
  ];

  for (const [name, value] of cases) {
    const env = {
      PATH: process.env.PATH || "",
      HOME: process.env.HOME || "",
      NODE_ENV: "test",
      OLLAMA_BASE_URL: "http://127.0.0.1:11434",
      OLLAMA_MODEL: "qwen3:4b-instruct",
      OLLAMA_NUM_PREDICT: "2000",
      OLLAMA_TEMPERATURE: "0.7",
      OLLAMA_TIMEOUT_MS: "180000",
      [name]: value,
    };
    const child = spawnSync(process.execPath, ["-e", "require('./routers/ai')"], {
      cwd: backendDir,
      env,
      encoding: "utf8",
      timeout: 10000,
    });

    assert.notEqual(child.status, 0, `${name}=${value} should be rejected`);
    assert.match(`${child.stdout}\n${child.stderr}`, new RegExp(`${name} must`));
  }
});
