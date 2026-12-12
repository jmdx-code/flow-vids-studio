import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import WebSocket from 'ws';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PACKAGED_EXE = path.join(ROOT_DIR, 'release', 'win-unpacked', 'Flow-Vids Studio.exe');

const packagedOnly = process.argv.includes('--packaged-only');
const screenshotDir =
  process.env['STUDIO_SMOKE_SCREENSHOT_DIR']?.trim() ||
  path.join(os.tmpdir(), `flow-vids-smoke-shots-${Date.now()}`);

async function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function createSyntheticMp4(outPath) {
  await execFileAsync('ffmpeg', [
    '-y',
    '-loglevel',
    'error',
    '-nostats',
    '-f',
    'lavfi',
    '-i',
    'color=c=0x1e293b:s=320x180:r=25:d=2.4',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=2.4',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    outPath,
  ]);
}

function connectMockExtension({
  wsUrl,
  clientId,
  email,
  pageMode,
  tabId,
  credits,
  token,
  extensionId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, {
      headers: {
        Origin: `chrome-extension://${extensionId}`,
      },
    });
    const tabs = new Map([
      [
        tabId,
        {
          tabId,
          windowId: 1,
          url:
            pageMode === 'flow'
              ? 'https://flow.google.com/project/smoke-test'
              : 'https://docs.google.com/videos/d/smoke-test/edit',
          title: pageMode === 'flow' ? 'Google Flow' : 'Google Vids',
          active: true,
          discarded: false,
          pageMode,
        },
      ],
    ]);
    let nextTabId = tabId + 1000;
    let hbTimer = null;
    ws.once('error', reject);
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          clientId,
          extensionId,
          extensionVersion: '1.2.5',
          ...(token ? { token } : {}),
          capabilities: ['tab-workers-v1', 'cdp-relay-v1', 'extension-reload-v1'],
          pageMode,
          pageUrl:
            pageMode === 'flow'
              ? 'https://flow.google.com/project/smoke-test'
              : 'https://docs.google.com/videos/d/smoke-test/edit',
          tabId,
          email,
          attachedTabIds: [],
          tempTabIds: [],
          tabs: Array.from(tabs.values()),
        }),
      );
      hbTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'heartbeat', ts: Date.now() }));
        }
      }, 1000);
      hbTimer.unref();
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === 'welcome') {
        resolve({
          ws,
          close: () => {
            if (hbTimer) clearInterval(hbTimer);
            try {
              ws.close();
            } catch {
              // ignore
            }
          },
        });
        return;
      }
      if (msg.type === 'ping') {
        ws.send(
          JSON.stringify({
            type: 'heartbeat',
            clientId,
            timestamp: Date.now(),
            pageMode,
            tabId,
            email,
          }),
        );
        return;
      }
      if (msg.type === 'command' && typeof msg.requestId === 'string') {
        const cmd = msg.command;
        const payload = msg.payload || {};
        let data = {};
        if (cmd === 'tabs.listAll') {
          data = { tabs: Array.from(tabs.values()) };
        } else if (cmd === 'tabWorker.ensure') {
          const url = String(payload.url || '');
          const prefixes = Array.isArray(payload.matchUrlPrefixes)
            ? payload.matchUrlPrefixes
            : [];
          const existing =
            payload.reuseExisting !== false
              ? Array.from(tabs.values()).find((t) =>
                  prefixes.some((p) => t.url.startsWith(p)),
                )
              : undefined;
          if (existing) {
            data = {
              tabId: existing.tabId,
              url: existing.url,
              title: existing.title,
              workerKey: payload.workerKey,
              workerVersion: '1.1.0',
              reused: true,
              created: false,
              loginRequired: false,
            };
          } else {
            const createdTabId = nextTabId++;
            const resolvedUrl =
              payload.workerKey === 'studio--vids' && url.includes('/videos/create')
                ? 'https://docs.google.com/videos/d/smoke-editor/edit'
                : payload.workerKey === 'studio--flow' && !url.includes('/project/')
                  ? 'https://labs.google/fx/tools/flow/project/smoke-proj'
                  : url;
            const tabRec = {
              tabId: createdTabId,
              windowId: 1,
              url: resolvedUrl,
              title: payload.workerKey === 'studio--vids' ? 'Google Vids' : 'Google Flow',
              active: false,
              discarded: false,
              pageMode: payload.workerKey === 'studio--vids' ? 'vids' : 'flow',
            };
            tabs.set(createdTabId, tabRec);
            data = {
              tabId: createdTabId,
              url: resolvedUrl,
              title: tabRec.title,
              workerKey: payload.workerKey,
              workerVersion: '1.2.5',
              reused: false,
              created: true,
              loginRequired: false,
            };
          }
        } else if (cmd === 'tabWorker.call') {
          const isFlow = payload.workerKey === 'studio--flow';
          const targetTab = tabs.get(Number(payload.tabId));
          data = {
            ok: true,
            result: {
              email,
              creditsBalance: isFlow ? credits : null,
              planTier: isFlow ? 'ultra' : 'unknown',
              activeModelId: isFlow ? 'omni_1_2_flash' : null,
              activeModelLabel: isFlow ? 'Omni 1.2 Flash' : null,
              activeModelCost: isFlow ? 24 : null,
              activeDurations: isFlow ? [4, 6, 8, 10] : [],
              probedModels: isFlow
                ? [
                    {
                      id: 'omni_1_2_flash',
                      label: 'Omni 1.2 Flash',
                      available: true,
                      creditCost: 24,
                      supportedDurations: [4, 6, 8, 10],
                      isSelected: true,
                    },
                    {
                      id: 'veo_3_1_lite',
                      label: 'Veo 3.1 - Lite',
                      available: true,
                      creditCost: 5,
                      supportedDurations: [4, 6, 8],
                      isSelected: false,
                    },
                    {
                      id: 'veo_3_1_lite_low_priority',
                      label: 'Veo 3.1 - Lite [Lower Priority]',
                      available: true,
                      creditCost: 0,
                      isUnlimited: true,
                      supportedDurations: [4, 6, 8],
                      isSelected: false,
                    },
                  ]
                : [],
              url:
                targetTab?.url ||
                (isFlow
                  ? 'https://flow.google.com/project/smoke-test'
                  : 'https://docs.google.com/videos/d/smoke-test/edit'),
            },
          };
        } else if (cmd === 'tabWorker.closeTab') {
          const targetId = Number(payload.tabId);
          const existed = tabs.delete(targetId);
          data = { closed: existed, tabId: targetId };
        } else if (cmd === 'tab.focus') {
          data = { focused: true, tabId: Number(payload.tabId) };
        } else if (cmd === 'extension.reload') {
          data = { reloading: true, extensionVersion: '1.2.5', buildHash: 'smoke' };
        } else if (cmd === 'cdp.attach') {
          data = { attached: true, tabId };
        } else if (cmd === 'cdp.detach') {
          data = { detached: true, tabId };
        } else if (cmd === 'cdp.send') {
          const method = payload.method;
          if (method === 'Runtime.evaluate') {
            data = {
              result: {
                result: {
                  type: 'object',
                  value: {
                    url:
                      pageMode === 'flow'
                        ? 'https://flow.google.com/project/smoke-test'
                        : 'https://docs.google.com/videos/d/smoke-test/edit',
                    email,
                    creditsRaw: `${credits} credits`,
                    creditsRequireKeyword: false,
                    unusualActivity: false,
                    authRedirect: false,
                  },
                },
              },
            };
          } else {
            data = { result: {} };
          }
        } else if (cmd === 'cleanup' || cmd === 'tabs.cleanupTemp') {
          data = { detachedTabIds: [], closedTabIds: [] };
        }
        ws.send(
          JSON.stringify({
            type: 'response',
            requestId: msg.requestId,
            ok: true,
            data,
          }),
        );
      }
    });
  });
}

