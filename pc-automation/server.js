import express from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outputRoot = path.join(rootDir, "ShortsAutoOutput");
const profileDir = path.join(rootDir, ".chatgpt-profile");
const maxPrompts = 200;
const cdpUrl = process.env.EDGE_CDP_URL || "http://127.0.0.1:9222";
const typingSettleMs = 150;
const sendSettleMs = 150;
const promptSentPollMs = 200;
const promptSentTimeoutMs = 10000;
const promptSubmitMaxAttempts = 3;
const generationPollMs = 2000;
const promptGapMs = 500;
const edgePaths = [
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
];

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

let browser = null;
let browserContext = null;
let page = null;
let connectedByCdp = false;
let running = false;
let paused = false;
let runState = "idle";
let progressMessage = "Idle";
let currentLog = [];
let activePromptNumber = null;
let failedPromptNumber = null;
let completedPromptNumbers = [];
let stopRequested = false;

function now() {
  return new Date().toLocaleTimeString("ko-KR", { hour12: false });
}

function log(message) {
  const line = `[${now()}] ${message}`;
  currentLog.unshift(line);
  console.log(line);
}

function setProgress(message) {
  progressMessage = message;
  log(message);
}

async function waitIfPaused() {
  if (stopRequested) throw new Error("Reset requested.");
  while (running && paused) {
    if (stopRequested) throw new Error("Reset requested.");
    await page.waitForTimeout(500);
  }
}

