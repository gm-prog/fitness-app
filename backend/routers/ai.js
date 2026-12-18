// backend/routers/ai.js
//
// AI generation router — local Ollama HTTP API. The protected generation
// route, five sequential sections, HealthPlan persistence, and plan-history
// routes are kept intact.

// Load .env from an explicit absolute path (the backend directory) so the
// configuration is found regardless of the working directory the process was
// started from.
require("dotenv").config({ path: require("path").resolve(__dirname, "..", ".env") });

const express = require("express");
const HealthPlan = require("../models/HealthPlan");
const { authMiddleware } = require("../middleware/auth");
const logger = require("../utils/logger");

const router = express.Router();

// ---------------------------------------------------------------------------
// Local Ollama configuration (no network request is made during startup).
// ---------------------------------------------------------------------------
const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_OLLAMA_MODEL = "qwen3:4b-instruct";

const readNumberSetting = (name, fallback, { min, max, integer }) => {
  const raw = process.env[name];

  if (raw === undefined || String(raw).trim() === "") {
    return fallback;
  }

  const trimmed = String(raw).trim();
  const validNumber = integer
    ? /^[+-]?\d+$/.test(trimmed)
    : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed);

  if (!validNumber) {
    throw new Error(
      `${name} must be ${integer ? "a whole number" : "a number"} between ${min} and ${max}.`
    );
  }

  const value = Number(trimmed);
  if (!Number.isFinite(value) || (integer && !Number.isSafeInteger(value))) {
    throw new Error(`${name} must be a finite ${integer ? "whole number" : "number"}.`);
  }

  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}.`);
  }

  return value;
};

const normalizeBaseUrl = (value) => {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("OLLAMA_BASE_URL must be a valid HTTP or HTTPS URL.");
  }

  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(
      "OLLAMA_BASE_URL must be an HTTP or HTTPS URL without credentials, query parameters, or a fragment."
    );
  }

  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
};

const OLLAMA_BASE_URL = normalizeBaseUrl(
  (process.env.OLLAMA_BASE_URL || DEFAULT_OLLAMA_BASE_URL).trim()
);
const OLLAMA_MODEL = (process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL).trim();
if (!OLLAMA_MODEL) {
  throw new Error("OLLAMA_MODEL must not be empty.");
}

const OLLAMA_NUM_PREDICT = readNumberSetting("OLLAMA_NUM_PREDICT", 2000, {
  min: 1,
  max: 131072,
  integer: true,
});
const OLLAMA_TEMPERATURE = readNumberSetting("OLLAMA_TEMPERATURE", 0.7, {
  min: 0,
  max: 2,
});
const OLLAMA_TIMEOUT_MS = readNumberSetting("OLLAMA_TIMEOUT_MS", 180000, {
  min: 1,
  max: 900000,
  integer: true,
});
const OLLAMA_TOP_P = 0.8;
const MAX_PROMPT_LENGTH = 20000;

class OllamaRequestError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.name = "OllamaRequestError";
    this.statusCode = statusCode;
    this.code = code;
    this.publicMessage = message;
  }
}

function timeoutError() {
  return new OllamaRequestError(
    504,
    "OLLAMA_TIMEOUT",
    `Ollama did not finish within ${OLLAMA_TIMEOUT_MS} ms. Increase OLLAMA_TIMEOUT_MS or retry with a smaller profile.`
  );
}

function connectionError() {
  return new OllamaRequestError(
    503,
    "OLLAMA_UNAVAILABLE",
    "Ollama is unavailable. Start the Ollama application and confirm its local API is running, then retry."
  );
}

function interruptedRequestError(error, controller, didTimeout) {
  if (didTimeout || controller.signal.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") {
    return timeoutError();
  }

  return connectionError();
}

async function generateWithOllama(messages) {
  const controller = new AbortController();
  let didTimeout = false;
  const requestBody = JSON.stringify({
    model: OLLAMA_MODEL,
    messages,
    stream: false,
    options: {
      temperature: OLLAMA_TEMPERATURE,
      top_p: OLLAMA_TOP_P,
      num_predict: OLLAMA_NUM_PREDICT,
    },
  });
  const timeout = setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, OLLAMA_TIMEOUT_MS);

  try {
    let response;
    try {
      response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: requestBody,
        signal: controller.signal,
      });
    } catch (error) {
      throw interruptedRequestError(error, controller, didTimeout);
    }

    let responseText;
    try {
      responseText = await response.text();
    } catch (error) {
      throw interruptedRequestError(error, controller, didTimeout);
    }

    if (didTimeout || controller.signal.aborted) {
      throw timeoutError();
    }

    let payload;
    try {
      payload = JSON.parse(responseText);
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const upstreamError = typeof payload?.error === "string" ? payload.error : "";
      if (/model.*not found/i.test(upstreamError)) {
        throw new OllamaRequestError(
          503,
          "OLLAMA_MODEL_NOT_FOUND",
          `Ollama model "${OLLAMA_MODEL}" is not installed. Run: ollama pull ${OLLAMA_MODEL}`
        );
      }

      if ([408, 504].includes(response.status)) {
        throw new OllamaRequestError(
          504,
          "OLLAMA_TIMEOUT",
          "Ollama timed out while generating. Increase OLLAMA_TIMEOUT_MS or retry with a smaller profile."
        );
      }

      if (response.status >= 500) {
        throw new OllamaRequestError(
          503,
          "OLLAMA_SERVICE_ERROR",
          "Ollama returned a server error. Check the local Ollama application and retry."
        );
      }

      throw new OllamaRequestError(
        502,
        "OLLAMA_REQUEST_REJECTED",
        response.status === 404
          ? "Ollama returned HTTP 404. Verify OLLAMA_BASE_URL points to the Ollama server."
          : `Ollama rejected the generation request (HTTP ${response.status}). Check the model and Ollama configuration.`
      );
    }

    if (!payload || typeof payload !== "object") {
      throw new OllamaRequestError(
        502,
        "OLLAMA_INVALID_RESPONSE",
        "Ollama returned malformed JSON. Confirm its /api/chat endpoint is available and retry."
      );
    }

    const content = payload.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new OllamaRequestError(
        502,
        "OLLAMA_EMPTY_RESPONSE",
        "Ollama returned an empty response. Confirm the selected model supports chat and retry."
      );
    }

    return content.trim();
  } finally {
    clearTimeout(timeout);
  }
}

logger.info("Ollama inference configured", {
  model: OLLAMA_MODEL,
  numPredict: OLLAMA_NUM_PREDICT,
  timeoutMs: OLLAMA_TIMEOUT_MS,
});

const sectionTitles = [
  "Introduction",
  "Dietary Plan",
  "Exercise Plan",
  "Sleep Cycle",
  "Monitoring",
];

const SECTION_KEYS = {
  Introduction: "introduction",
  "Dietary Plan": "dietaryPlan",
  "Exercise Plan": "exercisePlan",
  "Sleep Cycle": "sleepCycle",
  Monitoring: "monitoring",
};

const sectionPrompts = {
  Introduction: (userInput) =>
    `Provide a comprehensive overview and context for the health plan based on the user's profile: ${userInput}`,
  "Dietary Plan": (userInput) =>
    `Create a detailed, personalized dietary recommendation based on the user's nutritional needs and preferences: ${userInput}`,
  "Exercise Plan": (userInput) =>
    `Develop a tailored exercise program considering the user's fitness goals, current fitness level, and any health constraints: ${userInput}`,
  "Sleep Cycle": (userInput) =>
    `Design a comprehensive sleep and recovery strategy that addresses the user's current sleep patterns, lifestyle, and health goals: ${userInput}`,
  Monitoring: (userInput) =>
    `Create a systematic approach for tracking progress, making adjustments, and ensuring long-term success of the health plan: ${userInput}`,
};

