require("dotenv").config();

process.on('uncaughtException', (err) => {
  console.error('[BOOT][uncaughtException]', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[BOOT][unhandledRejection]', reason);
});

console.log('[BOOT] step 0: process started', { pid: process.pid, argv: process.argv, cwd: process.cwd(), __dirname });

const { app, BrowserWindow, globalShortcut, session, ipcMain, clipboard } = require("electron");

console.log('[BOOT] step 1: electron required', { hasApp: !!app, electronVersion: process.versions.electron });

let gotSingleInstanceLock = true;
try {
  if (app && typeof app.requestSingleInstanceLock === 'function') {
    gotSingleInstanceLock = app.requestSingleInstanceLock();
    console.log('[BOOT] step 2: single-instance lock', { gotSingleInstanceLock });
    if (!gotSingleInstanceLock) {
      console.error('[BOOT] another instance holds lock; quitting');
      app.quit();
    } else {
      app.on('second-instance', () => {
        console.log('[BOOT] second-instance event');
        try {
          const wins = BrowserWindow.getAllWindows();
          wins.forEach(w => { if (!w.isDestroyed()) { w.show(); w.focus(); } });
        } catch (e) { console.error('[BOOT] second-instance focus failed', e); }
      });
    }
  }
} catch (e) {
  console.error('[BOOT] single-instance lock error', e);
}

// Enable audio capture & speech APIs in Chromium
if (app && app.commandLine) {
  app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
  app.commandLine.appendSwitch("enable-speech-dispatcher");
}

const logger = require("./src/core/logger").createServiceLogger("MAIN");
const config = require("./src/core/config");

// Services
const ocrService = require("./src/services/ocr.service");
const speechService = require("./src/services/speech.service");
const llmService = require("./src/services/llm.service");
const DiagnosticsService = require("./src/services/diagnostics.service");

// Managers
const windowManager = require("./src/managers/window.manager");
const sessionManager = require("./src/managers/session.manager");

class ApplicationController {
  constructor() {
    this.isReady = false;
    this.activeSkill = 'General'; // skills removed; kept for compatibility
    this.codingLanguage = config.get("codingLanguage") || "javascript";
    this.currentQuestionText = "";
    this._isSubmittingQuestion = false;
    this._submitQuestionLockUntil = 0;
    this._activeGenerationId = 0;
    this.profilePath = null;
    this.profile = this._defaultProfile();

    // Window configurations for reference
    this.windowConfigs = {
      llmResponse: { title: "AI Response" },
      dashboard: { title: "Vysper Dashboard" },
    };

    this.setupStealth();
    this.setupEventHandlers();
  }

  setupStealth() {
    if (config.get("stealth.disguiseProcess")) {
      process.title = config.get("app.processTitle");
    }

    // Set default stealth app name early
    if (app && typeof app.setName === 'function') {
      app.setName("Terminal "); // Default to Terminal stealth mode
    }
    process.title = "Terminal ";

    if (
      process.platform === "darwin" &&
      config.get("stealth.noAttachConsole")
    ) {
      process.env.ELECTRON_NO_ATTACH_CONSOLE = "1";
      process.env.ELECTRON_NO_ASAR = "1";
    }
  }

  setupEventHandlers() {
    console.log('[BOOT] step 3: setupEventHandlers');
    if (app && typeof app.whenReady === 'function') {
      app.whenReady().then(() => {
        console.log('[BOOT] step 4: app.whenReady resolved');
        if (!gotSingleInstanceLock) { console.log('[BOOT] skipping init - no single instance lock'); return; }
        return this.onAppReady();
      }).catch(err => console.error('[BOOT] whenReady/onAppReady error', err));
      app.on("window-all-closed", () => this.onWindowAllClosed());
      app.on("activate", () => this.onActivate());
      app.on("will-quit", () => this.onWillQuit());
    }

    this.setupIPCHandlers();
    this.setupServiceEventHandlers();
  }

  async onAppReady() {
    // Force stealth mode IMMEDIATELY when app is ready
    app.setName("Terminal ");
    process.title = "Terminal ";

    logger.info("Application starting", {
      version: config.get("app.version"),
      environment: config.get("app.isDevelopment")
        ? "development"
        : "production",
      platform: process.platform,
    });

    try {
      console.log('[BOOT] step 5: onAppReady begin');
      this.setupPermissions();

      // Small delay to ensure desktop/space detection is accurate
      await new Promise((resolve) => setTimeout(resolve, 200));

      console.log('[BOOT] step 6: initializing windows');
      await windowManager.initializeWindows();
      console.log('[BOOT] step 7: windows initialized', {
        windows: Object.keys(windowManager.getWindowStats?.().windows || {})
      });
      this.setupGlobalShortcuts();

      // Initialize default stealth mode with terminal icon
      this.updateAppIcon("terminal");

      this.isReady = true;

      logger.info("Application initialized successfully", {
        windowCount: Object.keys(windowManager.getWindowStats().windows).length,
        currentDesktop: "detected",
      });

      sessionManager.addEvent("Application started");

      // Load persisted dashboard profile (resumes, company context, API keys) and apply to runtime
      try {
        this._loadProfile();
        this._applyProfileToRuntime(this.profile);
      } catch (e) {
        logger.warn('Profile load/apply failed on startup', { error: e.message });
      }

      // Launch Frontend Dashboard on startup for profile/resume/context/key setup
      try {
        const dash = windowManager.showDashboardWindow();
        if (dash && !dash.isDestroyed()) {
          dash.center();
          dash.show();
          dash.focus();
        }
      } catch (e) { console.error('[Main] Failed to show dashboard on startup', e); }
      try {
        const llm = windowManager.getWindow('llmResponse');
        if (llm && !llm.isDestroyed()) {
          llm.showInactive ? llm.showInactive() : llm.show();
        }
      } catch (e) { console.error('[Main] Failed to show overlay on startup', e); }

      // Automatic startup diagnostics disabled to conserve free-tier API quota.
      // Run diagnostics explicitly via Ctrl+Shift+D or a diagnostics/test action.
    } catch (error) {
      logger.error("Application initialization failed", {
        error: error.message,
      });
      app.quit();
    }
  }

  setupPermissions() {
    const allowedPermissions = [
      "microphone",
      "camera",
      "display-capture",
      "media",
      "audio-capture",
      "screen-capture",
    ];

    session.defaultSession.setPermissionRequestHandler(
      (webContents, permission, callback) => {
        const granted = allowedPermissions.includes(permission);
        logger.debug("Permission request", { permission, granted });
        callback(granted);
      }
    );

    session.defaultSession.setPermissionCheckHandler(
      (webContents, permission) => {
        return allowedPermissions.includes(permission);
      }
    );
  }

  setupGlobalShortcuts() {
    const toggleWindowByName = (name) => {
      const win = windowManager.getWindow(name);
      if (!win || win.isDestroyed()) return;
      if (win.isVisible()) {
        win.hide();
      } else if (typeof windowManager.showOnCurrentDesktop === 'function') {
        windowManager.showOnCurrentDesktop(win);
      } else {
        win.show();
      }
    };

    const toggleMainOverlayWindows = () => {
      // Hide/show the entire main overlay UI (top header toolbar + response box)
      const names = ['main', 'llmResponse'];
      const wins = names.map((n) => windowManager.getWindow(n)).filter((w) => w && !w.isDestroyed());
      if (!wins.length) return;
      const anyVisible = wins.some((w) => w.isVisible());
      wins.forEach((w) => {
        if (anyVisible) {
          w.hide();
        } else if (typeof windowManager.showOnCurrentDesktop === 'function') {
          windowManager.showOnCurrentDesktop(w);
        } else {
          w.show();
        }
      });
    };

    const shortcuts = {
      // Spec-required/global hotkeys
      "CommandOrControl+Shift+H": () => toggleMainOverlayWindows(),        // Toggle entire main overlay (header + response)
      "CommandOrControl+Shift+S": async () => {                            // Capture screenshot and queue it (no auto-submit)
        try {
          await this.handleScreenshotCapture();
        } catch (error) {
          logger.error('Screenshot capture (queue) shortcut failed', { error: error.message });
        }
      },
      "Alt+R": () => this.toggleSpeechRecognition(),                       // Toggle live voice recording state (overlay mic)
      "CommandOrControl+Shift+X": () => this.clearConversationHistory('shortcut'), // Clear follow-up context / new topic

      // Screenshot queue submit/clear + question submit
      "CommandOrControl+Enter": () => this.handleCtrlEnterShortcut(),      // Submit screenshots if queued, else submit current question
      "CommandOrControl+Shift+Enter": () => this.submitScreenshotBuffer(),
      "CommandOrControl+Shift+Return": () => this.submitScreenshotBuffer(),
      "CommandOrControl+Shift+Backspace": () => this.clearScreenshotQueue('shortcut'), // Discard queued screenshots only

      // Additional app shortcuts (preserved, non-conflicting)
      "CommandOrControl+Shift+V": () => this.toggleOverlayWindows(),
      "CommandOrControl+Shift+I": () => windowManager.toggleInteraction(),
      "CommandOrControl+Shift+D": () => this.runSystemDiagnostics(),
      "CommandOrControl+Shift+\\": () => this.clearScreenshotBufferAndSession(),
      "CommandOrControl+,": () => windowManager.showDashboardWindow(),
      "Alt+A": () => windowManager.toggleInteraction(),
      "CommandOrControl+Shift+T": () => windowManager.forceAlwaysOnTopForAllWindows(),
      "CommandOrControl+Shift+Alt+T": () => {
        const results = windowManager.testAlwaysOnTopForAllWindows();
        logger.info('Always-on-top test triggered via shortcut', results);
      },
      "CommandOrControl+Up": () => this.handleUpArrow(),
      "CommandOrControl+Down": () => this.handleDownArrow(),
      "CommandOrControl+Left": () => this.handleLeftArrow(),
      "CommandOrControl+Right": () => this.handleRightArrow(),
    };

    Object.entries(shortcuts).forEach(([accelerator, handler]) => {
      try { globalShortcut.unregister(accelerator); } catch (_) {}
      const success = globalShortcut.register(accelerator, handler);
      if (success) {
        logger.debug("Global shortcut registered", { accelerator, success });
      } else {
        logger.warn("Failed to register global shortcut", { accelerator });
      }
    });
  }

  setupServiceEventHandlers() {
    speechService.on("recording-started", () => {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("recording-started");
      });
    });

    speechService.on("recording-stopped", () => {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("recording-stopped");
      });
    });

    speechService.on("transcription", (text, targetSkill = null) => {      
      // Add transcription to session memory
      sessionManager.addUserInput(text, 'speech');
      
      const windows = BrowserWindow.getAllWindows();
      
      windows.forEach((window) => {
        window.webContents.send("transcription-received", { text });
      });
      
      // Automatically process transcription with LLM for intelligent response immediately
      setTimeout(async () => {
        try {
          const sessionHistory = sessionManager.getOptimizedHistory();
          await this.processTranscriptionWithLLM(text, sessionHistory, targetSkill);
        } catch (error) {
          logger.error("Failed to process transcription with LLM", {
            error: error.message,
            text: text.substring(0, 100)
          });
        }
      }, 50);
    });

    speechService.on("interim-transcription", (text) => {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("interim-transcription", { text });
      });
    });

    speechService.on("status", (status) => {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("speech-status", { status });
      });
    });

    speechService.on("error", (error) => {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.webContents.send("speech-error", { error });
      });
    });

    speechService.on("audio-chunk-for-answer", async ({ audioBase64, mimeType, activeSkill }) => {
      try {
        await this.processAudioWithLLM(audioBase64, mimeType, activeSkill);
      } catch (error) {
        logger.error("Failed to process audio chunk with LLM", {
          error: error.message
        });
      }
    });
  }

  setupIPCHandlers() {
    this.setupDashboardIPC();
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
      return;
    }
    const safeHandle = (channel, handler) => {
      try {
        ipcMain.removeHandler(channel);
      } catch (e) {}
      ipcMain.handle(channel, handler);
    };

    safeHandle("take-screenshot", () => this.handleScreenshotCapture());
    safeHandle("submit-screenshot-buffer", () => this.submitScreenshotBuffer());
    safeHandle("clear-screenshot-buffer", () => {
      const count = ocrService.clearScreenshotBuffer();
      windowManager.broadcastToAllWindows("screenshot-buffer-cleared", { count });
      windowManager.broadcastToAllWindows("screenshot-queue-updated", { count: 0, message: "📸 Screenshots Queued: 0" });
      return { count, success: true };
    });
    safeHandle("get-screenshot-buffer-count", () => {
      return { count: ocrService.getBufferCount() };
    });

    safeHandle("start-speech-recognition", () => {
      speechService.startRecording();
      return speechService.getStatus();
    });

    safeHandle("stop-speech-recognition", () => {
      speechService.stopRecording();
      return speechService.getStatus();
    });

    // Also handle direct send events for fallback
    ipcMain.on("start-speech-recognition", () => {
      speechService.startRecording();
    });

    ipcMain.on("stop-speech-recognition", () => {
      speechService.stopRecording();
    });

    safeHandle("trigger-llm-response", async (event, { transcriptText, activeSkill }) => {
      try {
        if (!transcriptText || transcriptText.trim().length === 0) return { error: "Empty text" };
        const cleanText = transcriptText.trim();
        const targetSkill = activeSkill || this.activeSkill;
        sessionManager.addUserInput(cleanText, 'speech');
        windowManager.broadcastToAllWindows("transcription-received", { text: cleanText });

        const sessionHistory = sessionManager.getOptimizedHistory();
        await this.processTranscriptionWithLLM(cleanText, sessionHistory, targetSkill);
        return { success: true };
      } catch (error) {
        logger.error("Error handling trigger-llm-response IPC", { error: error.message });
        return { error: error.message };
      }
    });

    ipcMain.on('speech-final-transcript', async (event, transcriptText) => {
      console.log('Received voice transcript:', transcriptText);
      const overlay = windowManager.getWindow('llmResponse');
      if (!overlay || overlay.isDestroyed()) return;
      sessionManager.addUserInput(transcriptText, 'speech');
      windowManager.broadcastToAllWindows('transcription-received', { text: transcriptText });
      windowManager.showLLMLoading();
      try {
        let accumulatedResponse = '';
        const response = await llmService.generateResponseText(
          transcriptText,
          'General',
          (chunk, isFirst, fullText) => {
            accumulatedResponse = fullText;
            windowManager.streamLLMChunk(chunk, isFirst, fullText);
          }
        );
        const responseText = typeof response === 'string' ? response : (response?.response || response?.content || accumulatedResponse || '');
        windowManager.showLLMResponse(responseText);
        this.broadcastTranscriptionLLMResponse({ response: responseText, metadata: {} });
        sessionManager.addModelResponse(responseText, { isTranscriptionResponse: true });
      } catch (err) {
        console.error('Failed to generate answer from speech transcript:', err);
      }
    });

    // Remove existing duplicate listeners before binding
    ipcMain.removeAllListeners('user-chat-submit');
    ipcMain.removeAllListeners('toggle-voice-recording');
    ipcMain.removeAllListeners('process-pcm-audio-submit');

    // Question input sync between chat and main overlay editable question box
    ipcMain.removeAllListeners('question-input-sync');
    ipcMain.on('question-input-sync', (event, payload) => {
      const text = typeof payload === 'string' ? payload : (payload?.text || '');
      const source = typeof payload === 'object' ? (payload?.source || 'unknown') : 'unknown';
      this.currentQuestionText = String(text == null ? '' : text);
      // Broadcast to all windows (renderers should ignore self-originated echoes as needed)
      windowManager.broadcastToAllWindows('question-input-sync', { text: this.currentQuestionText, source });
    });

    // Submit current question text (from chat or main overlay) and stream answer to both windows
    ipcMain.removeAllListeners('user-chat-submit');
    ipcMain.on('user-chat-submit', async (event, userText) => {
      await this.submitQuestionFromOverlayOrChat(userText);
    });

    ipcMain.removeAllListeners('submit-question');
    ipcMain.on('submit-question', async (event, userText) => {
      await this.submitQuestionFromOverlayOrChat(userText);
    });
    safeHandle('submit-question', async (event, userText) => this.submitQuestionFromOverlayOrChat(userText));

    const copyLatest = (text) => {
      const clean = String(text || '').replace(/\n?Done\s*$/i, '').trim();
      if (clean) clipboard.writeText(clean);
      return { success: true };
    };
    ipcMain.removeAllListeners('copy-latest-answer');
    ipcMain.on('copy-latest-answer', (_event, text) => copyLatest(text));
    safeHandle('copy-latest-answer', async (_event, text) => copyLatest(text));

    // Handle Voice Recording Toggle (single stateful path)
    ipcMain.on('toggle-voice-recording', () => {
      this.toggleSpeechRecognition();
    });

    ipcMain.on('audio-pcm-chunk', (event, chunkBuffer) => {
      speechService.emit('audio-pcm-chunk', chunkBuffer);
    });

    // Manual voice -> editable text transcription (no auto-answer)
    ipcMain.removeAllListeners('transcribe-pcm-audio');
    ipcMain.on('transcribe-pcm-audio', async (event, fullPCMBuffer) => {
      try {
        const raw = await llmService.transcribeAudioPCM(fullPCMBuffer);
        const text = typeof raw === 'string' ? raw : (raw?.text ? String(raw.text) : '');
        event.sender?.send?.('voice-transcription-result', { text });
      } catch (err) {
        logger.error('PCM transcription failed', { error: err.message });
        event.sender?.send?.('voice-transcription-error', { message: err.message });
      }
    });
    safeHandle('transcribe-pcm-audio', async (event, fullPCMBuffer) => {
      try {
        const raw = await llmService.transcribeAudioPCM(fullPCMBuffer);
        const text = typeof raw === 'string' ? raw : (raw?.text ? String(raw.text) : '');
        // Do not also emit voice-transcription-result here; invoke caller receives the return value.
        return { text };
      } catch (err) {
        logger.error('PCM transcription failed', { error: err.message });
        throw err;
      }
    });

    // Legacy/compat: if PCM is submitted, treat as transcription into editable question input
    ipcMain.removeAllListeners('process-pcm-audio-submit');
    ipcMain.on('process-pcm-audio-submit', async (event, fullPCMBuffer) => {
      try {
        const raw = await llmService.transcribeAudioPCM(fullPCMBuffer);
        const text = typeof raw === 'string' ? raw : (raw?.text ? String(raw.text) : '');
        event.sender?.send?.('voice-transcription-result', { text });
        windowManager.broadcastToAllWindows('speech-status', { status: 'Transcript ready (editable)' });
      } catch (err) {
        logger.error('Legacy PCM submit transcription failed', { error: err.message });
        event.sender?.send?.('voice-transcription-error', { message: err.message });
        windowManager.broadcastToAllWindows('speech-status', { status: `Error: ${err.message}` });
      }
    });

    ipcMain.on('speech-status-update', (event, status) => {
    });

    ipcMain.on('run-system-diagnostics', async (event) => {
      const report = await this.runSystemDiagnostics();
      if (event && event.reply && report) {
        event.reply('diagnostics-report', report);
      }
    });

    const clearHistoryIpc = () => this.clearConversationHistory('ipc');
    ipcMain.removeAllListeners('clear-conversation-history');
    ipcMain.on('clear-conversation-history', clearHistoryIpc);
    safeHandle('clear-conversation-history', async () => this.clearConversationHistory('invoke'));

    ipcMain.on("chat-window-ready", () => {
      // Send a test message to confirm communication
      setTimeout(() => {
        windowManager.broadcastToAllWindows("transcription-received", {
          text: "Test message from main process - chat window communication is working!",
        });
      }, 1000);
    });

    ipcMain.on("test-chat-window", () => {
      windowManager.broadcastToAllWindows("transcription-received", {
        text: "🧪 IMMEDIATE TEST: Chat window IPC communication test successful!",
      });
    });

    ipcMain.handle("show-all-windows", () => {
      windowManager.showAllWindows();
      return windowManager.getWindowStats();
    });

    ipcMain.handle("hide-all-windows", () => {
      windowManager.hideAllWindows();
      return windowManager.getWindowStats();
    });

    ipcMain.handle("enable-window-interaction", () => {
      windowManager.setInteractive(true);
      return windowManager.getWindowStats();
    });

    ipcMain.handle("disable-window-interaction", () => {
      windowManager.setInteractive(false);
      return windowManager.getWindowStats();
    });

    ipcMain.handle("switch-to-chat", () => {
      windowManager.switchToWindow("chat");
      return windowManager.getWindowStats();
    });

    ipcMain.handle("switch-to-skills", () => {
      windowManager.switchToWindow("skills");
      return windowManager.getWindowStats();
    });

    ipcMain.handle("resize-window", (event, { width, height }) => {
      const overlayWindow = windowManager.getWindow('llmResponse');
      if (overlayWindow) {
        overlayWindow.setSize(width, height);
        logger.debug("Main window resized", { width, height });
      }
      return { success: true };
    });

    ipcMain.handle("move-window", (event, { deltaX, deltaY }) => {
      const overlayWindow = windowManager.getWindow('llmResponse');
      if (overlayWindow) {
        const [currentX, currentY] = overlayWindow.getPosition();
        const newX = currentX + deltaX;
        const newY = currentY + deltaY;
        overlayWindow.setPosition(newX, newY);
        logger.debug("Main window moved", {
          deltaX,
          deltaY,
          from: { x: currentX, y: currentY },
          to: { x: newX, y: newY },
        });
      }
      return { success: true };
    });

    ipcMain.handle("get-session-history", () => {
      return sessionManager.getOptimizedHistory();
    });

    ipcMain.handle("clear-session-memory", () => {
      sessionManager.clear();
      windowManager.broadcastToAllWindows("session-cleared");
      return { success: true };
    });

    ipcMain.handle("force-always-on-top", () => {
      windowManager.forceAlwaysOnTopForAllWindows();
      return { success: true };
    });

    ipcMain.handle("test-always-on-top", () => {
      const results = windowManager.testAlwaysOnTopForAllWindows();
      return { success: true, results };
    });

    ipcMain.handle("send-chat-message", async (event, text) => {
      // Unified manual chat submit (overlay/dashboard/legacy callers)
      return await this.submitQuestionFromOverlayOrChat(text);
    });

    ipcMain.handle("get-skill-prompt", (event, skillName) => {
      try {
        const { promptLoader } = require('./prompt-loader');
        const skillPrompt = promptLoader.getSkillPrompt(skillName);
        return skillPrompt;
      } catch (error) {
        logger.error('Failed to get skill prompt', { skillName, error: error.message });
        return null;
      }
    });

    ipcMain.handle("set-gemini-api-key", (event, apiKey) => {
      llmService.updateApiKey(apiKey);
      return llmService.getStats();
    });

    ipcMain.handle("get-gemini-status", () => {
      return llmService.getStats();
    });

    // Window binding IPC handlers
    ipcMain.handle("set-window-binding", (event, enabled) => {
      return windowManager.setWindowBinding(enabled);
    });

    ipcMain.handle("toggle-window-binding", () => {
      return windowManager.toggleWindowBinding();
    });

    ipcMain.handle("get-window-binding-status", () => {
      return windowManager.getWindowBindingStatus();
    });

    ipcMain.handle("get-window-stats", () => {
      return windowManager.getWindowStats();
    });

    ipcMain.handle("set-window-gap", (event, gap) => {
      return windowManager.setWindowGap(gap);
    });

    ipcMain.handle("move-bound-windows", (event, { deltaX, deltaY }) => {
      windowManager.moveBoundWindows(deltaX, deltaY);
      return windowManager.getWindowBindingStatus();
    });

    ipcMain.handle("test-gemini-connection", async () => {
      return await llmService.testConnection();
    });

    ipcMain.handle("run-gemini-diagnostics", async () => {
      try {
        const connectivity = await llmService.checkNetworkConnectivity();
        const apiTest = await llmService.testConnection();
        
        return {
          success: true,
          connectivity,
          apiTest,
          timestamp: new Date().toISOString()
        };
      } catch (error) {
        return {
          success: false,
          error: error.message,
          timestamp: new Date().toISOString()
        };
      }
    });

    // Settings handlers
    ipcMain.handle("show-settings", () => {
      windowManager.showDashboardWindow();
      return { success: true };
    });

    ipcMain.handle("get-settings", () => {
      return this.getSettings();
    });

    ipcMain.handle("save-settings", (event, settings) => {
      return this.saveSettings(settings);
    });

    ipcMain.handle("update-app-icon", (event, iconKey) => {
      return this.updateAppIcon(iconKey);
    });

    // Skills removed: keep compatibility no-op
    ipcMain.handle("update-active-skill", () => ({ success: true, removed: true }));

    ipcMain.handle("restart-app-for-stealth", () => {
      // Force restart the app to ensure stealth name changes take effect
      const { app } = require("electron");
      app.relaunch();
      app.exit();
    });

    ipcMain.handle("close-window", (event) => {
      const webContents = event.sender;
      const window = windowManager.windows.forEach((win, type) => {
        if (win.webContents === webContents) {
          win.hide();
          return true;
        }
      });
      return { success: true };
    });

    // LLM window specific handlers
    ipcMain.handle("expand-llm-window", (event, contentMetrics) => {
      windowManager.expandLLMWindow(contentMetrics);
      return { success: true, contentMetrics };
    });

    ipcMain.handle("resize-llm-window-for-content", (event, contentMetrics) => {
      // Use the same expansion logic for now, can be enhanced later
      windowManager.expandLLMWindow(contentMetrics);
      return { success: true, contentMetrics };
    });

    ipcMain.handle("quit-app", () => {
      logger.info("Quit app requested via IPC");
      try {
        // Force quit the application
        const { app } = require("electron");

        // Close all windows first
        windowManager.destroyAllWindows();

        // Unregister shortcuts
        globalShortcut.unregisterAll();

        // Force quit
        app.quit();

        // If the above doesn't work, force exit
        setTimeout(() => {
          process.exit(0);
        }, 2000);
      } catch (error) {
        logger.error("Error during quit:", error);
        process.exit(1);
      }
    });

    // Handle close settings (legacy; settings window removed)
    ipcMain.on("close-settings", () => {
      try { windowManager.hideDashboardWindow(); } catch (_) {}
    });

    // Handle save settings (synchronous, legacy)
    ipcMain.on("save-settings", (event, settings) => {
      this.saveSettings(settings);
    });

    // Skills removed: compatibility no-op
    ipcMain.on("update-skill", () => {});

    // Handle quit app (alternative method)
    ipcMain.on("quit-app", () => {
      logger.info("Quit app requested via IPC (on method)");
      try {
        const { app } = require("electron");
        windowManager.destroyAllWindows();
        globalShortcut.unregisterAll();
        app.quit();
        setTimeout(() => process.exit(0), 1000);
      } catch (error) {
        logger.error("Error during quit (on method):", error);
        process.exit(1);
      }
    });

    // Stealth click-through: renderer tells main when cursor is over interactive overlay regions
    ipcMain.on('overlay-set-ignore-mouse-events', (_event, ignore, options = {}) => {
      const win = windowManager.getWindow('llmResponse');
      if (!win || win.isDestroyed()) return;
      try {
        if (ignore) win.setIgnoreMouseEvents(true, { forward: true });
        else win.setIgnoreMouseEvents(false);
      } catch (_) {}
    });
  }

  toggleOverlayWindows() {
    const overlay = windowManager.getWindow('llmResponse');
    if (!overlay || overlay.isDestroyed()) return;
    const visible = overlay.isVisible();
    if (visible) overlay.hide();
    else windowManager.showOnCurrentDesktop(overlay, 'llmResponse');
    if (typeof windowManager.isVisible !== 'undefined') windowManager.isVisible = !visible;
    logger.info('Overlay visibility toggled', { hidden: visible });
  }

  toggleSpeechRecognition() {
    // Manual voice-to-editable-text: toggle mic capture/transcription in main overlay
    try {
      const overlayWindow = windowManager.getWindow('llmResponse');
      if (overlayWindow && !overlayWindow.isDestroyed()) {
        if (!overlayWindow.isVisible() && typeof windowManager.showOnCurrentDesktop === 'function') {
          windowManager.showOnCurrentDesktop(overlayWindow);
        }
        overlayWindow.webContents.send('trigger-mic-toggle');
      }
      logger.info("Voice transcription toggle triggered (manual start/stop)", { hasOverlay: !!overlayWindow });
    } catch (error) {
      logger.error("Error toggling voice transcription:", error);
    }
  }

  broadcastQuestionInput(text, source = 'main') {
    this.currentQuestionText = String(text == null ? '' : text);
    windowManager.broadcastToAllWindows('question-input-sync', { text: this.currentQuestionText, source });
  }

  async submitQuestionFromOverlayOrChat(payload) {
    let raw = payload;
    if (raw && typeof raw === 'object') {
      raw = raw.text ?? raw.question ?? raw.transcript ?? '';
    }
    const question = String(raw == null ? this.currentQuestionText : raw).trim();
    if (!question || question === '[object Object]') return { success: false, error: 'Empty question' };

    const now = Date.now();
    if (this._isSubmittingQuestion && now < (this._submitQuestionLockUntil || 0)) {
      return { success: false, error: 'Submission in progress' };
    }
    this._isSubmittingQuestion = true;
    this._submitQuestionLockUntil = now + 500;

    const requestId = (this._activeGenerationId = (this._activeGenerationId || 0) + 1);
    const isActive = () => requestId === this._activeGenerationId;
    const overlay = windowManager.getWindow('llmResponse');

    this.currentQuestionText = '';
    windowManager.broadcastToAllWindows('question-input-sync', { text: '', source: 'submitted' });
    if (!isActive()) return { success: false, error: 'Superseded' };

    if (overlay && !overlay.isDestroyed() && overlay.webContents) {
      overlay.webContents.send('clear-response-panel');
    }

    let accumulatedResponse = '';
    try {
      const stream = await llmService.streamAnswerFromText(question, 'General');
      for await (const chunk of stream) {
        if (!isActive()) return { success: false, error: 'Superseded', stale: true, requestId };
        const token = typeof chunk?.text === 'function' ? chunk.text() : (chunk?.text || chunk || '');
        if (!token) continue;
        accumulatedResponse += token;
        if (overlay && !overlay.isDestroyed() && overlay.webContents) {
          overlay.webContents.send('stream-llm-token', token);
        }
      }

      if (!isActive()) return { success: false, error: 'Superseded', stale: true, requestId };
      const finalResponse = accumulatedResponse.trim();
      if (overlay && !overlay.isDestroyed() && overlay.webContents) {
        overlay.webContents.send('stream-chat-end');
      }
      if (finalResponse) {
        sessionManager.addUserInput(question, 'chat');
        sessionManager.addModelResponse(finalResponse);
      }
      return { success: true, response: finalResponse, requestId };
    } catch (err) {
      if (!isActive()) return { success: false, error: 'Superseded', stale: true, requestId };
      logger.error('Question submit failed', { error: err.message });
      if (overlay && !overlay.isDestroyed() && overlay.webContents) {
        overlay.webContents.send('speech-status-update', `Error: ${err.message}`);
        overlay.webContents.send('stream-chat-end');
      }
      return { success: false, error: err.message, requestId };
    } finally {
      setTimeout(() => { this._isSubmittingQuestion = false; }, 500);
    }
  }

  async handleCtrlEnterShortcut() {
    try {
      const queued = typeof ocrService.getBufferCount === 'function' ? ocrService.getBufferCount() : 0;
      if (queued > 0) {
        return await this.submitScreenshotBuffer();
      }
      const text = String(this.currentQuestionText || '').trim();
      if (text) {
        return await this.submitQuestionFromOverlayOrChat(text);
      }
      return { success: false, error: 'No queued screenshots or question text' };
    } catch (error) {
      logger.error('Ctrl+Enter shortcut handling failed', { error: error.message });
      return { success: false, error: error.message };
    }
  }

  clearSessionMemory() {
    try {
      sessionManager.clear();
      windowManager.broadcastToAllWindows("session-cleared");
      logger.info("Session memory cleared via global shortcut");
    } catch (error) {
      logger.error("Error clearing session memory:", error);
    }
  }

  clearConversationHistory(reason = 'manual') {
    try {
      if (llmService && typeof llmService.clearConversationHistory === 'function') {
        llmService.clearConversationHistory();
      } else if (llmService && Array.isArray(llmService.conversationHistory)) {
        llmService.conversationHistory = [];
      }
      windowManager.broadcastToAllWindows('conversation-history-cleared', { reason });
      logger.info('LLM conversation history cleared', { reason });
      return { success: true, reason };
    } catch (error) {
      logger.error('Failed to clear conversation history', { error: error.message, reason });
      return { success: false, error: error.message, reason };
    }
  }

  handleUpArrow() { windowManager.moveBoundWindows(0, -20); }
  handleDownArrow() { windowManager.moveBoundWindows(0, 20); }
  handleLeftArrow() { windowManager.moveBoundWindows(-20, 0); }
  handleRightArrow() { windowManager.moveBoundWindows(20, 0); }

  getSkillDisplayName(skill) {
    const skillDisplayNames = {
      'general': 'General',
      'conversational': 'Conversational',
      'dsa': 'DSA',
      'behavioral': 'Behavioral',
      'system-design': 'System Design',
      'core-cs': 'Core CS',
      'programming': 'Programming',
      'devops': 'DevOps',
      'data-science': 'Data Science',
      'sales': 'Sales',
      'presentation': 'Presentation',
      'negotiation': 'Negotiation',
    };
    return skillDisplayNames[skill] || (skill ? skill.toUpperCase() : 'General');
  }

  async handleScreenshotCapture() {
    if (!this.isReady) {
      logger.warn("Screenshot requested before application ready");
      return;
    }

    // Hide overlay briefly during capture so Vysper doesn't block problem text
    const overlayNames = ['main', 'llmResponse'];
    const visibleOverlays = overlayNames
      .map((name) => windowManager.getWindow(name))
      .filter((win) => win && !win.isDestroyed() && win.isVisible());

    try {
      visibleOverlays.forEach((win) => { try { win.hide(); } catch (_) {} });
      await new Promise((resolve) => setTimeout(resolve, 100));

      const { count, item } = await ocrService.captureAndBufferScreenshot();
      const statusMsg = `📸 Screenshots Queued: ${count} (Press Ctrl+Enter to Solve)`;
      logger.info('Screenshot captured and queued (no auto-submit)', { count });

      windowManager.broadcastToAllWindows("screenshot-buffered", {
        count,
        message: statusMsg,
        timestamp: new Date().toISOString(),
        item,
      });
      windowManager.broadcastToAllWindows("screenshot-queue-updated", { count, message: statusMsg });
      windowManager.broadcastToAllWindows("speech-status", { status: statusMsg });
      return { count, item };
    } catch (error) {
      logger.error("Failed to capture and buffer screenshot", { error: error.message });
      windowManager.broadcastToAllWindows("ocr-error", { error: error.message });
      windowManager.broadcastToAllWindows("speech-status", { status: `Screenshot capture failed: ${error.message}` });
      throw error;
    } finally {
      // Restore overlays after capture
      visibleOverlays.forEach((win) => {
        try {
          if (typeof windowManager.showOnCurrentDesktop === 'function') windowManager.showOnCurrentDesktop(win);
          else win.showInactive ? win.showInactive() : win.show();
        } catch (_) {}
      });
    }
  }

  clearScreenshotQueue(reason = 'manual') {
    const count = ocrService.clearScreenshotBuffer();
    const statusMsg = `📸 Screenshots Queued: 0`;
    windowManager.broadcastToAllWindows("screenshot-buffer-cleared", { count, reason });
    windowManager.broadcastToAllWindows("screenshot-queue-updated", { count: 0, message: statusMsg, reason });
    windowManager.broadcastToAllWindows("speech-status", { status: reason === 'shortcut' ? 'Screenshot queue cleared' : statusMsg });
    logger.info("Screenshot queue cleared", { clearedScreenshots: count, reason });
    return { count, success: true };
  }

  async submitScreenshotBuffer() {
    const bufferedItems = ocrService.getScreenshotBuffer();
    if (!bufferedItems || bufferedItems.length === 0) {
      logger.debug("Screenshot buffer is empty, nothing to submit");
      windowManager.broadcastToAllWindows("screenshot-queue-updated", { count: 0, message: "📸 Screenshots Queued: 0" });
      return;
    }

    // Clear buffer immediately so rapid successive hotkeys do not clash
    ocrService.clearScreenshotBuffer();
    windowManager.broadcastToAllWindows("screenshot-queue-updated", { count: 0, message: "📸 Screenshots Queued: 0" });

    const startTime = Date.now();
    const count = bufferedItems.length;
    const currentSkill = this.activeSkill || 'dsa';
    logger.info(`Submitting ${count} queued screenshot(s) together to Gemini`, { skill: currentSkill });

    try {
      windowManager.showLLMLoading();
      windowManager.broadcastToAllWindows("screenshot-submitting", { count });
      windowManager.broadcastToAllWindows("speech-status", { status: `Analyzing ${count} screenshot(s)...` });

      // Extract queued image buffers for a single multimodal request
      const queuedBuffers = bufferedItems.map(item => {
        if (Buffer.isBuffer(item?.buffer)) return item.buffer;
        if (item?.buffer && item.buffer.type === 'Buffer' && Array.isArray(item.buffer.data)) {
          return Buffer.from(item.buffer.data);
        }
        const cleanBase64 = (item?.rawBase64 || item?.imageBase64 || '').replace(/^data:image\/[a-zA-Z0-9.+]+;base64,/, '').trim();
        return cleanBase64 ? Buffer.from(cleanBase64, 'base64') : null;
      }).filter(Boolean);

      const combinedText = bufferedItems
        .map((item, idx) => item.text ? `[Image ${idx + 1} Captured Text]:\n${item.text}` : '')
        .filter(Boolean)
        .join('\n\n');

      sessionManager.addOCREvent(combinedText || `Captured ${count} stacked screenshots`, {
        processingTime: Date.now() - startTime,
        source: 'screenshot_buffer',
        imageCount: count
      });

      const overlayWindow = windowManager.getWindow('llmResponse');

      // New question: clear main overlay + reset chat active answer target (chat history remains append-only)
      if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.webContents) {
        overlayWindow.webContents.send('clear-response-panel');
      }
      let accumulatedResponse = '';
      let isFirst = true;

      // Send ALL queued screenshots together in one streamFromScreenshots(...) call
      const stream = await llmService.streamFromScreenshots(queuedBuffers, currentSkill);
      for await (const chunk of stream) {
        const token = typeof chunk?.text === 'function' ? chunk.text() : (chunk?.text || chunk || '');
        if (!token) continue;
        accumulatedResponse += token;

        if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.webContents) {
          overlayWindow.webContents.send('stream-llm-token', token);
        }
        windowManager.streamLLMChunk(token, isFirst, accumulatedResponse, { skill: currentSkill, imageCount: count });
        isFirst = false;
      }

      const finalResponse = accumulatedResponse.trim();
      const needsProgrammingLanguage = ['programming', 'dsa', 'devops', 'system-design', 'data-science'].includes(currentSkill);

      sessionManager.addModelResponse(finalResponse, {
        skill: currentSkill,
        multiScreenshotCount: count
      });

      windowManager.showLLMResponse(finalResponse, {
        skill: currentSkill,
        programmingLanguage: needsProgrammingLanguage ? this.codingLanguage : 'not applicable',
        imageCount: count
      });

      this.broadcastLLMSuccess({ response: finalResponse, metadata: { skill: currentSkill, imageCount: count } });
      windowManager.broadcastToAllWindows("speech-status", { status: `Response ready (${count} images)` });
      logger.info("Queued multi-screenshot response completed", { count, skill: currentSkill, responseLength: finalResponse.length });
      return { success: true, count, response: finalResponse };
    } catch (error) {
      logger.error("Multi-screenshot LLM processing failed", {
        error: error.message,
        count
      });

      windowManager.showLLMResponse(
        `Gemini request failed for ${count} screenshots: ${error.message}`,
        {
          skill: this.activeSkill,
          usedFallback: true
        }
      );


      sessionManager.addConversationEvent({
        role: 'system',
        content: `Multi-screenshot LLM processing failed: ${error.message}`,
        action: 'llm_error',
        metadata: {
          error: error.message,
          skill: this.activeSkill
        }
      });

      this.broadcastLLMError(error.message);
      return { success: false, error: error.message, count };
    }
  }

  clearScreenshotBufferAndSession() {
    const count = ocrService.clearScreenshotBuffer();
    try {
      sessionManager.clear();
      windowManager.broadcastToAllWindows("session-cleared");
      windowManager.broadcastToAllWindows("screenshot-buffer-cleared", { count });
      windowManager.broadcastToAllWindows("screenshot-queue-updated", { count: 0, message: "📸 Screenshots Queued: 0" });
      windowManager.broadcastToAllWindows("speech-status", { status: "Screenshot buffer & session cleared" });
      logger.info("Screenshot buffer and session memory cleared via shortcut", { clearedScreenshots: count });
    } catch (error) {
      logger.error("Error clearing session memory and screenshot buffer:", error);
    }
  }

  async triggerScreenshotOCR() {
    if (!this.isReady) {
      logger.warn("Screenshot requested before application ready");
      return;
    }

    const startTime = Date.now();

    try {
      windowManager.showLLMLoading();

      const ocrResult = await ocrService.captureAndProcess();
      const hasImage = !!ocrResult.imageBase64;
      const hasText = !!(ocrResult.text && ocrResult.text.trim().length > 0);

      if (!hasText && !hasImage) {
        windowManager.hideLLMResponse();
        this.broadcastOCRError("No text found in screenshot");
        return;
      }

      if (hasText || hasImage) {
        sessionManager.addOCREvent(ocrResult.text || 'High-resolution screenshot captured (Vision mode)', {
          processingTime: ocrResult.metadata?.processingTime,
          source: 'screenshot'
        });
        this.broadcastOCRSuccess(ocrResult);
      }

      const sessionHistory = sessionManager.getOptimizedHistory();
      const skillsRequiringProgrammingLanguage = ['programming', 'dsa', 'devops', 'system-design', 'data-science'];
      const needsProgrammingLanguage = skillsRequiringProgrammingLanguage.includes(this.activeSkill);
      const skillDisplayName = this.getSkillDisplayName(this.activeSkill);

      const skillContext = {
        skill: this.activeSkill,
        skillName: skillDisplayName,
        text: ocrResult.text || '',
        sessionMemory: sessionHistory.recent,
        programmingLanguage: needsProgrammingLanguage ? this.codingLanguage : null
      };

      await this.processWithLLM(ocrResult.text || '', sessionHistory, ocrResult.imageBase64, skillContext);
    } catch (error) {
      logger.error("Screenshot OCR process failed", {
        error: error.message,
        duration: Date.now() - startTime,
      });

      windowManager.hideLLMResponse();
      this.broadcastOCRError(error.message);
      
      sessionManager.addConversationEvent({
        role: 'system',
        content: `Screenshot OCR failed: ${error.message}`,
        action: 'ocr_error',
        metadata: {
          error: error.message
        }
      });
    }
  }

  async processWithLLM(text, sessionHistory, imageBase64 = null, skillContext = null) {
    try {
      const skillsRequiringProgrammingLanguage = ['programming', 'dsa', 'devops', 'system-design', 'data-science'];
      const needsProgrammingLanguage = skillsRequiringProgrammingLanguage.includes(this.activeSkill);
      const skillDisplayName = this.getSkillDisplayName(this.activeSkill);

      const resolvedContext = skillContext || {
        skill: this.activeSkill,
        skillName: skillDisplayName,
        text,
        sessionMemory: sessionHistory.recent,
        programmingLanguage: needsProgrammingLanguage ? this.codingLanguage : null
      };

      const overlayWindow = windowManager.getWindow('llmResponse');

      // Clear both windows prior to generating
      if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.webContents) {
        overlayWindow.webContents.send('clear-response-panel');
      }
      const llmResult = await llmService.generateResponse(
        imageBase64,
        resolvedContext,
        (token) => {
          if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.webContents) {
            overlayWindow.webContents.send('stream-llm-token', token);
          }
        }
      );

      logger.info("LLM processing completed, showing response", {
        responseLength: llmResult.response.length,
        skill: this.activeSkill,
        programmingLanguage: needsProgrammingLanguage ? this.codingLanguage : 'not applicable',
        processingTime: llmResult.metadata.processingTime,
        responsePreview: llmResult.response.substring(0, 200) + "...",
      });

      // Add LLM response to session memory
      sessionManager.addModelResponse(llmResult.response, {
        skill: this.activeSkill,
        processingTime: llmResult.metadata.processingTime,
        usedFallback: llmResult.metadata.usedFallback,
      });

      windowManager.showLLMResponse(llmResult.response, {
        skill: this.activeSkill,
        processingTime: llmResult.metadata.processingTime,
        usedFallback: llmResult.metadata.usedFallback,
      });

      this.broadcastLLMSuccess(llmResult);
    } catch (error) {
      logger.error("LLM processing failed", {
        error: error.message,
        skill: this.activeSkill,
      });

      windowManager.showLLMResponse(
        `Gemini request failed: ${error.message}`,
        {
          skill: this.activeSkill,
          usedFallback: true,
        }
      );

      sessionManager.addConversationEvent({
        role: 'system',
        content: `LLM processing failed: ${error.message}`,
        action: 'llm_error',
        metadata: {
          error: error.message,
          skill: this.activeSkill
        }
      });

      this.broadcastLLMError(error.message);
    }
  }

  async processTranscriptionWithLLM(text, sessionHistory, targetSkill = null) {
    try {
      // Validate input text
      if (!text || typeof text !== 'string' || text.trim().length === 0) {
        logger.warn("Skipping LLM processing for empty or invalid transcription", {
          textType: typeof text,
          textLength: text ? text.length : 0
        });
        return;
      }

      const cleanText = text.trim();
      if (cleanText.length < 2) {
        logger.debug("Skipping LLM processing for very short transcription", {
          text: cleanText
        });
        return;
      }

      // Deduplicate rapid identical submissions (within 3 seconds)
      if (
        this.lastProcessedTranscription === cleanText &&
        Date.now() - (this.lastProcessedTime || 0) < 3000
      ) {
        logger.debug("Skipping duplicate transcription processing", { text: cleanText });
        return;
      }
      this.lastProcessedTranscription = cleanText;
      this.lastProcessedTime = Date.now();

      const effectiveSkill = targetSkill || this.activeSkill;

      logger.info("Processing transcription with intelligent LLM response", {
        skill: effectiveSkill,
        textLength: cleanText.length,
        textPreview: cleanText.substring(0, 100) + "..."
      });

      // 1. Immediately show loading on the overlay window
      windowManager.showLLMLoading();

      // Check if current skill needs programming language context
      const skillsRequiringProgrammingLanguage = ['programming', 'dsa', 'devops', 'system-design', 'data-science'];
      const needsProgrammingLanguage = skillsRequiringProgrammingLanguage.includes(effectiveSkill);
      const skillDisplayName = this.getSkillDisplayName(effectiveSkill);

      const skillContext = {
        skill: effectiveSkill,
        skillName: skillDisplayName,
        text: cleanText,
        sessionMemory: sessionHistory ? sessionHistory.recent : [],
        programmingLanguage: needsProgrammingLanguage ? this.codingLanguage : null
      };

      // 2. Call generateResponse(cleanText, skillContext) with streaming
      let accumulatedResponse = '';

      const llmResult = await llmService.generateResponse(
        cleanText,
        skillContext,
        (chunk, isFirst, fullText) => {
          accumulatedResponse = fullText;
          windowManager.streamLLMChunk(chunk, isFirst, fullText, { skill: effectiveSkill });
        }
      );

      const finalResponse = llmResult?.response || accumulatedResponse;

      // Add LLM response to session memory
      sessionManager.addModelResponse(finalResponse, {
        skill: effectiveSkill,
        processingTime: llmResult.metadata ? llmResult.metadata.processingTime : 0,
        usedFallback: llmResult.metadata ? llmResult.metadata.usedFallback : false,
        isTranscriptionResponse: true
      });

      // Send response to chat windows
      this.broadcastTranscriptionLLMResponse({
        response: finalResponse,
        metadata: {
          skill: effectiveSkill,
          processingTime: llmResult.metadata ? llmResult.metadata.processingTime : 0,
          usedFallback: llmResult.metadata ? llmResult.metadata.usedFallback : false,
          isTranscriptionResponse: true
        }
      });

      // Also display directly on the main overlay window (llmResponse)
      windowManager.showLLMResponse(finalResponse, {
        skill: effectiveSkill,
        programmingLanguage: needsProgrammingLanguage ? this.codingLanguage : 'not applicable',
        processingTime: llmResult.metadata ? llmResult.metadata.processingTime : 0
      });
      this.broadcastLLMSuccess({ response: finalResponse, metadata: llmResult.metadata });

      logger.info("Transcription LLM response completed and displayed on overlay", {
        responseLength: finalResponse.length,
        skill: effectiveSkill,
        programmingLanguage: needsProgrammingLanguage ? this.codingLanguage : 'not applicable',
        processingTime: llmResult.metadata ? llmResult.metadata.processingTime : 0
      });

    } catch (error) {
      logger.error("Transcription LLM processing failed", {
        error: error.message,
        errorStack: error.stack,
        skill: targetSkill || this.activeSkill,
        text: text ? text.substring(0, 100) : 'undefined'
      });

      // Try to provide a fallback response
      try {
        const effectiveSkill = targetSkill || this.activeSkill;
        const fallbackResult = llmService.generateIntelligentFallbackResponse(text, effectiveSkill);
        
        sessionManager.addModelResponse(fallbackResult.response, {
          skill: effectiveSkill,
          processingTime: fallbackResult.metadata ? fallbackResult.metadata.processingTime : 0,
          usedFallback: true,
          isTranscriptionResponse: true,
          fallbackReason: error.message
        });

        this.broadcastTranscriptionLLMResponse(fallbackResult);
        windowManager.showLLMResponse(fallbackResult.response, {
          skill: effectiveSkill,
          usedFallback: true
        });
        this.broadcastLLMSuccess(fallbackResult);
        
        logger.info("Used fallback response for transcription", {
          skill: effectiveSkill,
          fallbackResponse: fallbackResult.response
        });
        
      } catch (fallbackError) {
        logger.error("Fallback response also failed", {
          fallbackError: fallbackError.message
        });

        sessionManager.addConversationEvent({
          role: 'system',
          content: `Transcription LLM processing failed: ${error.message}`,
          action: 'transcription_llm_error',
          metadata: {
            error: error.message,
            skill: this.activeSkill
          }
        });
      }
    }
  }

  async processAudioWithLLM(audioBase64, mimeType = 'audio/webm', targetSkill = null) {
    try {
      if (!audioBase64 || audioBase64.length === 0) {
        logger.warn("Skipping single-pass audio processing for empty audio chunk");
        return;
      }

      const effectiveSkill = targetSkill || this.activeSkill || 'dsa';
      logger.info("Processing audio with single-pass Gemini streaming", {
        skill: effectiveSkill,
        audioLength: audioBase64.length,
        mimeType
      });

      // 1. Immediately show loading on the overlay window and chat status
      windowManager.showLLMLoading();
      windowManager.broadcastToAllWindows('speech-status', { status: 'Generating AI answer...' });

      let accumulatedResponse = '';

      // 2. Call single-pass generateAnswerFromAudio with real-time streaming
      const result = await llmService.generateAnswerFromAudio(
        { audioBase64, mimeType },
        effectiveSkill,
        (chunk, isFirst, fullText) => {
          accumulatedResponse = fullText;
          windowManager.streamLLMChunk(chunk, isFirst, fullText, { skill: effectiveSkill });
        }
      );

      const finalResponse = result?.response || accumulatedResponse;

      // 3. Add to session memory and broadcast
      sessionManager.addModelResponse(finalResponse, {
        skill: effectiveSkill,
        isAudioResponse: true
      });

      this.broadcastTranscriptionLLMResponse({
        response: finalResponse,
        metadata: { skill: effectiveSkill, isAudioResponse: true }
      });

      windowManager.showLLMResponse(finalResponse, {
        skill: effectiveSkill
      });
      this.broadcastLLMSuccess({ response: finalResponse, metadata: { skill: effectiveSkill } });

      windowManager.broadcastToAllWindows('speech-status', { status: 'Listening for speech...' });

      logger.info("Single-pass audio response completed and displayed", {
        responseLength: finalResponse.length,
        skill: effectiveSkill
      });
    } catch (error) {
      logger.error("Single-pass audio processing failed", {
        error: error.message,
        stack: error.stack,
        skill: targetSkill || this.activeSkill
      });

      windowManager.broadcastToAllWindows('speech-status', { status: 'Speech error: ' + error.message });

      try {
        const effectiveSkill = targetSkill || this.activeSkill || 'dsa';
        const fallbackResult = llmService.generateIntelligentFallbackResponse("Audio question", effectiveSkill);
        sessionManager.addModelResponse(fallbackResult.response, {
          skill: effectiveSkill,
          usedFallback: true,
          isAudioResponse: true,
          fallbackReason: error.message
        });

        this.broadcastTranscriptionLLMResponse(fallbackResult);
        windowManager.showLLMResponse(fallbackResult.response, {
          skill: effectiveSkill,
          usedFallback: true
        });
      } catch (fbErr) {
        logger.error("Fallback response failed", { error: fbErr.message });
      }
    }
  }

  broadcastOCRSuccess(ocrResult) {
    windowManager.broadcastToAllWindows("ocr-completed", {
      text: ocrResult.text,
      metadata: ocrResult.metadata,
    });
  }

  broadcastOCRError(errorMessage) {
    windowManager.broadcastToAllWindows("ocr-error", {
      error: errorMessage,
      timestamp: new Date().toISOString(),
    });
  }

  broadcastLLMSuccess(llmResult) {
    const broadcastData = {
      response: llmResult.response,
      metadata: llmResult.metadata,
      skill: this.activeSkill, // Add the current active skill to the top level
    };

    logger.info("Broadcasting LLM success to all windows", {
      responseLength: llmResult.response.length,
      skill: this.activeSkill,
      dataKeys: Object.keys(broadcastData),
      responsePreview: llmResult.response.substring(0, 100) + "...",
    });

    windowManager.broadcastToAllWindows("llm-response", broadcastData);
  }

  broadcastLLMError(errorMessage) {
    windowManager.broadcastToAllWindows("llm-error", {
      error: errorMessage,
      timestamp: new Date().toISOString(),
    });
  }

  broadcastTranscriptionLLMResponse(llmResult) {
    const broadcastData = {
      response: llmResult.response,
      metadata: llmResult.metadata,
      skill: this.activeSkill,
      isTranscriptionResponse: true
    };

    logger.info("Broadcasting transcription LLM response to all windows", {
      responseLength: llmResult.response.length,
      skill: this.activeSkill,
      responsePreview: llmResult.response.substring(0, 100) + "..."
    });

    windowManager.broadcastToAllWindows("transcription-llm-response", broadcastData);
  }

  onWindowAllClosed() {
    if (process.platform !== "darwin") {
      app.quit();
    }
  }

  onActivate() {
    if (!this.isReady) {
      this.onAppReady();
    } else {
      // When app is activated, ensure windows appear on current desktop
      const overlayWindow = windowManager.getWindow('llmResponse');
      if (overlayWindow && overlayWindow.isVisible()) {
        windowManager.showOnCurrentDesktop(overlayWindow);
      }

      // Also handle other visible windows
      windowManager.windows.forEach((window, type) => {
        if (window.isVisible()) {
          windowManager.showOnCurrentDesktop(window);
        }
      });

      logger.debug("App activated - ensured windows appear on current desktop");
    }
  }

  onWillQuit() {
    globalShortcut.unregisterAll();
    windowManager.destroyAllWindows();

    const sessionStats = sessionManager.getMemoryUsage();
    logger.info("Application shutting down", {
      sessionEvents: sessionStats.eventCount,
      sessionSize: sessionStats.approximateSize,
    });
  }

  _defaultProfile() {
    return {
      version: 1,
      activeResumeId: '',
      resumes: [],
      companyContext: {
        company: '',
        role: '',
        location: '',
        jobDescription: '',
      },
      apiKeys: {
        primary: '',
        backup2: '',
        backup3: '',
      },
    };
  }

  _getProfilePath() {
    if (this.profilePath) return this.profilePath;
    const path = require('path');
    this.profilePath = path.join(app.getPath('userData'), 'vysper-profile.json');
    return this.profilePath;
  }

  _normalizeProfile(raw) {
    const base = this._defaultProfile();
    const p = raw && typeof raw === 'object' ? raw : {};
    const ctx = p.companyContext && typeof p.companyContext === 'object' ? p.companyContext : {};
    const keys = p.apiKeys && typeof p.apiKeys === 'object' ? p.apiKeys : {};
    const resumes = Array.isArray(p.resumes) ? p.resumes.filter(r => r && typeof r === 'object').map((r, i) => ({
      id: String(r.id || `resume_${Date.now()}_${i}`),
      name: String(r.name || `Resume ${i + 1}`).slice(0, 120),
      fileName: String(r.fileName || '').slice(0, 200),
      text: String(r.text || '').slice(0, 50000),
      updatedAt: r.updatedAt || new Date().toISOString(),
    })) : [];
    const activeResumeId = resumes.some(r => r.id === p.activeResumeId) ? p.activeResumeId : (resumes[0]?.id || '');
    return {
      ...base,
      activeResumeId,
      resumes,
      companyContext: {
        company: String(ctx.company || '').slice(0, 120),
        role: String(ctx.role || '').slice(0, 120),
        location: String(ctx.location || '').slice(0, 120),
        jobDescription: String(ctx.jobDescription || ctx.jobNotes || '').slice(0, 8000),
      },
      apiKeys: {
        primary: String(keys.primary || keys.GEMINI_API_KEY_1 || '').trim(),
        backup2: String(keys.backup2 || keys.GEMINI_API_KEY_2 || '').trim(),
        backup3: String(keys.backup3 || keys.GEMINI_API_KEY_3 || '').trim(),
      },
    };
  }

  _loadProfile() {
    try {
      const fs = require('fs');
      const p = this._getProfilePath();
      if (fs.existsSync(p)) {
        const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
        this.profile = this._normalizeProfile(raw);
      } else {
        this.profile = this._defaultProfile();
      }
    } catch (e) {
      logger.warn('Failed to load profile, using defaults', { error: e.message });
      this.profile = this._defaultProfile();
    }
    return this.profile;
  }

  _saveProfile(profile = this.profile) {
    this.profile = this._normalizeProfile(profile);
    const fs = require('fs');
    const p = this._getProfilePath();
    fs.mkdirSync(require('path').dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(this.profile, null, 2), 'utf8');
    return this.profile;
  }

  _getActiveResume() {
    const p = this.profile || this._defaultProfile();
    return p.resumes.find(r => r.id === p.activeResumeId) || null;
  }

  _buildInterviewContextFromProfile(profile = this.profile) {
    const p = this._normalizeProfile(profile);
    const activeResumeObj = (p.resumes || []).find(r => r.id === p.activeResumeId) || (p.resumes || [])[0] || null;
    const resumeText = activeResumeObj?.text || activeResumeObj?.content || p.resumeText || '';
    return {
      resumeText,
      resumeName: activeResumeObj?.name || '',
      company: p.companyContext?.company || p.company || '',
      role: p.companyContext?.role || p.role || '',
      location: p.companyContext?.location || p.location || '',
      notes: p.companyContext?.jobDescription || p.companyContext?.jobNotes || p.notes || '',
      jobDescription: p.companyContext?.jobDescription || p.companyContext?.jobNotes || p.notes || '',
    };
  }

  _applyProfileToRuntime(profile = this.profile) {
    const p = this._normalizeProfile(profile);
    this.profile = p;
    // Apply API keys to config/runtime (dashboard replaces .env)
    try {
      const { setApiKeys } = require('./src/config/config');
      const keys = [p.apiKeys.primary, p.apiKeys.backup2, p.apiKeys.backup3].filter(Boolean);
      if (keys.length) {
        setApiKeys(keys);
        llmService.initializeClient(keys[0]);
      }
    } catch (e) {
      logger.warn('Failed to apply profile API keys', { error: e.message });
    }
    // Pre-compile and cache interview context in LLM service for low-latency injection
    try {
      const ctx = this._buildInterviewContextFromProfile(p);
      if (llmService && typeof llmService.setInterviewContext === 'function') {
        llmService.setInterviewContext(ctx);
      }
      console.log(`[Context Active] Resume: ${ctx.resumeName || '(none)'} (${String(ctx.resumeText || '').length} chars) | Company: ${ctx.company || '(none)'} | Role: ${ctx.role || '(none)'}`);
    } catch (e) {
      logger.warn('Failed to apply interview context', { error: e.message });
    }
    return this.getDashboardState();
  }

  getDashboardState() {
    const p = this._normalizeProfile(this.profile || this._defaultProfile());
    const activeResume = p.resumes.find(r => r.id === p.activeResumeId) || null;
    const masked = (k) => {
      const s = String(k || '');
      if (!s) return '';
      return `${'*'.repeat(Math.max(0, s.length - 4))}${s.slice(-4)}`;
    };
    return {
      profile: {
        activeResumeId: p.activeResumeId,
        resumes: p.resumes.map(r => ({ id: r.id, name: r.name, fileName: r.fileName, updatedAt: r.updatedAt, textChars: (r.text || '').length })),
        companyContext: { ...p.companyContext },
        apiKeys: {
          primary: p.apiKeys.primary,
          backup2: p.apiKeys.backup2,
          backup3: p.apiKeys.backup3,
          primaryMasked: masked(p.apiKeys.primary),
          backup2Masked: masked(p.apiKeys.backup2),
          backup3Masked: masked(p.apiKeys.backup3),
        },
      },
      activeResume: activeResume ? { id: activeResume.id, name: activeResume.name, fileName: activeResume.fileName } : null,
      interviewContext: this._buildInterviewContextFromProfile(p),
      llmStats: (() => { try { return llmService.getStats ? llmService.getStats() : {}; } catch (_) { return {}; } })(),
    };
  }

  async _parseResumeFile(filePath) {
    const fs = require('fs');
    const path = require('path');
    const ext = path.extname(filePath || '').toLowerCase();
    const buf = fs.readFileSync(filePath);
    if (ext === '.txt' || ext === '.md') {
      return buf.toString('utf8');
    }
    if (ext === '.pdf') {
      try {
        const pdfParse = require('pdf-parse');
        const data = await pdfParse(buf);
        return String(data?.text || '').trim();
      } catch (e) {
        throw new Error(`PDF parse failed. Ensure pdf-parse is installed. ${e.message}`);
      }
    }
    if (ext === '.docx') {
      try {
        const mammoth = require('mammoth');
        const result = await mammoth.extractRawText({ buffer: buf });
        return String(result?.value || '').trim();
      } catch (e) {
        throw new Error(`DOCX parse failed. Ensure mammoth is installed. ${e.message}`);
      }
    }
    throw new Error('Unsupported resume format. Use .pdf, .docx, or .txt');
  }

  setupDashboardIPC() {
    const { dialog } = require('electron');
    const safeHandle = (channel, fn) => {
      try { ipcMain.removeHandler(channel); } catch (_) {}
      ipcMain.handle(channel, fn);
    };

    safeHandle('dashboard-open', async () => { windowManager.showDashboardWindow(); return { success: true }; });
    safeHandle('dashboard-get-state', async () => this.getDashboardState());
    safeHandle('dashboard-save-api-keys', async (_e, keys = {}) => {
      const p = this._normalizeProfile(this.profile);
      p.apiKeys = {
        primary: String(keys.primary || keys.GEMINI_API_KEY_1 || p.apiKeys.primary || '').trim(),
        backup2: String(keys.backup2 || keys.GEMINI_API_KEY_2 || p.apiKeys.backup2 || '').trim(),
        backup3: String(keys.backup3 || keys.GEMINI_API_KEY_3 || p.apiKeys.backup3 || '').trim(),
      };
      this._saveProfile(p);
      this._applyProfileToRuntime(p);
      return { success: true, state: this.getDashboardState() };
    });
    const saveCompanyContext = async (_e, ctx = {}) => {
      const p = this._normalizeProfile(this.profile);
      p.companyContext = {
        company: String(ctx.company || ctx.targetCompany || '').slice(0, 120),
        role: String(ctx.role || ctx.targetRole || '').slice(0, 120),
        location: String(ctx.location || ctx.targetLocation || '').slice(0, 120),
        jobDescription: String(ctx.jobDescription || ctx.jobNotes || ctx.techStackNotes || '').slice(0, 8000),
      };
      this._saveProfile(p);
      this._applyProfileToRuntime(p);
      windowManager.broadcastToAllWindows('interview-context-updated', this._buildInterviewContextFromProfile(p));
      return { success: true, state: this.getDashboardState() };
    };
    safeHandle('dashboard-save-company-context', saveCompanyContext);
    safeHandle('update-interview-context', saveCompanyContext);
    safeHandle('dashboard-upload-resume', async (_e, payload = {}) => {
      const fs = require('fs');
      const path = require('path');
      let filePath = payload.filePath;
      if (!filePath) {
        const res = await dialog.showOpenDialog({
          properties: ['openFile'],
          filters: [{ name: 'Resumes', extensions: ['pdf', 'docx', 'txt', 'md'] }],
        });
        if (res.canceled || !res.filePaths?.[0]) return { success: false, canceled: true };
        filePath = res.filePaths[0];
      }
      const text = await this._parseResumeFile(filePath);
      const trimmed = String(text || '').replace(/\r\n/g, '\n').trim();
      if (!trimmed) throw new Error('Resume text was empty after parsing.');
      const p = this._normalizeProfile(this.profile);
      const name = String(payload.name || path.basename(filePath, path.extname(filePath))).slice(0, 120);
      const resume = {
        id: `resume_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        name,
        fileName: path.basename(filePath),
        text: trimmed.slice(0, 50000),
        updatedAt: new Date().toISOString(),
      };
      p.resumes.push(resume);
      if (payload.setActive !== false) p.activeResumeId = resume.id;
      this._saveProfile(p);
      this._applyProfileToRuntime(p);
      return { success: true, state: this.getDashboardState(), resumeId: resume.id };
    });
    safeHandle('dashboard-set-active-resume', async (_e, resumeId) => {
      const p = this._normalizeProfile(this.profile);
      if (!p.resumes.some(r => r.id === resumeId)) throw new Error('Resume not found');
      p.activeResumeId = resumeId;
      this._saveProfile(p);
      this._applyProfileToRuntime(p);
      return { success: true, state: this.getDashboardState() };
    });
    safeHandle('dashboard-delete-resume', async (_e, resumeId) => {
      const p = this._normalizeProfile(this.profile);
      p.resumes = p.resumes.filter(r => r.id !== resumeId);
      if (p.activeResumeId === resumeId) p.activeResumeId = p.resumes[0]?.id || '';
      this._saveProfile(p);
      this._applyProfileToRuntime(p);
      return { success: true, state: this.getDashboardState() };
    });
    safeHandle('dashboard-launch-overlay', async () => {
      const win = windowManager.getWindow('llmResponse');
      if (win && !win.isDestroyed()) windowManager.showOnCurrentDesktop(win);
      const dash = windowManager.getWindow('dashboard');
      if (dash && !dash.isDestroyed()) dash.minimize();
      return { success: true };
    });
  }

  getSettings() {
    return {
      codingLanguage: this.codingLanguage || config.get('codingLanguage') || "javascript",
      activeSkill: this.activeSkill || config.get('activeSkill') || "dsa",
      appIcon: this.appIcon || config.get('appIcon') || "terminal",
      selectedIcon: this.appIcon || config.get('appIcon') || "terminal",
      geminiKey: process.env.GEMINI_API_KEY || config.get('gemini.apiKey') || "",
      azureKey: process.env.AZURE_SPEECH_KEY || config.get('speech.azure.key') || "",
      azureRegion: process.env.AZURE_SPEECH_REGION || config.get('speech.azure.region') || "",
      windowGap: config.get('windowGap') || (windowManager.getWindowGap ? windowManager.getWindowGap() : 20),
    };
  }

  saveSettings(settings) {
    try {
      if (settings.geminiKey) {
        config.set('gemini.apiKey', settings.geminiKey);
        llmService.updateApiKey(settings.geminiKey);
      }
      if (settings.azureKey) {
        process.env.AZURE_SPEECH_KEY = settings.azureKey;
        config.set('speech.azure.key', settings.azureKey);
      }
      if (settings.azureRegion) {
        process.env.AZURE_SPEECH_REGION = settings.azureRegion;
        config.set('speech.azure.region', settings.azureRegion);
      }
      if (settings.windowGap) {
        config.set('windowGap', settings.windowGap);
        if (windowManager.setWindowGap) {
          windowManager.setWindowGap(parseInt(settings.windowGap, 10));
        }
      }
      // Update application settings
      if (settings.codingLanguage) {
        this.codingLanguage = settings.codingLanguage;
        config.set('codingLanguage', settings.codingLanguage);
      }
      // Skills removed - ignore activeSkill setting
      if (settings.appIcon) {
        this.appIcon = settings.appIcon;
        config.set('appIcon', settings.appIcon);
      }

      // Handle icon change specifically
      if (settings.selectedIcon) {
        this.appIcon = settings.selectedIcon;
        config.set('appIcon', settings.selectedIcon);
        // Immediately update the app icon
        this.updateAppIcon(settings.selectedIcon);
      }

      // Persist settings to file or config
      this.persistSettings(settings);

      logger.info("Settings saved successfully", settings);
      return { success: true };
    } catch (error) {
      logger.error("Failed to save settings", { error: error.message });
      return { success: false, error: error.message };
    }
  }

  persistSettings(settings) {
    config.saveSettings(settings);
    logger.debug("Settings persisted to settings.json", settings);
  }

  updateAppIcon(iconKey) {
    try {
      const { app } = require("electron");
      const path = require("path");
      const fs = require("fs");

      // Icon mapping for available icons in assests/icons folder
      const iconPaths = {
        terminal: "assests/icons/terminal.png",
        activity: "assests/icons/activity.png",
        settings: "assests/icons/settings.png",
      };

      // App name mapping for stealth mode
      const appNames = {
        terminal: "Terminal ",
        activity: "Activity Monitor ",
        settings: "System Settings ",
      };

      const iconPath = iconPaths[iconKey];
      const appName = appNames[iconKey];

      if (!iconPath) {
        logger.error("Invalid icon key", { iconKey });
        return { success: false, error: "Invalid icon key" };
      }

      const fullIconPath = path.resolve(iconPath);

      if (!fs.existsSync(fullIconPath)) {
        logger.error("Icon file not found", {
          iconKey,
          iconPath: fullIconPath,
        });
        return { success: false, error: "Icon file not found" };
      }

      // Set app icon for dock/taskbar
      if (process.platform === "darwin") {
        // macOS - update dock icon
        app.dock.setIcon(fullIconPath);

        // Force dock refresh with multiple attempts
        setTimeout(() => {
          app.dock.setIcon(fullIconPath);
        }, 100);

        setTimeout(() => {
          app.dock.setIcon(fullIconPath);
        }, 500);
      } else {
        // Windows/Linux - update window icons
        windowManager.windows.forEach((window, type) => {
          if (window && !window.isDestroyed()) {
            window.setIcon(fullIconPath);
          }
        });
      }

      // Update app name for stealth mode
      this.updateAppName(appName, iconKey);

      logger.info("App icon and name updated successfully", {
        iconKey,
        appName,
        iconPath: fullIconPath,
        platform: process.platform,
        fileExists: fs.existsSync(fullIconPath),
      });

      this.appIcon = iconKey;
      return { success: true };
    } catch (error) {
      logger.error("Failed to update app icon", {
        error: error.message,
        stack: error.stack,
      });
      return { success: false, error: error.message };
    }
  }

  updateAppName(appName, iconKey) {
    try {
      const { app } = require("electron");

      // Force update process title for Activity Monitor stealth - CRITICAL
      process.title = appName;

      // Set app name in dock (macOS) - this affects the dock and Activity Monitor
      if (process.platform === "darwin") {
        // Multiple attempts to ensure the name sticks
        app.setName(appName);

        // Force update the bundle name for macOS stealth
        const { execSync } = require("child_process");
        try {
          // Update the app's Info.plist CFBundleName in memory
          if (process.mainModule && process.mainModule.filename) {
            const appPath = process.mainModule.filename;
            // Force set the bundle name directly
            process.env.CFBundleName = appName.trim();
          }
        } catch (e) {
          // Silently fail if we can't modify bundle info
        }

        // Clear dock badge and reset
        if (app.dock) {
          app.dock.setBadge("");
          // Force dock refresh
          setTimeout(() => {
            app.dock.setIcon(
              require("path").resolve(`assests/icons/${iconKey}.png`)
            );
          }, 50);
        }
      }

      // Set app user model ID for Windows taskbar grouping
      app.setAppUserModelId(`${appName.trim()}-${iconKey}`);

      // Update all window titles to match the new app name
      const windows = windowManager.windows;
      windows.forEach((window, type) => {
        if (window && !window.isDestroyed()) {
          // Use stealth name for all windows
          const stealthTitle = appName.trim();
          window.setTitle(stealthTitle);
        }
      });

      // Multiple force refreshes with increasing delays
      const refreshTimes = [50, 100, 200, 500];
      refreshTimes.forEach((delay) => {
        setTimeout(() => {
          process.title = appName;
          if (process.platform === "darwin") {
            app.setName(appName);
            // Force update bundle display name
            if (app.getName() !== appName) {
              app.setName(appName);
            }
          }
        }, delay);
      });

      logger.info("App name updated for stealth mode", {
        appName,
        processTitle: process.title,
        appGetName: app.getName(),
        iconKey,
        platform: process.platform,
      });
    } catch (error) {
      logger.error("Failed to update app name", { error: error.message });
    }
  }

  async runSystemDiagnostics() {
    try {
      const permCheck = DiagnosticsService.checkAudioPermissions();
      let apiCheck = await DiagnosticsService.testGeminiAPIStream(llmService);

      if (!apiCheck.success && llmService) {
        try {
          await DiagnosticsService.attemptLLMRepair(llmService);
          apiCheck = await DiagnosticsService.testGeminiAPIStream(llmService);
        } catch (e) {
          logger.warn('Diagnostics self-healing repair attempt failed', { error: e.message });
        }
      }

      const report = {
        permissions: permCheck,
        api: apiCheck,
        activeModel: (llmService && llmService.modelName) || config.DEFAULT_MODEL || (config.get && config.get('llm.gemini.model')) || 'gemini-3.8-flash',
        timestamp: new Date().toLocaleTimeString()
      };

      console.log('=== VYSPER SYSTEM DIAGNOSTICS REPORT ===', report);

      return report;
    } catch (error) {
      logger.error('Failed to run system diagnostics', { error: error.message });
      return null;
    }
  }
}

const appController = new ApplicationController();

// Forward/load src/main extensions
try {
  require('./src/main');
} catch (e) {
  logger.warn('Could not load src/main forwarder', { error: e.message });
}

module.exports = appController;