function sanitize(value) {
  return (value || "shorts_project").replace(/[\\/:*?"<>|]/g, "_").trim() || "shorts_project";
}

function isChatGptUrl(url) {
  return String(url || "").toLowerCase().includes("chatgpt.com");
}

function normalizeTargetUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const parsed = new URL(withProtocol);
  if (!isChatGptUrl(parsed.href)) throw new Error("Target URL must include chatgpt.com.");
  return parsed.href;
}

function resetBrowserRefs() {
  browser = null;
  browserContext = null;
  page = null;
  connectedByCdp = false;
}

async function ensureBrowser({ allowLaunch = true } = {}) {
  if (browserContext) {
    try {
      page = await pickWorkingPage(browserContext);
      return browserContext;
    } catch {
      resetBrowserRefs();
    }
  }

  await fs.mkdir(outputRoot, { recursive: true });
  const cdpContext = await tryConnectExistingEdge();
  if (cdpContext) {
    browserContext = cdpContext;
    connectedByCdp = true;
    page = await pickWorkingPage(browserContext);
    log("Connected to existing Edge browser.");
    return browserContext;
  }

  if (!allowLaunch) return null;

  connectedByCdp = false;
  browserContext = await launchEdgeContext();
  page = await pickWorkingPage(browserContext);
  log("Opened automation Edge browser.");
  return browserContext;
}

async function tryConnectExistingEdge() {
  try {
    browser = await chromium.connectOverCDP(cdpUrl, { timeout: 1500 });
    return browser.contexts()[0] || null;
  } catch {
    return null;
  }
}

async function launchEdgeContext() {
  const launchOptions = {
    channel: "msedge",
    headless: false,
    acceptDownloads: true,
    viewport: { width: 1280, height: 900 },
    downloadsPath: outputRoot
  };
  try {
    return await chromium.launchPersistentContext(profileDir, launchOptions);
  } catch (edgeError) {
    for (const executablePath of edgePaths) {
      try {
        await fs.access(executablePath);
        return await chromium.launchPersistentContext(profileDir, {
          ...launchOptions,
          channel: undefined,
          executablePath
        });
      } catch {
        // Try next Edge path.
      }
    }
    throw edgeError;
  }
}

async function pickWorkingPage(context) {
  const pages = context.pages().filter((candidate) => !candidate.isClosed());
  const chatPage = [...pages].reverse().find((candidate) => isChatGptUrl(candidate.url()));
  const selected = chatPage || pages[pages.length - 1] || await context.newPage();
  selected.setDefaultTimeout(10000);
  return selected;
}

function getOpenPages() {
  return browserContext.pages().filter((candidate) => !candidate.isClosed());
}

function findChatGptPage(pages, normalizedTarget = "") {
  const reversedPages = [...pages].reverse();
  if (normalizedTarget) {
    const targetPage = reversedPages.find((candidate) => {
      const currentUrl = candidate.url();
      return currentUrl === normalizedTarget || currentUrl.startsWith(normalizedTarget);
    });
    if (targetPage) return targetPage;
  }
  return reversedPages.find((candidate) => isChatGptUrl(candidate.url())) || null;
}

async function ensureChatGptPage(targetUrl = "", { allowLaunch = true } = {}) {
  const context = await ensureBrowser({ allowLaunch });
  if (!context) return { found: false, page: null };

  const normalizedTarget = targetUrl ? normalizeTargetUrl(targetUrl) : "";
  const pages = getOpenPages();
  const chatPage = findChatGptPage(pages, normalizedTarget);

  if (chatPage) {
    page = chatPage;
    await page.bringToFront().catch(() => {});
    return { found: true, page };
  }

  if (normalizedTarget && !connectedByCdp) {
    page = page && !page.isClosed() ? page : pages[pages.length - 1] || await browserContext.newPage();
    await page.goto(normalizedTarget, { waitUntil: "domcontentloaded" });
    await page.bringToFront().catch(() => {});
    return { found: true, page };
  }

  page = page && !page.isClosed() ? page : pages[pages.length - 1] || null;
  if (page) await page.bringToFront().catch(() => {});
  return { found: false, page };
}

async function getConnectionStatus(targetUrl = "") {
  const result = await ensureChatGptPage(targetUrl, { allowLaunch: false });
  const title = page ? await page.title().catch(() => "") : "";
  const url = page ? page.url() : "";
  return {
    connected: result.found,
    usingCdp: connectedByCdp,
    title,
    url,
    message: result.found
      ? "ChatGPT tab connected."
      : "ChatGPT tab was not found. Open Edge with run-edge-debug-chatgpt.bat, then open chatgpt.com."
  };
}

async function findPromptBox() {
  const selectors = [
    "#prompt-textarea",
    "[data-testid='composer-root'] [contenteditable='true']",
    "form [contenteditable='true']",
    "div[contenteditable='true'][id='prompt-textarea']",
    "textarea",
    "[contenteditable='true']",
    "div.ProseMirror",
    "[placeholder*='무엇이든']",
    "[data-placeholder*='무엇이든']",
    "[data-placeholder*='Message']",
    "[aria-label*='Message']",
    "[aria-label*='메시지']",
    "[aria-label*='프롬프트']"
  ];

  for (const selector of selectors) {
    const matches = page.locator(selector);
    const count = await matches.count().catch(() => 0);
    for (let i = count - 1; i >= 0; i--) {
      const locator = matches.nth(i);
      const visible = await locator.isVisible().catch(() => false);
      if (!visible) continue;
      const box = await locator.boundingBox().catch(() => null);
      const viewport = page.viewportSize() || { height: 900 };
      if (box && box.y >= viewport.height * 0.5) return locator;
    }
  }

  for (const selector of selectors) {
    const locator = page.locator(selector).last();
    if (await locator.count()) {
      const visible = await locator.isVisible().catch(() => false);
      if (visible) return locator;
    }
  }
  return null;
}

async function getPromptBoxText(box) {
  if (!box) return "";
  return await box.evaluate((element) => {
    if ("value" in element) return element.value || "";
    return element.innerText || element.textContent || "";
  }).catch(() => "");
}

async function typePromptText(prompt) {
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.press("Backspace");
  await page.keyboard.insertText(prompt);
}

async function moveMouseAwayFromSidebar() {
  const viewport = page.viewportSize() || { width: 1280, height: 900 };
  await page.mouse.move(Math.max(200, viewport.width - 80), Math.max(200, viewport.height - 140)).catch(() => {});
}

async function clickLocatorReliably(locator, label) {
  await moveMouseAwayFromSidebar();
  await locator.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => {});
  try {
    await locator.click({ timeout: 2000 });
    return true;
  } catch (clickError) {
    const domClicked = await locator.evaluate((element) => {
      element.scrollIntoView({ block: "center", inline: "center" });
      if (element instanceof HTMLElement) {
        element.focus({ preventScroll: true });
        element.click();
        return true;
      }
      return false;
    }).catch(() => false);
    if (domClicked) {
      log(`${label} normal click was blocked. Used DOM click fallback.`);
      return true;
    }

    const box = await locator.boundingBox().catch(() => null);
    if (box) {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
      log(`${label} normal click was blocked. Used coordinate click fallback.`);
      return true;
    }

    throw clickError;
  }
}