const normalizePrompt = (input) => {
  if (typeof input === "string") {
    return input.trim();
  }

  if (input && typeof input === "object") {
    return JSON.stringify(input);
  }

  return "";
};

// Throws on failure — never returns placeholder text that could later be
// mistaken for a successfully generated section. Neither the prompt nor raw
// upstream/network errors are logged or returned to the caller.
async function generateSectionContent(title, userInput) {
  logger.info("Generating health plan section", { section: title, model: OLLAMA_MODEL });

  const buildPrompt = sectionPrompts[title];
  const prompt = buildPrompt
    ? buildPrompt(userInput)
    : `Generate a detailed health plan section for "${title}" based on the following user input: ${userInput}`;

  try {
    return await generateWithOllama([
      {
        role: "system",
        content:
          "You are a certified fitness and nutrition planner. Write clear, actionable, well-structured markdown. Always recommend consulting a qualified medical professional before starting a new program.",
      },
      { role: "user", content: prompt },
    ]);
  } catch (error) {
    const safeError =
      error instanceof OllamaRequestError
        ? error
        : new OllamaRequestError(
            502,
            "OLLAMA_INTERNAL_ERROR",
            "An unexpected error occurred while generating this plan section. Please retry."
          );

    logger.error("Ollama generation failed for section", {
      section: title,
      code: safeError.code,
      statusCode: safeError.statusCode,
    });
    throw safeError;
  }
}

