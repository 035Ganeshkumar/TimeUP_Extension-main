// State management
let activeTabId = null;
let activeDomain = null;
let sessionStartTime = null;
let lastSaveTime = null;
let isIdle = false;
let idleStartTime = null;
let lastActivityTime = null;
let mediaPlaying = false;
let windowFocused = true;
// Track which tabs have content script injected
const injectedTabs = new Set();
let lastContentScriptResponse = null;

// Configuration
// FIX 1: IDLE_THRESHOLD and MEDIA_IDLE_THRESHOLD must be `let` not `const`.
// The updateSettings message handler reassigns IDLE_THRESHOLD at runtime.
// A const reassignment throws a TypeError that silently breaks the handler,
// so saving General Settings had no effect on idle behaviour.
let IDLE_THRESHOLD = 60;
const EXTENDED_IDLE_THRESHOLD = 300;
let MEDIA_IDLE_THRESHOLD = 1800;
const SAVE_INTERVAL = 5;
const NOTIFICATION_COOLDOWN = 3600000; // 1 hour cooldown between exceeded-limit alerts
const WARNING_COOLDOWN = 3600000;      // 1 hour cooldown between 80%-warning alerts
const ACTIVITY_CHECK_INTERVAL = 5000;
const CONTENT_SCRIPT_TIMEOUT = 500;
const WARNING_THRESHOLD = 0.8;         // Send early warning at 80% of limit

// Track notification times to prevent spam
const notificationTimes = new Map();

// Track snoozed domains — key: "domain-limitType", value: snooze-expiry timestamp
const snoozedAlerts = new Map();

// Activity tracking
let activityCheckTimer = null;
let saveTimer = null;

// Initialize extension
chrome.runtime.onInstalled.addListener(() => {
  initializeStorage();
  setupAlarms();
  setupIdleDetection();
  startSaveTimer();
  setupWindowFocusTracking();
});

// Track window focus
function setupWindowFocusTracking() {
  chrome.windows.onFocusChanged.addListener((windowId) => {
    windowFocused = windowId !== chrome.windows.WINDOW_ID_NONE;
    console.log('Window focus changed:', windowFocused);
    
    if (!windowFocused && activeDomain && !isIdle) {
      // Window lost focus - start idle timer
      console.log('Window lost focus - may go idle soon');
    } else if (windowFocused && isIdle) {
      // Window regained focus
      checkIfShouldResumeFromIdle();
    }
  });
}

// Initialize storage structure
async function initializeStorage() {
  const data = await chrome.storage.local.get(['settings', 'domains']);
  if (!data.settings) {
    await chrome.storage.local.set({
      settings: {
        notificationsEnabled: true,
        idleDetectionEnabled: true,
        idleThreshold: IDLE_THRESHOLD,
        mediaIdleThreshold: MEDIA_IDLE_THRESHOLD
      }
    });
  }
  if (!data.domains) {
    await chrome.storage.local.set({ domains: {} });
  }
}

// Start save timer
function startSaveTimer() {
  if (saveTimer) {
    clearInterval(saveTimer);
  }
  
  saveTimer = setInterval(async () => {
    await saveCurrentSession();
  }, SAVE_INTERVAL * 1000);
}

// Setup alarms for periodic tasks
function setupAlarms() {
  const now = new Date();
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  
  chrome.alarms.create('dailyReset', {
    when: midnight.getTime(),
    periodInMinutes: 1440
  });
  
  const daysUntilMonday = (8 - now.getDay()) % 7 || 7;
  const nextMonday = new Date(now);
  nextMonday.setDate(now.getDate() + daysUntilMonday);
  nextMonday.setHours(0, 0, 0, 0);
  
  chrome.alarms.create('weeklyReset', {
    when: nextMonday.getTime(),
    periodInMinutes: 10080
  });
}

// Setup idle detection using chrome.idle API
function setupIdleDetection() {
  // Set detection interval to 1 minute
  chrome.idle.setDetectionInterval(60);
  
  chrome.idle.onStateChanged.addListener((newState) => {
    console.log('Chrome idle state changed:', newState);
    
    if (newState === 'idle' || newState === 'locked') {
      // System is idle or locked
      handleSystemIdle();
    } else if (newState === 'active') {
      // System is active again
      checkIfShouldResumeFromIdle();
    }
  });
}

