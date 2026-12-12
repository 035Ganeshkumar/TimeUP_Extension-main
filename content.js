// Wrap entire content script to avoid multiple injection issues
(function() {
  // Guard against multiple injections
  if (window.timeUPInjected) {
    console.log('TimeUP content script already injected, skipping...');
    return; // This return is now valid inside the function
  }
  window.timeUPInjected = true;

  // Content script for page interaction, idle detection, and media tracking
  let lastActivity = Date.now();
  let mediaElements = [];
  let mediaCheckInterval = null;
  let isMediaPlaying = false;

  // Track user activity
  function trackActivity() {
    lastActivity = Date.now();
  }

  // Check if any media is playing
  function checkMediaPlaying() {
    // Check video elements
    const videos = document.querySelectorAll('video');
    for (const video of videos) {
      if (!video.paused && !video.ended && video.readyState > 2) {
        return true;
      }
    }
    
    // Check audio elements
    const audios = document.querySelectorAll('audio');
    for (const audio of audios) {
      if (!audio.paused && !audio.ended && audio.readyState > 2) {
        return true;
      }
    }
    
    // Special check for YouTube
    if (window.location.hostname.includes('youtube.com')) {
      const ytPlayer = document.querySelector('#movie_player video');
      if (ytPlayer && !ytPlayer.paused) {
        return true;
      }
    }
    
    // Special check for Netflix
    if (window.location.hostname.includes('netflix.com')) {
      const nfPlayer = document.querySelector('video');
      if (nfPlayer && !nfPlayer.paused) {
        return true;
      }
    }
    
    // Check for Spotify web player
    if (window.location.hostname.includes('spotify.com')) {
      const spotifyPlayButton = document.querySelector('[data-testid="control-button-playpause"]');
      if (spotifyPlayButton && spotifyPlayButton.getAttribute('aria-label')?.includes('Pause')) {
        return true;
      }
    }
    
    return false;
  }

  // Setup media monitoring
  function setupMediaMonitoring() {
    // Clear existing interval
    if (mediaCheckInterval) {
      clearInterval(mediaCheckInterval);
    }
    
    // Check media state every second
    mediaCheckInterval = setInterval(() => {
      const wasPlaying = isMediaPlaying;
      isMediaPlaying = checkMediaPlaying();
      
      // If media state changed, track activity
      if (wasPlaying !== isMediaPlaying) {
        trackActivity();
        console.log('Media state changed:', isMediaPlaying ? 'playing' : 'paused');
      }
      
      // If media is playing, update activity
      if (isMediaPlaying) {
        lastActivity = Date.now();
      }
    }, 1000);
    
    // Add event listeners to all current media elements
    const allMedia = [...document.querySelectorAll('video, audio')];
    allMedia.forEach(media => {
      if (!mediaElements.includes(media)) {
        mediaElements.push(media);
        
        // Track media events
        media.addEventListener('play', trackActivity);
        media.addEventListener('pause', trackActivity);
        media.addEventListener('ended', trackActivity);
        media.addEventListener('seeked', trackActivity);
        media.addEventListener('volumechange', trackActivity);
      }
    });
  }

  // Activity event listeners
  document.addEventListener('mousemove', trackActivity, { passive: true });
  document.addEventListener('keypress', trackActivity, { passive: true });
  document.addEventListener('keydown', trackActivity, { passive: true });
  document.addEventListener('click', trackActivity, { passive: true });
  document.addEventListener('scroll', trackActivity, { passive: true });
  document.addEventListener('touchstart', trackActivity, { passive: true });
  document.addEventListener('touchmove', trackActivity, { passive: true });
  document.addEventListener('wheel', trackActivity, { passive: true });

  // Form interaction events
  document.addEventListener('input', trackActivity, { passive: true });
  document.addEventListener('change', trackActivity, { passive: true });
  document.addEventListener('focus', trackActivity, true);
  document.addEventListener('blur', trackActivity, true);

  // Handle page visibility changes
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      trackActivity();
    }
    console.log('Visibility changed:', document.visibilityState);
  });

  // Handle fullscreen changes (for video)
  document.addEventListener('fullscreenchange', trackActivity);
  document.addEventListener('webkitfullscreenchange', trackActivity);

  // Handle focus/blur events
  window.addEventListener('focus', () => {
    trackActivity();
    console.log('Window gained focus');
  });

  window.addEventListener('blur', () => {
    console.log('Window lost focus');
  });

  // ─── SINGLE unified message listener ────────────────────────────────────
  // NOTE: Chrome allows multiple onMessage listeners but only ONE can call
  // sendResponse reliably. All actions are merged here to avoid race conditions
  // where showLimitAlert and checkActivity would compete and one would be dropped.
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'checkActivity') {
      isMediaPlaying = checkMediaPlaying();
      sendResponse({
        lastActivity: lastActivity,
        isVisible: document.visibilityState === 'visible',
        hasFocus: document.hasFocus(),
        mediaPlaying: isMediaPlaying,
        timestamp: Date.now()
      });

    } else if (request.action === 'getPageInfo') {
      sendResponse({
        title: document.title,
        url: window.location.href,
        lastActivity: lastActivity,
        isVisible: document.visibilityState === 'visible',
        hasFocus: document.hasFocus(),
        mediaPlaying: checkMediaPlaying()
      });

    } else if (request.action === 'showLimitAlert') {
      showLimitAlert(
        request.domain,
        request.limitType,
        request.timeSpent,
        request.limitTime
      );
      sendResponse({ received: true });
    }

    // Return true keeps the message channel open for async sendResponse
    return true;
  });

  // Mutation observer to detect dynamically added media elements
  const observer = new MutationObserver((mutations) => {
    let mediaAdded = false;
    
    mutations.forEach((mutation) => {
      mutation.addedNodes.forEach((node) => {
        if (node.nodeName === 'VIDEO' || node.nodeName === 'AUDIO') {
          mediaAdded = true;
        } else if (node.nodeType === 1) { // Element node
          // Check for media elements in the added subtree
          const mediaInSubtree = node.querySelectorAll?.('video, audio');
          if (mediaInSubtree?.length > 0) {
            mediaAdded = true;
          }
        }
      });
    });
    
    if (mediaAdded) {
      console.log('New media elements detected');
      setupMediaMonitoring();
    }
  });

  // Start observing the document for media elements
  observer.observe(document.body, {
    childList: true,
    subtree: true
  });

  // Initialize
  trackActivity();
  setupMediaMonitoring();

  // Re-setup media monitoring periodically in case elements are missed
  setInterval(setupMediaMonitoring, 5000);

  // Log initialization
  console.log('TimeUP content script loaded for:', window.location.hostname);



  let alertOverlay = null; // keep reference so we don't show duplicates

  function showLimitAlert(domain, limitType, timeSpent, limitTime) {
    // Don't show a second overlay if one is already visible
    if (alertOverlay && document.body.contains(alertOverlay)) return;

    // Inject styles once
    if (!document.getElementById('timeup-alert-style')) {
      const style = document.createElement('style');
      style.id = 'timeup-alert-style';
      style.textContent = `
        #timeup-alert-overlay {
          position: fixed;
          inset: 0;
          background: rgba(0, 0, 0, 0.55);
          z-index: 2147483647;
          display: flex;
          align-items: center;
          justify-content: center;
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
          animation: timeup-fade-in 0.2s ease;
        }
        @keyframes timeup-fade-in {
          from { opacity: 0; }
          to   { opacity: 1; }
        }
        #timeup-alert-box {
          background: #1e1e2e;
          border: 1px solid #3b3b5c;
          border-radius: 12px;
          padding: 28px 32px;
          max-width: 420px;
          width: 90%;
          color: #e0e0f0;
          box-shadow: 0 20px 60px rgba(0,0,0,0.5);
          animation: timeup-slide-up 0.25s ease;
        }
        @keyframes timeup-slide-up {
          from { transform: translateY(20px); opacity: 0; }
          to   { transform: translateY(0);   opacity: 1; }
        }
        #timeup-alert-box .timeup-header {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-bottom: 12px;
        }
        #timeup-alert-box .timeup-logo {
          font-size: 22px;
        }
        #timeup-alert-box .timeup-title {
          font-size: 15px;
          font-weight: 600;
          color: #a0a0c0;
          letter-spacing: 0.3px;
        }
        #timeup-alert-box .timeup-message {
          font-size: 17px;
          font-weight: 500;
          color: #f0f0ff;
          margin-bottom: 20px;
          line-height: 1.5;
        }
        #timeup-alert-box .timeup-stats {
          background: #2a2a40;
          border-radius: 8px;
          padding: 12px 16px;
          margin-bottom: 22px;
          font-size: 13px;
          color: #9090b0;
          display: flex;
          justify-content: space-between;
        }
        #timeup-alert-box .timeup-stats span {
          color: #ff6b6b;
          font-weight: 600;
        }
        #timeup-alert-box .timeup-buttons {
          display: flex;
          gap: 10px;
        }
        #timeup-alert-box button {
          flex: 1;
          padding: 10px 0;
          border: none;
          border-radius: 8px;
          font-size: 14px;
          font-weight: 600;
          cursor: pointer;
          transition: opacity 0.15s;
        }
        #timeup-alert-box button:hover { opacity: 0.85; }
        #timeup-btn-snooze {
          background: #3b3b5c;
          color: #c0c0e0;
        }
        #timeup-btn-ok {
          background: #6c63ff;
          color: #ffffff;
        }
        #timeup-alert-box .timeup-warning {
          color: #ffa94d;
          font-size: 13px;
          margin-bottom: 16px;
          display: flex;
          align-items: center;
          gap: 6px;
        }
      `;
      document.head.appendChild(style);
    }

    const periodLabel = limitType === 'daily' ? 'Daily' : 'Weekly';
    const isWarning   = timeSpent < limitTime; // 80% warning vs full exceeded

    alertOverlay = document.createElement('div');
    alertOverlay.id = 'timeup-alert-overlay';
    alertOverlay.innerHTML = `
      <div id="timeup-alert-box">
        <div class="timeup-header">
          <span class="timeup-logo">⏱️</span>
          <span class="timeup-title">TimeUP – Website Time Tracker</span>
        </div>
        <div class="timeup-message">
          ${isWarning
            ? `⚠️ You've used <strong>80%</strong> of your ${periodLabel.toLowerCase()} limit on <strong>${domain}</strong>.`
            : `🚫 Your <strong>${periodLabel} limit</strong> for <strong>${domain}</strong> has been exceeded!`
          }
        </div>
        <div class="timeup-stats">
          <div>Time spent: <span>${timeSpent}</span></div>
          <div>Limit: <span>${limitTime}</span></div>
        </div>
        ${!isWarning ? `<div class="timeup-warning">⚠️ Consider taking a break or adjusting your limit.</div>` : ''}
        <div class="timeup-buttons">
          <button id="timeup-btn-snooze">Snooze 1 hour</button>
          <button id="timeup-btn-ok">OK, Got it</button>
        </div>
      </div>
    `;

    document.body.appendChild(alertOverlay);

    // OK button — just close the overlay
    document.getElementById('timeup-btn-ok').addEventListener('click', () => {
      alertOverlay.remove();
      alertOverlay = null;
    });

    // Snooze button — close overlay and tell background to snooze
    document.getElementById('timeup-btn-snooze').addEventListener('click', () => {
      chrome.runtime.sendMessage({
        action: 'snoozeAlert',
        domain: domain,
        limitType: limitType
      });
      alertOverlay.remove();
      alertOverlay = null;
    });

    // Also close on backdrop click
    alertOverlay.addEventListener('click', (e) => {
      if (e.target === alertOverlay) {
        alertOverlay.remove();
        alertOverlay = null;
      }
    });
  }

  // (showLimitAlert is handled in the unified listener above)

  // Cleanup on unload
  window.addEventListener('beforeunload', () => {
    if (mediaCheckInterval) {
      clearInterval(mediaCheckInterval);
    }
    observer.disconnect();
    delete window.timeUPInjected;
  });

})(); // Execute immediately