// POST /ai/generate — generate a health plan and persist it for the user.
router.post("/generate", authMiddleware, async (req, res) => {
  const prompt = normalizePrompt(req.body?.prompt);
  const profileId = req.body?.profileId || null;

  if (!prompt) {
    return res.status(400).json({ error: "A user profile prompt is required." });
  }

  if (prompt.length > MAX_PROMPT_LENGTH) {
    return res.status(413).json({
      error: "Prompt is too large. Please reduce the length of the profile data.",
    });
  }

  const sectionContents = {};
  const sectionResults = [];
  const failures = [];

  // Keep generation sequential. Stop on the first failure so unavailable or
  // timed-out Ollama requests do not wastefully repeat for later sections.
  for (const title of sectionTitles) {
    try {
      const content = await generateSectionContent(title, prompt);
      sectionContents[SECTION_KEYS[title]] = content;
      sectionResults.push(`**${title}**\n\n${content}`);
    } catch (error) {
      const safeError =
        error instanceof OllamaRequestError
          ? error
          : new OllamaRequestError(
              502,
              "OLLAMA_INTERNAL_ERROR",
              "An unexpected error occurred while generating the health plan. Please retry."
            );
      failures.push({ section: title, error: safeError });
      break;
    }
  }

  // A partial or failed generation must never be reported as a successful
  // plan, and must never be persisted.
  if (failures.length > 0) {
    const failure = failures[0];
    logger.error("Health plan generation failed", {
      requested: sectionTitles.length,
      generated: sectionResults.length,
      failedSections: failures.map((item) => item.section),
      code: failure.error.code,
      statusCode: failure.error.statusCode,
    });

    return res.status(failure.error.statusCode).json({
      error: failure.error.publicMessage,
      code: failure.error.code,
      sectionsRequested: sectionTitles.length,
      sectionsGenerated: sectionResults.length,
      failedSections: failures.map((item) => item.section),
    });
  }

  const fullResponse = sectionResults.join("\n\n");

  try {
    const healthPlan = new HealthPlan({
      userId: req.userId,
      profileId,
      content: fullResponse,
      sections: {
        introduction: sectionContents.introduction,
        dietaryPlan: sectionContents.dietaryPlan,
        exercisePlan: sectionContents.exercisePlan,
        sleepCycle: sectionContents.sleepCycle,
        monitoring: sectionContents.monitoring,
      },
    });

    await healthPlan.save();

    // Response contract expected by src/components/InfoPage.jsx:
    // response.plan.content and response.plan.id
    return res.status(200).json({
      message: "Health plan generated and saved successfully",
      plan: {
        id: healthPlan._id,
        content: fullResponse,
        sections: sectionTitles.length,
        generatedSections: sectionResults.length,
        generatedAt: healthPlan.generatedAt,
      },
    });
  } catch (error) {
    // Persist only generic error metadata; database messages may include
    // implementation details or values derived from the generated profile.
    logger.error("Failed to save health plan", {
      name: error.name,
      code: error.code,
    });

    return res.status(500).json({
      error: "The plan was generated but could not be saved. Please check the database connection and retry.",
    });
  }
});

// GET /ai/plans — list the authenticated user's active plans.
router.get("/plans", authMiddleware, async (req, res) => {
  try {
    const plans = await HealthPlan.find({ userId: req.userId, isActive: true })
      .sort({ generatedAt: -1 })
      .limit(50);

    return res.status(200).json({ plans, total: plans.length });
  } catch (error) {
    logger.error("Failed to fetch health plans", { message: error.message });
    return res
      .status(500)
      .json({ error: "Failed to fetch health plans", details: error.message });
  }
});

// GET /ai/plans/:id — fetch one plan owned by the authenticated user.
router.get("/plans/:id", authMiddleware, async (req, res) => {
  try {
    const plan = await HealthPlan.findOne({ _id: req.params.id, userId: req.userId });

    if (!plan) {
      return res.status(404).json({ error: "Health plan not found" });
    }

    return res.status(200).json({ plan });
  } catch (error) {
    logger.error("Failed to fetch health plan", { message: error.message });
    return res
      .status(500)
      .json({ error: "Failed to fetch health plan", details: error.message });
  }
});

// DELETE /ai/plans/:id — soft delete (deactivate) a plan.
router.delete("/plans/:id", authMiddleware, async (req, res) => {
  try {
    const plan = await HealthPlan.findOneAndUpdate(
      { _id: req.params.id, userId: req.userId },
      { isActive: false },
      { new: true }
    );

    if (!plan) {
      return res.status(404).json({ error: "Health plan not found" });
    }

    return res.status(200).json({ message: "Health plan deleted successfully" });
  } catch (error) {
    logger.error("Failed to delete health plan", { message: error.message });
    return res
      .status(500)
      .json({ error: "Failed to delete health plan", details: error.message });
  }
});

module.exports = router;