// Handle system idle
function handleSystemIdle() {
  if (!isIdle && activeDomain && sessionStartTime) {
    console.log('System idle detected, pausing session for:', activeDomain);
    handleIdleState();
  }
}

// Check if we should resume from idle
async function checkIfShouldResumeFromIdle() {
  if (isIdle && activeTabId) {
    try {
      // Check if the tab is still active and get fresh activity data
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs.length > 0 && tabs[0].id === activeTabId) {
        // Tab is still active, check for recent activity
        const response = await sendMessageWithTimeout(activeTabId, { action: 'checkActivity' }, CONTENT_SCRIPT_TIMEOUT);
        
        if (response && response.lastActivity) {
          const timeSinceActivity = Date.now() - response.lastActivity;
          if (timeSinceActivity < IDLE_THRESHOLD * 1000) {
            // Recent activity detected
            handleActiveState();
          }
        }
      }
    } catch (error) {
      console.log('Error checking activity on resume:', error);
    }
  }
}

// Send message with timeout
function sendMessageWithTimeout(tabId, message, timeout) {
  return new Promise((resolve) => {
    let timeoutId;
    
    const cleanup = () => {
      if (timeoutId) clearTimeout(timeoutId);
    };
    
    timeoutId = setTimeout(() => {
      console.log('Content script response timeout');
      resolve(null);
    }, timeout);
    
    chrome.tabs.sendMessage(tabId, message, (response) => {
      cleanup();
      if (chrome.runtime.lastError) {
        console.log('Content script error:', chrome.runtime.lastError.message);
        resolve(null);
      } else {
        resolve(response);
      }
    });
  });
}

// Handle idle state
function handleIdleState() {
  if (!isIdle && activeDomain && sessionStartTime) {
    console.log('Going idle, pausing session for:', activeDomain);
    saveCurrentSession();
    isIdle = true;
    idleStartTime = Date.now();
  }
}

// Handle active state
function handleActiveState() {
  if (isIdle) {
    console.log('Resuming from idle');
    isIdle = false;
    
    if (activeDomain && sessionStartTime && idleStartTime) {
      const idleDuration = Date.now() - idleStartTime;
      console.log(`Was idle for ${Math.round(idleDuration / 1000)}s`);
      
      // Update timing
      lastSaveTime = Date.now();
      lastActivityTime = Date.now();
    }
    
    idleStartTime = null;
  }
}

// Tab event listeners
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  await saveCurrentSession();
  const tab = await chrome.tabs.get(activeInfo.tabId);
  startNewSession(tab);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  // Clear injection tracking on navigation
  if (changeInfo.status === 'loading' && changeInfo.url) {
    injectedTabs.delete(tabId);
  }
  
  if (tab.active && changeInfo.status === 'complete') {
    await saveCurrentSession();
    startNewSession(tab);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (tabId === activeTabId) {
    await saveCurrentSession();
    clearSession();
  }
  // Clean up injection tracking
  injectedTabs.delete(tabId);
});

// Start new session
function startNewSession(tab) {
  if (!tab || !tab.url) {
    clearSession();
    return;
  }
  
  try {
    const url = new URL(tab.url);
    if (url.protocol === 'chrome:' || url.protocol === 'chrome-extension:' || 
        url.protocol === 'edge:' || url.protocol === 'about:') {
      clearSession();
      return;
    }
    
    clearSession();
    
    activeDomain = url.hostname;
    activeTabId = tab.id;
    sessionStartTime = Date.now();
    lastSaveTime = Date.now();
    lastActivityTime = Date.now();
    isIdle = false;
    idleStartTime = null;
    mediaPlaying = false;
    lastContentScriptResponse = Date.now();
    
    console.log('Started session for:', activeDomain);
    
    startActivityMonitoring();
    injectContentScript(tab.id);
    
  } catch (e) {
    console.error('Invalid URL:', e);
    clearSession();
  }
}