async function assertLayoutInvariants(page, label) {
  const report = await page.evaluate(() => {
    const innerWidth = window.innerWidth;
    const scrollWidth = document.documentElement.scrollWidth;
    const asideCount = document.querySelectorAll('aside').length;
    const header = document.querySelector('header');
    const headerRect = header ? header.getBoundingClientRect() : null;
    const wrappedButtons = [];
    const clippedElements = [];

    if (header) {
      const buttons = header.querySelectorAll('button');
      for (const btn of buttons) {
        const r = btn.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.height > 44) {
          wrappedButtons.push({
            text: (btn.textContent || '').trim(),
            height: Math.round(r.height),
          });
        }
        if (r.right > innerWidth + 2) {
          clippedElements.push({
            text: (btn.textContent || '').trim(),
            right: Math.round(r.right),
            innerWidth,
          });
        }
      }
    }

    return {
      innerWidth,
      scrollWidth,
      asideCount,
      headerHeight: headerRect ? Math.round(headerRect.height) : 0,
      wrappedButtons,
      clippedElements,
    };
  });

  assert.equal(report.asideCount, 0, `[${label}] Found forbidden <aside> element`);
  assert.ok(
    report.scrollWidth <= report.innerWidth + 2,
    `[${label}] Horizontal overflow detected: scrollWidth=${report.scrollWidth} > innerWidth=${report.innerWidth}`,
  );
  assert.ok(
    report.headerHeight >= 48 && report.headerHeight <= 64,
    `[${label}] Header height out of single-row bounds: ${report.headerHeight}px`,
  );
  assert.equal(
    report.wrappedButtons.length,
    0,
    `[${label}] Header button wrapped onto 2 lines: ${JSON.stringify(report.wrappedButtons)}`,
  );
  assert.equal(
    report.clippedElements.length,
    0,
    `[${label}] Header elements clipped past right edge: ${JSON.stringify(report.clippedElements)}`,
  );
  return report;
}