async function clickPromptCoordinateFallback() {
  return await page.evaluate(() => {
    const bottom = window.innerHeight * 0.5;
    const candidates = [...document.querySelectorAll("textarea, input, [contenteditable='true'], div, p")]
      .map((element) => {
        const rect = element.getBoundingClientRect();
        const text = `${element.getAttribute("placeholder") || ""} ${element.getAttribute("data-placeholder") || ""} ${element.getAttribute("aria-label") || ""} ${element.textContent || ""}`;
        return { element, rect, text };
      })
      .filter(({ rect, text }) => rect.width > 80 && rect.height > 20 && rect.y >= bottom && /무엇이든|물어보세요|message|prompt/i.test(text))
      .sort((a, b) => (b.rect.y + b.rect.height) - (a.rect.y + a.rect.height));
    const target = candidates[0];
    if (!target) return false;
    target.element.click();
    return true;
  }).catch(() => false);
}

async function fillPromptBox(box, prompt) {
  await clickLocatorReliably(box, "Prompt box");
  await typePromptText(prompt);
  await page.waitForTimeout(typingSettleMs);
  let text = (await getPromptBoxText(box)).trim();
  if (!text) {
    await box.evaluate((element, value) => {
      if ("value" in element) element.value = value;
      else element.textContent = value;
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    }, prompt);
    await page.waitForTimeout(typingSettleMs);
    text = (await getPromptBoxText(box)).trim();
  }
  if (!text) throw new Error("Prompt was not inserted into the input box.");
}

async function clickSend() {
  const candidates = [
    "button[data-testid='send-button']",
    "button[data-testid='composer-submit-button']",
    "button[aria-label*='Send prompt']",
    "button[aria-label*='프롬프트 보내기']",
    "button[aria-label*='메시지 보내기']",
    "button[aria-label*='보내기']",
    "button[aria-label*='Send']",
    "button[aria-label*='send']",
    "button[aria-label*='전송']",
    "button:has-text('Send')"
  ];

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (stopRequested) throw new Error("Reset requested.");
    await waitIfPaused();
    for (const selector of candidates) {
      const button = page.locator(selector).last();
      if (await button.count()) {
        const enabled = await button.isEnabled().catch(() => false);
        const visible = await button.isVisible().catch(() => false);
        if (enabled && visible) {
          await clickLocatorReliably(button, "Send button");
          return true;
        }
      }
    }
    const fallbackClicked = await clickSendCoordinateFallback();
    if (fallbackClicked) return true;
    await page.waitForTimeout(sendSettleMs);
  }
  throw new Error("Send button was not active.");
}

async function clickSendCoordinateFallback() {
  return await page.evaluate(() => {
    const blocked = /attach|file|upload|voice|mic|microphone|dictate|audio|파일|첨부|업로드|음성|마이크/i;
    const candidates = [...document.querySelectorAll("button")]
      .map((button) => {
        const rect = button.getBoundingClientRect();
        const label = `${button.getAttribute("aria-label") || ""} ${button.textContent || ""} ${button.getAttribute("data-testid") || ""}`;
        return { button, rect, label };
      })
      .filter(({ button, rect, label }) =>
        !button.disabled &&
        rect.width > 18 &&
        rect.height > 18 &&
        rect.y >= window.innerHeight * 0.5 &&
        rect.x >= window.innerWidth * 0.45 &&
        !blocked.test(label)
      )
      .sort((a, b) => (b.rect.x + b.rect.y) - (a.rect.x + a.rect.y));
    const target = candidates[0]?.button;
    if (!target) return false;
    target.click();
    return true;
  }).catch(() => false);
}

async function refreshChatGptPage(targetUrl = "") {
  const result = await ensureChatGptPage(targetUrl);
  if (!result.found) throw new Error("ChatGPT tab is not connected.");
  log("Refreshing ChatGPT tab and continuing from the same prompt.");
  await page.reload({ waitUntil: "domcontentloaded", timeout: 45000 }).catch(async () => {
    const url = page?.url() || targetUrl;
    if (!url) throw new Error("ChatGPT refresh failed.");
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  });
  await page.waitForTimeout(3000);
  await page.bringToFront().catch(() => {});
}

