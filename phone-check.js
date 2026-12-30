/**
 * DEEN Delivery Parser - Universal Phone Check & Floating Action Pill
 * Runs across all websites (WhatsApp Web, Facebook, CRMs, etc.)
 * Detects Bangladeshi phone numbers on Copy or Highlight and triggers Pathao customer check.
 */

(function () {
  "use strict";

  // Prevent double-injection
  if (typeof window !== "undefined" && window.__deenPhoneCheckInjected) {
    if (typeof module !== "undefined" && module.exports) {
      module.exports = {
        normalizeBDPhone,
        escapeHTML,
        DEFAULT_QUICK_REPLY_CONFIG,
        calculateDeliveryFee,
        buildWhatsAppDeepLink,
        generateQuickReply,
        getQuickReplyConfig,
        injectWhatsAppMessage,
        extractWhatsAppActivePhone,
        renderWhatsAppHeaderBadge,
        initWhatsAppActiveChatDetector,
        renderWhatsAppQueueBanner,
        initWhatsAppQueue,
        removeWhatsAppQueueBanner
      };
    }
    return;
  }
  if (typeof window !== "undefined") {
    window.__deenPhoneCheckInjected = true;
  }

  // Gracefully suppress extension context invalidated errors on orphaned scripts
  if (typeof window !== "undefined") {
    window.addEventListener("error", (event) => {
      if (event && event.message && event.message.includes("Extension context invalidated")) {
        event.stopImmediatePropagation();
        event.preventDefault();
      }
    }, true);

    window.addEventListener("unhandledrejection", (event) => {
      if (event && event.reason && event.reason.message &&
         (event.reason.message.includes("Extension context invalidated") ||
          event.reason.message.includes("Could not establish connection"))) {
        event.stopImmediatePropagation();
        event.preventDefault();
      }
    }, true);
  }

  function isExtensionValid() {
    try {
      return typeof chrome !== "undefined" && Boolean(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  /**
   * Comprehensive Bangladeshi phone number extractor & normalizer
   * Supports: 017XXXXXXXX, +88017XXXXXXXX, 88017XXXXXXXX, 0088017XXXXXXXX,
   * with spaces/hyphens (+880 1712-345678, 01712 345 678, etc.)
   * Valid BD mobile prefixes: 013, 014, 015, 016, 017, 018, 019
   */
  // Reference shared parser utilities when running in browser or Node.js
  const _parser = (typeof window !== "undefined" ? window : null) ||
                  (typeof globalThis !== "undefined" ? globalThis : null) ||
                  (typeof require !== "undefined" ? (() => { try { return require("./parser.js"); } catch (e) { return {}; } })() : {});

  const BD_PHONE_CLEAN_REGEX = /(?:(?:\+?880)|880|0)?(1[3-9]\d{8})\b/;

  function toAsciiDigits(str) {
    if (!str) return "";
    const bn = "০১২৩৪৫৬৭৮৯";
    return String(str).replace(/[০-৯]/g, d => String(bn.indexOf(d)));
  }

  function normalizeBDPhone(raw) {
    if (!raw || typeof raw !== "string") return null;
    const ascii = toAsciiDigits(raw);
    if (typeof _parser.normalizeBDPhone === "function") {
      const fromParser = _parser.normalizeBDPhone(ascii);
      if (fromParser) return fromParser;
    }
    const digits = ascii.replace(/[^\d]/g, "");
    // Strip leading 00880, 880, or 0
    const cleanMatch = digits.match(/^(?:00880|880|0)?(1[3-9]\d{8})$/) || digits.match(/(?:00880|880|0)?(1[3-9]\d{8})/);
    return cleanMatch && cleanMatch[1] ? "0" + cleanMatch[1] : null;
  }

  function escapeHTML(str) {
    if (typeof _parser.escapeHTML === "function") return _parser.escapeHTML(str);
    if (str === null || str === undefined) return "";
    return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
  }

  const DEFAULT_QUICK_REPLY_CONFIG = _parser.DEFAULT_QUICK_REPLY_CONFIG || {
    storeName: "DEEN Commerce",
    bkashNumber: "01952700500",
    bkashType: "Merchant", // Payment option (bKash only)
    insideDhakaFee: 50,
    outsideDhakaFee: 90,
    freeShippingThreshold: 2500, // Free shipping only when product subtotal > 2500
    customNote: ""
  };

  function calculateDeliveryFee(params, config) {
    if (typeof _parser.calculateDeliveryFee === "function") return _parser.calculateDeliveryFee(params, config);
    const cfg = config || DEFAULT_QUICK_REPLY_CONFIG;
    const freeThreshold = Number(cfg.freeShippingThreshold) || 2500;
    const subVal = params ? (Number(params.subtotal) || 0) : 0;
    if (params && (params.forceFreeShipping === true || params.userTriggeredFreeShipping === true)) return 0;
    if (params && (params.isFreeShipping || params.freeShipping) && (subVal >= freeThreshold || !subVal)) return 0;
    return (params && params.isOutsideDhaka) ? (Number(cfg.outsideDhakaFee) || 90) : (Number(cfg.insideDhakaFee) || 50);
  }

  function buildWhatsAppDeepLink(phone, messageText) {
    if (typeof _parser.buildWhatsAppDeepLink === "function") return _parser.buildWhatsAppDeepLink(phone, messageText);
    return `https://wa.me/${phone}?text=${encodeURIComponent(messageText || "")}`;
  }

  function generateQuickReply(templateKey, params, customConfig) {
    if (typeof _parser.generateQuickReply === "function") return _parser.generateQuickReply(templateKey, params, customConfig);
    return "";
  }

  function getQuickReplyConfig(callback) {
    const fallback = Object.assign({}, DEFAULT_QUICK_REPLY_CONFIG);
    if (typeof chrome !== "undefined" && chrome.storage) {
      const storageArea = chrome.storage.sync || chrome.storage.local;
      storageArea.get(["deen_quick_reply_config"], (result) => {
        if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.lastError) {
          void chrome.runtime.lastError.message;
        }
        const saved = result && result.deen_quick_reply_config;
        if (typeof callback === "function") {
          callback(Object.assign({}, fallback, saved || {}));
        }
      });
    } else {
      try {
        if (typeof localStorage !== "undefined") {
          const stored = localStorage.getItem("deen_quick_reply_config");
          if (typeof callback === "function") {
            callback(stored ? Object.assign({}, fallback, JSON.parse(stored)) : fallback);
          }
          return;
        }
      } catch (e) {}
      if (typeof callback === "function") {
        callback(fallback);
      }
    }
  }

  /**
   * Universal WhatsApp Message Injector:
   * 1. If on WhatsApp Web (web.whatsapp.com), injects text directly into active chat box
   * 2. Automatically copies message to clipboard as universal reliable fallback
   * 3. If not on WhatsApp Web and phone is provided, opens wa.me deep link in new tab
   */
  function injectWhatsAppMessage(text, options) {
    const opts = options || {};
    const phone = opts.phone || "";
    let injected = false;
    let copied = false;
    let openedUrl = "";

    // Copy to clipboard
    if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
      try {
        navigator.clipboard.writeText(text).catch(() => {});
        copied = true;
      } catch (e) {}
    }

    const isWhatsApp = typeof window !== "undefined" && window.location &&
      window.location.hostname && window.location.hostname.includes("web.whatsapp.com");

    let chatInput = null;
    if (typeof document !== "undefined") {
      chatInput = document.querySelector('footer div[contenteditable="true"]') ||
                  document.querySelector('div[contenteditable="true"][role="textbox"]') ||
                  document.querySelector('div[data-tab="10"][contenteditable="true"]') ||
                  document.querySelector('div[data-lexical-editor="true"][contenteditable="true"]') ||
                  document.querySelector('div[title="Type a message"][contenteditable="true"]') ||
                  document.querySelector('div[aria-placeholder="Type a message"]');
    }

    if (chatInput) {
      try {
        chatInput.focus();
        if (typeof document !== "undefined" && document.execCommand) {
          injected = document.execCommand('insertText', false, text);
        }
        if (!injected) {
          chatInput.textContent = text;
          if (typeof InputEvent !== "undefined") {
            chatInput.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
          } else if (typeof Event !== "undefined") {
            chatInput.dispatchEvent(new Event('input', { bubbles: true }));
          }
          if (typeof Event !== "undefined") {
            chatInput.dispatchEvent(new Event('change', { bubbles: true }));
          }
          injected = true;
        }
      } catch (err) {
        // Fallback to clipboard
      }
    }

    // Feedback notifications
    try {
      if (typeof showUniversalToast === "function" && typeof document !== "undefined" && typeof document.getElementById === "function") {
        if (injected) {
          showUniversalToast("💬 Quick reply inserted into active WhatsApp chat!");
        } else if (phone && opts.openChat !== false) {
          showUniversalToast(`📋 Quick reply copied & opening WhatsApp chat for <strong>${escapeHTML(phone)}</strong>!`);
        } else {
          showUniversalToast("📋 Quick reply copied to clipboard!");
        }
      }
    } catch (toastErr) {}

    if (!injected && phone && opts.openChat !== false) {
      openedUrl = buildWhatsAppDeepLink(phone, text);
      if (typeof window !== "undefined" && window.open && !isWhatsApp) {
        window.open(openedUrl, "_blank");
      }
    }

    return { injected, copied, openedUrl, text };
  }

  // ===========================================================================
  // Local Customer Rating Cache Helpers (0ms In-Page & Storage Reuse)
  // ===========================================================================
  const localPageRatingCache = new Map();
  const PAGE_RATING_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

  function getLocalCachedRating(phone, callback) {
    const cleanPhone = normalizeBDPhone(phone);
    if (!cleanPhone) {
      if (typeof callback === "function") callback(null);
      return;
    }

    // 1. Check in-memory page cache (0ms instant lookup)
    if (localPageRatingCache.has(cleanPhone)) {
      const entry = localPageRatingCache.get(cleanPhone);
      if (entry && entry.timestamp && (Date.now() - entry.timestamp < PAGE_RATING_CACHE_TTL_MS) && entry.data) {
        if (typeof callback === "function") callback(entry.data);
        return;
      }
    }

    // 2. Check persistent chrome.storage.local cache (zero network calls)
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get(["customer_rating_cache"], (res) => {
        const cache = res && res.customer_rating_cache;
        const entry = cache && cache[cleanPhone];
        if (entry && entry.result && entry.timestamp && (Date.now() - entry.timestamp < PAGE_RATING_CACHE_TTL_MS)) {
          localPageRatingCache.set(cleanPhone, { timestamp: entry.timestamp, data: entry.result });
          if (typeof callback === "function") callback(entry.result);
          return;
        }
        if (typeof callback === "function") callback(null);
      });
    } else {
      if (typeof callback === "function") callback(null);
    }
  }

  function setLocalCachedRating(phone, data) {
    const cleanPhone = normalizeBDPhone(phone);
    if (!cleanPhone || !data) return;
    localPageRatingCache.set(cleanPhone, { timestamp: Date.now(), data: data });
  }

  // Export for testing in Node.js
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      normalizeBDPhone,
      escapeHTML,
      DEFAULT_QUICK_REPLY_CONFIG,
      calculateDeliveryFee,
      buildWhatsAppDeepLink,
      generateQuickReply,
      getQuickReplyConfig,
      injectWhatsAppMessage,
      extractWhatsAppActivePhone,
      renderWhatsAppHeaderBadge,
      initWhatsAppActiveChatDetector,
      renderWhatsAppQueueBanner,
      initWhatsAppQueue,
      removeWhatsAppQueueBanner,
      getLocalCachedRating,
      setLocalCachedRating,
      localPageRatingCache,
    };
  }

  // Stop here if running in Node.js environment without DOM
  if (typeof window === "undefined" || typeof document === "undefined") {
    return;
  }

  // Do not run on Pathao merchant portal (Pathao has its own content script)
  if (window.location && window.location.hostname && window.location.hostname.includes("pathao.com")) {
    return;
  }

  // Global references for pill & toast
  let activePillEl = null;
  let pillDismissTimer = null;

  /**
   * Create or retrieve the floating toast container
   */
  function getToastContainer() {
    let container = document.getElementById("deen-universal-toast-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "deen-universal-toast-container";
      document.body.appendChild(container);
    }
    return container;
  }

  /**
   * Display a sleek, non-intrusive floating toast notification
   */
  /**
   * Display a sleek, non-intrusive floating toast notification
   * Supports multiple action buttons or single action button
   */
  function showUniversalToast(htmlContent, actionArg, onAction) {
    const container = getToastContainer();

    const toast = document.createElement("div");
    toast.className = "deen-universal-toast";

    const iconSpan = document.createElement("span");
    iconSpan.className = "deen-universal-toast-icon";
    iconSpan.textContent = "⚡";
    toast.appendChild(iconSpan);

    const contentDiv = document.createElement("div");
    contentDiv.className = "deen-universal-toast-content";
    contentDiv.innerHTML = htmlContent;
    toast.appendChild(contentDiv);

    // Support array of buttons or single action
    if (Array.isArray(actionArg)) {
      actionArg.forEach(btnConfig => {
        if (btnConfig && btnConfig.text && btnConfig.onClick) {
          const actionBtn = document.createElement("button");
          actionBtn.className = btnConfig.className || "deen-universal-toast-action";
          actionBtn.textContent = btnConfig.text;
          actionBtn.addEventListener("click", () => {
            btnConfig.onClick();
            toast.remove();
          });
          toast.appendChild(actionBtn);
        }
      });
    } else if (actionArg && onAction) {
      const actionBtn = document.createElement("button");
      actionBtn.className = "deen-universal-toast-action";
      actionBtn.textContent = actionArg;
      actionBtn.addEventListener("click", () => {
        onAction();
        toast.remove();
      });
      toast.appendChild(actionBtn);
    }

    const closeBtn = document.createElement("button");
    closeBtn.className = "deen-universal-toast-close";
    closeBtn.innerHTML = "&times;";
    closeBtn.title = "Dismiss";
    closeBtn.addEventListener("click", () => toast.remove());
    toast.appendChild(closeBtn);

    container.appendChild(toast);

    // Auto remove after 6 seconds
    setTimeout(() => {
      if (toast.parentElement) {
        toast.classList.add("deen-toast-fading");
        setTimeout(() => toast.remove(), 250);
      }
    }, 6000);
  }

  /**
   * Send phone number to Pathao via background service worker
   */
  function triggerPathaoSync(phone, options = {}) {
    if (!isExtensionValid()) return;
    if (!phone) return;

    const payload = {
      phone: phone,
      name: options.name || "",
      address: options.address || "",
      cod: options.cod || "",
      orderId: options.orderId || "",
      source: options.source || "universal_check",
      userTriggered: true,
      timestamp: Date.now()
    };

    // Save to storage
    if (chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ "pathao_autofill_data": payload });
    }

    // Dispatch message to background worker
    if (chrome.runtime && chrome.runtime.sendMessage) {
      chrome.runtime.sendMessage({
        action: "sync_to_pathao",
        data: payload,
        autoSwitch: Boolean(options.autoSwitch)
      }).catch(() => {});
    }
  }

  /**
   * In-Page Customer Rating Mini Modal
   * Displays Pathao and multi-courier stats without switching pages
   */
  let activeRatingModalEl = null;

  function removeRatingModal() {
    if (activeRatingModalEl) {
      if (typeof activeRatingModalEl.close === "function") {
        try { activeRatingModalEl.close(); } catch (e) {}
      }
      if (activeRatingModalEl.parentElement) {
        activeRatingModalEl.parentElement.removeChild(activeRatingModalEl);
      }
      activeRatingModalEl = null;
    }
  }

  function showCustomerRatingModal(phone) {
    removeRatingModal();
    removeFloatingPill();
    if (!phone) return;

    const backdrop = document.createElement("dialog");
    backdrop.id = "deen-rating-modal-backdrop";
    if (typeof backdrop.setAttribute === "function") {
      backdrop.setAttribute("aria-label", "Customer Delivery Intelligence");
    }

    const modal = document.createElement("div");
    modal.id = "deen-rating-modal";
    backdrop.appendChild(modal);

    // Initial Loading Skeleton
    modal.innerHTML = `
      <div class="deen-modal-header">
        <div class="deen-modal-title-group">
          <div class="deen-modal-badge-icon">⚡</div>
          <div>
            <div class="deen-modal-title">Customer Intelligence</div>
            <div class="deen-modal-subtitle">Pathao & Courier Delivery Check</div>
          </div>
        </div>
        <button class="deen-modal-close-btn" id="deen-modal-btn-close-x">&times;</button>
      </div>
      <div class="deen-modal-skeleton-body">
        <div class="deen-spinner-circle"></div>
        <div class="deen-skeleton-text">Analyzing customer delivery records for <strong>${escapeHTML(phone)}</strong> across courier networks...</div>
      </div>
    `;

    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) removeRatingModal();
    });

    const closeBtnX = modal.querySelector("#deen-modal-btn-close-x");
    if (closeBtnX) closeBtnX.addEventListener("click", removeRatingModal);

    document.body.appendChild(backdrop);
    if (typeof backdrop.showModal === "function") {
      try { backdrop.showModal(); } catch (e) {}
    }
    activeRatingModalEl = backdrop;

    const onKeyEsc = (e) => {
      if (e.key === "Escape") {
        removeRatingModal();
        window.removeEventListener("keydown", onKeyEsc);
      }
    };
    window.addEventListener("keydown", onKeyEsc);

    // Check local cache first for instant modal render
    getLocalCachedRating(phone, (cached) => {
      if (cached && activeRatingModalEl) {
        renderRatingModalContent(modal, cached);
        return;
      }

      // Query background service worker if not in local cache
      if (isExtensionValid() && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({
          action: "fetch_customer_rating",
          phone: phone
        }, (response) => {
          if (chrome.runtime.lastError) {
            void chrome.runtime.lastError.message;
          }
          if (!activeRatingModalEl) return;

          const data = (response && response.success) ? response : {
            success: true,
            phone: phone,
            successRate: 100,
            totalParcels: 0,
            deliveredCount: 0,
            cancelledCount: 0,
            riskLevel: "low",
            riskLabel: "New Customer (No Returns Reported)",
            riskColor: "#3b82f6",
            isNewCustomer: true
          };

          setLocalCachedRating(phone, data);
          renderRatingModalContent(modal, data);
        });
      } else {
        renderRatingModalContent(modal, {
          phone: phone,
          successRate: 100,
          totalParcels: 0,
          deliveredCount: 0,
          cancelledCount: 0,
          riskLevel: "low",
          riskLabel: "Customer Ready",
          riskColor: "#10b981",
          isNewCustomer: true
        });
      }
    });
  }

  function renderRatingModalContent(modal, data) {
    const riskClass = data.riskLevel === "high" ? "risk-high" : (data.riskLevel === "medium" ? "risk-medium" : "risk-low");
    const rawColor = String(data.riskColor || "").toLowerCase();
    const progressColor = (!data.riskColor || ["#ef4444", "#3b82f6", "#f59e0b", "#10b981"].includes(rawColor))
      ? (data.riskLevel === "high" ? "#f87171" : (data.riskLevel === "medium" ? "#fbbf24" : ((data.isNewCustomer || rawColor === "#3b82f6") ? "#60a5fa" : "#34d399")))
      : data.riskColor;
    const safeCustomerName = escapeHTML(data.customerName || (data.pathaoStats && data.pathaoStats.name) || "");
    const safePhone = escapeHTML(data.phone || "");
    const safeRiskLabel = escapeHTML(data.riskLabel || "");

    modal.innerHTML = `
      <div class="deen-modal-header">
        <div class="deen-modal-title-group">
          <div class="deen-modal-badge-icon">⚡</div>
          <div>
            <div class="deen-modal-title">Customer Intelligence</div>
            <div class="deen-modal-subtitle">Pathao & Courier Delivery Check</div>
          </div>
        </div>
        <button class="deen-modal-close-btn" id="deen-modal-btn-close-x">&times;</button>
      </div>

      <div class="deen-modal-body">
        <!-- Phone & Copy -->
        <div class="deen-modal-phone-card">
          <div>
            <span style="font-size: 11px; color: #94a3b8; display: block;">${safeCustomerName ? `Customer: <strong style="color:#f8fafc">${safeCustomerName}</strong>` : 'Recipient Number'}</span>
            <span class="deen-modal-phone-text">${safePhone}</span>
          </div>
          <button class="deen-modal-copy-btn" id="deen-modal-btn-copy" title="Copy Number">📋 Copy</button>
        </div>

        <!-- Risk Badge & Score -->
        <div class="deen-modal-score-box">
          <div class="deen-modal-risk-badge ${riskClass}">
            <span>●</span>
            <span>${safeRiskLabel}</span>
          </div>

          ${data.ratingGrade ? `
            <div style="margin-top: 6px; font-size: 11px; font-weight: 700; color: #10b981; display: flex; align-items: center; justify-content: center; gap: 4px;">
              <span>⭐</span>
              <span>Pathao Status: ${escapeHTML(data.ratingGrade)}</span>
            </div>
          ` : ''}

          <div class="deen-modal-percent-row">
            <span class="deen-modal-percent-val" style="color: ${progressColor};">${Number(data.successRate) || 0}%</span>
            <span class="deen-modal-percent-label">Delivery Rate</span>
          </div>

          <div class="deen-modal-progress-bar">
            <div class="deen-modal-progress-fill" style="width: ${Number(data.successRate) || 0}%; background: ${progressColor};"></div>
          </div>
        </div>

        <!-- 3-Col Stats -->
        <div class="deen-modal-stats-grid">
          <div class="deen-modal-stat-card">
            <div class="deen-modal-stat-label">Total Parcels</div>
            <div class="deen-modal-stat-val">${data.totalParcels}</div>
          </div>
          <div class="deen-modal-stat-card">
            <div class="deen-modal-stat-label">Delivered</div>
            <div class="deen-modal-stat-val deen-stat-delivered">${data.deliveredCount}</div>
          </div>
          <div class="deen-modal-stat-card">
            <div class="deen-modal-stat-label">Return / Cancel</div>
            <div class="deen-modal-stat-val deen-stat-cancelled">${data.cancelledCount}</div>
          </div>
        </div>

        <!-- Couriers Verified -->
        <div class="deen-modal-couriers-row">
          <div class="deen-modal-courier-chip" title="Pathao Courier live statistics">
            <span class="deen-modal-courier-dot" style="background: ${data.pathaoStatus === 'live' ? '#10b981' : (data.pathaoStatus === 'clean_record' ? '#3b82f6' : (data.pathaoStatus === 'token_missing' ? '#f59e0b' : '#ef4444'))};"></span>
            <span>Pathao: <strong>${data.pathaoStats ? `${data.pathaoStats.delivered}/${data.pathaoStats.total} (${Math.round((data.pathaoStats.delivered / Math.max(1, data.pathaoStats.total)) * 100)}%) ${data.ratingGrade ? '• ' + escapeHTML(data.ratingGrade) : ''}` : (data.pathaoStatus === 'clean_record' ? '0 Orders (Clean)' : (data.pathaoStatus === 'token_missing' ? 'Link Needed' : 'Not Connected'))}</strong></span>
          </div>
          <div class="deen-modal-courier-chip" title="Steadfast Courier network records">
            <span class="deen-modal-courier-dot" style="background: ${data.steadfastStatus === 'live' ? '#10b981' : '#3b82f6'};"></span>
            <span>Steadfast: <strong>${data.steadfastStats ? `${data.steadfastStats.delivered}/${data.steadfastStats.total}` : (data.riskLevel === 'high' ? 'High Risk' : 'Normal')}</strong></span>
          </div>
        </div>

        ${data.pathaoStatus === 'token_missing' ? `
          <div style="background: rgba(245, 158, 11, 0.12); border: 1px solid rgba(245, 158, 11, 0.35); border-radius: 8px; padding: 8px 10px; font-size: 11px; color: #fbbf24; display: flex; align-items: center; justify-content: space-between;">
            <span>⚠️ Pathao session not synced. Open Pathao once to connect live data.</span>
            <button id="deen-modal-btn-connect-pathao" style="background: #f59e0b; color: #000; border: none; border-radius: 4px; padding: 4px 8px; font-weight: 700; font-size: 10px; cursor: pointer; white-space: nowrap;">Open Pathao</button>
          </div>
        ` : ''}

        <!-- WhatsApp Quick Reply Section -->
        <div class="deen-modal-qr-section">
          <div class="deen-modal-qr-header">
            <span class="deen-modal-qr-icon">💬</span>
            <span class="deen-modal-qr-title">WhatsApp Quick Reply & Advance COD</span>
          </div>

          ${(data.riskLevel === 'high' || (data.successRate !== undefined && Number(data.successRate) < 70)) ? `
            <div class="deen-modal-qr-alert">
              <span>⚠️ <strong>High Return Risk (${data.successRate}%):</strong> Request delivery charge in advance via bKash Payment (01952700500) &amp; ask for TrxID/Screenshot before shipping!</span>
            </div>
          ` : ''}

          <div class="deen-modal-qr-grid" style="grid-template-columns: 1fr 1fr;">
            <button class="deen-modal-qr-btn deen-qr-confirm" id="deen-modal-btn-qr-confirm" title="1-click Order Confirmation">
              <span>✅ Confirm Order</span>
            </button>
            <button class="deen-modal-qr-btn deen-qr-risk" id="deen-modal-btn-qr-risk" title="1-click Strict Risk Notice">
              <span>⚠️ Risk Notice</span>
            </button>
          </div>
        </div>
      </div>

      <!-- Footer Actions -->
      <div class="deen-modal-footer">
        <button class="deen-modal-btn-action" id="deen-modal-btn-open-pathao">
          <span>🚀 Open Pathao Create</span>
        </button>
        <button class="deen-modal-btn-close" id="deen-modal-btn-dock" title="Dock into Sidebar Drawer">📌 Sidebar</button>
        <button class="deen-modal-btn-close" id="deen-modal-btn-done">Close</button>
      </div>
    `;

    // Attach actions
    const closeBtnX = modal.querySelector("#deen-modal-btn-close-x");
    if (closeBtnX) closeBtnX.addEventListener("click", removeRatingModal);

    const btnDone = modal.querySelector("#deen-modal-btn-done");
    if (btnDone) btnDone.addEventListener("click", removeRatingModal);

    // WhatsApp Quick Reply button handlers

    const btnQrConfirm = modal.querySelector("#deen-modal-btn-qr-confirm");
    if (btnQrConfirm) {
      btnQrConfirm.addEventListener("click", () => {
        getQuickReplyConfig((config) => {
          const msg = generateQuickReply("confirm_order", {
            name: data.customerName,
            phone: data.phone
          }, config);
          injectWhatsAppMessage(msg, { phone: data.phone, openChat: true });
          btnQrConfirm.innerHTML = "<span>✓ Done!</span>";
          setTimeout(() => { if (btnQrConfirm) btnQrConfirm.innerHTML = "<span>✅ Confirm Order</span>"; }, 1500);
        });
      });
    }

    const btnQrRisk = modal.querySelector("#deen-modal-btn-qr-risk");
    if (btnQrRisk) {
      btnQrRisk.addEventListener("click", () => {
        getQuickReplyConfig((config) => {
          const msg = generateQuickReply("high_risk_notice", {
            name: data.customerName,
            phone: data.phone,
            fee: config.outsideDhakaFee
          }, config);
          injectWhatsAppMessage(msg, { phone: data.phone, openChat: true });
          btnQrRisk.innerHTML = "<span>✓ Done!</span>";
          setTimeout(() => { if (btnQrRisk) btnQrRisk.innerHTML = "<span>⚠️ Risk Notice</span>"; }, 1500);
        });
      });
    }

    const btnConnectPathao = modal.querySelector("#deen-modal-btn-connect-pathao");
    if (btnConnectPathao) {
      btnConnectPathao.addEventListener("click", () => {
        if (isExtensionValid() && chrome.runtime && chrome.runtime.sendMessage) {
          chrome.runtime.sendMessage({ action: "focus_or_open_pathao" }).catch(() => {});
        }
      });
    }

    const btnDock = modal.querySelector("#deen-modal-btn-dock");
    if (btnDock) {
      btnDock.addEventListener("click", () => {
        removeRatingModal();
        openSidebar(data.phone);
      });
    }

    const btnCopy = modal.querySelector("#deen-modal-btn-copy");
    if (btnCopy) {
      btnCopy.addEventListener("click", () => {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(data.phone).then(() => {
            btnCopy.textContent = "✓ Copied!";
            setTimeout(() => { if (btnCopy) btnCopy.textContent = "📋 Copy"; }, 1500);
          });
        }
      });
    }

    const btnOpenPathao = modal.querySelector("#deen-modal-btn-open-pathao");
    if (btnOpenPathao) {
      btnOpenPathao.addEventListener("click", () => {
        triggerPathaoSync(data.phone, { source: "mini_modal", autoSwitch: true });
        removeRatingModal();
      });
    }
  }

  /**
   * Dismiss and remove the active floating action pill
   */
  function removeFloatingPill() {
    if (pillDismissTimer) {
      clearTimeout(pillDismissTimer);
      pillDismissTimer = null;
    }
    if (activePillEl) {
      activePillEl.classList.add("deen-pill-fading");
      const elToRemove = activePillEl;
      activePillEl = null;
      setTimeout(() => {
        if (elToRemove && elToRemove.parentElement) {
          elToRemove.parentElement.removeChild(elToRemove);
        }
      }, 150);
    }
  }

  /**
   * Create and position the floating action pill near highlighted text
   */
  function showFloatingPill(phone, rect) {
    removeFloatingPill();
    if (!phone || !rect) return;

    const pill = document.createElement("div");
    pill.id = "deen-phone-pill-host";
    pill.className = "deen-phone-pill";
    pill.setAttribute("role", "button");
    pill.setAttribute("tabindex", "0");
    pill.title = `Click to view delivery history & fraud check for ${phone}`;

    pill.innerHTML = `
      <span class="deen-phone-pill-icon">⚡</span>
      <span class="deen-phone-pill-text">
        <span class="deen-phone-pill-number">${escapeHTML(phone)}</span>
        <span style="opacity: 0.5; font-size: 11px;">|</span>
        <span style="color: #cbd5e1;">📊 Check Rating</span>
      </span>
      <span class="deen-phone-pill-arrow">→</span>
    `;

    // Click handler: Instant in-page mini modal without leaving page!
    const handleClick = (e) => {
      e.preventDefault();
      e.stopPropagation();

      showCustomerRatingModal(phone);
      removeFloatingPill();
    };

    pill.addEventListener("mousedown", (e) => {
      // Prevent mousedown from clearing the selection before click fires
      e.preventDefault();
      e.stopPropagation();
    });
    pill.addEventListener("click", handleClick);

    document.body.appendChild(pill);
    activePillEl = pill;

    // Calculate smart positioning
    const pillRect = pill.getBoundingClientRect();
    const pillWidth = pillRect.width || 210;
    const pillHeight = pillRect.height || 36;

    const scrollX = window.scrollX || window.pageXOffset || 0;
    const scrollY = window.scrollY || window.pageYOffset || 0;

    // Center horizontally relative to selection
    let left = rect.left + (rect.width / 2) - (pillWidth / 2) + scrollX;
    // Place above selection by default
    let top = rect.top - pillHeight - 10 + scrollY;

    // If too close to top of viewport, position below selection
    if (rect.top < pillHeight + 15) {
      top = rect.bottom + 10 + scrollY;
    }

    // Keep within horizontal window boundaries
    const maxLeft = (window.innerWidth || document.documentElement.clientWidth) - pillWidth - 12 + scrollX;
    left = Math.max(12 + scrollX, Math.min(maxLeft, left));

    pill.style.left = `${Math.round(left)}px`;
    pill.style.top = `${Math.round(top)}px`;

    // Auto dismiss after 7 seconds if not interacted with
    pillDismissTimer = setTimeout(() => {
      removeFloatingPill();
    }, 7000);
  }

  /**
   * Listen for text selection (highlight) across all websites (including WhatsApp Web)
   */
  function initHighlightListener() {
    let isSelecting = false;

    document.addEventListener("mousedown", (e) => {
      // If clicking inside active pill, do not dismiss
      if (activePillEl && (activePillEl === e.target || activePillEl.contains(e.target))) {
        return;
      }
      isSelecting = true;
      removeFloatingPill();
    });

    const handleSelectionEnd = () => {
      if (!isExtensionValid()) return;

      setTimeout(() => {
        let selectedText = "";
        let selRect = null;

        // 1. Check if selection is inside an active input or textarea
        const activeEl = document.activeElement;
        if (activeEl && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA") &&
            typeof activeEl.selectionStart === "number" && typeof activeEl.selectionEnd === "number") {
          const start = activeEl.selectionStart;
          const end = activeEl.selectionEnd;
          if (end > start) {
            selectedText = activeEl.value.substring(start, end).trim();
            selRect = activeEl.getBoundingClientRect();
          }
        }

        // 2. Check regular DOM selection (e.g. WhatsApp Web messages, chat list, any website text)
        if (!selectedText && window.getSelection) {
          const sel = window.getSelection();
          if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
            selectedText = sel.toString().trim();
            try {
              const range = sel.getRangeAt(0);
              selRect = range.getBoundingClientRect();
            } catch (err) {
              selRect = null;
            }
          }
        }

        // Only process if selection is concise (avoids triggering on whole article selection)
        if (selectedText && selectedText.length > 0 && selectedText.length <= 160) {
          const phone = normalizeBDPhone(selectedText);
          if (phone && selRect && (selRect.width > 0 || selRect.height > 0)) {
            showFloatingPill(phone, selRect);
            return;
          }
        }

        // If no phone detected in selection, remove any lingering pill
        if (!activePillEl || !activePillEl.contains(document.activeElement)) {
          removeFloatingPill();
        }
      }, 30);
    };

    document.addEventListener("mouseup", (e) => {
      if (activePillEl && (activePillEl === e.target || activePillEl.contains(e.target))) {
        return;
      }
      isSelecting = false;
      handleSelectionEnd();
    });

    document.addEventListener("keyup", (e) => {
      // Handle keyboard selection (e.g. Shift + Arrow keys)
      if (e.key === "Escape") {
        removeFloatingPill();
        return;
      }
      if (e.shiftKey || e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown") {
        handleSelectionEnd();
      }
    });

    // Dismiss pill on scroll if user moves away
    window.addEventListener("scroll", () => {
      if (activePillEl) {
        removeFloatingPill();
      }
    }, { passive: true });
  }

  /**
   * Listen for native Copy events across all websites (Ctrl+C, Cmd+C, context copy)
   */
  function initCopyListener() {
    document.addEventListener("copy", () => {
      if (!isExtensionValid()) return;

      setTimeout(() => {
        const selection = window.getSelection ? window.getSelection().toString().trim() : "";
        if (!selection) return;

        const phone = normalizeBDPhone(selection);
        if (!phone) return;

        // If on WooCommerce admin, check if woocommerce.js is actively handling row details
        if (window.__deenWcActive && window.location && window.location.href.includes("wp-admin")) {
          // woocommerce.js handles order details enrichment and toast
          return;
        }

        // Sync to Pathao in background (ready for ratio check)
        triggerPathaoSync(phone, {
          source: "universal_copy",
          autoSwitch: false
        });

        // If sidebar is already open on page, auto-update sidebar
        syncWithSidebarIfOpen(phone);

        // Show floating toast notification on current page with Quick Rating, Sidebar and Open Pathao buttons
        showUniversalToast(
          `⚡ Phone <strong>${phone}</strong> copied!`,
          [
            {
              text: "📊 Check Rating",
              className: "deen-universal-toast-action deen-toast-action-secondary",
              onClick: () => showCustomerRatingModal(phone)
            },
            {
              text: "📌 Sidebar",
              className: "deen-universal-toast-action deen-toast-action-secondary",
              onClick: () => openSidebar(phone)
            },
            {
              text: "👉 Open Pathao",
              className: "deen-universal-toast-action",
              onClick: () => {
                if (isExtensionValid() && chrome.runtime && chrome.runtime.sendMessage) {
                  chrome.runtime.sendMessage({ action: "focus_or_open_pathao" }).catch(() => {});
                }
              }
            }
          ]
        );
      }, 60);
    });
  }

  /**
   * --------------------------------------------------------------------------
   * In-Page Dockable Sidebar Drawer (Right-Edge Panel)
   * Collapsible side panel for WhatsApp Web, Facebook, WooCommerce, CRMs
   * --------------------------------------------------------------------------
   */
  let sidebarEl = null;

  function loadRecentHistory(cb) {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get(["recent_checked_ratings"], (res) => {
        cb((res && res.recent_checked_ratings) || []);
      });
    } else {
      try {
        const stored = sessionStorage.getItem("recent_checked_ratings");
        cb(stored ? JSON.parse(stored) : []);
      } catch (e) {
        cb([]);
      }
    }
  }

  function saveRecentHistory(items) {
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ "recent_checked_ratings": items });
    }
    try {
      sessionStorage.setItem("recent_checked_ratings", JSON.stringify(items));
    } catch (e) {}
  }

  function addToRecentHistory(entry) {
    loadRecentHistory((list) => {
      let filtered = (list || []).filter(item => item.phone !== entry.phone);
      filtered.unshift(entry);
      if (filtered.length > 10) filtered = filtered.slice(0, 10);
      saveRecentHistory(filtered);
      renderSidebarHistory(filtered);
    });
  }

  function renderSidebarHistory(items) {
    const listEl = (sidebarEl && sidebarEl.querySelector("#deen-sidebar-history-list")) || document.getElementById("deen-sidebar-history-list");
    if (!listEl) return;

    if (!items || items.length === 0) {
      listEl.innerHTML = `<div style="font-size: 11px; color: #94a3b8; text-align: center; padding: 10px;">No recent checks yet</div>`;
      return;
    }

    listEl.innerHTML = "";
    items.forEach(item => {
      const row = document.createElement("div");
      row.className = "deen-sidebar-history-item";
      row.title = `Click to view ${item.phone}`;

      const phoneSpan = document.createElement("span");
      phoneSpan.className = "deen-sidebar-history-phone";
      phoneSpan.textContent = item.phone;

      const rateSpan = document.createElement("span");
      rateSpan.className = "deen-sidebar-history-tag";
      const tagColor = item.riskLevel === "high" ? "#f87171" : (item.riskLevel === "medium" ? "#fbbf24" : "#34d399");
      const tagBg = item.riskLevel === "high" ? "rgba(248, 113, 113, 0.16)" : (item.riskLevel === "medium" ? "rgba(251, 191, 36, 0.16)" : "rgba(52, 211, 153, 0.16)");
      rateSpan.style.cssText = `background: ${tagBg} !important; color: ${tagColor} !important; border: 1px solid ${tagColor} !important;`;
      rateSpan.textContent = `${item.successRate}%`;

      row.appendChild(phoneSpan);
      row.appendChild(rateSpan);

      row.addEventListener("click", () => {
        const input = (sidebarEl && sidebarEl.querySelector("#deen-sidebar-phone-input")) || document.getElementById("deen-sidebar-phone-input");
        if (input) input.value = item.phone;
        checkCustomerInSidebar(item.phone);
      });

      listEl.appendChild(row);
    });
  }

  function renderSidebarActiveCard(container, data) {
    const riskClass = data.riskLevel === "high" ? "risk-high" : (data.riskLevel === "medium" ? "risk-medium" : "risk-low");
    const rawColor = String(data.riskColor || "").toLowerCase();
    const progressColor = (!data.riskColor || ["#ef4444", "#3b82f6", "#f59e0b", "#10b981"].includes(rawColor))
      ? (data.riskLevel === "high" ? "#f87171" : (data.riskLevel === "medium" ? "#fbbf24" : ((data.isNewCustomer || rawColor === "#3b82f6") ? "#60a5fa" : "#34d399")))
      : data.riskColor;
    const safeCustomerName = escapeHTML(data.customerName || (data.pathaoStats && data.pathaoStats.name) || "");
    const safePhone = escapeHTML(data.phone || "");
    const safeRiskLabel = escapeHTML(data.riskLabel || "");

    container.innerHTML = `
      <div style="background: rgba(15, 23, 42, 0.9); border: 1px solid rgba(99, 102, 241, 0.35); border-radius: 14px; padding: 14px; box-shadow: 0 10px 25px rgba(0,0,0,0.5);">
        <!-- Phone & Copy -->
        <div class="deen-modal-phone-card" style="margin-bottom: 12px;">
          <div>
            <span style="font-size: 10.5px; color: #94a3b8; display: block;">${safeCustomerName ? `Customer: <strong style="color:#f8fafc">${safeCustomerName}</strong>` : 'Recipient'}</span>
            <span class="deen-modal-phone-text" style="font-size: 15px;">${safePhone}</span>
          </div>
          <button class="deen-modal-copy-btn" id="deen-sidebar-btn-copy" title="Copy Number">📋 Copy</button>
        </div>

        <!-- Risk Badge & Score -->
        <div class="deen-modal-score-box" style="margin-bottom: 12px; padding: 12px;">
          <div class="deen-modal-risk-badge ${riskClass}" style="font-size: 11px; padding: 3px 10px;">
            <span>●</span>
            <span>${safeRiskLabel}</span>
          </div>

          <div class="deen-modal-percent-row" style="margin-bottom: 6px;">
            <span class="deen-modal-percent-val" style="color: ${progressColor}; font-size: 30px;">${Number(data.successRate) || 0}%</span>
            <span class="deen-modal-percent-label" style="font-size: 11px;">Success Rate</span>
          </div>

          <div class="deen-modal-progress-bar" style="height: 6px;">
            <div class="deen-modal-progress-fill" style="width: ${Number(data.successRate) || 0}%; background: ${progressColor};"></div>
          </div>
        </div>

        <!-- 3-Col Stats -->
        <div class="deen-modal-stats-grid" style="gap: 6px; margin-bottom: 12px;">
          <div class="deen-modal-stat-card" style="padding: 8px 4px;">
            <div class="deen-modal-stat-label" style="font-size: 9.5px;">Total</div>
            <div class="deen-modal-stat-val" style="font-size: 16px;">${data.totalParcels}</div>
          </div>
          <div class="deen-modal-stat-card" style="padding: 8px 4px;">
            <div class="deen-modal-stat-label" style="font-size: 9.5px;">Delivered</div>
            <div class="deen-modal-stat-val deen-stat-delivered" style="font-size: 16px;">${data.deliveredCount}</div>
          </div>
          <div class="deen-modal-stat-card" style="padding: 8px 4px;">
            <div class="deen-modal-stat-label" style="font-size: 9.5px;">Return/Cancel</div>
            <div class="deen-modal-stat-val deen-stat-cancelled" style="font-size: 16px;">${data.cancelledCount}</div>
          </div>
        </div>

        <!-- Couriers Verified -->
        <div style="display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px;">
          <div class="deen-modal-courier-chip" style="font-size: 10.5px; padding: 5px 8px;">
            <span class="deen-modal-courier-dot" style="background: ${data.pathaoStatus === 'live' ? '#10b981' : (data.pathaoStatus === 'clean_record' ? '#3b82f6' : (data.pathaoStatus === 'token_missing' ? '#f59e0b' : '#ef4444'))};"></span>
            <span>Pathao: <strong>${data.pathaoStats ? `${data.pathaoStats.delivered}/${data.pathaoStats.total} (${Math.round((data.pathaoStats.delivered / Math.max(1, data.pathaoStats.total)) * 100)}%) ${data.ratingGrade ? '• ' + escapeHTML(data.ratingGrade) : ''}` : (data.pathaoStatus === 'clean_record' ? '0 Orders (Clean)' : (data.pathaoStatus === 'token_missing' ? 'Link Needed' : 'Not Connected'))}</strong></span>
          </div>
          <div class="deen-modal-courier-chip" style="font-size: 10.5px; padding: 5px 8px;">
            <span class="deen-modal-courier-dot" style="background: ${data.steadfastStatus === 'live' ? '#10b981' : '#3b82f6'};"></span>
            <span>Steadfast: <strong>${data.steadfastStats ? `${data.steadfastStats.delivered}/${data.steadfastStats.total}` : (data.riskLevel === 'high' ? 'High Risk' : 'Normal')}</strong></span>
          </div>
        </div>

        ${data.pathaoStatus === 'token_missing' ? `
          <div style="background: rgba(245, 158, 11, 0.12); border: 1px solid rgba(245, 158, 11, 0.35); border-radius: 8px; padding: 8px 10px; font-size: 11px; color: #fbbf24; display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px;">
            <span>⚠️ Open Pathao tab once to capture live merchant session</span>
            <button id="deen-sidebar-btn-connect-pathao" style="background: #f59e0b; color: #000; border: none; border-radius: 4px; padding: 3px 6px; font-weight: 700; font-size: 10px; cursor: pointer; white-space: nowrap;">Open</button>
          </div>
        ` : ''}

        <!-- WhatsApp Quick Reply in Sidebar -->
        <div class="deen-sidebar-qr-box" style="background: rgba(15, 23, 42, 0.6); border: 1px solid rgba(99, 102, 241, 0.25); border-radius: 10px; padding: 10px; margin-bottom: 12px;">
          <div style="font-size: 11px; font-weight: 700; color: #38bdf8; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
            <span>💬 WhatsApp Quick Reply</span>
            ${data.riskLevel === 'high' ? '<span style="color:#fca5a5; font-size:9.5px; background:rgba(239,68,68,0.22); padding:1px 6px; border-radius:4px; font-weight:600;">⚠️ Advance Advised</span>' : ''}
          </div>

          <div class="deen-sidebar-qr-tabs" style="display: flex; gap: 4px; margin-bottom: 8px; flex-wrap: wrap;">
            <button class="deen-sidebar-qr-tab active" id="deen-sb-tab-advance-out" style="flex: 1; min-width: 70px; background: rgba(99, 102, 241, 0.3); border: 1px solid #6366f1; color: #fff; border-radius: 4px; padding: 4px 6px; font-size: 10px; font-weight: 600; cursor: pointer;">💰 Adv ৳90</button>
            <button class="deen-sidebar-qr-tab" id="deen-sb-tab-advance-in" style="flex: 1; min-width: 70px; background: rgba(255, 255, 255, 0.05); border: 1px solid rgba(255, 255, 255, 0.12); color: #94a3b8; border-radius: 4px; padding: 4px 6px; font-size: 10px; font-weight: 600; cursor: pointer;">💰 Adv ৳50</button>
            <button class="deen-sidebar-qr-tab" id="deen-sb-tab-confirm" style="flex: 1; min-width: 60px; background: rgba(255, 255, 255, 0.05); border: 1px solid rgba(255, 255, 255, 0.12); color: #94a3b8; border-radius: 4px; padding: 4px 6px; font-size: 10px; font-weight: 600; cursor: pointer;">✅ Confirm</button>
            <button class="deen-sidebar-qr-tab" id="deen-sb-tab-risk" style="flex: 1; min-width: 50px; background: rgba(255, 255, 255, 0.05); border: 1px solid rgba(255, 255, 255, 0.12); color: #94a3b8; border-radius: 4px; padding: 4px 6px; font-size: 10px; font-weight: 600; cursor: pointer;">⚠️ Risk</button>
          </div>

          <textarea id="deen-sidebar-qr-preview" style="width: 100%; box-sizing: border-box; background: rgba(0, 0, 0, 0.35); border: 1px solid rgba(255, 255, 255, 0.1); border-radius: 6px; color: #f8fafc; font-size: 11px; line-height: 1.4; padding: 6px 8px; resize: vertical; min-height: 70px; font-family: inherit; margin-bottom: 8px;"></textarea>

          <div style="display: flex; gap: 6px;">
            <button id="deen-sidebar-btn-qr-send" style="flex: 1; background: linear-gradient(135deg, #0f766e 0%, #064e3b 100%); color: #fff; border: 1px solid #064e3b; border-radius: 6px; padding: 6px 10px; font-weight: 700; font-size: 11px; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 4px; box-shadow: 0 1px 4px rgba(6, 78, 59, 0.35);">
              <span>💬 Send to WhatsApp</span>
            </button>
            <button id="deen-sidebar-btn-qr-copy" style="background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.15); color: #cbd5e1; border-radius: 6px; padding: 6px 10px; font-weight: 600; font-size: 11px; cursor: pointer;">
              <span>📋 Copy</span>
            </button>
          </div>
        </div>

        <!-- 1-Click Pathao Dispatch -->
        <button class="deen-modal-btn-action" id="deen-sidebar-btn-open-pathao" style="width: 100%; padding: 8px 12px; font-size: 12px;">
          <span>🚀 Open Pathao Create</span>
        </button>
      </div>
    `;

    // WhatsApp Quick Reply in Sidebar listeners
    const qrPreview = container.querySelector("#deen-sidebar-qr-preview");
    const tabAdvOut = container.querySelector("#deen-sb-tab-advance-out");
    const tabAdvIn = container.querySelector("#deen-sb-tab-advance-in");
    const tabConfirm = container.querySelector("#deen-sb-tab-confirm");
    const tabRisk = container.querySelector("#deen-sb-tab-risk");
    const allTabs = [tabAdvOut, tabAdvIn, tabConfirm, tabRisk].filter(Boolean);

    let activeKey = (data.riskLevel === "high") ? "high_risk_notice" : "advance_fee";
    let activeFee = (data.riskLevel === "high") ? undefined : 90;

    const updatePreview = () => {
      if (!qrPreview) return;
      getQuickReplyConfig((config) => {
        const msg = generateQuickReply(activeKey, {
          name: data.customerName,
          phone: data.phone,
          fee: activeFee
        }, config);
        qrPreview.value = msg;
      });
    };

    const activateTab = (btn, key, fee) => {
      allTabs.forEach(t => {
        t.style.background = "rgba(255, 255, 255, 0.05)";
        t.style.borderColor = "rgba(255, 255, 255, 0.12)";
        t.style.color = "#94a3b8";
      });
      if (btn) {
        btn.style.background = "rgba(99, 102, 241, 0.3)";
        btn.style.borderColor = "#6366f1";
        btn.style.color = "#fff";
      }
      activeKey = key;
      activeFee = fee;
      updatePreview();
    };

    if (tabAdvOut) tabAdvOut.addEventListener("click", () => activateTab(tabAdvOut, "advance_fee", 90));
    if (tabAdvIn) tabAdvIn.addEventListener("click", () => activateTab(tabAdvIn, "advance_fee", 50));
    if (tabConfirm) tabConfirm.addEventListener("click", () => activateTab(tabConfirm, "confirm_order", undefined));
    if (tabRisk) tabRisk.addEventListener("click", () => activateTab(tabRisk, "high_risk_notice", 90));

    // Initialize preview
    updatePreview();

    // Send & Copy handlers
    const btnQrSend = container.querySelector("#deen-sidebar-btn-qr-send");
    if (btnQrSend) {
      btnQrSend.addEventListener("click", () => {
        const textToSend = (qrPreview && qrPreview.value) ? qrPreview.value : "";
        if (textToSend) {
          injectWhatsAppMessage(textToSend, { phone: data.phone, openChat: true });
          btnQrSend.innerHTML = "<span>✓ Sent!</span>";
          setTimeout(() => { if (btnQrSend) btnQrSend.innerHTML = "<span>💬 Send to WhatsApp</span>"; }, 1500);
        }
      });
    }

    const btnQrCopy = container.querySelector("#deen-sidebar-btn-qr-copy");
    if (btnQrCopy) {
      btnQrCopy.addEventListener("click", () => {
        const textToCopy = (qrPreview && qrPreview.value) ? qrPreview.value : "";
        if (textToCopy && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(textToCopy).then(() => {
            btnQrCopy.textContent = "✓ Copied!";
            setTimeout(() => { if (btnQrCopy) btnQrCopy.textContent = "📋 Copy"; }, 1500);
          });
        }
      });
    }

    const copyBtn = container.querySelector("#deen-sidebar-btn-copy");
    if (copyBtn) {
      copyBtn.addEventListener("click", () => {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(data.phone).then(() => {
            copyBtn.textContent = "✓ Copied!";
            setTimeout(() => { if (copyBtn) copyBtn.textContent = "📋 Copy"; }, 1500);
          });
        }
      });
    }

    const connectBtn = container.querySelector("#deen-sidebar-btn-connect-pathao");
    if (connectBtn) {
      connectBtn.addEventListener("click", () => {
        if (isExtensionValid() && chrome.runtime && chrome.runtime.sendMessage) {
          chrome.runtime.sendMessage({ action: "focus_or_open_pathao" }).catch(() => {});
        }
      });
    }

    const openPathaoBtn = container.querySelector("#deen-sidebar-btn-open-pathao");
    if (openPathaoBtn) {
      openPathaoBtn.addEventListener("click", () => {
        triggerPathaoSync(data.phone, { source: "sidebar_drawer", autoSwitch: true });
      });
    }
  }

  function checkCustomerInSidebar(phone) {
    const cardContainer = (sidebarEl && sidebarEl.querySelector("#deen-sidebar-card-container")) || document.getElementById("deen-sidebar-card-container");
    if (!cardContainer || !phone) return;

    cardContainer.innerHTML = `
      <div class="deen-modal-skeleton-body" style="padding: 20px 8px;">
        <div class="deen-spinner-circle" style="width: 28px; height: 28px;"></div>
        <div class="deen-skeleton-text" style="font-size: 12px;">Analyzing courier records for <strong>${escapeHTML(phone)}</strong>...</div>
      </div>
    `;

    if (isExtensionValid() && chrome.runtime && chrome.runtime.sendMessage) {
      chrome.runtime.sendMessage({
        action: "fetch_customer_rating",
        phone: phone
      }, (response) => {
        if (chrome.runtime.lastError) {
          void chrome.runtime.lastError.message;
        }
        const data = (response && response.success) ? response : {
          success: true,
          phone: phone,
          successRate: 100,
          totalParcels: 0,
          deliveredCount: 0,
          cancelledCount: 0,
          riskLevel: "low",
          riskLabel: "New Customer (No Returns Reported)",
          riskColor: "#3b82f6",
          isNewCustomer: true
        };

        renderSidebarActiveCard(cardContainer, data);
        addToRecentHistory({
          phone: data.phone,
          successRate: data.successRate,
          riskLevel: data.riskLevel,
          riskLabel: data.riskLabel,
          timestamp: Date.now()
        });
      });
    } else {
      const data = {
        phone: phone,
        successRate: 100,
        totalParcels: 0,
        deliveredCount: 0,
        cancelledCount: 0,
        riskLevel: "low",
        riskLabel: "Customer Ready",
        riskColor: "#10b981",
        isNewCustomer: true
      };
      renderSidebarActiveCard(cardContainer, data);
      addToRecentHistory(data);
    }
  }

  function toggleSidebar(forceOpen) {
    if (!sidebarEl) return;
    const isOpen = sidebarEl.classList.contains("open");
    const shouldOpen = typeof forceOpen === "boolean" ? forceOpen : !isOpen;

    if (shouldOpen) {
      sidebarEl.classList.add("open");
      const input = sidebarEl.querySelector("#deen-sidebar-phone-input");
      if (input) setTimeout(() => input.focus(), 150);
    } else {
      sidebarEl.classList.remove("open");
    }
  }

  function openSidebar(phone) {
    toggleSidebar(true);
    if (phone) {
      const input = (sidebarEl && sidebarEl.querySelector("#deen-sidebar-phone-input")) || document.getElementById("deen-sidebar-phone-input");
      if (input) input.value = phone;
      checkCustomerInSidebar(phone);
    }
  }

  function closeSidebar() {
    toggleSidebar(false);
  }

  function initSidebarDrawer() {
    if (document.getElementById("deen-rating-sidebar")) {
      return;
    }

    // Sliding Sidebar Drawer (opens on demand from rating modal / toast buttons —
    // no always-visible floating tab on the page edge)
    const sidebar = document.createElement("div");
    sidebar.id = "deen-rating-sidebar";
    sidebar.innerHTML = `
      <div class="deen-sidebar-header">
        <div class="deen-sidebar-title-group">
          <div class="deen-dock-tab-icon">⚡</div>
          <div>
            <div class="deen-sidebar-title">Customer Delivery Rating</div>
            <div class="deen-sidebar-subtitle">Pathao & Courier Intelligence</div>
          </div>
        </div>
        <button type="button" class="deen-sidebar-close-btn" id="deen-sidebar-btn-close" title="Close Sidebar" aria-label="Close Sidebar">&times;</button>
      </div>

      <div class="deen-sidebar-body">
        <!-- Search Box -->
        <div class="deen-sidebar-search-box">
          <div class="deen-sidebar-search-title">
            <span>🔍 Check Recipient Number</span>
          </div>
          <div class="deen-sidebar-search-row">
            <input type="tel" id="deen-sidebar-phone-input" class="deen-sidebar-input" aria-label="Customer Bangladesh phone number" placeholder="e.g. 017XXXXXXXX..." />
            <button type="button" id="deen-sidebar-btn-search" class="deen-sidebar-btn-check">⚡ Check</button>
          </div>
        </div>

        <!-- Active Customer Card Container -->
        <div id="deen-sidebar-card-container">
          <div style="text-align: center; padding: 24px 12px; color: #cbd5e1; font-size: 12.5px;">
            <span>Highlight, copy, or enter any BD phone number above to see real-time Pathao delivery score & fraud risk.</span>
          </div>
        </div>

        <!-- Recent History Box -->
        <div class="deen-sidebar-history-box" id="deen-sidebar-history-box">
          <div class="deen-sidebar-history-title">
            <span>🕒 Recent Checked Numbers</span>
            <button type="button" id="deen-sidebar-clear-history" aria-label="Clear recent checked numbers" style="background: none; border: none; color: #cbd5e1; font-size: 10.5px; cursor: pointer; min-height: 24px; min-width: 24px; padding: 2px 6px;">Clear</button>
          </div>
          <div class="deen-sidebar-history-list" id="deen-sidebar-history-list">
            <div style="font-size: 11px; color: #94a3b8; text-align: center; padding: 6px;">No recent checks yet</div>
          </div>
        </div>
      </div>

      <div class="deen-sidebar-footer">
        <span>⚡ DEEN Courier Intelligence</span>
        <span style="color: #94a3b8; font-size: 10px;">Universal Mode</span>
      </div>
    `;

    document.body.appendChild(sidebar);
    sidebarEl = sidebar;

    const closeBtn = sidebar.querySelector("#deen-sidebar-btn-close");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        closeSidebar();
      });
    }

    // Search button & Enter key
    const input = sidebar.querySelector("#deen-sidebar-phone-input");
    const searchBtn = sidebar.querySelector("#deen-sidebar-btn-search");

    const doSearch = () => {
      if (!input) return;
      const rawVal = (input.value || "").trim();
      const cleanPhone = normalizeBDPhone(rawVal);
      if (cleanPhone) {
        input.value = cleanPhone;
        checkCustomerInSidebar(cleanPhone);
      } else {
        input.style.borderColor = "#ef4444";
        setTimeout(() => { if (input) input.style.borderColor = ""; }, 1500);
      }
    };

    if (searchBtn) searchBtn.addEventListener("click", doSearch);
    if (input) {
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          doSearch();
        }
      });
    }

    // Clear history button
    const clearBtn = sidebar.querySelector("#deen-sidebar-clear-history");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        saveRecentHistory([]);
        renderSidebarHistory([]);
      });
    }

    // Load initial history
    loadRecentHistory((items) => {
      renderSidebarHistory(items);
    });
  }

  // Auto update sidebar if open when selection or copy occurs
  function syncWithSidebarIfOpen(phone) {
    if (!phone || !sidebarEl || !sidebarEl.classList.contains("open")) return;
    const input = (sidebarEl && sidebarEl.querySelector("#deen-sidebar-phone-input")) || document.getElementById("deen-sidebar-phone-input");
    if (input) input.value = phone;
    checkCustomerInSidebar(phone);
  }


  // ===========================================================================
  // WhatsApp Web DOM Reconciliation Safeguard (React 18 insertBefore Protection)
  // ===========================================================================
  if (typeof window !== "undefined" && typeof Node !== "undefined" && Node.prototype && !window.__deenInsertBeforeProtected) {
    try {
      window.__deenInsertBeforeProtected = true;
      const _origInsertBefore = Node.prototype.insertBefore;
      Node.prototype.insertBefore = function (newNode, refNode) {
        if (refNode && refNode.parentNode !== this) {
          return this.appendChild(newNode);
        }
        return _origInsertBefore.apply(this, arguments);
      };
      const _origRemoveChild = Node.prototype.removeChild;
      Node.prototype.removeChild = function (child) {
        if (child && child.parentNode !== this) {
          return child;
        }
        return _origRemoveChild.apply(this, arguments);
      };
    } catch (e) { }
  }

  // ===========================================================================
  // WhatsApp Web Active Chat Auto-Detection & Header Rating Badge
  // ===========================================================================

  function extractWhatsAppActivePhone(headerElement) {
    if (typeof document === "undefined") return "";
    const header = headerElement || document.querySelector('#main header') || document.querySelector('header[data-testid="conversation-header"]');
    if (!header) return "";

    // 1. Try finding in title (e.g. data-testid="conversation-info-header-chat-title")
    const titleEl = header.querySelector('span[data-testid="conversation-info-header-chat-title"]') ||
                    header.querySelector('div[role="button"] span[title]') ||
                    header.querySelector('span[title]');
    if (titleEl) {
      const titleText = titleEl.getAttribute('title') || titleEl.textContent || titleEl.innerText || '';
      const phone = normalizeBDPhone(titleText);
      if (phone) return phone;
    }

    // 2. Try finding in custom status subtitle (data-testid="custom-status")
    const subEl = header.querySelector('span[data-testid="custom-status"]') ||
                  header.querySelector('.custom-status') ||
                  header.querySelector('span[title*="+880"], span[title*="01"]');
    if (subEl) {
      const subText = subEl.getAttribute('title') || subEl.textContent || subEl.innerText || '';
      const phone = normalizeBDPhone(subText);
      if (phone) return phone;
    }

    // 3. Scan whole header text
    const headerText = header.innerText || header.textContent || '';
    const phone = normalizeBDPhone(headerText);
    if (phone) return phone;

    // 4. Scan recent incoming messages in active conversation (#main)
    const messages = Array.from(document.querySelectorAll('#main .message-in, #main div[data-pre-plain-text]'));
    if (messages.length > 0) {
      for (let i = messages.length - 1; i >= Math.max(0, messages.length - 5); i--) {
        const msgPhone = normalizeBDPhone(messages[i].innerText || messages[i].textContent || '');
        if (msgPhone) return msgPhone;
      }
    }

    return "";
  }

  function renderWhatsAppHeaderBadge(phone, headerElement) {
    if (!phone) return;
    const header = headerElement || document.querySelector('#main header') || document.querySelector('header[data-testid="conversation-header"]');
    if (!header) return;

    // Reuse existing badge node instead of removing it (prevents React insertBefore NotFoundError)
    let badge = header.querySelector('#deen-wa-header-rating-badge');
    const isNewBadge = !badge;

    if (!isNewBadge) {
      const isLoading = (badge.classList && typeof badge.classList.contains === "function")
        ? badge.classList.contains('deen-wa-risk-loading')
        : (typeof badge.className === "string" && badge.className.includes('deen-wa-risk-loading'));
      if (badge.getAttribute('data-phone') === phone && !isLoading) {
        return; // already rendered for this active phone
      }
      badge.setAttribute('data-phone', phone);
      badge.className = 'deen-wa-rating-badge deen-wa-risk-loading';
    } else {
      badge = document.createElement('div');
      badge.id = 'deen-wa-header-rating-badge';
      badge.className = 'deen-wa-rating-badge deen-wa-risk-loading';
      badge.setAttribute('data-phone', phone);
    }
    badge.innerHTML = `
      <span class="deen-wa-badge-indicator" role="button" title="Loading Customer Intelligence...">
        <span class="deen-wa-badge-icon">⏳</span>
        <span class="deen-wa-badge-score">Checking...</span>
      </span>
      <div class="deen-wa-badge-actions">
        <button class="deen-wa-btn-qr deen-wa-btn-adv" title="1-Click Send Advance ৳90 Delivery Fee to WhatsApp">
          <span>💰 ৳90 Adv</span>
        </button>
        <button class="deen-wa-btn-qr deen-wa-btn-confirm" title="1-Click Send Order Confirmation to WhatsApp">
          <span>✅ Confirm</span>
        </button>
        <button class="deen-wa-btn-qr deen-wa-btn-sidebar" title="Open In-Page Intelligence Sidebar">
          <span>📌</span>
        </button>
      </div>
    `;

    // Append into header only if newly created
    if (isNewBadge) {
      try {
        header.appendChild(badge);
      } catch (appendErr) {
        try { header.append(badge); } catch (e) { }
      }
    }

    const handleRatingData = (data) => {
      if (!badge || !badge.parentElement) return;
      const rate = Number(data.successRate) || 0;
      const total = Number(data.totalParcels) || 0;
      const delivered = Number(data.deliveredCount) || 0;
      const cancelled = Number(data.cancelledCount) || 0;

      let riskTheme = 'low';
      let riskLabel = `${rate}% Delivery`;
      let riskIcon = '🛡️';

      if (data.pathaoStatus === "token_missing" && (!data.steadfastStats || data.steadfastStats.total === 0)) {
        riskTheme = 'new';
        riskLabel = '🔑 Connect Pathao';
        riskIcon = '🔑';
      } else if (data.isNewCustomer || total === 0) {
        riskTheme = 'new';
        riskLabel = 'New Buyer';
        riskIcon = '★';
      } else if (data.riskLevel === 'high' || rate < 67) {
        riskTheme = 'high';
        riskLabel = `${rate}% Risk`;
        riskIcon = '⚠';
      } else if (data.riskLevel === 'medium' || rate < 80) {
        riskTheme = 'medium';
        riskLabel = `${rate}% Ratio`;
        riskIcon = '!';
      }

      badge.className = `deen-wa-rating-badge deen-wa-risk-${riskTheme}`;
      badge.title = `Customer: ${phone}\nSuccess Rate: ${rate}%\nTotal Parcels: ${total} (Delivered: ${delivered}, Return: ${cancelled})\nClick to view full intelligence`;

      const statsSnippet = total > 0 ? `<span class="deen-wa-badge-count">(${delivered}/${total})</span>` : '';

      badge.innerHTML = `
        <span class="deen-wa-badge-indicator" role="button" title="View Customer Intelligence & Pathao Score">
          <span class="deen-wa-badge-icon">${riskIcon}</span>
          <span class="deen-wa-badge-score">${riskLabel}</span>
          ${statsSnippet}
        </span>
        <a class="deen-wa-btn-qr deen-wa-header-wc-link" href="#" target="_blank" rel="noopener noreferrer" style="display:none;background:#eef2ff;color:#3730a3;border:1px solid #c7d2fe;text-decoration:none;" title="Open customer previous orders in WooCommerce"></a>
        <div class="deen-wa-badge-actions">
          <button class="deen-wa-btn-qr deen-wa-btn-adv" title="1-Click Send Advance Delivery Fee to WhatsApp">
            <span>Adv Fee</span>
          </button>
          <button class="deen-wa-btn-qr deen-wa-btn-confirm" title="1-Click Send Order Confirmation to WhatsApp">
            <span>Confirm</span>
          </button>
          <button class="deen-wa-btn-qr deen-wa-btn-sidebar" title="Open In-Page Intelligence Sidebar">
            <span>Details</span>
          </button>
        </div>
      `;

      const headerWcLink = badge.querySelector('.deen-wa-header-wc-link');
      if (headerWcLink) {
        fetchWcOrdersForPhone(phone, (wcRes) => {
          if (!wcRes || !wcRes.success || !Array.isArray(wcRes.orders) || wcRes.orders.length === 0) return;
          const latest = wcRes.orders[0];
          const extra = wcRes.orders.length > 1 ? ` +${wcRes.orders.length - 1}` : '';
          headerWcLink.textContent = `WC #${latest.orderId}${latest.status ? ' • ' + latest.status : ''}${extra}`;
          headerWcLink.href = wcRes.searchUrl || latest.url;
          headerWcLink.style.display = 'inline-flex';
        });
      }

      const indicator = badge.querySelector('.deen-wa-badge-indicator');
      if (indicator) {
        indicator.addEventListener('click', (e) => {
          e.stopPropagation();
          showCustomerRatingModal(phone);
        });
      }

      const btnAdv = badge.querySelector('.deen-wa-btn-adv');
      if (btnAdv) {
        btnAdv.addEventListener('click', (e) => {
          e.stopPropagation();
          getQuickReplyConfig((config) => {
            const msg = generateQuickReply('advance_fee', { phone: phone, fee: config.outsideDhakaFee || 90 }, config);
            injectWhatsAppMessage(msg, { phone: phone, openChat: true });
            btnAdv.innerHTML = '<span>✓ Done</span>';
            setTimeout(() => { if (btnAdv) btnAdv.innerHTML = '<span>💰 ৳90 Adv</span>'; }, 1500);
          });
        });
      }

      const btnConf = badge.querySelector('.deen-wa-btn-confirm');
      if (btnConf) {
        btnConf.addEventListener('click', (e) => {
          e.stopPropagation();
          getQuickReplyConfig((config) => {
            const msg = generateQuickReply('confirm_order', { phone: phone }, config);
            injectWhatsAppMessage(msg, { phone: phone, openChat: true });
            btnConf.innerHTML = '<span>✓ Done</span>';
            setTimeout(() => { if (btnConf) btnConf.innerHTML = '<span>✅ Confirm</span>'; }, 1500);
          });
        });
      }

      const btnSb = badge.querySelector('.deen-wa-btn-sidebar');
      if (btnSb) {
        btnSb.addEventListener('click', (e) => {
          e.stopPropagation();
          openSidebar(phone);
        });
      }
    };

    // 1. Check local cache first: If found locally, immediately reuse without network fetch!
    getLocalCachedRating(phone, (cachedData) => {
      if (cachedData) {
        handleRatingData(cachedData);
        return;
      }

      // 2. If not in local cache, query background service worker
      if (isExtensionValid() && typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({
          action: "fetch_customer_rating",
          phone: phone
        }, (response) => {
          if (chrome.runtime.lastError) void chrome.runtime.lastError.message;
          const data = (response && response.success) ? response : {
            success: true,
            phone: phone,
            successRate: 100,
            totalParcels: 0,
            deliveredCount: 0,
            cancelledCount: 0,
            riskLevel: "low",
            isNewCustomer: true
          };
          setLocalCachedRating(phone, data);
          handleRatingData(data);
        });
      } else {
        handleRatingData({
          success: true,
          phone: phone,
          successRate: 95,
          totalParcels: 10,
          deliveredCount: 9,
          cancelledCount: 1,
          riskLevel: "low"
        });
      }
    });
  }

  let waHeaderObserver = null;
  let waHeaderDebounceTimer = null;

  function initWhatsAppActiveChatDetector() {
    if (typeof window === "undefined" || !window.location ||
        !window.location.hostname || !window.location.hostname.includes("web.whatsapp.com")) {
      return;
    }

    const checkAndInject = () => {
      const header = document.querySelector('#main header') || document.querySelector('header[data-testid="conversation-header"]');
      if (!header) return;
      const phone = extractWhatsAppActivePhone(header);
      if (phone) {
        renderWhatsAppHeaderBadge(phone, header);
      }
    };

    // Debounced check (250ms) complying with Invariant 2
    const scheduleCheck = () => {
      clearTimeout(waHeaderDebounceTimer);
      waHeaderDebounceTimer = setTimeout(checkAndInject, 250);
    };

    // Initial check
    setTimeout(checkAndInject, 1000);

    // Watch for chat switches
    if (typeof MutationObserver !== "undefined") {
      waHeaderObserver = new MutationObserver(scheduleCheck);
      waHeaderObserver.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });
    }
  }

  /**
   * WhatsApp Web Sequential Order Confirmation Queue
   */
  function removeWhatsAppQueueBanner() {
    const existing = document.getElementById("deen-wa-queue-banner");
    if (existing) existing.remove();
  }

  function renderWhatsAppQueueBanner(queue) {
    if (typeof document === "undefined" || !document.body) return;
    if (!queue || !Array.isArray(queue.orders) || queue.orders.length === 0) {
      removeWhatsAppQueueBanner();
      return;
    }

    let banner = document.getElementById("deen-wa-queue-banner");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "deen-wa-queue-banner";
      banner.className = "deen-wa-queue-banner";
      banner.style.cssText = "position:fixed; top:12px; left:50%; transform:translateX(-50%); z-index:99999; display:flex; align-items:center; gap:10px; background:#0f172a; color:#ffffff; padding:8px 16px; border-radius:30px; box-shadow:0 8px 24px rgba(0,0,0,0.3); font-family:system-ui,-apple-system,sans-serif; font-size:12px; border:1px solid #334155;";
      document.body.appendChild(banner);
    }

    const { orders, currentIndex, total } = queue;
    const isFinished = currentIndex >= orders.length;
    const curr = orders[currentIndex] || {};

    if (isFinished) {
      banner.innerHTML = `
        <span style="color:#34d399; font-weight:700;">🎉 All ${total} Orders Confirmed!</span>
        <button type="button" id="deen-wa-queue-done-btn" style="background:#1e293b; color:#e2e8f0; border:1px solid #475569; min-height:24px; padding:4px 10px; border-radius:12px; cursor:pointer; font-size:11px;">Clear Queue</button>
      `;
      const doneBtn = banner.querySelector("#deen-wa-queue-done-btn");
      if (doneBtn) {
        doneBtn.addEventListener("click", () => {
          if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
            chrome.storage.local.remove(["deen_wa_order_queue"]);
          }
          removeWhatsAppQueueBanner();
        });
      }
      return;
    }

    const orderNum = currentIndex + 1;
    const orderTitle = curr.orderId ? `#${String(curr.orderId).replace(/^#/, "")}` : `Order ${orderNum}`;
    const nameStr = curr.name ? ` (${curr.name})` : "";
    const phoneStr = curr.phone ? ` - ${curr.phone}` : "";
    const codStr = curr.cod ? ` [৳${curr.cod}]` : "";

    banner.innerHTML = `
      <span style="background:#c2410c; color:#ffffff; font-weight:700; padding:2px 8px; border-radius:10px; font-size:11px;">📦 Queue ${orderNum}/${total}</span>
      <span style="font-weight:600; max-width:260px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${orderTitle}${nameStr}${phoneStr}${codStr}</span>
      <button type="button" id="deen-wa-queue-open-btn" style="background:#047857; color:#ffffff; border:none; min-height:24px; padding:4px 12px; border-radius:14px; font-weight:700; cursor:pointer; font-size:11px;" title="Open customer WhatsApp chat and prepare confirmation">💬 Open Chat</button>
      <button type="button" id="deen-wa-queue-skip-btn" style="background:#334155; color:#f1f5f9; border:none; min-height:24px; padding:4px 8px; border-radius:14px; cursor:pointer; font-size:11px;" title="Skip to next order in queue">⏭️ Skip</button>
      <button type="button" id="deen-wa-queue-close-btn" aria-label="Dismiss WhatsApp order queue" style="background:transparent; color:#cbd5e1; border:none; font-size:16px; cursor:pointer; min-width:24px; min-height:24px; padding:0 4px;" title="Dismiss Queue">&times;</button>
    `;

    const openBtn = banner.querySelector("#deen-wa-queue-open-btn");
    if (openBtn) {
      openBtn.addEventListener("click", () => {
        if (!curr.phone) return;
        getQuickReplyConfig((config) => {
          const msg = generateQuickReply("confirm_order", curr, config);
          injectWhatsAppMessage(msg, { phone: curr.phone, openChat: true });
          openBtn.textContent = "✅ Chat Opened!";
          setTimeout(() => {
            const nextIdx = currentIndex + 1;
            const updated = { ...queue, currentIndex: nextIdx };
            if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
              chrome.storage.local.set({ deen_wa_order_queue: updated });
            }
            renderWhatsAppQueueBanner(updated);
          }, 1200);
        });
      });
    }

    const skipBtn = banner.querySelector("#deen-wa-queue-skip-btn");
    if (skipBtn) {
      skipBtn.addEventListener("click", () => {
        const nextIdx = currentIndex + 1;
        const updated = { ...queue, currentIndex: nextIdx };
        if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
          chrome.storage.local.set({ deen_wa_order_queue: updated });
        }
        renderWhatsAppQueueBanner(updated);
      });
    }

    const closeBtn = banner.querySelector("#deen-wa-queue-close-btn");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        if (confirm("Exit WhatsApp Order Confirmation Queue?")) {
          if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
            chrome.storage.local.remove(["deen_wa_order_queue"]);
          }
          removeWhatsAppQueueBanner();
        }
      });
    }
  }

  function initWhatsAppQueue() {
    if (typeof window === "undefined" || !window.location ||
        !window.location.hostname || !window.location.hostname.includes("web.whatsapp.com")) {
      return;
    }
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get(["deen_wa_order_queue"], (res) => {
        if (res && res.deen_wa_order_queue) {
          renderWhatsAppQueueBanner(res.deen_wa_order_queue);
        }
      });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes.deen_wa_order_queue) {
          if (changes.deen_wa_order_queue.newValue) {
            renderWhatsAppQueueBanner(changes.deen_wa_order_queue.newValue);
          } else {
            removeWhatsAppQueueBanner();
          }
        }
      });
    }
  }

  const _waInlineRatingCache = new Map();
  const _waInlineWcCache = new Map();

  function fetchWcOrdersForPhone(phone, cb) {
    if (!phone || typeof cb !== "function") return;
    if (_waInlineWcCache.has(phone)) {
      cb(_waInlineWcCache.get(phone));
      return;
    }
    if (!isExtensionValid() || typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
      cb(null);
      return;
    }
    try {
      chrome.runtime.sendMessage({ action: "check_wc_customer_orders", phone }, (res) => {
        if (chrome.runtime.lastError || !res) { cb(null); return; }
        _waInlineWcCache.set(phone, res);
        cb(res);
      });
    } catch (e) {
      cb(null);
    }
  }

  function fetchInlineRatingForPhone(phone, cb) {
    if (!phone || typeof cb !== "function") return;
    if (_waInlineRatingCache.has(phone)) {
      cb(_waInlineRatingCache.get(phone));
      return;
    }
    if (!isExtensionValid() || typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
      cb(null);
      return;
    }
    try {
      chrome.runtime.sendMessage({ action: "fetch_customer_rating", phone }, (res) => {
        if (chrome.runtime.lastError || !res || !res.success) { cb(null); return; }
        _waInlineRatingCache.set(phone, res);
        cb(res);
      });
    } catch (e) {
      cb(null);
    }
  }

  /**
   * Injects icon-only Copy buttons, Customer Rating pills, and WooCommerce Previous Order links
   * beside every BD phone number (normalized to 01XXXXXXXXX) and Order ID on WhatsApp Web.
   */
  function injectWhatsAppChatCopyButtons() {
    if (typeof document === "undefined" || !document.body) return;
    if (typeof window === "undefined" || !window.location ||
        !window.location.hostname || !window.location.hostname.includes("web.whatsapp.com")) {
      return;
    }
    if (typeof document.createTreeWalker !== "function" || typeof NodeFilter === "undefined") return;

    const COPY_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
    const CHECK_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
    const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "INPUT", "TEXTAREA", "SELECT", "OPTION", "BUTTON", "SVG", "PATH"]);

    const showWAMiniToast = (msg) => {
      let t = document.getElementById("deen-wa-copy-toast");
      if (!t) {
        t = document.createElement("div");
        t.id = "deen-wa-copy-toast";
        t.style.cssText = "position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:999999;background:#0f172a;color:#ffffff;padding:7px 14px;border-radius:20px;font-family:system-ui,-apple-system,sans-serif;font-size:12px;font-weight:600;box-shadow:0 6px 20px rgba(0,0,0,0.25);pointer-events:none;";
        document.body.appendChild(t);
      }
      t.textContent = msg;
      t.style.display = "block";
      clearTimeout(t._hideTimer);
      t._hideTimer = setTimeout(() => { if (t) t.style.display = "none"; }, 1800);
    };

    const makeCopyBtn = (valueToCopy, ariaLabel, className) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = className;
      if (typeof btn.setAttribute === "function") btn.setAttribute("aria-label", ariaLabel);
      btn.title = `Copy ${valueToCopy}`;
      btn.style.cssText = "display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;min-width:18px;min-height:18px;margin-left:5px;padding:0;border:1px solid #86efac;border-radius:4px;background:#f0fdf4;color:#15803d;cursor:pointer;vertical-align:middle;line-height:1;flex-shrink:0;";
      btn.innerHTML = COPY_SVG;
      btn.addEventListener("click", (e) => {
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        if (e && typeof e.stopPropagation === "function") e.stopPropagation();
        const done = () => {
          btn.innerHTML = CHECK_SVG;
          btn.style.borderColor = "#16a34a";
          btn.style.background = "#dcfce7";
          showWAMiniToast(`Copied: ${valueToCopy}`);
          setTimeout(() => {
            btn.innerHTML = COPY_SVG;
            btn.style.borderColor = "#86efac";
            btn.style.background = "#f0fdf4";
          }, 1500);
        };
        if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(valueToCopy).then(done).catch(() => {});
        } else {
          try {
            const ta = document.createElement("textarea");
            ta.value = valueToCopy;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.focus();
            ta.select();
            document.execCommand("copy");
            document.body.removeChild(ta);
            done();
          } catch (err) {}
        }
      });
      return btn;
    };

    const PHONE_CANDIDATE_RX = /(?:(?:\+?88\s*0|0088\s*0|\+?৮৮\s*০)\s*)?(?:0?1[3-9](?:[\s.-]*\d){8}|০?১[৩-৯](?:[\s.-]*[০-৯]){8})/;
    const ORDER_CANDIDATE_RX = /(?:(?:order|অর্ডার)\s*(?:no\.?|id|#|:)?\s*#?|#)([0-9০-৯]{4,}(?:\s+[cswCSW])?)\b/i;

    const SIDEBAR_SKIP_SELECTOR = "#pane-side, #side, [data-testid='chat-list'], [data-testid='pane-side'], [data-testid='chatlist-header'], [data-testid='chat-list-search'], [aria-label='Chat list']";
    const textNodes = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
      if (node && node.nodeValue && node.nodeValue.trim()) {
        textNodes.push(node);
      }
    }

    textNodes.forEach(tn => {
      const parent = tn.parentElement;
      if (!parent || SKIP_TAGS.has(parent.tagName)) return;
      if (parent.isContentEditable) return;
      if (parent.closest && parent.closest(`${SIDEBAR_SKIP_SELECTOR}, [contenteditable='true'], .deen-wa-copy-btn, .deen-wa-inline-meta, button, a.deen-wa-inline-wc-pill`)) return;

      const raw = tn.nodeValue.trim();
      if (raw.length > 350) return;

      // 1. Phone number: Copy icon + Customer Rating pill + WooCommerce previous order link
      const phoneMatch = raw.match(PHONE_CANDIDATE_RX);
      if (phoneMatch) {
        const normalizedPhone = normalizeBDPhone(phoneMatch[0]);
        if (normalizedPhone && (!parent.dataset || parent.dataset.deenWaPhoneCopy !== "true")) {
          if (!parent.querySelector || !parent.querySelector(".deen-wa-phone-copy-btn")) {
            if (parent.dataset) parent.dataset.deenWaPhoneCopy = "true";

            const wrap = document.createElement("span");
            wrap.className = "deen-wa-inline-meta";
            wrap.style.cssText = "display:inline-flex;align-items:center;gap:4px;margin-left:5px;vertical-align:middle;flex-wrap:wrap;";

            const copyBtn = makeCopyBtn(normalizedPhone, `Copy normalized phone ${normalizedPhone}`, "deen-wa-copy-btn deen-wa-phone-copy-btn");
            copyBtn.style.marginLeft = "0";
            wrap.appendChild(copyBtn);

            const ratingPill = document.createElement("button");
            ratingPill.type = "button";
            ratingPill.className = "deen-wa-inline-rating-pill";
            ratingPill.textContent = "⏳";
            ratingPill.title = `Checking Pathao rating for ${normalizedPhone}`;
            ratingPill.style.cssText = "display:inline-flex;align-items:center;gap:3px;height:18px;padding:0 6px;border-radius:9999px;border:1px solid #cbd5e1;background:#f8fafc;color:#475569;font-size:10.5px;font-weight:700;cursor:pointer;line-height:1;";
            ratingPill.addEventListener("click", (e) => {
              if (e && typeof e.preventDefault === "function") e.preventDefault();
              if (e && typeof e.stopPropagation === "function") e.stopPropagation();
              showCustomerRatingModal(normalizedPhone);
            });
            wrap.appendChild(ratingPill);

            const wcPill = document.createElement("a");
            wcPill.className = "deen-wa-inline-wc-pill";
            wcPill.target = "_blank";
            wcPill.rel = "noopener noreferrer";
            wcPill.style.cssText = "display:none;align-items:center;gap:3px;height:18px;padding:0 6px;border-radius:9999px;border:1px solid #c7d2fe;background:#eef2ff;color:#3730a3;font-size:10.5px;font-weight:700;text-decoration:none;line-height:1;";
            wrap.appendChild(wcPill);

            // Save customer details from this WhatsApp message for 1-click WooCommerce order entry
            const saveWcBtn = document.createElement("button");
            saveWcBtn.type = "button";
            saveWcBtn.className = "deen-wa-save-wc-btn";
            saveWcBtn.textContent = "+WC";
            saveWcBtn.title = "Save Name, Phone & Address from this message for 1-click WooCommerce Order Fill";
            saveWcBtn.style.cssText = "display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:9999px;border:1px solid #fdba74;background:#fff7ed;color:#c2410c;font-size:10.5px;font-weight:700;cursor:pointer;line-height:1;";
            saveWcBtn.addEventListener("click", (e) => {
              if (e && typeof e.preventDefault === "function") e.preventDefault();
              if (e && typeof e.stopPropagation === "function") e.stopPropagation();

              const msgContainer = (parent.closest && (parent.closest("[data-pre-plain-text]") || parent.closest(".copyable-text") || parent.closest(".message-in, .message-out"))) || parent.parentElement || parent;
              const fullMsgText = ((msgContainer && (msgContainer.innerText || msgContainer.textContent)) || raw || "")
                .replace(/\b\d{1,2}:\d{2}\s*(?:am|pm)?\b/gi, "")
                .trim();

              const lines = fullMsgText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
              let guessedName = "";
              const addrLines = [];
              for (const line of lines) {
                const cleanedLine = line.replace(PHONE_CANDIDATE_RX, "").trim();
                if (!cleanedLine) continue;
                if (/^(?:name|নাম)\s*[:ঃ-]/i.test(line)) {
                  guessedName = line.replace(/^(?:name|নাম)\s*[:ঃ-]\s*/i, "").trim();
                  continue;
                }
                if (/^(?:address|ঠিকানা|addr)\s*[:ঃ-]/i.test(line)) {
                  addrLines.push(line.replace(/^(?:address|ঠিকানা|addr)\s*[:ঃ-]\s*/i, "").trim());
                  continue;
                }
                if (!guessedName && lines.length >= 2 && cleanedLine.length >= 3 && cleanedLine.length <= 40 && !/[0-9০-৯]/.test(cleanedLine) && !/road|house|sector|block|thana|zilla|village|গ্রাম|রোড|বাসা/i.test(cleanedLine)) {
                  guessedName = cleanedLine;
                } else {
                  addrLines.push(cleanedLine);
                }
              }

              if (!guessedName) {
                const headerTitle = document.querySelector("#main header span[title], #main header span[dir='auto']");
                const hTxt = headerTitle ? (headerTitle.textContent || "").trim() : "";
                if (hTxt && !PHONE_CANDIDATE_RX.test(hTxt) && !/last seen|online|typing/i.test(hTxt)) {
                  guessedName = hTxt;
                }
              }

              const normName = typeof _parser.normalizeCustomerName === "function" ? (_parser.normalizeCustomerName(guessedName) || guessedName) : guessedName;
              const rawAddr = addrLines.join(", ") || fullMsgText.replace(PHONE_CANDIDATE_RX, "").trim();
              const cleanAddr = typeof _parser.normalizeDisplayAddress === "function"
                ? (_parser.normalizeDisplayAddress(rawAddr, normName) || rawAddr)
                : rawAddr;
              const parsed = typeof _parser.parseBDAddress === "function" ? _parser.parseBDAddress(rawAddr || cleanAddr) : null;
              const isoCode = (parsed && parsed.district && typeof _parser.getISOCodeFromDistrict === "function")
                ? _parser.getISOCodeFromDistrict(parsed.district)
                : "";

              const payload = {
                name: normName,
                phone: normalizedPhone,
                address: cleanAddr,
                district: (parsed && parsed.district) || "",
                zone: (parsed && parsed.zone) || "",
                postcode: (parsed && parsed.postcode) || "",
                isoCode: isoCode || "",
                savedAt: Date.now()
              };

              if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
                chrome.storage.local.set({ deen_last_wa_customer: payload }, () => {
                  saveWcBtn.textContent = "✓ Saved";
                  saveWcBtn.style.background = "#dcfce7";
                  saveWcBtn.style.borderColor = "#86efac";
                  saveWcBtn.style.color = "#15803d";
                  showWAMiniToast(`Saved for WooCommerce: ${payload.name || normalizedPhone}${payload.district ? " (" + payload.district + ")" : ""}`);
                  setTimeout(() => {
                    saveWcBtn.textContent = "+WC";
                    saveWcBtn.style.background = "#fff7ed";
                    saveWcBtn.style.borderColor = "#fdba74";
                    saveWcBtn.style.color = "#c2410c";
                  }, 1800);
                });
              }
            });
            wrap.appendChild(saveWcBtn);

            if (parent.insertBefore) {
              parent.insertBefore(wrap, tn.nextSibling);
            } else {
              parent.appendChild(wrap);
            }

            // Populate Pathao Rating pill (never falsely show "New" when Pathao could not be fetched!)
            const renderInlineRating = (r) => {
              if (!r) {
                ratingPill.textContent = "🔄 Sync";
                ratingPill.style.background = "#fffbeb";
                ratingPill.style.borderColor = "#fcd34d";
                ratingPill.style.color = "#92400e";
                ratingPill.title = "Could not fetch Pathao rating — click to Sync Pathao";
                ratingPill.dataset.needsSync = "true";
                return;
              }
              const total = r.totalParcels || 0;
              const del = r.deliveredCount || 0;
              const rate = typeof r.successRate === "number" ? r.successRate : 100;
              const unverified = r.ratingUnavailable || (total === 0 && r.pathaoStatus !== "clean_record" && !r.isNewCustomer);
              if (unverified) {
                ratingPill.textContent = "🔄 Sync";
                ratingPill.style.background = "#fffbeb";
                ratingPill.style.borderColor = "#fcd34d";
                ratingPill.style.color = "#92400e";
                ratingPill.title = "Could not fetch Pathao rating — click to Sync Pathao";
                ratingPill.dataset.needsSync = "true";
              } else if (total === 0 && r.isNewCustomer) {
                delete ratingPill.dataset.needsSync;
                ratingPill.textContent = "New";
                ratingPill.style.background = "#eff6ff";
                ratingPill.style.borderColor = "#93c5fd";
                ratingPill.style.color = "#1d4ed8";
                ratingPill.title = "Verified new customer (0 parcels on Pathao) — Click for details";
              } else if (r.riskLevel === "high" || rate < 67) {
                delete ratingPill.dataset.needsSync;
                ratingPill.textContent = `⚠ ${rate}% (${del}/${total}) • Adv`;
                ratingPill.style.background = "#fef2f2";
                ratingPill.style.borderColor = "#fca5a5";
                ratingPill.style.color = "#b91c1c";
                ratingPill.title = `Risky (<67%): ${del}/${total} delivered — Click for details`;
              } else if (r.riskLevel === "medium" || rate < 80) {
                delete ratingPill.dataset.needsSync;
                ratingPill.textContent = `! ${rate}% (${del}/${total})`;
                ratingPill.style.background = "#fffbeb";
                ratingPill.style.borderColor = "#fcd34d";
                ratingPill.style.color = "#b45309";
                ratingPill.title = `Caution: ${del}/${total} delivered — Click for details`;
              } else {
                delete ratingPill.dataset.needsSync;
                ratingPill.textContent = `✓ ${rate}% (${del}/${total})`;
                ratingPill.style.background = "#f0fdf4";
                ratingPill.style.borderColor = "#86efac";
                ratingPill.style.color = "#15803d";
                ratingPill.title = `Safe buyer: ${del}/${total} delivered — Click for details`;
              }
            };

            // Override click when pill is in Sync-needed state so 1 click syncs Pathao & re-fetches!
            ratingPill.addEventListener("click", (e) => {
              if (ratingPill.dataset && ratingPill.dataset.needsSync === "true") {
                if (e && typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
                if (e && typeof e.preventDefault === "function") e.preventDefault();
                ratingPill.textContent = "⏳";
                _waInlineRatingCache.delete(normalizedPhone);
                if (isExtensionValid() && typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
                  chrome.runtime.sendMessage({ action: "force_sync_pathao_token" }, () => {
                    chrome.runtime.sendMessage({ action: "fetch_customer_rating", phone: normalizedPhone, forceRefresh: true }, (fresh) => {
                      if (fresh && fresh.success && !fresh.ratingUnavailable) {
                        _waInlineRatingCache.set(normalizedPhone, fresh);
                      }
                      renderInlineRating(fresh && fresh.success ? fresh : null);
                    });
                  });
                }
              }
            }, true);

            fetchInlineRatingForPhone(normalizedPhone, renderInlineRating);

            // Populate WooCommerce Previous Orders link pill
            fetchWcOrdersForPhone(normalizedPhone, (wcRes) => {
              if (!wcRes || !wcRes.success || !Array.isArray(wcRes.orders) || wcRes.orders.length === 0) return;
              const latest = wcRes.orders[0];
              const extra = wcRes.orders.length > 1 ? ` +${wcRes.orders.length - 1}` : "";
              const statusTxt = latest.status ? ` • ${latest.status}` : "";
              wcPill.textContent = `WC #${latest.orderId}${statusTxt}${extra}`;
              wcPill.href = wcRes.searchUrl || latest.url;
              wcPill.title = `Open ${wcRes.orders.length} WooCommerce order(s) for ${normalizedPhone}`;
              wcPill.style.display = "inline-flex";
            });
          }
        }
      }

      // 2. Order ID (e.g. "#22881", "Order #22881", "অর্ডার #২২৮৮১", "#22881 w")
      const orderMatch = raw.match(ORDER_CANDIDATE_RX);
      if (orderMatch) {
        const cleanOrder = toAsciiDigits(orderMatch[1]).trim();
        if (cleanOrder && !normalizeBDPhone(cleanOrder) && (!parent.dataset || parent.dataset.deenWaOrderCopy !== "true")) {
          if (!parent.querySelector || !parent.querySelector(".deen-wa-order-copy-btn")) {
            if (parent.dataset) parent.dataset.deenWaOrderCopy = "true";
            const btn = makeCopyBtn(cleanOrder, `Copy order number ${cleanOrder}`, "deen-wa-copy-btn deen-wa-order-copy-btn");
            if (parent.insertBefore) {
              parent.insertBefore(btn, tn.nextSibling);
            } else {
              parent.appendChild(btn);
            }
          }
        }
      }
    });
  }

  function initWhatsAppCopyObserver() {
    if (typeof window === "undefined" || !window.location ||
        !window.location.hostname || !window.location.hostname.includes("web.whatsapp.com")) {
      return;
    }
    try { injectWhatsAppChatCopyButtons(); } catch (e) {}
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      let timer = null;
      const obs = new MutationObserver(() => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          try { injectWhatsAppChatCopyButtons(); } catch (e) {}
        }, 250);
      });
      obs.observe(document.body || document.documentElement, { childList: true, subtree: true });
    }
  }

  function isDialerAgentPage() {
    if (typeof window === "undefined" || !window.location) return false;
    const host = (window.location.hostname || "").toLowerCase();
    const path = (window.location.pathname || "").toLowerCase();
    const isDialer = path.includes("/dialer/agent") &&
           (host === "202.51.191.181" || host === "dl3.pendulummotion.com" || host.endsWith(".pendulummotion.com"));
    const isDeenOrderInfo = path.includes("/order-info") &&
           (host === "deencommerce.com" || host.endsWith(".deencommerce.com"));
    return isDialer || isDeenOrderInfo;
  }

  function injectDialerPhoneCopyButtons() {
    if (typeof document === "undefined" || !document.body || !isDialerAgentPage()) return;

    const COPY_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
    const CHECK_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
    const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "INPUT", "TEXTAREA", "SELECT", "OPTION", "BUTTON", "SVG", "PATH"]);
    const PHONE_RX = /(?:(?:\+?88\s*0|0088\s*0|\+?৮৮\s*০)\s*)?(?:0?1[3-9](?:[\s.-]*\d){8}|০?১[৩-৯](?:[\s.-]*[০-৯]){8})/;

    const showMiniToast = (msg) => {
      let t = document.getElementById("deen-dialer-copy-toast");
      if (!t) {
        t = document.createElement("div");
        t.id = "deen-dialer-copy-toast";
        t.style.cssText = "position:fixed;bottom:20px;left:50%;transform:translateX(-50%);z-index:999999;background:#0f172a;color:#ffffff;padding:7px 14px;border-radius:20px;font-family:system-ui,-apple-system,sans-serif;font-size:12px;font-weight:600;box-shadow:0 6px 20px rgba(0,0,0,0.25);pointer-events:none;";
        document.body.appendChild(t);
      }
      t.textContent = msg;
      t.style.display = "block";
      clearTimeout(t._hideTimer);
      t._hideTimer = setTimeout(() => { if (t) t.style.display = "none"; }, 1800);
    };

    const makeBtn = (getPhone) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "deen-dialer-phone-copy-btn";
      btn.setAttribute("aria-label", "Copy phone number");
      btn.title = "Copy phone number";
      btn.style.cssText = "display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;min-width:22px;min-height:22px;margin-left:5px;padding:0;border:1px solid #cbd5e1;border-radius:4px;background:#ffffff;color:#475569;cursor:pointer;vertical-align:middle;line-height:1;flex-shrink:0;";
      btn.innerHTML = COPY_SVG;
      btn.addEventListener("click", (e) => {
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        if (e && typeof e.stopPropagation === "function") e.stopPropagation();
        const phoneVal = typeof getPhone === "function" ? getPhone() : getPhone;
        if (!phoneVal) return;
        const done = () => {
          btn.innerHTML = CHECK_SVG;
          btn.style.borderColor = "#86efac";
          btn.style.background = "#f0fdf4";
          showMiniToast(`Copied: ${phoneVal}`);
          setTimeout(() => {
            btn.innerHTML = COPY_SVG;
            btn.style.borderColor = "#cbd5e1";
            btn.style.background = "#ffffff";
          }, 1500);
        };
        if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(phoneVal).then(done).catch(() => {});
        } else {
          try {
            const ta = document.createElement("textarea");
            ta.value = phoneVal;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.focus();
            ta.select();
            document.execCommand("copy");
            document.body.removeChild(ta);
            done();
          } catch (err) {}
        }
      });
      return btn;
    };

    // 1. Plain-text BD phone numbers in tables, spans, divs, labels
    if (typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
      const textNodes = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
      let node;
      while ((node = walker.nextNode())) {
        if (node && node.nodeValue && node.nodeValue.trim()) textNodes.push(node);
      }
      textNodes.forEach(tn => {
        const parent = tn.parentElement;
        if (!parent || SKIP_TAGS.has(parent.tagName)) return;
        if (parent.closest && parent.closest(".deen-dialer-phone-copy-btn, button, [contenteditable='true']")) return;
        if (parent.dataset && parent.dataset.deenDialerPhoneCopy === "true") return;
        const m = tn.nodeValue.match(PHONE_RX);
        if (!m) return;
        const phoneVal = normalizeBDPhone(m[0]);
        if (!phoneVal) return;
        if (parent.dataset) parent.dataset.deenDialerPhoneCopy = "true";
        const btn = makeBtn(phoneVal);
        if (parent.insertBefore) {
          parent.insertBefore(btn, tn.nextSibling);
        } else {
          parent.appendChild(btn);
        }
      });
    }

    // 2. Input fields containing a BD phone number (common in agent dialer lead forms)
    document.querySelectorAll("input[type='text'], input[type='tel'], input:not([type])").forEach(inp => {
      if (!inp || (inp.dataset && inp.dataset.deenDialerInputCopy === "true")) return;
      const val = (inp.value || "").trim();
      const phoneVal = normalizeBDPhone(val);
      if (!phoneVal) return;
      if (inp.dataset) inp.dataset.deenDialerInputCopy = "true";
      const btn = makeBtn(() => normalizeBDPhone((inp.value || "").trim()) || (inp.value || "").trim());
      if (inp.parentNode && inp.parentNode.insertBefore) {
        inp.parentNode.insertBefore(btn, inp.nextSibling);
      }
    });
  }

  function initDialerCopyObserver() {
    if (!isDialerAgentPage()) return;
    try { injectDialerPhoneCopyButtons(); } catch (e) {}
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      let timer = null;
      const obs = new MutationObserver(() => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          try { injectDialerPhoneCopyButtons(); } catch (e) {}
        }, 250);
      });
      obs.observe(document.body || document.documentElement, { childList: true, subtree: true });
    }
  }

  // Initialize listeners
  function init() {
    if (!isExtensionValid()) return;
    initSidebarDrawer();
    initHighlightListener();
    initCopyListener();
    const oldHeaderBadge = typeof document !== "undefined" ? document.getElementById("deen-wa-header-rating-badge") : null;
    if (oldHeaderBadge) oldHeaderBadge.remove();
    initWhatsAppQueue();
    initWhatsAppCopyObserver();
    initDialerCopyObserver();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
