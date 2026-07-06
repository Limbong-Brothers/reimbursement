// Vercel Speed Insights initialization
// This script injects the Vercel Speed Insights tracking
(function() {
  'use strict';
  
  // Initialize the queue
  if (!window.si) {
    window.si = function() {
      (window.siq = window.siq || []).push(arguments);
    };
  }
  
  // Configuration
  var isDev = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  var scriptSrc = isDev 
    ? 'https://va.vercel-scripts.com/v1/speed-insights/script.debug.js'
    : '/_vercel/speed-insights/script.js';
  
  // Check if script already exists
  if (document.head.querySelector('script[src*="speed-insights"]')) {
    return;
  }
  
  // Create and inject the script
  var script = document.createElement('script');
  script.src = scriptSrc;
  script.defer = true;
  script.dataset.sdkn = '@vercel/speed-insights';
  script.dataset.sdkv = '2.0.0';
  
  if (isDev) {
    script.dataset.debug = 'true';
  }
  
  script.onerror = function() {
    console.log('[Vercel Speed Insights] Failed to load script from ' + scriptSrc + '. Please check if any content blockers are enabled and try again.');
  };
  
  document.head.appendChild(script);
})();