async function countUserMessages() {
  return await page.locator("[data-message-author-role='user']").count().catch(() => 0);
}

async function waitForPromptSent(box, beforeUserMessages) {
  const start = Date.now();
  while (Date.now() - start < promptSentTimeoutMs) {
    const afterUserMessages = await countUserMessages();
    if (afterUserMessages > beforeUserMessages) return true;
    const text = box ? (await getPromptBoxText(box)).trim() : "";
    const stopVisible = await countStopButtons();
    if (!text && stopVisible > 0) return true;
    await page.waitForTimeout(promptSentPollMs);
  }
  return false;
}

async function submitPrompt(prompt) {
  let lastError = null;
  for (let attempt = 1; attempt <= promptSubmitMaxAttempts; attempt++) {
    if (stopRequested) throw new Error("Reset requested.");
    const box = await findPromptBox();
    const beforeUserMessages = await countUserMessages();
    try {
      if (box) {
        await fillPromptBox(box, prompt);
      } else {
        const clicked = await clickPromptCoordinateFallback();
        if (!clicked) throw new Error("ChatGPT input box was not found.");
        await typePromptText(prompt);
      }
      await page.waitForTimeout(sendSettleMs);
      await clickSend();
      const sent = await waitForPromptSent(box, beforeUserMessages);
      if (sent) return true;
      lastError = new Error(`Prompt was not accepted within ${Math.floor(promptSentTimeoutMs / 1000)} seconds.`);
      log(`Prompt submit attempt ${attempt}/${promptSubmitMaxAttempts} did not continue. Retrying same prompt.`);
    } catch (error) {
      lastError = error;
      log(`Prompt submit attempt ${attempt}/${promptSubmitMaxAttempts} failed: ${error.message}`);
    }
    await page.waitForTimeout(1000);
  }
  throw lastError || new Error("No new user message appeared in ChatGPT.");
}

async function countStopButtons() {
  return await page.locator([
    "button:has-text('Stop')",
    "button:has-text('중지')",
    "button:has-text('중단')",
    "button[aria-label*='Stop']",
    "button[aria-label*='중지']",
    "button[aria-label*='중단']"
  ].join(", ")).count().catch(() => 0);
}

async function waitUntilGenerationSettles(promptNumber, position, total) {
  const start = Date.now();
  let stableChecks = 0;
  while (Date.now() - start < 240000) {
    if (stopRequested) throw new Error("Reset requested.");
    await waitIfPaused();
    const elapsed = Math.floor((Date.now() - start) / 1000);
    progressMessage = `Prompt ${promptNumber} (${position}/${total}) waiting for image generation (${elapsed}s)`;
    const stopVisible = await countStopButtons();
    if (!stopVisible) {
      stableChecks += 1;
      if (elapsed > 20 && stableChecks >= 3) return true;
      if (elapsed >= 90) {
        log(`Prompt ${promptNumber} waited 90s. Moving to next prompt.`);
        return true;
      }
    } else {
      stableChecks = 0;
    }
    await page.waitForTimeout(generationPollMs);
  }
  return false;
}

async function submitPromptWithRefreshRecovery(prompt, promptNumber, position, total, targetUrl) {
  const maxRefreshRecoveries = 2;
  let lastError = null;
  for (let recovery = 0; recovery <= maxRefreshRecoveries; recovery++) {
    try {
      if (recovery > 0) {
        setProgress(`Prompt ${promptNumber} (${position}/${total}) refreshed. Retrying`);
      }
      await submitPrompt(prompt);
      return true;
    } catch (error) {
      lastError = error;
      log(`Prompt ${promptNumber} failed: ${error.message}`);
      if (recovery >= maxRefreshRecoveries) break;
      await refreshChatGptPage(targetUrl);
    }
  }
  throw lastError || new Error(`Prompt ${promptNumber} failed.`);
}