// Inject content script
// Inject content script
async function injectContentScript(tabId) {
  try {
    // Check if already injected
    if (injectedTabs.has(tabId)) {
      console.log('Content script already injected for tab:', tabId);
      return;
    }
    
    // Try to inject
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      files: ['content.js']
    });
    
    // Mark as injected
    injectedTabs.add(tabId);
    console.log('Content script injected for tab:', tabId);
    
  } catch (error) {
    // Content script might not be injectable (chrome:// pages, etc.)
    console.log('Content script injection skipped:', error.message);
  }
}

// Start activity monitoring
function startActivityMonitoring() {
  if (activityCheckTimer) {
    clearInterval(activityCheckTimer);
  }
  
  activityCheckTimer = setInterval(async () => {
    if (!activeDomain || !sessionStartTime || !activeTabId) return;
    
    try {
      // First check if window is focused
      if (!windowFocused) {
        const timeSinceLastActivity = Date.now() - lastActivityTime;
        if (timeSinceLastActivity > IDLE_THRESHOLD * 1000 && !isIdle) {
          console.log('Window not focused and no activity for', Math.round(timeSinceLastActivity / 1000), 'seconds');
          handleIdleState();
        }
        return;
      }
      
      // Check if tab is still active
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      
      if (tabs.length === 0 || tabs[0].id !== activeTabId) {
        // Tab is no longer active
        await saveCurrentSession();
        clearSession();
        return;
      }
      
      // Get activity from content script with timeout
      const response = await sendMessageWithTimeout(activeTabId, { action: 'checkActivity' }, CONTENT_SCRIPT_TIMEOUT);
      
      if (response) {
        lastContentScriptResponse = Date.now();
        const timeSinceActivity = Date.now() - response.lastActivity;
        const threshold = response.mediaPlaying ? MEDIA_IDLE_THRESHOLD : IDLE_THRESHOLD;
        
        mediaPlaying = response.mediaPlaying;
        
                if (response.isVisible && timeSinceActivity < threshold * 1000) {
          // User is active
          lastActivityTime = Date.now();
          if (isIdle) {
            handleActiveState();
          }
        } else if (!response.isVisible || timeSinceActivity > threshold * 1000) {
          // User is inactive
          if (!isIdle) {
            console.log('User inactive for', Math.round(timeSinceActivity / 1000), 'seconds');
            handleIdleState();
          }
        }
      } else {
        // No response from content script
        const timeSinceLastResponse = Date.now() - lastContentScriptResponse;
        const timeSinceLastActivity = Date.now() - lastActivityTime;
        
        // If we haven't heard from content script for a while and no recent activity
        if (timeSinceLastResponse > 30000 && timeSinceLastActivity > IDLE_THRESHOLD * 1000 && !isIdle) {
          console.log('No content script response and no activity for', Math.round(timeSinceLastActivity / 1000), 'seconds');
          handleIdleState();
        }
      }
      
      // Also check system idle state periodically
      chrome.idle.queryState(IDLE_THRESHOLD, (state) => {
        if (state === 'idle' || state === 'locked') {
          if (!isIdle) {
            console.log('System idle state detected:', state);
            handleIdleState();
          }
        }
      });
      
    } catch (error) {
      console.error('Error checking activity:', error);
    }
  }, ACTIVITY_CHECK_INTERVAL);
}

// Clear session
// Clear session
function clearSession() {
  if (activityCheckTimer) {
    clearInterval(activityCheckTimer);
    activityCheckTimer = null;
  }
  
  // Clear injection tracking for current tab
  if (activeTabId) {
    injectedTabs.delete(activeTabId);
  }
  
  activeDomain = null;
  activeTabId = null;
  sessionStartTime = null;
  lastSaveTime = null;
  lastActivityTime = null;
  isIdle = false;
  idleStartTime = null;
  mediaPlaying = false;
  lastContentScriptResponse = null;
}

