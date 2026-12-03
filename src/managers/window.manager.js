const { BrowserWindow, screen, desktopCapturer } = require('electron');
const path = require('path');
const logger = require('../core/logger').createServiceLogger('WINDOW');
const config = require('../core/config');

class WindowManager {
  constructor() {
    this.windows = new Map();
    this.activeWindow = 'llmResponse';
    this.isInteractive = false;
    this.isVisible = false;
    this.currentDisplay = null;
    this.screenWatcher = null;
    this.desktopWatcher = null;
    this.lastActiveSpace = null;
    this.screenSharingWatcher = null;
    this.isScreenBeingShared = false;
    this.wasVisibleBeforeSharing = false;
    this.isInitialized = false;
    this.isInitializing = false;
    this.isRecording = false;
    
    // Add debouncing to prevent excessive operations
    this.lastEnforceTime = 0;
    this.enforceDebounceMs = 1000; // Only enforce once per second
    this.focusLocked = false; // Prevent focus loops
    
    // Window binding properties
    this.bindWindows = true; // Enable window binding by default
    this.windowGap = 10; // Small gap between windows
    this.boundWindowsPosition = { x: 0, y: 0 }; // Track position of bound windows
    
    this.windowConfigs = {
      llmResponse: {
        width: 840,
        height: 520,
        file: 'llm-response.html',
        title: 'AI Response',
        alwaysOnTop: true
      },
      dashboard: {
        width: 1120,
        height: 760,
        file: 'dashboard.html',
        title: 'Vysper Dashboard',
        frame: true,
        titleBarStyle: 'default',
        transparent: false,
        skipTaskbar: false,
        resizable: true,
        minimizable: true,
        maximizable: true,
        closable: true,
        alwaysOnTop: false,
        visibleOnAllWorkspaces: false,
        fullscreenable: false
      }
    };

    this.init();
  }

  init() {
    // ... existing initialization code ...
  }

  async initializeWindows() {
    if (this.isInitialized || this.isInitializing) {
      logger.warn('Windows already initialized or initializing');
      return;
    }

    this.isInitializing = true;
    logger.info('Initializing application windows');
    
    try {
      await this.createLLMResponseWindow();
      await this.createDashboardWindow({ show: true });
      
      this.setupWindowEventHandlers();
      this.setupScreenTracking();
      this.setupScreenSharingDetection();

      // Show main overlay by default (top control window removed)
      const llm = this.getWindow('llmResponse');
      if (llm && !llm.isDestroyed()) {
        this.showOnCurrentDesktop(llm, 'llmResponse');
        this.clampWindowToWorkArea(llm);
        try { llm.showInactive ? llm.showInactive() : llm.show(); } catch (_) { try { llm.show(); } catch (_) {} }
      }
      
      this.isInitialized = true;
      this.isInitializing = false;
      logger.info('All windows initialized successfully');
    } catch (error) {
      this.isInitializing = false;
      logger.error('Failed to initialize windows', { error: error.message });
      throw error;
    }
  }

  // Main top control window removed; llmResponse is the only overlay.

  async createLLMResponseWindow() {
    if (this.windows.has('llmResponse')) {
      return this.windows.get('llmResponse');
    }
    const window = await this.createWindow('llmResponse');
    this.windows.set('llmResponse', window);
    window.hide();
    return window;
  }

  async createDashboardWindow(options = {}) {
    const { show = false } = options || {};
    if (this.windows.has('dashboard')) {
      const existing = this.windows.get('dashboard');
      if (show && existing && !existing.isDestroyed()) {
        this.showDashboardWindow();
      }
      return existing;
    }
    const window = await this.createWindow('dashboard', false);
    this.windows.set('dashboard', window);
    if (show) {
      this.showDashboardWindow();
    } else {
      window.hide();
    }
    return window;
  }