async function run() {
  await fs.mkdir(screenshotDir, { recursive: true });
  const tempUserData = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-vids-smoke-userdata-'));
  const bridgePort = await pickFreePort();
  const sampleMp4 = path.join(tempUserData, 'smoke_clip.mp4');

  const launchOpts = {
    env: {
      ...process.env,
      STUDIO_USER_DATA_DIR: tempUserData,
      STUDIO_BRIDGE_PORT: String(bridgePort),
      ELECTRON_ENABLE_LOGGING: '1',
    },
  };

  if (packagedOnly) {
    await fs.access(PACKAGED_EXE);
    launchOpts.executablePath = PACKAGED_EXE;
    launchOpts.args = [];
  } else {
    launchOpts.args = [ROOT_DIR];
  }

  console.log(
    `[smoke] Launching Electron (${packagedOnly ? 'PACKAGED' : 'DEV-BUILT'}) on bridgePort=${bridgePort}...`,
  );

  const app = await electron.launch(launchOpts);
  const consoleErrors = [];
  const pageErrors = [];
  const mockClients = [];

  try {
    const page = await app.firstWindow();
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(String(err));
    });

    await page.waitForLoadState('domcontentloaded');
    await page.waitForSelector('header', { timeout: 15_000 });
    await page.waitForTimeout(600);

    const title = await page.title();
    assert.ok(
      title.includes('Flow') && (title.includes('制片') || title.includes('Studio')),
      `Unexpected window title: ${title}`,
    );

    // Verify preload bridge & server connection info
    const connInfo = await page.evaluate(async () => {
      return await window.studioBridge.getServerConnectionInfo();
    });
    assert.ok(connInfo.baseUrl.startsWith('http://127.0.0.1:'), `Bad baseUrl: ${connInfo.baseUrl}`);
    assert.ok(connInfo.authToken.length >= 16, 'Missing authToken');

    // 1. Empty state check at 1440x900 and 1280x800
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(250);
    await assertLayoutInvariants(page, 'Page1-Empty-1440x900');
    await page.screenshot({ path: path.join(screenshotDir, '01-page1-empty-1440x900.png') });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(250);
    await assertLayoutInvariants(page, 'Page1-Empty-1280x800');
    await page.screenshot({ path: path.join(screenshotDir, '01b-page1-empty-1280x800.png') });

    // Restore to 1440x900 for full interactive journey
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);

    // 2. Connect 2 mock MV3 extension clients (1 depleted 0 credits, 1 active 1240 credits)
    // Read desktop-synced bridge-config.json & build-meta.json to verify real pairing + pinned ID.
    const bridgeCfg = JSON.parse(
      await fs.readFile(path.join(connInfo.extensionDir, 'bridge-config.json'), 'utf8'),
    );
    const buildMeta = JSON.parse(
      await fs.readFile(path.join(connInfo.extensionDir, 'build-meta.json'), 'utf8'),
    );
    assert.ok(typeof bridgeCfg.bridgeToken === 'string' && bridgeCfg.bridgeToken.length >= 32);
    assert.match(buildMeta.extensionId, /^[a-p]{32}$/);

    const wsUrl = connInfo.bridgeWsUrl;
    const depletedClient = await connectMockExtension({
      wsUrl,
      clientId: 'chrome-depleted-1',
      email: 'depleted.account@gmail.com',
      pageMode: 'flow',
      tabId: 101,
      credits: 0,
      token: bridgeCfg.bridgeToken,
      extensionId: buildMeta.extensionId,
    });
    mockClients.push(depletedClient);

    const activeClient = await connectMockExtension({
      wsUrl,
      clientId: 'chrome-active-2',
      email: 'studio.worker@gmail.com',
      pageMode: 'flow',
      tabId: 202,
      credits: 1240,
      token: bridgeCfg.bridgeToken,
      extensionId: buildMeta.extensionId,
    });
    mockClients.push(activeClient);

    // Trigger credit refresh via REST API so balances populate immediately
    await page.evaluate(async ({ baseUrl, authToken }) => {
      await fetch(`${baseUrl}/api/browsers/chrome-depleted-1/refresh-credits`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      });
      await fetch(`${baseUrl}/api/browsers/chrome-active-2/refresh-credits`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      });
    }, connInfo);

    await page.waitForTimeout(450);

    // 3. Create 2 projects (1 via UI "+ 新建" + 1 via bulk clipboard REST import with Burmese script)
    await page.evaluate(async ({ baseUrl, authToken }) => {
      await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          name: '缅甸语口播项目 #1',
          rawScript:
            'မင်္ဂလာပါ ခင်ဗျာ။ ဒီနေ့မှာတော့ အရမ်းလှပတဲ့ ထုတ်ကုန်အသစ်လေးကို မိတ်ဆက်ပေးချင်ပါတယ်။ နေ့စဉ်အသုံးပြုရတာ အရမ်းအဆင်ပြေပြီး အရည်အသွေးလည်း ကောင်းမွန်ပါတယ်။',
          platform: 'flow',
          modelId: 'veo_3_1_fast',
          resolution: '720p',
          aspectRatio: '9:16',
          maxSyllablesPerSegment: 24,
        }),
      });
      await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({
          name: 'Google Vids 场景演示 #2',
          rawScript:
            'သဘာဝအလှတရားနဲ့ ခေတ်မီဒီဇိုင်းကို ပေါင်းစပ်ထားတဲ့ ဖန်တီးမှုဖြစ်ပါတယ်။ အခုပဲ စမ်းသပ်ကြည့်လိုက်ပါ။',
          platform: 'vids',
          modelId: 'vids_default',
          resolution: '720p',
          aspectRatio: '16:9',
          maxSyllablesPerSegment: 26,
        }),
      });
    }, connInfo);

    await page.waitForTimeout(500);
    const renderedNames = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll('input')).map((i) => i.value);
      return { bodyText: document.body.innerText, inputs };
    });
    assert.ok(
      renderedNames.inputs.includes('缅甸语口播项目 #1') ||
        renderedNames.bodyText.includes('缅甸语口播项目 #1'),
      'Project #1 not rendered in Page 1 table',
    );
    assert.ok(
      renderedNames.inputs.includes('Google Vids 场景演示 #2') ||
        renderedNames.bodyText.includes('Google Vids 场景演示 #2'),
      'Project #2 not rendered in Page 1 table',
    );

    await assertLayoutInvariants(page, 'Page1-Active-1440x900');
    assert.equal(
      await page.locator('[data-testid="workbench-image-dropzone"]').count(),
      1,
      'Workbench image dropzone missing below active project table',
    );
    assert.equal(
      await page.locator('select[aria-label="选择 Flow 模型"]').count(),
      0,
      'Per-project Flow model select should be removed in favor of cluster control',
    );
    await page.screenshot({ path: path.join(screenshotDir, '02-page1-active-1440x900.png') });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(250);
    await assertLayoutInvariants(page, 'Page1-Active-1280x800');
    await page.screenshot({ path: path.join(screenshotDir, '02b-page1-active-1280x800.png') });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(200);

    // 4. Verify collapsible BrowserClusterStrip on Page 1, then open Browser Pool Drawer & exercise service matrix
    const clusterStrip = page.locator('[data-testid="browser-cluster-strip"]');
    assert.ok((await clusterStrip.count()) === 1, 'BrowserClusterStrip missing on Page 1');
    await clusterStrip.locator('button', { hasText: '浏览器集群' }).click();
    await page.waitForSelector('[data-testid="browser-cluster-matrix"]', { timeout: 5_000 });
    await assertLayoutInvariants(page, 'Page1-ClusterMatrix-1440x900');
    await clusterStrip.locator('button', { hasText: '浏览器集群' }).click();
    await page.waitForTimeout(150);

    await page.locator('header button[title*="多浏览器负载池"]').click();
    await page.waitForTimeout(350);

    // Verify search filter works inside compact 20-30 browser drawer
    const searchInput = page.locator('input[placeholder*="筛选浏览器名"]');
    await searchInput.fill('studio.worker');
    await page.waitForTimeout(120);
    assert.equal(
      await page.locator('[data-testid="browser-card-chrome-depleted-1"]').count(),
      0,
      'Filtered-out browser should disappear during search',
    );
    await searchInput.fill('');
    await page.waitForTimeout(120);

    // Check Vids service checkbox on chrome-active-2 & refresh its Flow credits
    const vidsCheckbox = page.locator(
      '[data-testid="service-row-chrome-active-2-vids"] input[type="checkbox"]',
    );
    await vidsCheckbox.click();
    await page.waitForTimeout(400);
    assert.equal(await vidsCheckbox.isChecked(), true, 'Vids checkbox should remain checked');
    await page
      .locator('[data-testid="browser-card-chrome-active-2"] button', { hasText: '刷新积分' })
      .click();
    await page.waitForTimeout(350);

    const drawerText = await page.locator('body').innerText();
    assert.equal(
      await page.locator('[data-testid="cluster-flow-model-policy"]').count(),
      1,
      'Cluster Flow model policy selector strip missing in Browser Pool Drawer',
    );
    assert.ok(drawerText.includes('depleted.account@gmail.com'), 'Depleted browser missing in drawer');
    assert.ok(drawerText.includes('studio.worker@gmail.com'), 'Active browser missing in drawer');
    assert.ok(
      drawerText.includes('积分不足') && drawerText.includes('静默'),
      'Silent depleted badge text missing in drawer',
    );
    assert.ok(drawerText.includes('就绪'), 'Checked Vids service should show 就绪 in compact matrix');
    assert.ok(drawerText.includes('1,240 分'), 'Refreshed Flow credits (1,240 分) missing in compact matrix');
    await page.screenshot({ path: path.join(screenshotDir, '03-browser-pool-drawer-1440x900.png') });

    // Simulate closing the Vids tab in chrome-active-2 -> checkbox must sync-uncheck in real time
    const vidsTabId = await page.evaluate(async ({ baseUrl, authToken }) => {
      const res = await fetch(`${baseUrl}/api/browser-services/state`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const json = await res.json();
      const target = json.browsers.find((b) => b.clientId === 'chrome-active-2');
      return target?.services?.vids?.tabId ?? null;
    }, connInfo);
    if (vidsTabId !== null && mockClients[1]?.ws?.readyState === 1) {
      mockClients[1].ws.send(JSON.stringify({ type: 'tab_removed', tabId: vidsTabId }));
      await page.waitForTimeout(350);
      assert.equal(
        await vidsCheckbox.isChecked(),
        false,
        'Vids checkbox did not sync-uncheck after browser tab_removed push',
      );
    }
    // Verify Flow model policy bar in BrowserPoolDrawer: only the 3 active Flow models + Ultra hard-lock + per-browser lock
    const primarySelect = page.locator('select[aria-label="Flow 首选模型"]');
    const primaryOptionsText = await primarySelect.locator('option').allInnerTexts();
    assert.ok(
      primaryOptionsText.some((t) => t.includes('Omni 1.2 Flash')),
      'Omni 1.2 Flash missing in cluster Flow model dropdown',
    );
    assert.ok(
      primaryOptionsText.some((t) => t.includes('Veo 3.1 - Lite [Lower Priority')),
      'Veo 3.1 - Lite [Lower Priority] missing in cluster Flow model dropdown',
    );
    assert.ok(
      !primaryOptionsText.some((t) => /Veo 3\.1 - Fast|Omni 1\.1 Flash|Veo 3\.1 - Quality|\bVeo 2\b/i.test(t)),
      `Retired Flow models still present in dropdown: ${primaryOptionsText.join(', ')}`,
    );
    const ultraLockToggle = page.locator('[data-testid="ultra-lock-unlimited-toggle"] input[type="checkbox"]');
    assert.ok((await ultraLockToggle.count()) === 1, 'Ultra unlimited hard-lock checkbox missing');
    await ultraLockToggle.check();
    await page.waitForTimeout(300);
    assert.ok(await ultraLockToggle.isChecked(), 'Ultra unlimited hard-lock checkbox did not stay checked');
    await ultraLockToggle.uncheck();
    await page.waitForTimeout(250);

    // Close drawer via Escape
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);

    // 5. Open Settings Modal -> verify manual pricing tab is REMOVED & Tab 4 (Official Component Center) works
    await page.locator('header button', { hasText: '设置' }).first().click();
    await page.waitForTimeout(300);

    assert.strictEqual(
      await page.locator('button', { hasText: '模型与积分单价表' }).count(),
      0,
      'Manual Model Pricing tab should be removed from SettingsModal',
    );

    // Switch to Tab 4: Official Offline Component Center
    await page.locator('button', { hasText: '离线组件中心' }).first().click();
    await page.waitForTimeout(300);
    const compText = await page.locator('body').innerText();
    assert.ok(compText.includes('HuggingFace'), 'Official HuggingFace source note missing');
    assert.ok(!/hf-mirror|npmmirror|taobao|aliyun|国内镜像/i.test(compText), 'FORBIDDEN China mirror wording found in UI!');
    await page.screenshot({ path: path.join(screenshotDir, '05-settings-components-1440x900.png') });

    // Close Settings modal
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);

    // 6. Seed a real synthetic MP4 into Page 2 Subtitle Studio to verify Page 2 end-to-end UI
    await createSyntheticMp4(sampleMp4);
    await page.evaluate(
      async ({ baseUrl, authToken, videoPath }) => {
        const sampleRow = {
          id: 'sub-smoke-1',
          order: 0,
          audioPath: videoPath,
          audioName: 'smoke_clip.mp4',
          sourceProjectLabel: '来自视频制片 #1',
          durationMs: 2400,
          scriptLines: ['မင်္ဂလာပါ ခင်ဗျာ။', 'ထုတ်ကုန်အသစ်လေးကို မိတ်ဆက်ပေးချင်ပါတယ်။'],
          rawScript: 'မင်္ဂလာပါ ခင်ဗျာ။\nထုတ်ကုန်အသစ်လေးကို မိတ်ဆက်ပေးချင်ပါတယ်။',
          cues: [
            {
              id: 'cue-1',
              index: 1,
              startMs: 120,
              endMs: 1120,
              text: 'မင်္ဂလာပါ ခင်ဗျာ။',
              confidence: 0.94,
              locked: false,
            },
            {
              id: 'cue-2',
              index: 2,
              startMs: 1180,
              endMs: 2260,
              text: 'ထုတ်ကုန်အသစ်လေးကို မိတ်ဆက်ပေးချင်ပါတယ်။',
              confidence: 0.91,
              locked: false,
            },
          ],
          status: 'done',
          locked: false,
          progress: 100,
          updatedAt: Date.now(),
        };
        await fetch(`${baseUrl}/api/subtitle-rows`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({ rows: [sampleRow] }),
        });
      },
      { ...connInfo, videoPath: sampleMp4 },
    );

    // Reload snapshot cleanly by switching to Page 2
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('header', { timeout: 15_000 });
    await page.waitForTimeout(400);

    await page.locator('header nav button', { hasText: '批量对字幕' }).click();
    await page.waitForTimeout(600);

    const page2Text = await page.locator('body').innerText();
    assert.ok(page2Text.includes('smoke_clip.mp4'), 'Handed-off clip missing in Page 2 table');
    assert.ok(page2Text.includes('来自视频制片 #1'), 'Source project label missing in Page 2');
    assert.ok(await page.locator('canvas').count() >= 1, 'Darkroom waveform canvas missing on Page 2');

    // Verify yellow playhead decoupling: clicking Cue #2 selects Cue #2 WITHOUT moving playhead from 00:00.000
    await page.locator('[data-testid="subtitle-cue-row-1"]').click();
    await page.waitForTimeout(150);
    const afterSelectCue2Text = await page.locator('body').innerText();
    assert.ok(afterSelectCue2Text.includes('Cue #2 详细属性调整'), 'Clicking cue #2 did not update inspector');
    assert.ok(
      afterSelectCue2Text.includes('00:00.000'),
      'Yellow playhead jumped when selecting Cue #2 (must remain decoupled at 00:00.000!)',
    );

    // Verify precision -50ms nudge + Ctrl+Z undo on Cue #2
    const startBeforeNudge = await page.locator('input[aria-label="开始时间"]').inputValue();
    await page.locator('[data-testid="cue-nudge-start-minus"]').click();
    await page.waitForTimeout(120);
    const startAfterNudge = await page.locator('input[aria-label="开始时间"]').inputValue();
    assert.notEqual(startAfterNudge, startBeforeNudge, '-50ms nudge did not update Cue #2 start time');
    await page.locator('[data-testid="cue-undo-button"]').click();
    await page.waitForTimeout(120);
    const startAfterUndo = await page.locator('input[aria-label="开始时间"]').inputValue();
    assert.equal(startAfterUndo, startBeforeNudge, 'Undo did not restore Cue #2 start time');

    // Re-select Cue #1 for clean final screenshot
    await page.locator('[data-testid="subtitle-cue-row-0"]').click();
    await page.waitForTimeout(150);

    // Verify Page 2 layout invariants at 1440x900 and 1280x800
    await assertLayoutInvariants(page, 'Page2-Subtitles-1440x900');
    await page.screenshot({ path: path.join(screenshotDir, '06-page2-subtitles-1440x900.png') });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(250);
    await assertLayoutInvariants(page, 'Page2-Subtitles-1280x800');
    await page.screenshot({ path: path.join(screenshotDir, '06b-page2-subtitles-1280x800.png') });

    // Verify zero console/page errors
    assert.equal(pageErrors.length, 0, `Page errors detected: ${JSON.stringify(pageErrors)}`);
    assert.equal(consoleErrors.length, 0, `Console errors detected: ${JSON.stringify(consoleErrors)}`);

    console.log(`[smoke] All visual & functional assertions PASSED! Screenshots saved to: ${screenshotDir}`);
  } finally {
    for (const c of mockClients) {
      c.close();
    }
    const closeStart = Date.now();
    await app.close();
    const closeElapsed = Date.now() - closeStart;
    console.log(`[smoke] Electron closed cleanly in ${closeElapsed}ms`);
    assert.ok(closeElapsed < 4000, `Electron shutdown took too long: ${closeElapsed}ms`);
    await fs.rm(tempUserData, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error('[smoke] FAILED:', err);
  process.exit(1);
});