// Save current session
async function saveCurrentSession() {
  if (!activeDomain || !sessionStartTime || isIdle) {
    return;
  }
  
  const now = Date.now();
  const secondsSinceLastSave = lastSaveTime ? Math.floor((now - lastSaveTime) / 1000) : 0;
  
  if (secondsSinceLastSave < 1) return;
  
  const today = new Date().toDateString();
  const weekStart = getWeekStart();
  
  try {
    const data = await chrome.storage.local.get(['domains']);
    const domains = data.domains || {};
    
    if (!domains[activeDomain]) {
      domains[activeDomain] = {
        dailyTime: {},
        weeklyTime: {},
        totalTime: 0,
        limits: {
          daily: 0,
          weekly: 0
        },
        lastNotification: {}
      };
    }
    
    const domain = domains[activeDomain];
    
    domain.dailyTime[today] = (domain.dailyTime[today] || 0) + secondsSinceLastSave;
    domain.weeklyTime[weekStart] = (domain.weeklyTime[weekStart] || 0) + secondsSinceLastSave;
    domain.totalTime = (domain.totalTime || 0) + secondsSinceLastSave;
    
    await chrome.storage.local.set({ domains });
    await checkLimits(activeDomain, domain);
    
    lastSaveTime = now;
    
    console.log(`Saved ${secondsSinceLastSave}s for ${activeDomain}, total today: ${domain.dailyTime[today]}s`);
  } catch (error) {
    console.error('Error saving session:', error);
  }
}

async function checkLimits(domain, domainData) {
  const result = await chrome.storage.local.get(['settings', 'notificationTimes']);
  if (!result.settings?.notificationsEnabled) return;

  const today = new Date().toDateString();
  const weekStart = getWeekStart();

  const dailyTime = domainData.dailyTime[today] || 0;
  const weeklyTime = domainData.weeklyTime[weekStart] || 0;
  const now = Date.now();

  // Load persisted cooldown timestamps (FIX 3)
  const storedTimes = result.notificationTimes || {};
  let changed = false;

  // Helper: check + fire notification with cooldown
  async function maybeNotify(key, type, currentTime, limit, isWarning) {
    const last = storedTimes[key] || 0;
    const cooldown = isWarning ? WARNING_COOLDOWN : NOTIFICATION_COOLDOWN;
    if (now - last > cooldown) {
      await notifyUser(domain, type, currentTime, limit, isWarning);
      storedTimes[key] = now;
      changed = true;
    }
  }

  // Daily limit checks
  if (domainData.limits.daily > 0) {
    if (dailyTime > domainData.limits.daily) {
      // Exceeded
      await maybeNotify(`${domain}-daily-exceeded`, 'daily', dailyTime, domainData.limits.daily, false);
    } else if (dailyTime >= domainData.limits.daily * WARNING_THRESHOLD) {
      // 80% warning (FIX 2)
      await maybeNotify(`${domain}-daily-warning`, 'daily', dailyTime, domainData.limits.daily, true);
    }
  }

  // Weekly limit checks
  if (domainData.limits.weekly > 0) {
    if (weeklyTime > domainData.limits.weekly) {
      await maybeNotify(`${domain}-weekly-exceeded`, 'weekly', weeklyTime, domainData.limits.weekly, false);
    } else if (weeklyTime >= domainData.limits.weekly * WARNING_THRESHOLD) {
      await maybeNotify(`${domain}-weekly-warning`, 'weekly', weeklyTime, domainData.limits.weekly, true);
    }
  }

  // Persist updated cooldown timestamps (FIX 3)
  if (changed) {
    await chrome.storage.local.set({ notificationTimes: storedTimes });
  }
}