async function runAutomation({ projectName, jobs, targetUrl }) {
  if (running) throw new Error("Already running.");
  running = true;
  paused = false;
  runState = "running";
  stopRequested = false;
  progressMessage = "Starting";
  currentLog = [];
  activePromptNumber = null;
  failedPromptNumber = null;
  completedPromptNumbers = [];

  const safeProject = sanitize(projectName);
  const projectDir = path.join(outputRoot, safeProject);
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(path.join(projectDir, "prompts.txt"), jobs.map((job) => `Prompt ${job.number}\n${job.text}`).join("\n\n"), "utf8");

  try {
    const result = await ensureChatGptPage(targetUrl);
    if (!result.found) throw new Error("ChatGPT tab is not connected.");

    for (let i = 0; i < jobs.length; i++) {
      if (stopRequested) throw new Error("Reset requested.");
      const job = jobs[i];
      activePromptNumber = job.number;
      await waitIfPaused();
      setProgress(`Prompt ${job.number} (${i + 1}/${jobs.length}) typing and sending`);
      await submitPromptWithRefreshRecovery(job.text, job.number, i + 1, jobs.length, targetUrl);
      setProgress(`Prompt ${job.number} (${i + 1}/${jobs.length}) waiting for image generation`);
      const settled = await waitUntilGenerationSettles(job.number, i + 1, jobs.length);
      if (!settled) log(`Prompt ${job.number} timed out.`);
      setProgress(`Prompt ${job.number} (${i + 1}/${jobs.length}) done. No download.`);
      completedPromptNumbers.push(job.number);
      await page.waitForTimeout(promptGapMs);
    }

    activePromptNumber = null;
    failedPromptNumber = null;
    runState = "done";
    setProgress(`Done. Output folder: ${projectDir}`);
    await fs.writeFile(path.join(projectDir, "log.txt"), currentLog.slice().reverse().join("\n"), "utf8");
  } catch (error) {
    if (stopRequested) {
      runState = "idle";
      progressMessage = "Idle";
      failedPromptNumber = null;
    } else {
      failedPromptNumber = activePromptNumber;
      runState = "failed";
      progressMessage = failedPromptNumber
        ? `Stopped at prompt ${failedPromptNumber}: ${error.message}`
        : `Stopped: ${error.message}`;
      log(`ERROR: ${progressMessage}`);
    }
  } finally {
    running = false;
    paused = false;
    activePromptNumber = null;
    if (runState === "running") {
      runState = "idle";
      progressMessage = "Idle";
    }
  }
}

app.post("/api/check-chatgpt", async (req, res) => {
  try {
    const status = await getConnectionStatus(req.body?.targetUrl);
    res.json({ ok: true, ...status });
  } catch (error) {
    resetBrowserRefs();
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post("/api/run", async (req, res) => {
  if (running) return res.status(409).json({ ok: false, error: "Already running." });
  const jobs = (req.body.prompts || [])
    .map((value, index) => ({ number: index + 1, text: String(value || "").trim() }))
    .filter((job) => job.text)
    .slice(0, maxPrompts);
  if (!jobs.length) return res.status(400).json({ ok: false, error: "No prompts." });
  runAutomation({ projectName: req.body.projectName, jobs, targetUrl: req.body.targetUrl }).catch((error) => {
    running = false;
    paused = false;
    runState = "failed";
    progressMessage = `Stopped: ${error.message}`;
    log(`ERROR: ${progressMessage}`);
  });
  res.json({ ok: true });
});

app.post("/api/pause", (_req, res) => {
  if (!running) return res.json({ ok: true, running, paused });
  paused = true;
  runState = "paused";
  progressMessage = "Paused";
  log("Paused.");
  res.json({ ok: true, running, paused });
});

app.post("/api/resume", (_req, res) => {
  if (!running) return res.json({ ok: true, running, paused });
  paused = false;
  runState = "running";
  progressMessage = "Resumed";
  log("Resumed.");
  res.json({ ok: true, running, paused });
});

app.post("/api/reset", (_req, res) => {
  stopRequested = true;
  running = false;
  paused = false;
  runState = "idle";
  progressMessage = "Idle";
  activePromptNumber = null;
  failedPromptNumber = null;
  completedPromptNumbers = [];
  currentLog = [];
  res.json({ ok: true, running, paused, runState, progressMessage });
});

app.get("/api/status", (_req, res) => {
  res.json({
    running,
    paused,
    runState,
    progressMessage,
    activePromptNumber,
    failedPromptNumber,
    completedPromptNumbers,
    log: currentLog
  });
});

app.get("/api/output-path", (_req, res) => {
  res.json({ outputRoot });
});

const port = Number(process.env.PORT || 3737);
app.listen(port, () => {
  console.log(`Shorts Auto PC is running: http://localhost:${port}`);
});
