import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  makeSessionWithTranscript,
  type JsonRecord,
} from "../../../apps/desktop/e2e/fixtures.js";

const here = dirname(fileURLToPath(import.meta.url));

type TraceEvent = {
  cat?: string;
  name: string;
  ph: string;
  ts: number;
  dur?: number;
  args?: Record<string, unknown>;
};

type TraceSummary = {
  totalDurationMs: number;
  scriptingMs: number;
  layoutMs: number;
  recalcStyleMs: number;
  paintMs: number;
  compositeMs: number;
  longTasksCount: number;
  longTasksMaxMs: number;
  eventCounts: Record<string, number>;
};

function makeOutput(sessionId: string, sessionTitle: string, index: number, reportMatch: boolean): {
  artifact: JsonRecord;
  version: JsonRecord;
  output: JsonRecord;
} {
  const artifactId = `${sessionId}-art-${index}`;
  const name = reportMatch && index === 1 ? `report-${sessionId}.md` : `artifact-${index}.md`;
  const title = reportMatch && index === 1 ? `实验报告 ${sessionId}` : `产物 ${sessionId}-${index}`;
  const artifact: JsonRecord = {
    createdAt: "2026-10-01T08:00:00.000Z",
    createdInSessionId: sessionId,
    createdInSessionTitle: sessionTitle,
    id: artifactId,
    kind: "document",
    logicalName: name,
    name,
    origin: "run",
    projectId: "project-1",
    sessionId,
    title,
    updatedAt: "2026-10-01T09:30:00.000Z",
  };
  const version: JsonRecord = {
    artifactId,
    content: { hash: `sha256:${artifactId}` },
    createdAt: "2026-10-01T09:30:00.000Z",
    executionRunIds: [],
    id: `${artifactId}-v1`,
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: "project-1",
    sessionId,
    sourcePath: `reports/${name}`,
    version: 1,
  };
  return { artifact, version, output: { artifact, version } };
}

function buildDataset(sessionCount: number, artifactsPerSession = 3, reportMatches = 4) {
  const sessions = [];
  const artifactsBySession: Record<string, JsonRecord[]> = {};
  const sessionArtifacts: Record<string, JsonRecord[]> = {};
  const artifactVersions: Record<string, JsonRecord[]> = {};
  const artifactContents: Record<string, string> = {};

  for (let i = 1; i <= sessionCount; i += 1) {
    const id = `session-${i}`;
    const title = `研究会话 ${i}`;
    sessions.push(makeSessionWithTranscript({ id, title }));
    artifactsBySession[id] = [];
    sessionArtifacts[id] = [];
    const matchReport = i <= reportMatches;
    for (let j = 1; j <= artifactsPerSession; j += 1) {
      const { artifact, version, output } = makeOutput(id, title, j, matchReport);
      artifactsBySession[id]!.push(output);
      sessionArtifacts[id]!.push(artifact);
      artifactVersions[`${id}|${String(artifact.id)}`] = [version];
      artifactContents[String(version.id)] = `# ${String(artifact.title)}\n\nSample content for ${id}.`;
    }
  }
  return { sessions, artifactsBySession, sessionArtifacts, artifactVersions, artifactContents };
}

function summarizeTrace(events: TraceEvent[]): TraceSummary {
  const scriptingNames = new Set(["EvaluateScript", "FunctionCall", "V8.Execute", "EventDispatch", "TimerFire", "FireAnimationFrame", "RunMicrotasks", "MinorGC", "MajorGC"]);
  const layoutNames = new Set(["Layout", "UpdateLayoutTree"]);
  const paintNames = new Set(["Paint", "PaintImage", "PrePaint", "RasterTask"]);
  const compositeNames = new Set(["Commit", "CompositeLayers", "Layerize"]);

  let scriptingUs = 0;
  let layoutUs = 0;
  let recalcStyleUs = 0;
  let paintUs = 0;
  let compositeUs = 0;
  let longTasksCount = 0;
  let longTasksMaxUs = 0;
  const eventCounts: Record<string, number> = {};

  for (const e of events) {
    if (e.ph !== "X" || typeof e.dur !== "number") continue;
    eventCounts[e.name] = (eventCounts[e.name] ?? 0) + 1;
    if (e.name === "UpdateLayoutTree") {
      recalcStyleUs += e.dur;
    } else if (e.name === "Layout") {
      layoutUs += e.dur;
    } else if (scriptingNames.has(e.name)) {
      scriptingUs += e.dur;
    } else if (paintNames.has(e.name)) {
      paintUs += e.dur;
    } else if (compositeNames.has(e.name)) {
      compositeUs += e.dur;
    }
    if (e.name === "RunTask" && e.dur >= 50_000) {
      longTasksCount += 1;
      if (e.dur > longTasksMaxUs) longTasksMaxUs = e.dur;
    }
  }
  const round = (us: number) => Math.round((us / 1000) * 100) / 100;
  return {
    totalDurationMs: round(scriptingUs + layoutUs + recalcStyleUs + paintUs + compositeUs),
    scriptingMs: round(scriptingUs),
    layoutMs: round(layoutUs),
    recalcStyleMs: round(recalcStyleUs),
    paintMs: round(paintUs),
    compositeMs: round(compositeUs),
    longTasksCount,
    longTasksMaxMs: round(longTasksMaxUs),
    eventCounts: Object.fromEntries(
      Object.entries(eventCounts)
        .filter(([k]) => scriptingNames.has(k) || layoutNames.has(k) || paintNames.has(k) || compositeNames.has(k) || k === "RunTask")
        .sort((a, b) => b[1] - a[1]),
    ),
  };
}