// Send notification + in-page alert overlay
async function notifyUser(domain, type, currentTime, limit, isWarning = false) {
  const timeSpent = formatTime(currentTime);
  const limitTime = formatTime(limit);
  const periodLabel = type === 'daily' ? 'Daily' : 'Weekly';

  const title   = isWarning ? 'TimeUP Warning' : 'TimeUP Alert';
  const message = isWarning
    ? `${domain} — ${periodLabel} limit 80% reached!\nSpent: ${timeSpent} of ${limitTime}`
    : `${domain} — ${periodLabel} limit exceeded!\nSpent: ${timeSpent} / Limit: ${limitTime}`;

  // Check if this domain+type is currently snoozed
  const snoozeKey = `${domain}-${type}`;
  const snoozeExpiry = snoozedAlerts.get(snoozeKey) || 0;
  if (Date.now() < snoozeExpiry) {
    console.log(`Alert snoozed for ${domain} (${type}), skipping.`);
    return;
  }

  // 1. Chrome system notification (shows in OS notification tray)
  await new Promise((resolve) => {
    chrome.notifications.create(
      `timeup-${domain}-${type}-${Date.now()}`,
      {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title,
        message,
        priority: 2,
        buttons: [
          { title: 'Snooze 1 hour' },
          { title: 'View Stats' }
        ]
      },
      (notificationId) => {
        if (chrome.runtime.lastError) {
          console.error('Notification error:', chrome.runtime.lastError.message);
        } else {
          console.log('Notification created:', notificationId);
        }
        resolve();
      }
    );
  });

  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tabs.length > 0) {
      const tab = tabs[0];
      // Only inject on real web pages (not chrome:// or extension pages)
      if (tab.url && !tab.url.startsWith('chrome') && !tab.url.startsWith('edge')) {
        await chrome.tabs.sendMessage(tab.id, {
          action: 'showLimitAlert',
          domain:    domain,
          limitType: type,
          timeSpent: timeSpent,
          limitTime: limitTime
        });
      }
    }
  } catch (err) {
    // Tab may have navigated or content script not ready — non-fatal
    console.log('Could not send overlay alert to tab:', err.message);
  }
}

// Handle notification button clicks
chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
  if (buttonIndex === 0) {
    chrome.notifications.clear(notificationId);
  } else if (buttonIndex === 1) {
    chrome.runtime.openOptionsPage();
  }
});

// Alarm handlers
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'dailyReset') {
    await resetDailyStats();
  } else if (alarm.name === 'weeklyReset') {
    await resetWeeklyStats();
  }
});

// Reset daily stats
async function resetDailyStats() {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  
  const data = await chrome.storage.local.get(['domains']);
  const domains = data.domains || {};
  
  for (const domain in domains) {
    const dailyTime = domains[domain].dailyTime || {};
    const dates = Object.keys(dailyTime);
    
    for (const date of dates) {
      const dateObj = new Date(date);
      const daysDiff = Math.floor((Date.now() - dateObj.getTime()) / (1000 * 60 * 60 * 24));
      
      if (daysDiff > 7) {
        delete dailyTime[date];
      }
    }
  }
  
  await chrome.storage.local.set({ domains });
  notificationTimes.clear();
}

// Reset weekly stats
async function resetWeeklyStats() {
  const data = await chrome.storage.local.get(['domains']);
  const domains = data.domains || {};
  
  for (const domain in domains) {
    const weeklyTime = domains[domain].weeklyTime || {};
    const weeks = Object.keys(weeklyTime);
    
    for (const week of weeks) {
      const weekDate = new Date(week);
      const weeksDiff = Math.floor((Date.now() - weekDate.getTime()) / (1000 * 60 * 60 * 24 * 7));
      
      if (weeksDiff > 4) {
        delete weeklyTime[week];
      }
    }
  }
  
  await chrome.storage.local.set({ domains });
}

// Utility functions
function getWeekStart(date = new Date()) {
  const d = new Date(date);
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  d.setDate(diff);
  d.setHours(0, 0, 0, 0);
  return d.toDateString();
}

function formatTime(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  } else if (minutes > 0) {
    return `${minutes}m ${secs}s`;
  } else {
    return `${secs}s`;
  }
}