  async createWindow(type, showOnCreate = false) {
    const windowConfig = this.windowConfigs[type];
    if (!windowConfig) {
      throw new Error(`Unknown window type: ${type}`);
    }

    const isDashboard = type === 'dashboard';
    // Base options
    const baseOptions = {
      width: windowConfig.width,
      height: windowConfig.height,
      webPreferences: {
        ...config.get('window.webPreferences'),
        preload: path.join(__dirname, '..', '..', 'preload.js'),
        nodeIntegration: false,
        contextIsolation: true,
        backgroundThrottling: false,
        devTools: true, // Enable DevTools for debugging
      },
      show: !!isDashboard, // Dashboard must be visibly shown on Windows packaged builds
      title: windowConfig.title,
      skipTaskbar: !isDashboard,
      alwaysOnTop: !isDashboard,
      visibleOnAllWorkspaces: !isDashboard,
      fullscreenable: !!windowConfig.fullscreenable,
      // Platform-specific always-on-top settings
      ...(!isDashboard && process.platform === 'darwin' && {
        level: 'floating' // Start with floating level for macOS
      })
    };

    // Type-specific window configurations
    let browserWindowOptions;
    
    if (type === 'llmResponse') {
      // LLM Response window - completely frameless, just content
      browserWindowOptions = {
        ...baseOptions,
        frame: false,
        titleBarStyle: 'hidden',
        transparent: true,
        backgroundColor: '#00000000',
        resizable: true,
        minimizable: false,
        maximizable: false,
        closable: false,
        hasShadow: false,
        thickFrame: false,
        ...(process.platform === 'darwin' && {
          titleBarStyle: 'hiddenInset',
          trafficLightPosition: { x: -100, y: -100 },
          type: 'panel',
          acceptFirstMouse: true
        }),
        level: process.platform === 'darwin' ? 'floating' : undefined,
      };
    } else if (type === 'dashboard') {
      // Dashboard - normal interactive configuration window
      browserWindowOptions = {
        ...baseOptions,
        minWidth: 900,
        minHeight: 640,
        frame: true,
        titleBarStyle: 'default',
        transparent: false,
        resizable: true,
        minimizable: true,
        maximizable: true,
        closable: true,
        hasShadow: true,
        skipTaskbar: false,
        alwaysOnTop: false,
        visibleOnAllWorkspaces: false,
        backgroundColor: '#0b0e14',
        autoHideMenuBar: true,
      };
    } else {
      // Other windows (skills)
      browserWindowOptions = {
        ...baseOptions,
        minWidth: config.get('window.minWidth'),
        minHeight: config.get('window.minHeight'),
        maxWidth: config.get('window.maxWidth'),
        maxHeight: config.get('window.maxHeight'),
        frame: true,
        titleBarStyle: 'default',
        transparent: false,
        resizable: true,
        minimizable: false,
        maximizable: true,
        closable: true,
        hasShadow: true,
        level: process.platform === 'darwin' ? 'floating' : undefined,
      };
    }

    // Windows-specific settings
    if (process.platform === 'win32') {
      browserWindowOptions = {
        ...browserWindowOptions,
        parent: null,
        modal: false,
        thickFrame: false,
      };
    }

    browserWindowOptions.kiosk = false;
    browserWindowOptions.simpleFullscreen = false;

    console.log('[BOOT] step WM:createWindow', { type, file: windowConfig.file });
    const window = new BrowserWindow(browserWindowOptions);

    window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
      console.error('[BOOT][WindowManager] did-fail-load', { type, errorCode, errorDescription, validatedURL });
      logger.error('Window failed to load', { type, errorCode, errorDescription, validatedURL });
    });
    window.webContents.on('did-finish-load', () => {
      console.log('[BOOT][WindowManager] did-finish-load', { type, url: window.webContents.getURL() });
      if (type === 'dashboard' && !window.isDestroyed()) {
        try { window.center(); window.show(); window.focus(); } catch (e) { console.error('[BOOT] dashboard show on did-finish-load failed', e); }
      }
      if (type === 'llmResponse' && !window.isDestroyed()) {
        try { window.showInactive ? window.showInactive() : window.show(); } catch (_) { try { window.show(); } catch (_) {} }
      }
    });

    // Load the HTML file (absolute path for packaged app reliability)
    const htmlPath = path.join(__dirname, '..', '..', windowConfig.file);
    console.log('[BOOT] step WM:loadFile:start', { type, htmlPath, exists: require('fs').existsSync(htmlPath) });
    await window.loadFile(htmlPath);
    console.log('[BOOT] step WM:loadFile:done', { type, htmlPath });

    // Position the window
    this.positionWindow(window, type);
    this.clampWindowToWorkArea(window);

    if (type === 'dashboard' && !window.isDestroyed()) {
      try { window.center(); window.show(); window.focus(); } catch (e) { console.error('[BOOT] dashboard post-load show failed', e); }
    }
    
    // Apply simplified stealth measures (skip dashboard - normal window)
    if (type !== 'dashboard') {
      this.applyStealthMeasures(window, type);
    }
    
    // Initialize interaction mode based on current state for overlay windows
    if (type !== 'dashboard') {
      if (type === 'llmResponse') {
        // Stealth default: click-through; renderer toggles on interactive-region hover
        window.setIgnoreMouseEvents(true, { forward: true });
      } else if (this.isInteractive) {
        window.setIgnoreMouseEvents(false);
      } else {
        window.setIgnoreMouseEvents(true, { forward: true });
      }
    }
    
    // Show window on current desktop if requested
    if (showOnCreate) {
      this.showOnCurrentDesktop(window);
    }

    logger.debug('Window created successfully', {
      type,
      title: windowConfig.title,
      dimensions: `${windowConfig.width}x${windowConfig.height}`,
      showOnCreate: showOnCreate
    });

    return window;
  }

  applyStealthMeasures(window, type) {
    if (type === 'dashboard') return;
    // Enhanced always-on-top enforcement for all platforms
    if (process.platform === 'darwin') {
      // macOS: Use native window level constants for maximum effectiveness
      try {
        // Try the most aggressive levels first
        const levels = [
          'screen-saver',    // Highest level
          'pop-up-menu',     // Menu level
          'modal-panel',     // Modal panel level
          'floating',        // Floating level
          'normal'           // Fallback to normal with alwaysOnTop
        ];
        
        let levelSet = false;
        for (const level of levels) {
          try {
            window.setAlwaysOnTop(true, level, 1);
            levelSet = true;
            logger.debug(`Successfully set always-on-top with level: ${level}`, { type });
            break;
          } catch (levelError) {
            logger.debug(`Failed to set level: ${level}`, { error: levelError.message });
          }
        }
        
        if (!levelSet) {
          // Final fallback
          window.setAlwaysOnTop(true);
        }
        
        // Additional macOS-specific enforcement
        setTimeout(() => {
          if (!window.isDestroyed()) {
            try {
              // Force re-application of always-on-top
              window.setAlwaysOnTop(false);
              setTimeout(() => {
                if (!window.isDestroyed()) {
                  window.setAlwaysOnTop(true, 'floating', 1);
                }
              }, 50);
            } catch (error) {
              logger.warn('Error in macOS re-enforcement', { error: error.message });
            }
          }
        }, 200);
        
      } catch (error) {
        logger.warn('Error setting always-on-top for macOS', { error: error.message });
        // Absolute fallback
        window.setAlwaysOnTop(true);
      }
    } else if (process.platform === 'win32') {
      // Windows: Multiple enforcement attempts
      window.setAlwaysOnTop(true);
      
      setTimeout(() => {
        if (!window.isDestroyed()) {
          window.setAlwaysOnTop(true);
        }
      }, 100);
      
      setTimeout(() => {
        if (!window.isDestroyed()) {
          window.setAlwaysOnTop(true);
        }
      }, 500);
      
    } else {
      // Linux and other platforms
      window.setAlwaysOnTop(true);
      
      setTimeout(() => {
        if (!window.isDestroyed()) {
          window.setAlwaysOnTop(true);
        }
      }, 100);
    }

    // Ensure window appears on all workspaces/desktops initially
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    
    // Hide from taskbar to maintain stealth
    window.setSkipTaskbar(true);
    
    // Make window undetectable by screen capture (if supported)
    try {
      window.setContentProtection(true);
    } catch (error) {
      logger.debug('Content protection not supported on this platform');
    }
    
    // More aggressive event listeners to maintain always-on-top behavior
    const enforceAlwaysOnTop = () => {
      if (!window.isDestroyed()) {
        try {
          if (process.platform === 'darwin') {
            // Try multiple levels on macOS
            window.setAlwaysOnTop(true, 'floating', 1);
            setTimeout(() => {
              if (!window.isDestroyed()) {
                window.setAlwaysOnTop(true, 'screen-saver', 1);
              }
            }, 50);
          } else {
            window.setAlwaysOnTop(true);
          }
        } catch (error) {
          logger.debug('Error in enforceAlwaysOnTop', { error: error.message });
        }
      }
    };
    
    // Event-based enforcement
    window.on('blur', () => {
      setTimeout(enforceAlwaysOnTop, 50);
      setTimeout(enforceAlwaysOnTop, 200);
      setTimeout(enforceAlwaysOnTop, 500);
    });
    
    window.on('show', () => {
      setTimeout(enforceAlwaysOnTop, 50);
      setTimeout(enforceAlwaysOnTop, 200);
    });
    
    window.on('focus', () => {
      setTimeout(enforceAlwaysOnTop, 50);
    });
    
    window.on('restore', () => {
      setTimeout(enforceAlwaysOnTop, 50);
    });
    
    // Periodic enforcement every 3 seconds (more frequent)
    const periodicEnforcement = setInterval(() => {
      if (window.isDestroyed()) {
        clearInterval(periodicEnforcement);
        return;
      }
      enforceAlwaysOnTop();
    }, 3000);
    
    logger.debug('Applied enhanced stealth measures with aggressive always-on-top', {
      type,
      platform: process.platform,
      alwaysOnTop: true,
      visibleOnAllWorkspaces: true,
      skipTaskbar: true
    });
  }

  clampWindowToWorkArea(window) {
    if (!window || window.isDestroyed()) return;
    try {
      const display = screen.getDisplayMatching(window.getBounds()) || screen.getPrimaryDisplay();
      const wa = display.workArea || { x: 0, y: 0, width: 1280, height: 720 };
      const [w, h] = window.getSize();
      let [x, y] = window.getPosition();
      const minX = wa.x;
      const minY = wa.y;
      const maxX = wa.x + Math.max(0, wa.width - w);
      const maxY = wa.y + Math.max(0, wa.height - h);
      x = Math.min(Math.max(x, minX), maxX);
      y = Math.min(Math.max(y, minY), maxY);
      window.setPosition(Math.round(x), Math.round(y));
    } catch (e) {
      logger.warn('Failed to clamp window to workArea', { error: e.message });
    }
  }

  positionWindow(window, type) {
    const display = this.currentDisplay || screen.getPrimaryDisplay();
    const { x: displayX, y: displayY, width: screenWidth } = display.workArea || display.workAreaSize;
    const topMargin = 20;
    const [windowWidth] = window.getSize();
    const positions = {
      llmResponse: { x: displayX + Math.round((screenWidth - windowWidth) / 2), y: displayY + topMargin },
      dashboard: { x: displayX + Math.max(20, Math.round((screenWidth - windowWidth) / 2)), y: displayY + 40 }
    };
    const position = positions[type] || { x: displayX + 100, y: displayY + topMargin };
    window.setPosition(position.x, position.y);
    this.clampWindowToWorkArea(window);
    logger.debug('Positioned window at top', { type, position: `${position.x},${position.y}`, display: display.id || 'primary' });
  }

  // Compatibility: top control window removed; only llmResponse overlay is positioned/moved.
  positionBoundWindows() {
    const llmWindow = this.windows.get('llmResponse');
    if (llmWindow && !llmWindow.isDestroyed()) this.positionWindow(llmWindow, 'llmResponse');
  }

  moveBoundWindows(deltaX, deltaY) {
    const llmWindow = this.windows.get('llmResponse');
    if (!llmWindow || llmWindow.isDestroyed()) return;
    const display = this.currentDisplay || screen.getPrimaryDisplay();
    const { x: displayX, y: displayY, width: screenWidth, height: screenHeight } = display.workArea;
    const [x, y] = llmWindow.getPosition();
    const [w, h] = llmWindow.getSize();
    const topMargin = 20;
    const newX = Math.max(displayX, Math.min(displayX + screenWidth - w, x + deltaX));
    const newY = Math.max(displayY + topMargin, Math.min(displayY + screenHeight - h, y + deltaY));
    llmWindow.setPosition(newX, newY);
  }

  showOnCurrentDesktop(win, typeHint = null) {
    if (!win || win.isDestroyed()) return;
    const type = typeHint || [...this.windows.entries()].find(([, w]) => w === win)?.[0];
    if (type === 'dashboard') {
      try {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      } catch (_) {}
      return;
    }
    
    if (process.platform === 'darwin') {
      // More aggressive approach for macOS to prevent space switching
      
      // First, ensure the window is hidden
      win.hide();
      
      // Set up the window to appear on all workspaces temporarily
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      
      // Enforce highest level always-on-top for macOS using multiple attempts
      const setMacOSAlwaysOnTop = () => {
        if (!win.isDestroyed()) {
          try {
            // Try screen-saver level first (highest)
            win.setAlwaysOnTop(true, 'screen-saver', 2);
          } catch (error) {
            try {
              // Fallback to pop-up-menu level
              win.setAlwaysOnTop(true, 'pop-up-menu', 2);
            } catch (error2) {
              try {
                // Final fallback to floating level
                win.setAlwaysOnTop(true, 'floating', 2);
              } catch (error3) {
                // Absolute fallback
                win.setAlwaysOnTop(true);
              }
            }
          }
        }
      };
      
      setMacOSAlwaysOnTop();
      
      // Small delay to ensure settings take effect
      setTimeout(() => {
        if (!win.isDestroyed()) {
          // Show the window (should appear on current space without switching)
          win.show();
          
          // Focus without switching spaces
          win.focus();
          
          // Re-enforce always-on-top after showing
          setMacOSAlwaysOnTop();
          
          // Additional enforcement
          setTimeout(() => {
            if (!win.isDestroyed()) {
              setMacOSAlwaysOnTop();
            }
          }, 100);
          
          // After window is shown, remove from all workspaces to prevent clutter
          setTimeout(() => {
            if (!win.isDestroyed()) {
              win.setVisibleOnAllWorkspaces(false);
              // Final always-on-top enforcement
              setMacOSAlwaysOnTop();
            }
          }, 300);
        }
      }, 50);
    } else {
      // For non-macOS platforms, simpler approach with enhanced always-on-top
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      win.setAlwaysOnTop(true);
      win.show();
      win.focus();
      
      setTimeout(() => {
        if (!win.isDestroyed()) {
          win.setVisibleOnAllWorkspaces(false);
          // Ensure always-on-top is maintained
          win.setAlwaysOnTop(true);
        }
      }, 500);
    }
    
    logger.debug('Showing window on current desktop with enhanced always-on-top', {
      platform: process.platform,
      windowId: win.id,
      isDestroyed: win.isDestroyed()
    });
  }
  
  setupWindowEventHandlers() {
    this.windows.forEach((window, type) => {
      window.on('closed', () => {
        logger.debug('Window closed', { type });
        this.windows.delete(type);
      });

      window.on('focus', () => {
        this.activeWindow = type;
        logger.debug('Window focused', { type });
      });

      // SIMPLIFIED blur handler - no aggressive re-focusing
      window.on('blur', () => {
        // Only log, don't force focus back
        logger.debug('Window blurred', { type });
      });

      window.on('show', () => {
        logger.debug('Window shown', { type });
      });

      window.on('hide', () => {
        logger.debug('Window hidden', { type });
      });

      // Handle window minimize attempts
      window.on('minimize', (event) => {
        event.preventDefault();
        logger.debug('Prevented window minimize', { type });
      });

      window.on('restore', () => {
        // Simplified restore handling
        logger.debug('Window restored', { type });
      });
    });
  }

  setupScreenSharingDetection() {
    // Reduced frequency to prevent performance issues
    this.screenSharingWatcher = setInterval(async () => {
      await this.checkScreenSharingStatus();
    }, 5000); // Check every 5 seconds instead of 1

    logger.info('Screen sharing detection initialized');
  }

  async checkScreenSharingStatus() {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 1, height: 1 }
      });

      const wasSharing = this.isScreenBeingShared;
      
      if (wasSharing !== this.isScreenBeingShared) {
        if (this.isScreenBeingShared) {
          this.handleScreenSharingStarted();
        } else {
          this.handleScreenSharingStopped();
        }
      }
    } catch (error) {
      logger.debug('Screen sharing detection error', { error: error.message });
    }
  }

  startScreenSharingMode() {
    if (!this.isScreenBeingShared) {
      this.isScreenBeingShared = true;
      this.wasVisibleBeforeSharing = this.isVisible;
      this.handleScreenSharingStarted();
    }
  }

  stopScreenSharingMode() {
    if (this.isScreenBeingShared) {
      this.isScreenBeingShared = false;
      this.handleScreenSharingStopped();
    }
  }

  handleScreenSharingStarted() {
    logger.info('Screen sharing detected - hiding windows');
    
    this.windows.forEach((window, type) => {
      if (!window.isDestroyed()) {
        window.hide();
        window.setPosition(-10000, -10000);
      }
    });
  }

  handleScreenSharingStopped() {
    logger.info('Screen sharing ended - restoring windows');
    
    if (this.wasVisibleBeforeSharing) {
      this.moveWindowsToActiveScreen();
      this.showAllWindows();
    }
  }

  switchToWindow(windowType) {
    if (this.windows.has('chat') && this.windows.get('chat').isVisible()) {
      this.hideChatWindow();
      return;
    }

    if (!this.windowConfigs[windowType]) {
      logger.warn('Attempted to switch to unknown window type', { windowType });
      return;
    }

    if (this.isScreenBeingShared) {
      return;
    }

    const targetWindow = this.windows.get(windowType);
    if (targetWindow) {
      this.showOnCurrentDesktop(targetWindow);

      this.activeWindow = windowType;
      
      logger.info('Switched to window', {
        windowType,
        isVisible: this.isVisible
      });
    }
  }

  showAllWindows() {
    if (this.isScreenBeingShared) {
      return;
    }

    this.windows.forEach((window, type) => {
      if (type !== 'llmResponse') { // Don't show LLM response unless it has content
        this.showOnCurrentDesktop(window);
      }
    });
    
    this.isVisible = true;
    const activeWindow = this.windows.get(this.activeWindow);
    if (activeWindow) {
      activeWindow.focus();
    }
    
    logger.info('All windows shown on current desktop', { 
      activeWindow: this.activeWindow,
      windowCount: this.windows.size 
    });
  }

  hideAllWindows() {
    this.windows.forEach((window) => {
      if (window && !window.isDestroyed()) window.hide();
    });
    this.isVisible = false;
    logger.info('All windows hidden');
  }

  toggleVisibility() {
    if (this.isScreenBeingShared) {
      return this.isVisible;
    }

    if (this.isVisible) {
      this.hideAllWindows();
    } else {
      this.showAllWindows();
    }
    
    return this.isVisible;
  }

  setInteractive(interactive) {
    this.isInteractive = interactive;
    const overlay = this.windows.get('llmResponse');
    if (overlay && !overlay.isDestroyed()) {
      try { overlay.setIgnoreMouseEvents(!interactive, interactive ? undefined : { forward: true }); } catch (_) {}
      try { overlay.webContents.send('interaction-mode-changed', interactive); } catch (_) {}
    }
    logger.info('Window interaction mode changed', { interactive, clickThrough: !interactive });
  }

  toggleInteraction() {
    this.setInteractive(!this.isInteractive);
    
    // Ensure all windows remain always-on-top after interaction mode change
    this.enforceAlwaysOnTopForAllWindows();
    
    return this.isInteractive;
  }

  // New method to enforce always-on-top for all windows
  enforceAlwaysOnTopForAllWindows() {
    this.windows.forEach((window, type) => {
      if (!window.isDestroyed() && type !== 'dashboard') {
        try {
          if (process.platform === 'darwin') {
            // Try multiple levels for macOS
            window.setAlwaysOnTop(true, 'pop-up-menu', 1);
            
            setTimeout(() => {
              if (!window.isDestroyed()) {
                window.setAlwaysOnTop(true, 'floating', 1);
              }
            }, 100);
            
            setTimeout(() => {
              if (!window.isDestroyed()) {
                window.setAlwaysOnTop(true, 'screen-saver', 1);
              }
            }, 200);
          } else {
            // Windows and Linux
            window.setAlwaysOnTop(true);
            
            // Additional enforcement after a short delay
            setTimeout(() => {
              if (!window.isDestroyed()) {
                window.setAlwaysOnTop(true);
              }
            }, 100);
          }
        } catch (error) {
          logger.warn('Error enforcing always-on-top', { 
            type, 
            error: error.message 
          });
          // Fallback to basic always-on-top
          try {
            window.setAlwaysOnTop(true);
          } catch (fallbackError) {
            logger.error('Fallback always-on-top failed', { 
              type, 
              error: fallbackError.message 
            });
          }
        }
      }
    });
    
    logger.debug('Enforced always-on-top for all windows with aggressive strategy', {
      platform: process.platform,
      windowCount: this.windows.size
    });
  }

  // Public method to manually enforce always-on-top for all windows
  forceAlwaysOnTopForAllWindows() {
    this.enforceAlwaysOnTopForAllWindows();
    logger.info('Manually enforced always-on-top for all windows');
  }

  // Debug method to test and verify always-on-top functionality
  testAlwaysOnTopForAllWindows() {
    const results = {};
    
    this.windows.forEach((window, type) => {
      if (!window.isDestroyed()) {
        try {
          const isAlwaysOnTop = window.isAlwaysOnTop();
          
          if (process.platform === 'darwin') {
            // Test different levels on macOS
            window.setAlwaysOnTop(true, 'screen-saver', 2);
            setTimeout(() => {
              if (!window.isDestroyed()) {
                window.setAlwaysOnTop(true, 'pop-up-menu', 2);
                setTimeout(() => {
                  if (!window.isDestroyed()) {
                    window.setAlwaysOnTop(true, 'floating', 2);
                  }
                }, 50);
              }
            }, 50);
          } else {
            // For other platforms
            window.setAlwaysOnTop(true);
            setTimeout(() => {
              if (!window.isDestroyed()) {
                window.setAlwaysOnTop(true);
              }
            }, 50);
          }
          
          results[type] = {
            success: true,
            isAlwaysOnTop: isAlwaysOnTop,
            isVisible: window.isVisible(),
            isDestroyed: window.isDestroyed()
          };
          
        } catch (error) {
          results[type] = {
            success: false,
            error: error.message,
            isDestroyed: window.isDestroyed()
          };
        }
      } else {
        results[type] = {
          success: false,
          error: 'Window is destroyed'
        };
      }
    });
    
    logger.info('Always-on-top test results', { 
      platform: process.platform,
      results 
    });
    
    return results;
  }

  showLLMResponse(content, metadata = {}) {
    logger.debug('showLLMResponse called', {
      isScreenBeingShared: this.isScreenBeingShared,
      contentLength: content.length,
      skill: metadata.skill
    });

    if (this.isScreenBeingShared) {
      logger.warn('LLM response blocked due to screen sharing mode');
      return;
    }

    const llmWindow = this.windows.get('llmResponse');
    if (!llmWindow) {
      logger.error('LLM response window not available');
      return;
    }

    if (llmWindow.isDestroyed()) {
      logger.error('LLM response window is destroyed');
      return;
    }

    logger.debug('Sending display-llm-response event to window');
    llmWindow.webContents.send('display-llm-response', {
      content,
      metadata,
      timestamp: new Date().toISOString()
    });
    
    logger.debug('Showing and focusing LLM window');
    this.showOnCurrentDesktop(llmWindow);
    
    // Position bound windows when LLM response is shown
    if (this.bindWindows) {
      this.positionBoundWindows();
    }
        
    logger.info('LLM response displayed', {
      contentLength: content.length,
      skill: metadata.skill,
      windowVisible: llmWindow.isVisible(),
      boundWindows: this.bindWindows
    });
  }

  displayLLMResponse(content, metadata = {}) {
    return this.showLLMResponse(content, metadata);
  }

  streamLLMChunk(chunk, isFirst = false, fullText = '', metadata = {}) {
    if (this.isScreenBeingShared) return;

    const llmWindow = this.windows.get('llmResponse');
    if (!llmWindow || llmWindow.isDestroyed()) return;

    if (isFirst) {
      this.showOnCurrentDesktop(llmWindow);
      if (this.bindWindows) {
        this.positionBoundWindows();
      }
    }

    try {
      llmWindow.webContents.send('llm-stream-chunk', {
        chunk,
        isFirst,
        fullText,
        metadata,
        timestamp: new Date().toISOString()
      });
    } catch (e) {
      logger.debug('Error sending stream chunk to llm window', { error: e.message });
    }
  }

  showLLMLoading() {
    if (this.isScreenBeingShared) {
      logger.warn('LLM loading blocked due to screen sharing mode');
      return;
    }

    const llmWindow = this.windows.get('llmResponse');
    if (llmWindow) {
      logger.debug('Showing LLM loading state');
      llmWindow.webContents.send('show-loading');
      this.showOnCurrentDesktop(llmWindow);
      
      // Position bound windows when LLM loading is shown
      if (this.bindWindows) {
        this.positionBoundWindows();
      }
      
      logger.debug('LLM loading window shown');
    } else {
      logger.error('LLM window not available for loading state');
    }
  }

  hideLLMResponse() {
    const llmWindow = this.windows.get('llmResponse');
    if (llmWindow) {
      llmWindow.hide();
    }
  }

  showDashboardWindow() {
    const dashboardWindow = this.windows.get('dashboard');
    if (!dashboardWindow || dashboardWindow.isDestroyed()) return null;
    try {
      if (dashboardWindow.isMinimized()) dashboardWindow.restore();
      this.clampWindowToWorkArea(dashboardWindow);
      dashboardWindow.center();
      this.clampWindowToWorkArea(dashboardWindow);
      dashboardWindow.show();
      dashboardWindow.focus();
    } catch (e) {
      console.error('[WindowManager] Failed to show dashboard window', e);
    }
    return dashboardWindow;
  }

  hideDashboardWindow() {
    const dashboardWindow = this.windows.get('dashboard');
    if (dashboardWindow && !dashboardWindow.isDestroyed()) {
      dashboardWindow.hide();
    }
  }

  toggleDashboardWindow() {
    const dashboardWindow = this.windows.get('dashboard');
    if (!dashboardWindow || dashboardWindow.isDestroyed()) return null;
    if (dashboardWindow.isVisible()) {
      dashboardWindow.hide();
    } else {
      this.showDashboardWindow();
    }
    return dashboardWindow;
  }

  openDashboardWindow() {
    return this.showDashboardWindow();
  }

  // Compatibility no-ops (legacy settings window removed; dashboard replaces it)
  showSettings() { return this.showDashboardWindow(); }
  hideSettings() { return this.hideDashboardWindow(); }

  expandLLMWindow(contentMetrics = null) {
    const llmWindow = this.windows.get('llmResponse');
    if (!llmWindow || this.isScreenBeingShared) return;

    const optimalSize = this.calculateOptimalWindowSize(contentMetrics);
    
    // Ensure we have valid numbers for setSize
    const width = Math.round(Number(optimalSize.width)) || 840;
    const height = Math.round(Number(optimalSize.height)) || 480;
    
    llmWindow.setSize(width, height);
    
    // If windows are bound, position them together; otherwise center the LLM window
    if (this.bindWindows) {
      this.positionBoundWindows();
    } else {
      this.centerWindow(llmWindow);
    }
    
    logger.debug('LLM window resized', { 
      newSize: `${width}x${height}`,
      basedOnContent: !!contentMetrics,
      boundWindows: this.bindWindows
    });
  }

  calculateOptimalWindowSize(contentMetrics) {
    const display = this.currentDisplay || screen.getPrimaryDisplay();
    const { width: screenWidth, height: screenHeight } = display.workArea || display.workAreaSize;
    
    let width = 840; // Default LLM window width
    let height = 480; // Default LLM window height
    
    if (contentMetrics && typeof contentMetrics === 'object') {
      const lineCount = Number(contentMetrics.lineCount) || 20;
      const avgLineLength = Number(contentMetrics.avgLineLength) || 80;
      
      width = Math.min(Math.max(avgLineLength * 8, 500), screenWidth * 0.8);
      height = Math.min(Math.max(lineCount * 25 + 100, 300), screenHeight * 0.8);
    }
    
    return { 
      width: Math.round(Number(width)) || 840, 
      height: Math.round(Number(height)) || 480 
    };
  }

  centerWindow(window) {
    const display = this.currentDisplay || screen.getPrimaryDisplay();
    const { x: displayX, y: displayY, width: screenWidth, height: screenHeight } = display.workArea || display.workAreaSize;
    const [windowWidth, windowHeight] = window.getSize();
    
    // Center horizontally but position at top
    const topMargin = 20;
    const x = displayX + Math.round((screenWidth - windowWidth) / 2);
    const y = displayY + topMargin;
    
    window.setPosition(x, y);
    
    logger.debug('Positioned window at top-center', {
      position: `${x},${y}`,
      topMargin,
      display: display.id || 'primary'
    });
  }

  broadcastToAllWindows(channel, data) {
    const windowStates = {};
    
    this.windows.forEach((window, type) => {
      if (!window.isDestroyed()) {
        window.webContents.send(channel, data);
        windowStates[type] = {
          isVisible: window.isVisible(),
          isDestroyed: window.isDestroyed(),
          hasWebContents: !!window.webContents
        };
      } else {
        windowStates[type] = { isDestroyed: true };
      }
    });
    
    logger.info('Broadcast sent to all windows', { 
      channel, 
      windowCount: this.windows.size,
      windowStates,
      dataKeys: data ? Object.keys(data) : [],
      // Fixed: Check for 'content' instead of 'response' to match actual data structure
      dataPreview: data && data.content ? data.content.substring(0, 50) + '...' : 
                   data && data.response ? data.response.substring(0, 50) + '...' : 'No response'
    });
  }

  getWindow(type) {
    return this.windows.get(type);
  }

  getActiveWindow() {
    return this.windows.get(this.activeWindow);
  }

  getWindowStats() {
    const stats = {};
    
    this.windows.forEach((window, type) => {
      stats[type] = {
        isVisible: window.isVisible(),
        isFocused: window.isFocused(),
        position: window.getPosition(),
        size: window.getSize()
      };
    });
    
    return {
      windows: stats,
      activeWindow: this.activeWindow,
      isInteractive: this.isInteractive,
      isVisible: this.isVisible,
      isScreenBeingShared: this.isScreenBeingShared
    };
  }

  destroyAllWindows() {
    this.windows.forEach((window, type) => {
      logger.debug('Destroying window', { type });
      if (!window.isDestroyed()) {
        window.destroy();
      }
    });
    
    this.windows.clear();
    
    // Clean up all watchers
    if (this.screenWatcher) {
      clearInterval(this.screenWatcher);
      this.screenWatcher = null;
    }
    
    if (this.desktopWatcher) {
      clearInterval(this.desktopWatcher);
      this.desktopWatcher = null;
    }

    if (this.screenSharingWatcher) {
      clearInterval(this.screenSharingWatcher);
      this.screenSharingWatcher = null;
    }
    
    logger.info('All windows destroyed');
  }

  setupScreenTracking() {
    // Initialize with current cursor position to get the active display
    const cursorPoint = screen.getCursorScreenPoint();
    this.currentDisplay = screen.getDisplayNearestPoint(cursorPoint);
    
    screen.on('display-added', () => {
      logger.debug('Display added');
      this.handleDisplayChange();
    });

    screen.on('display-removed', () => {
      logger.debug('Display removed');
      this.handleDisplayChange();
    });

    screen.on('display-metrics-changed', () => {
      logger.debug('Display metrics changed');
      this.handleDisplayChange();
    });

    // More frequent tracking during initialization
    this.screenWatcher = setInterval(() => {
      this.trackActiveScreen();
    }, 2000);

    // SIMPLIFIED desktop tracking
    this.setupDesktopTracking();

    logger.info('Screen and desktop tracking initialized', {
      currentDisplay: this.currentDisplay.id,
      cursorPosition: cursorPoint
    });
  }

  handleDisplayChange() {
    setTimeout(() => {
      this.moveWindowsToActiveScreen();
    }, 500);
  }

  trackActiveScreen() {
    if (this.isScreenBeingShared) return;

    const cursorPoint = screen.getCursorScreenPoint();
    const activeDisplay = screen.getDisplayNearestPoint(cursorPoint);
    
    if (!this.currentDisplay || activeDisplay.id !== this.currentDisplay.id) {
      this.currentDisplay = activeDisplay;
      this.moveWindowsToActiveScreen();
      
      logger.debug('Active screen changed', {
        displayId: activeDisplay.id,
        bounds: activeDisplay.bounds
      });
    }
  }

  moveWindowsToActiveScreen() {
    if (!this.currentDisplay || this.isScreenBeingShared) return;
    const llm = this.windows.get('llmResponse');
    if (llm && !llm.isDestroyed()) {
      this.positionWindow(llm, 'llmResponse');
      if (llm.isVisible()) this.showOnCurrentDesktop(llm, 'llmResponse');
    }
  }

  setupDesktopTracking() {
    // MUCH less aggressive desktop tracking
    this.desktopWatcher = setInterval(() => {
      this.trackDesktopChanges();
    }, 10000); // Changed from 1500ms to 10000ms (10 seconds)

    logger.info('Desktop tracking initialized');
  }

  trackDesktopChanges() {
    if (this.isScreenBeingShared) return;

    // Simplified tracking - just log changes
    if (process.platform === 'darwin') {
      const cursorPoint = screen.getCursorScreenPoint();
      const currentSpaceSignature = `${cursorPoint.x}_${cursorPoint.y}`;
      
      if (this.lastActiveSpace && this.lastActiveSpace !== currentSpaceSignature) {
        logger.debug('Desktop space might have changed');
      }
      
      this.lastActiveSpace = currentSpaceSignature;
    }
  }

  // REMOVED all the aggressive enforcement methods that were causing flickering:
  // - handlePossibleSpaceChange()
  // - handleSpaceChange() 
  // - ensureWindowVisibility()
  // - enforceWindowProperties()
  // - enforceAllWindowProperties()
  // - enforceAlwaysOnTop()

  // Public methods for manual screen sharing control
  enableScreenSharingMode() {
    this.startScreenSharingMode();
  }

  disableScreenSharingMode() {
    this.stopScreenSharingMode();
  }

  isInScreenSharingMode() {
    return this.isScreenBeingShared;
  }

  // Legacy compatibility (single overlay only)
  setWindowBinding() { return false; }
  toggleWindowBinding() { return false; }
  getWindowBindingStatus() { return { enabled: false, gap: 0, position: null }; }
  setWindowGap() { return 0; }

  // Legacy chat window removed; overlay handles mic/chat UI.
  showChatWindow() { return this.getWindow('llmResponse'); }
  hideChatWindow() {}
  handleRecordingStarted() {
    this.isRecording = true;
    this.broadcastToAllWindows('recording-started');
  }
  handleRecordingStopped() {
    this.isRecording = false;
    this.broadcastToAllWindows('recording-stopped');
  }

  broadcastSkillChange(skill) {
    this.windows.forEach((window, type) => {
      if (!window.isDestroyed()) {
        window.webContents.send('skill-changed', { skill });
      }
    });
    
    logger.info('Skill change broadcasted to all windows', { 
      skill,
      windowCount: this.windows.size 
    });
    }
}

module.exports = new WindowManager();