async function runWithTrace(cdp: CDPSession, fn: () => Promise<void>): Promise<TraceSummary> {
  const chunks: TraceEvent[] = [];
  const onData = (params: { value: TraceEvent[] }) => {
    chunks.push(...params.value);
  };
  let resolveDone!: () => void;
  const done = new Promise<void>((res) => {
    resolveDone = res;
  });
  cdp.on("Tracing.dataCollected", onData);
  cdp.once("Tracing.tracingComplete", () => resolveDone());
  await cdp.send("Tracing.start", {
    categories: "devtools.timeline,disabled-by-default-devtools.timeline,blink.user_timing,v8.execute",
    transferMode: "ReportEvents",
  });
  try {
    await fn();
  } finally {
    await cdp.send("Tracing.end");
    await done;
    cdp.off("Tracing.dataCollected", onData);
  }
  return summarizeTrace(chunks);
}

async function waitForTwoFrames(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

async function getDomSnapshot(page: Page) {
  return page.evaluate(() => {
    const panel = document.querySelector(".workspace-panel");
    const appShell = document.querySelector(".app-shell");
    const panelStyle = panel ? getComputedStyle(panel) : null;
    const emptyEl = document.querySelector(".panel-empty");
    return {
      panelMounted: panel !== null,
      panelDisplay: panelStyle?.display ?? null,
      appShellHasHiddenClass: appShell?.classList.contains("workspace-hidden") ?? null,
      outputGroups: document.querySelectorAll(".panel-output").length,
      outputHeads: document.querySelectorAll(".panel-output-head").length,
      outputHeadsExpanded: document.querySelectorAll('.panel-output-head[aria-expanded="true"]').length,
      outputHeadsCollapsed: document.querySelectorAll('.panel-output-head[aria-expanded="false"]').length,
      listRows: document.querySelectorAll(".panel-list-row").length,
      buttonListRows: document.querySelectorAll("button.panel-list-row").length,
      totalDomNodes: document.querySelectorAll("*").length,
      emptyText: emptyEl?.textContent?.trim() ?? null,
    };
  });
}

const results: Record<string, unknown> = {};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

for (const [sessionCount, artifactsPerSession] of [[14, 3], [35, 3], [35, 10]] as const) {
  test(`benchmark ${sessionCount} sessions x ${artifactsPerSession} artifacts (0ms mock delay)`, async ({ page }) => {
    const data = buildDataset(sessionCount, artifactsPerSession, 4);
    const mock = await installMockApi(page, {
      sessions: data.sessions,
      artifactsBySession: data.artifactsBySession,
      sessionArtifacts: data.sessionArtifacts,
      artifactVersions: data.artifactVersions,
      artifactContents: data.artifactContents,
    });

    const bootStart = Date.now();
    await page.goto("/");
    const toggleBtn = page.getByRole("button", { name: "工作区面板" });
    await expect(toggleBtn).toBeVisible();
    // Wait until all per-session boot artifact reads settle
    const expectedOutputsCalls = sessionCount;
    const expectedVersionsCalls = sessionCount * artifactsPerSession;
    await expect
      .poll(() => mock.calls.filter((c) => c.path.endsWith("/artifact-outputs")).length, { timeout: 20_000 })
      .toBeGreaterThanOrEqual(expectedOutputsCalls);
    await expect
      .poll(() => mock.calls.filter((c) => /\/artifacts\/[^/]+\/versions$/.test(c.path)).length, { timeout: 20_000 })
      .toBeGreaterThanOrEqual(expectedVersionsCalls);
    await page.waitForLoadState("networkidle");
    const bootSettledMs = Date.now() - bootStart;

    const requestCounts = {
      total: mock.calls.length,
      artifactOutputs: mock.calls.filter((c) => c.path.endsWith("/artifact-outputs")).length,
      artifacts: mock.calls.filter((c) => /\/sessions\/[^/]+\/artifacts$/.test(c.path)).length,
      artifactVersions: mock.calls.filter((c) => /\/artifacts\/[^/]+\/versions$/.test(c.path)).length,
    };

    // Wait a frame so DOM settles after boot
    await waitForTwoFrames(page);
    const beforeClick = await getDomSnapshot(page);

    const cdp = await page.context().newCDPSession(page);

    // 1. First open: click 工作区面板 -> panel visible + button.panel-list-row visible + 2 rAFs
    let firstOpenWallMs = 0;
    let firstOpenToRowMs = 0;
    const firstOpenTrace = await runWithTrace(cdp, async () => {
      const t0 = Date.now();
      await toggleBtn.click();
      await expect(page.locator(".workspace-panel")).toBeVisible();
      firstOpenWallMs = Date.now() - t0;
      await expect(page.locator("button.panel-list-row").first()).toBeVisible();
      await waitForTwoFrames(page);
      firstOpenToRowMs = Date.now() - t0;
    });
    const afterFirstOpen = await getDomSnapshot(page);

    // 2. Close panel via 收起面板 button
    const closeStart = Date.now();
    await page.getByRole("button", { name: "收起面板" }).click();
    await expect(page.locator(".workspace-panel")).toBeHidden();
    await waitForTwoFrames(page);
    const closeWallMs = Date.now() - closeStart;

    // 3. Reopen (second open)
    let reopenWallMs = 0;
    const reopenTrace = await runWithTrace(cdp, async () => {
      const t0 = Date.now();
      await toggleBtn.click();
      await expect(page.locator("button.panel-list-row").first()).toBeVisible();
      await waitForTwoFrames(page);
      reopenWallMs = Date.now() - t0;
    });

    // 4. Switch 产物 -> 工作区 -> 产物
    const panel = page.locator(".workspace-panel");
    const filesTab = panel.getByRole("tab", { name: "工作区" });
    const artifactsTab = panel.getByRole("tab", { name: "产物" });
    let switchToFilesMs = 0;
    const switchToFilesTrace = await runWithTrace(cdp, async () => {
      const t0 = Date.now();
      await filesTab.click();
      await waitForTwoFrames(page);
      switchToFilesMs = Date.now() - t0;
    });
    let switchToArtifactsMs = 0;
    const switchToArtifactsTrace = await runWithTrace(cdp, async () => {
      const t0 = Date.now();
      await artifactsTab.click();
      await expect(page.locator("button.panel-list-row").first()).toBeVisible();
      await waitForTwoFrames(page);
      switchToArtifactsMs = Date.now() - t0;
    });

    // 5. Search "report-" (narrows groups to 4)
    const searchInput = panel.getByLabel("搜索产物");
    const searchStart = Date.now();
    await searchInput.fill("report-");
    await expect(panel.locator(".panel-output-head")).toHaveCount(4);
    await waitForTwoFrames(page);
    const searchWallMs = Date.now() - searchStart;
    const afterSearch = await getDomSnapshot(page);

    // Clear search & verify counts return
    await searchInput.fill("");
    await expect(panel.locator(".panel-output-head")).toHaveCount(sessionCount);

    // Also measure clicking a collapsed group to expand it
    const expandStart = Date.now();
    await panel.locator('.panel-output-head[aria-expanded="false"]').first().click();
    await expect(panel.locator("button.panel-list-row")).toHaveCount(artifactsPerSession * 2);
    await waitForTwoFrames(page);
    const expandGroupMs = Date.now() - expandStart;

    results[`sessions_${sessionCount}x${artifactsPerSession}`] = {
      sessionCount,
      artifactsPerSession,
      bootSettledMs,
      requestCounts,
      dom: { beforeClick, afterFirstOpen, afterSearch },
      timingsMs: {
        firstOpenPanelVisibleMs: firstOpenWallMs,
        firstOpenRowAndPaintMs: firstOpenToRowMs,
        closePanelMs: closeWallMs,
        reopenRowAndPaintMs: reopenWallMs,
        switchToFilesTabMs: switchToFilesMs,
        switchToArtifactsTabMs: switchToArtifactsMs,
        searchReportMs: searchWallMs,
        expandOneCollapsedGroupMs: expandGroupMs,
      },
      traces: {
        firstOpen: firstOpenTrace,
        reopen: reopenTrace,
        switchToFiles: switchToFilesTrace,
        switchToArtifacts: switchToArtifactsTrace,
      },
    };
  });
}

test("loading state check: 14 sessions with 400ms delayed artifact APIs", async ({ page }) => {
  const data = buildDataset(14, 3, 4);
  // Delay artifact-outputs & artifacts & versions BEFORE installMockApi? Note: Playwright executes routes in reverse registration order (last registered runs first).
  await installMockApi(page, {
    sessions: data.sessions,
    artifactsBySession: data.artifactsBySession,
    sessionArtifacts: data.sessionArtifacts,
    artifactVersions: data.artifactVersions,
    artifactContents: data.artifactContents,
  });
  await page.route(/\/api\/sessions\/[^/]+\/(artifact-outputs|artifacts(\/[^/]+\/versions)?)$/, async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.fallback();
  });

  await page.goto("/");
  const toggleBtn = page.getByRole("button", { name: "工作区面板" });
  await expect(toggleBtn).toBeVisible();
  await toggleBtn.click();
  await expect(page.locator(".workspace-panel")).toBeVisible();
  const duringLoad = await getDomSnapshot(page);

  await expect(page.locator(".panel-output-head")).toHaveCount(14, { timeout: 10_000 });
  await waitForTwoFrames(page);
  const afterLoad = await getDomSnapshot(page);

  results.delayed_loading_check = {
    delayMs: 400,
    duringLoad,
    afterLoad,
  };
});

test.afterAll(() => {
  const outPath = resolve(here, "results.json");
  writeFileSync(outPath, JSON.stringify(results, null, 2));
});