// Message handler
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'getCurrentSession') {
    if (activeDomain && sessionStartTime) {
      const now = Date.now();
      const currentSessionSeconds = Math.floor((now - sessionStartTime) / 1000);
      sendResponse({ 
        domain: activeDomain, 
        seconds: currentSessionSeconds,
        startTime: sessionStartTime,
        isIdle: isIdle,
        mediaPlaying: mediaPlaying
      });
    } else {
      sendResponse({ domain: null, seconds: 0, startTime: null, isIdle: false, mediaPlaying: false });
    }
    return true;
  } else if (request.action === 'forceSync') {
    // Save current session AND immediately check limits for active domain.
    // This ensures alerts fire right after "Update Limits" / "Save" in options page.
    saveCurrentSession().then(async () => {
      if (activeDomain) {
        const data = await chrome.storage.local.get(['domains']);
        const domainData = data.domains?.[activeDomain];
        if (domainData) {
          await checkLimits(activeDomain, domainData);
        }
      }
      sendResponse({ success: true });
    });
    return true;

  } else if (request.action === 'checkLimitsNow') {
   
    (async () => {
      try {
        const targetDomain = request.domain;
        const data = await chrome.storage.local.get(['domains']);
        const domainData = data.domains?.[targetDomain];
        if (domainData && domainData.limits) {
          await checkLimits(targetDomain, domainData);
        }
        sendResponse({ success: true });
      } catch (e) {
        console.error('checkLimitsNow error:', e);
        sendResponse({ success: false });
      }
    })();
    return true;
  } else if (request.action === 'snoozeAlert') {
    // User clicked "Snooze 1 hour" on the in-page overlay
    const key = `${request.domain}-${request.limitType}`;
    snoozedAlerts.set(key, Date.now() + 3600000); // snooze for 1 hour
    console.log(`Snoozed alert for ${key} for 1 hour`);
    sendResponse({ success: true });
    return true;

  } else if (request.action === 'updateSettings') {
    // FIX 5: Now that IDLE_THRESHOLD and MEDIA_IDLE_THRESHOLD are `let`,
    // this reassignment works correctly. Previously the const TypeError
    // prevented this block from completing and sendResponse was never called.
    chrome.storage.local.get(['settings']).then((data) => {
      if (data.settings) {
        const oldIdle = IDLE_THRESHOLD;
        const oldMedia = MEDIA_IDLE_THRESHOLD;

        IDLE_THRESHOLD = data.settings.idleThreshold || 60;
        MEDIA_IDLE_THRESHOLD = data.settings.mediaIdleThreshold || 1800;

        if (oldIdle !== IDLE_THRESHOLD) {
          console.log(`Idle threshold updated: ${oldIdle}s → ${IDLE_THRESHOLD}s`);
        }
        if (oldMedia !== MEDIA_IDLE_THRESHOLD) {
          console.log(`Media idle threshold updated: ${oldMedia}s → ${MEDIA_IDLE_THRESHOLD}s`);
        }
        
        // Also update the Chrome idle detection interval
        chrome.idle.setDetectionInterval(Math.min(IDLE_THRESHOLD, 60));
      }
      sendResponse({ success: true });
    });
    return true;
  }
});

// Handle extension startup
chrome.runtime.onStartup.addListener(() => {
  console.log('TimeUP extension started');
  startSaveTimer();
  setupWindowFocusTracking();
});


chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.domains) return;

  const newDomains = changes.domains.newValue || {};
  const oldDomains = changes.domains.oldValue || {};

  // Find which domains had their LIMIT changed
  for (const [domain, newData] of Object.entries(newDomains)) {
    const oldData = oldDomains[domain];
    const newDaily  = newData.limits?.daily  || 0;
    const newWeekly = newData.limits?.weekly || 0;
    const oldDaily  = oldData?.limits?.daily  || 0;
    const oldWeekly = oldData?.limits?.weekly || 0;

    // Only act if a limit actually changed
    if (newDaily !== oldDaily || newWeekly !== oldWeekly) {
      console.log(`Limit changed for ${domain}: daily ${oldDaily}s→${newDaily}s, weekly ${oldWeekly}s→${newWeekly}s`);

      // Clear any existing snooze for this domain so new limit is checked fresh
      snoozedAlerts.delete(`${domain}-daily`);
      snoozedAlerts.delete(`${domain}-weekly`);

      // Also clear persisted notification cooldown for this domain
      // so the new limit triggers a fresh alert if already exceeded
      const stored = await chrome.storage.local.get(['notificationTimes']);
      const times  = stored.notificationTimes || {};
      delete times[`${domain}-daily-exceeded`];
      delete times[`${domain}-daily-warning`];
      delete times[`${domain}-weekly-exceeded`];
      delete times[`${domain}-weekly-warning`];
      await chrome.storage.local.set({ notificationTimes: times });

      // Immediately check limits with new values
      await checkLimits(domain, newData);
    }
  }
});

// Debug logging
console.log('TimeUP background script loaded');
