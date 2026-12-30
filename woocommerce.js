/**
 * DEEN Delivery Parser - WooCommerce Integration Content Script
 * Injected on WooCommerce admin pages (e.g. wc-orders, wc-processing)
 */

(function () {
  "use strict";

  // Prevent duplicate execution if script is injected multiple times in browser
  if (typeof window !== "undefined") {
    if (typeof module === "undefined" && window.__deenWcActive) return;
    window.__deenWcActive = true;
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

  // Reference shared parser utilities when running in browser or Node.js
  const _parser = (typeof window !== "undefined" ? window : null) ||
                  (typeof globalThis !== "undefined" ? globalThis : null) ||
                  (typeof require !== "undefined" ? (() => { try { return require("./parser.js"); } catch (e) { return {}; } })() : {});

  // Reference storage engine and multi-courier adapters
  const _storage = (typeof window !== "undefined" && window.DeenStorage ? window.DeenStorage : null) ||
                   (typeof globalThis !== "undefined" && globalThis.DeenStorage ? globalThis.DeenStorage : null) ||
                   (typeof require !== "undefined" ? (() => { try { return require("./storage-engine.js"); } catch (e) { return {}; } })() : {});

  const _couriers = (typeof window !== "undefined" && window.DeenCouriers ? window.DeenCouriers : null) ||
                    (typeof globalThis !== "undefined" && globalThis.DeenCouriers ? globalThis.DeenCouriers : null) ||
                    (typeof require !== "undefined" ? (() => { try { return require("./courier-adapters.js"); } catch (e) { return {}; } })() : {});

  const BD_PHONE_CLEAN_REGEX = /(?:(?:\+?880)|880|0)?(1[3-9]\d{8})\b/;

  /**
   * Clean and normalize a Bangladeshi phone number to standard 11 digits (01XXXXXXXXX)
   */
  function normalizeBDPhone(raw) {
    if (typeof _parser.normalizeBDPhone === "function") return _parser.normalizeBDPhone(raw);
    if (!raw || typeof raw !== "string") return null;
    const digits = raw.replace(/[^\d+]/g, "");
    const cleanMatch = digits.match(BD_PHONE_CLEAN_REGEX);
    return cleanMatch && cleanMatch[1] ? "0" + cleanMatch[1] : null;
  }

  /**
   * Convert Bengali digits [০-৯] to standard ASCII [0-9]
   */
  function bengaliToAsciiDigits(str) {
    if (typeof _parser.bengaliToAsciiDigits === "function") return _parser.bengaliToAsciiDigits(str);
    if (!str) return "";
    const bengaliDigits = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];
    return String(str).replace(/[০-৯]/g, d => bengaliDigits.indexOf(d));
  }

  /**
   * Clean unescaped HTML entities in strings
   */
  function cleanHtmlEntities(str) {
    if (typeof _parser.cleanHtmlEntities === "function") return _parser.cleanHtmlEntities(str);
    if (!str || typeof str !== "string") return "";
    return str.replace(/&times;/gi, "×").replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#039;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&nbsp;/gi, " ").replace(/&#2547;/gi, "৳").trim();
  }

  /**
   * Filter out WooCommerce admin metadata, action buttons, or standalone size rows
   */
  function isExcludedMetaOrButtonRow(row, itemName) {
    if (typeof _parser.isExcludedMetaOrButtonRow === "function") return _parser.isExcludedMetaOrButtonRow(row, itemName);
    return false;
  }

  function findRowCell(row, selectors) {
    if (!row) return null;
    if (typeof row.querySelectorAll === "function") {
      const candidates = row.querySelectorAll(selectors);
      if (candidates && candidates.length > 0) {
        for (let i = 0; i < candidates.length; i++) {
          const el = candidates[i];
          if (typeof el.closest === "function") {
            if (el.closest("table.wc-order-item-meta, table.display_meta, table.meta, .item-meta, .display_meta, .meta_items, tfoot")) {
              continue;
            }
            if (el.closest("tr") !== row && el.closest("table") !== row.closest("table")) {
              continue;
            }
          }
          return el;
        }
      }
    }
    if (typeof row.querySelector === "function") {
      const el = row.querySelector(selectors);
      if (el) {
        if (typeof el.closest === "function") {
          if (el.closest("table.wc-order-item-meta, table.display_meta, table.meta, .item-meta, .display_meta, .meta_items, tfoot")) {
            return null;
          }
        }
        return el;
      }
    }
    return null;
  }

  // In-memory cache for fetched authoritative order details (prevents repeated network requests)
  const orderDetailsCache = new Map();
  const inFlightOrderRequests = new Map();
  const ORDER_DETAILS_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes cache

  /**
   * Resilient network fetch with timeout protection (prevents hanging network requests)
   */
  function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      try {
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = options.signal ? (typeof AbortSignal.any === "function" ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal) : timeoutSignal;
        const opts = Object.assign({}, options, { signal });
        return fetch(url, opts);
      } catch (e) {
        // Fallback to manual AbortController below
      }
    }
    if (typeof AbortController === "undefined") {
      return fetch(url, options);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const opts = Object.assign({}, options, { signal: controller.signal });
    return fetch(url, opts).finally(() => clearTimeout(timer));
  }

  /**
   * Discover WooCommerce Admin AJAX URL & Preview Nonce from DOM or window context
   */
  function getWooCommerceAjaxConfig() {
    let ajaxUrl = "/wp-admin/admin-ajax.php";
    let nonce = "";

    // 1. Direct page context probe via cached dataset attributes if present
    if (typeof document !== "undefined" && document.documentElement && document.documentElement.dataset) {
      if (document.documentElement.dataset.deenWcNonce) {
        nonce = document.documentElement.dataset.deenWcNonce;
      }
      if (document.documentElement.dataset.deenWcAjaxUrl) {
        ajaxUrl = document.documentElement.dataset.deenWcAjaxUrl;
      }
    }

    // 2. Window object reference (for non-isolated contexts or unit test mocks)
    if (!nonce && typeof window !== "undefined") {
      const p = window.wc_orders_params || window.wcOrdersParams || window.woocommerce_admin || window.woocommerce_admin_meta_boxes || {};
      if (p.preview_nonce || p.order_preview_nonce) {
        nonce = p.preview_nonce || p.order_preview_nonce;
        ajaxUrl = p.ajax_url || ajaxUrl;
      }
    }

    // 3. Scan existing script tags with quote-tolerant regex for both quoted & unquoted keys
    // PASSIVE DOM INSPECTION: Strictly reads existing DOM scripts without injecting any inline scripts,
    // ensuring 100% Content Security Policy (CSP) compliance without triggering 'script-src' violations.
    if (!nonce && typeof document !== "undefined") {
      if (typeof document.querySelectorAll === "function") {
        const scripts = document.querySelectorAll("script");
        for (let s of scripts) {
          const text = s.textContent || s.innerText || "";
          if (!text || (!text.includes("order_preview_nonce") && !text.includes("preview_nonce") && !text.includes("wc_orders_params"))) continue;

          const nonceMatch = text.match(/(?:['"]?(?:order_preview_nonce|preview_nonce)['"]?)\s*[:=]\s*['"]([a-zA-Z0-9_-]+)['"]/i);
          if (nonceMatch) nonce = nonceMatch[1];

          const urlMatch = text.match(/(?:['"]?ajax_?url['"]?)\s*[:=]\s*['"]([^'"]+)['"]/i);
          if (urlMatch) {
            ajaxUrl = urlMatch[1].replace(/\\/g, "");
          }
          if (nonce) break;
        }
      }

      // Fallback: check preview buttons or links with data-nonce in DOM
      if (!nonce && typeof document.querySelector === "function") {
        const previewEl = document.querySelector(".order-preview[data-nonce], [data-order-preview-nonce], [data-preview-nonce]");
        if (previewEl) {
          nonce = previewEl.getAttribute("data-nonce") ||
                  previewEl.getAttribute("data-order-preview-nonce") ||
                  previewEl.getAttribute("data-preview-nonce") || "";
        }
      }

      if (!nonce && document.documentElement) {
        const docHtml = document.documentElement.innerHTML || "";
        const nm = docHtml.match(/(?:['"]?(?:order_preview_nonce|preview_nonce)['"]?)\s*[:=]\s*['"]([a-zA-Z0-9_-]+)['"]/i);
        if (nm) nonce = nm[1];
        const um = docHtml.match(/(?:['"]?ajax_?url['"]?)\s*[:=]\s*['"]([^'"]+)['"]/i);
        if (um) ajaxUrl = um[1].replace(/\\/g, "");
      }
    }

    // 4. Cache discovered credentials on document element for zero-latency subsequent lookups
    if (nonce && typeof document !== "undefined" && document.documentElement && document.documentElement.dataset) {
      document.documentElement.dataset.deenWcNonce = nonce;
      document.documentElement.dataset.deenWcAjaxUrl = ajaxUrl;
    }

    return { ajaxUrl, nonce };
  }

  /**
   * Parse structured order details returned from WooCommerce native AJAX endpoint
   * (action=woocommerce_get_order_details)
   */
  function parseWooCommerceAjaxOrderDetails(ajaxResponse, fallbackId) {
    if (!ajaxResponse) return null;
    let res = ajaxResponse;
    if (typeof ajaxResponse === "string") {
      try {
        res = JSON.parse(ajaxResponse);
      } catch (e) {
        return null;
      }
    }
    if (!res) return null;

    const dataWrapper = res.data || res;
    const orderData = dataWrapper.data || dataWrapper;

    const resolvedId = String(orderData.id || dataWrapper.order_number || fallbackId || "").replace(/^#/, "").trim();
    const shipping = orderData.shipping || dataWrapper.shipping || {};
    const billing = orderData.billing || dataWrapper.billing || {};

    const shipFn = (shipping.first_name || "").trim();
    const shipLn = (shipping.last_name || "").trim();
    const billFn = (billing.first_name || "").trim();
    const billLn = (billing.last_name || "").trim();

    let name = "";
    if (shipFn || shipLn) name = `${shipFn} ${shipLn}`.trim();
    if (!name || isInvalidCustomerName(name)) name = `${billFn} ${billLn}`.trim();
    if ((!name || isInvalidCustomerName(name)) && (dataWrapper.formatted_shipping_address || dataWrapper.formatted_billing_address)) {
      const pb = parseWooCommerceAddressBlock(dataWrapper.formatted_shipping_address || dataWrapper.formatted_billing_address);
      if (pb.name && !isInvalidCustomerName(pb.name)) name = pb.name;
    }

    let phone = normalizeBDPhone(
      shipping.phone ||
      billing.phone ||
      orderData.phone ||
      dataWrapper.phone ||
      orderData.billing_phone ||
      dataWrapper.billing_phone ||
      orderData.shipping_phone ||
      dataWrapper.shipping_phone ||
      ""
    );

    const resolveWcState = (raw) => {
      if (!raw) return "";
      const s = String(raw).trim();
      let isoFn = typeof detectDistrictFromISOCode === "function" ? detectDistrictFromISOCode : null;
      if (!isoFn && typeof _parser.detectDistrictFromISOCode === "function") isoFn = _parser.detectDistrictFromISOCode;
      if (!isoFn && typeof require !== "undefined") {
        try { isoFn = require("./parser.js").detectDistrictFromISOCode; } catch (e) {}
      }
      return (isoFn ? isoFn(s) : "") || s;
    };

    const shipState = resolveWcState(shipping.state);
    const billState = resolveWcState(billing.state);

    const shipParts = [shipping.address_1, shipping.address_2, shipping.city, shipState, shipping.postcode].filter(Boolean);
    const billParts = [billing.address_1, billing.address_2, billing.city, billState, billing.postcode].filter(Boolean);
    const addrParts = shipParts.length > 0 ? shipParts : billParts;

    let address = normalizeDisplayAddress(addrParts.join(", "), name);
    if (!address && (dataWrapper.formatted_shipping_address || dataWrapper.formatted_billing_address)) {
      const pb = parseWooCommerceAddressBlock(dataWrapper.formatted_shipping_address || dataWrapper.formatted_billing_address);
      if (pb.address) address = pb.address;
      if (!name && pb.name && !isInvalidCustomerName(pb.name)) name = pb.name;
      if (!phone && pb.phone) phone = pb.phone;
    }

    // HTML template fallback for phone if not in structured JSON keys
    if (!phone && (dataWrapper.html || res.html)) {
      phone = normalizeBDPhone(dataWrapper.html || res.html || "") || "";
    }

    const customerNote = String(orderData.customer_note || dataWrapper.customer_note || orderData.notes || "").trim();

    let cod = "";
    if (orderData.total !== undefined && orderData.total !== null) {
      const tm = bengaliToAsciiDigits(String(orderData.total)).replace(/,/g, "").match(/[\d.]+/);
      if (tm) cod = Math.round(parseFloat(tm[0])).toString();
    }
    if (!cod && dataWrapper.total_html) {
      const tm = bengaliToAsciiDigits(dataWrapper.total_html).replace(/,/g, "").match(/[\d.]+/);
      if (tm) cod = Math.round(parseFloat(tm[0])).toString();
    }

    const items = [];
    const rawItems = orderData.line_items || dataWrapper.line_items || [];
    if (Array.isArray(rawItems) && rawItems.length > 0) {
      rawItems.forEach(it => {
        let itemName = (it.name || it.product_name || "").trim();
        let itemSku = String(it.sku || it.product_sku || it.item_sku || "").trim();
        const vars = [];
        const metas = it.meta_data || it.item_meta || it.meta || [];
        if (Array.isArray(metas)) {
          metas.forEach(m => {
            const k = (m.key || m.label || "").replace(/^pa_/, "").replace(/:$/, "").trim();
            const v = String(m.value || m.display_value || "").trim();
            if (/^_?sku$/i.test(k)) {
              if (v && !itemSku && !/^(?:n\/?a|none|null|-)$/i.test(v)) itemSku = v;
              return;
            }
            if (/^(?:id|cost|vendor|দাম)/i.test(k)) return;
            if (v && !/^(?:sku|id):/i.test(v)) {
              vars.push(`${k}: ${v}`);
            }
          });
        }
        if (!itemSku && itemName) {
          itemSku = extractItemSku(itemName, it);
        }
        const cleanVars = vars.filter(v => {
          const trimmed = v.trim();
          const valOnly = trimmed.replace(/^[^:]+:\s*/, "").trim();
          if (!valOnly || /^(?:Size|সাইজ|Color|কালার|রঙ|Fit|Variation|ভেরিয়েশন)[:\s-]*$/i.test(trimmed)) return false;
          if (itemName.toLowerCase().includes(trimmed.toLowerCase())) return false;
          if (itemName.toLowerCase().includes(valOnly.toLowerCase())) return false;
          return true;
        });
        if (cleanVars.length > 0) {
          itemName += ` (${cleanVars.join(", ")})`;
        }
        itemName = itemName.replace(/\s*\((?:Size|সাইজ|Color|কালার|রঙ|Fit|Variation|ভেরিয়েশন)[:\s]*\)/gi, "").trim();

        const qty = parseInt(bengaliToAsciiDigits(String(it.quantity || it.qty || "1")), 10) || 1;
        let total = "";
        if (it.total !== undefined && it.total !== null && it.total !== "") {
          const tm = bengaliToAsciiDigits(String(it.total)).replace(/,/g, "").match(/[\d.]+/);
          if (tm) total = Math.round(parseFloat(tm[0])).toString();
        }
        let unitPrice = "";
        if (it.subtotal !== undefined && it.subtotal !== null && it.subtotal !== "" && qty > 0) {
          const sm = bengaliToAsciiDigits(String(it.subtotal)).replace(/,/g, "").match(/[\d.]+/);
          if (sm) unitPrice = Math.round(parseFloat(sm[0]) / qty).toString();
        }
        if (!unitPrice && total && qty) unitPrice = Math.round(Number(total) / qty).toString();
        if (!total && unitPrice && qty) total = (Number(unitPrice) * qty).toString();

        items.push({ name: itemName, sku: itemSku || "", qty, unitPrice, total });
      });
    }

    // Fallback: check html/item_html if items array was empty
    const previewHtml = dataWrapper.html || res.html || dataWrapper.item_html || "";
    if (items.length === 0 && previewHtml) {
      const parsedFromHtml = parseOrderEditPageHTML(previewHtml, resolvedId);
      if (parsedFromHtml && parsedFromHtml.items && parsedFromHtml.items.length > 0) {
        items.push(...parsedFromHtml.items);
      }
    }

    if (!cod && items.length > 0) {
      const sum = items.reduce((a, b) => a + (Number(b.total) || 0), 0);
      if (sum > 0) cod = Math.round(sum).toString();
    }

    let isFreeShipping = false;
    const shippingLines = orderData.shipping_lines || dataWrapper.shipping_lines || [];
    if (Array.isArray(shippingLines) && shippingLines.length > 0) {
      shippingLines.forEach(sl => {
        const title = (sl.method_title || sl.title || "").trim();
        const mId = (sl.method_id || "").trim();
        if (/free\s*shipping|free\s*delivery|ফ্রি\s*শিপিং|ফ্রি\s*ডেলিভারি|বিনামূল্যে/i.test(title) ||
            /free_shipping|free_delivery/i.test(mId)) {
          isFreeShipping = true;
        }
      });
    }
    const couponLines = orderData.coupon_lines || dataWrapper.coupon_lines || [];
    if (Array.isArray(couponLines) && couponLines.length > 0) {
      couponLines.forEach(cl => {
        const code = (cl.code || "").trim();
        if (cl.free_shipping === true || /free\s*ship|free\s*delivery|ফ্রি/i.test(code)) {
          isFreeShipping = true;
        }
      });
    }
    if (!isFreeShipping && dataWrapper.total_html && /free\s*shipping|free\s*delivery|ফ্রি/i.test(dataWrapper.total_html)) {
      isFreeShipping = true;
    }

    let parsed = { district: "", zone: "", streetAddress: address };
    let parseBD = typeof parseBDAddress === "function" ? parseBDAddress : null;
    if (!parseBD && typeof require !== "undefined") {
      try { parseBD = require("./parser.js").parseBDAddress; } catch (e) {}
    }
    if (address && parseBD) parsed = parseBD(address);

    const isOutside = (parsed.district && !parsed.district.toLowerCase().includes("dhaka")) ||
                      (address && !address.toLowerCase().includes("dhaka"));

    return {
      orderId: resolvedId,
      name: name,
      phone: phone,
      address: address,
      notes: customerNote,
      customerNote: customerNote,
      district: parsed.district || "",
      zone: parsed.zone || "",
      items: items,
      cod: cod,
      isOutsideDhaka: isOutside,
      isFreeShipping: isFreeShipping
    };
  }

  /**
   * Parse complete authoritative order details from WooCommerce order edit page HTML
   * Supports both classic WooCommerce (post.php) and HPOS (admin.php?page=wc-orders&action=edit)
   */
  function parseOrderEditPageHTML(htmlOrDoc, orderId) {
    if (!htmlOrDoc) return null;
    let doc = htmlOrDoc;
    if (typeof htmlOrDoc === "string") {
      if (typeof DOMParser !== "undefined") {
        try {
          doc = new DOMParser().parseFromString(htmlOrDoc, "text/html");
        } catch (e) {
          doc = null;
        }
      } else {
        doc = null;
      }
    }

    // Resilient fallback for Node.js / worker contexts lacking DOMParser
    if (typeof htmlOrDoc === "string" && (!doc || !doc.querySelector)) {
      let rawHtml = cleanHtmlEntities(htmlOrDoc);
      rawHtml = rawHtml.replace(/&#\d+;|&[a-z]+;/gi, " ");

      let resolvedOrderId = orderId || "";
      const pidMatch = rawHtml.match(/name=['"](?:post_ID|order_id)['"][^>]*value=['"]([^'"]+)['"]/i) ||
                       rawHtml.match(/value=['"]([^'"]+)['"][^>]*name=['"](?:post_ID|order_id)['"]/i) ||
                       rawHtml.match(/(?:Order|অর্ডার)\s*#\s*(\d{3,8})/i) ||
                       rawHtml.match(/(?:^|[^\w&#])#(\d{3,8})/);
      if (pidMatch) resolvedOrderId = pidMatch[1].trim();

      const sfnMatch = rawHtml.match(/name=['"]_?shipping_first_name['"][^>]*value=['"]([^'"]+)['"]/i) ||
                       rawHtml.match(/value=['"]([^'"]+)['"][^>]*name=['"]_?shipping_first_name['"]/i);
      const slnMatch = rawHtml.match(/name=['"]_?shipping_last_name['"][^>]*value=['"]([^'"]+)['"]/i) ||
                       rawHtml.match(/value=['"]([^'"]+)['"][^>]*name=['"]_?shipping_last_name['"]/i);
      const bfnMatch = rawHtml.match(/name=['"]_?billing_first_name['"][^>]*value=['"]([^'"]+)['"]/i) ||
                       rawHtml.match(/value=['"]([^'"]+)['"][^>]*name=['"]_?billing_first_name['"]/i);
      const blnMatch = rawHtml.match(/name=['"]_?billing_last_name['"][^>]*value=['"]([^'"]+)['"]/i) ||
                       rawHtml.match(/value=['"]([^'"]+)['"][^>]*name=['"]_?billing_last_name['"]/i);

      let name = "";
      if (sfnMatch || slnMatch) name = `${sfnMatch ? sfnMatch[1] : ''} ${slnMatch ? slnMatch[1] : ''}`.trim();
      if (!name || isInvalidCustomerName(name)) {
        name = `${bfnMatch ? bfnMatch[1] : ''} ${blnMatch ? blnMatch[1] : ''}`.trim();
      }
      if (!name) {
        const strongM = rawHtml.match(/<div class=['"][^'"]*address[^'"]*['"][\s\S]*?<strong>([^<]+)<\/strong>/i);
        if (strongM) name = strongM[1].trim();
      }

      const phoneMatch = rawHtml.match(/name=['"](?:_?shipping_phone|_?billing_phone)['"][^>]*value=['"]([^'"]+)['"]/i) ||
                         rawHtml.match(/value=['"]([^'"]+)['"][^>]*name=['"](?:_?shipping_phone|_?billing_phone)['"]/i) ||
                         rawHtml.match(/(?:01[3-9]\d{8})/);
      const phone = phoneMatch ? normalizeBDPhone(phoneMatch[1] || phoneMatch[0]) : "";

      const sa1Match = rawHtml.match(/name=['"]_?shipping_address_1['"][^>]*value=['"]([^'"]+)['"]/i);
      const sa2Match = rawHtml.match(/name=['"]_?shipping_address_2['"][^>]*value=['"]([^'"]+)['"]/i);
      const scityMatch = rawHtml.match(/name=['"]_?shipping_city['"][^>]*value=['"]([^'"]+)['"]/i);
      const spostMatch = rawHtml.match(/name=['"]_?shipping_postcode['"][^>]*value=['"]([^'"]+)['"]/i);

      const ba1Match = rawHtml.match(/name=['"]_?billing_address_1['"][^>]*value=['"]([^'"]+)['"]/i);
      const ba2Match = rawHtml.match(/name=['"]_?billing_address_2['"][^>]*value=['"]([^'"]+)['"]/i);
      const bcityMatch = rawHtml.match(/name=['"]_?billing_city['"][^>]*value=['"]([^'"]+)['"]/i);
      const bpostMatch = rawHtml.match(/name=['"]_?billing_postcode['"][^>]*value=['"]([^'"]+)['"]/i);

      const extractStateValueFromHtml = (html, fieldPattern) => {
        const inpM = html.match(new RegExp(`name=['"]${fieldPattern}['"][^>]*value=['"]([^'"]+)['"]`, "i")) ||
                     html.match(new RegExp(`value=['"]([^'"]+)['"][^>]*name=['"]${fieldPattern}['"]`, "i"));
        if (inpM) return inpM[1];
        const selM = html.match(new RegExp(`<select[^>]*name=['"]${fieldPattern}['"][^>]*>([\\s\\S]*?)<\\/select>`, "i"));
        if (selM) {
          const optM = selM[1].match(/<option[^>]*value=['"]([^'"]+)['"][^>]*\bselected\b/i) ||
                       selM[1].match(/<option[^>]*\bselected\b[^>]*value=['"]([^'"]+)['"]/i);
          if (optM) return optM[1];
        }
        return "";
      };

      const sstateRaw = extractStateValueFromHtml(rawHtml, "_?shipping_state");
      const bstateRaw = extractStateValueFromHtml(rawHtml, "_?billing_state");

      let isoDetect = typeof detectDistrictFromISOCode === "function" ? detectDistrictFromISOCode : null;
      if (!isoDetect && typeof require !== "undefined") {
        try { isoDetect = require("./parser.js").detectDistrictFromISOCode; } catch (e) {}
      }
      const sstateVal = sstateRaw ? (isoDetect ? (isoDetect(sstateRaw) || sstateRaw) : sstateRaw) : "";
      const bstateVal = bstateRaw ? (isoDetect ? (isoDetect(bstateRaw) || bstateRaw) : bstateRaw) : "";

      const shipParts = [sa1Match ? sa1Match[1] : "", sa2Match ? sa2Match[1] : "", scityMatch ? scityMatch[1] : "", sstateVal, spostMatch ? spostMatch[1] : ""].filter(Boolean);
      const billParts = [ba1Match ? ba1Match[1] : "", ba2Match ? ba2Match[1] : "", bcityMatch ? bcityMatch[1] : "", bstateVal, bpostMatch ? bpostMatch[1] : ""].filter(Boolean);
      const address = (shipParts.length > 0 ? shipParts : billParts).join(", ");

      const noteM = rawHtml.match(/name=['"](?:customer_note|order_comments)['"][^>]*>([\s\S]*?)<\/textarea>/i) ||
                    rawHtml.match(/<div class=['"][^'"]*note_content[^'"]*['"][^>]*>([\s\S]*?)<\/div>/i);
      const customerNote = noteM ? noteM[1].replace(/<[^>]+>/g, " ").trim() : "";

      const totMatch = rawHtml.match(/name=['"]_order_total['"][^>]*value=['"]([^'"]+)['"]/i) ||
                       rawHtml.match(/value=['"]([^'"]+)['"][^>]*name=['"]_order_total['"]/i);
      let cod = "";
      if (totMatch) {
        const tm = bengaliToAsciiDigits(totMatch[1]).replace(/,/g, "").match(/[\d.]+/);
        if (tm) cod = Math.round(parseFloat(tm[0])).toString();
      }

      // Line items regex
      // Neutralize nested meta table <tr>/</tr> tags so row matching does not stop prematurely at inner tables
      const sanitizedHtml = rawHtml.replace(/<table\b[^>]*class=['"][^'"]*(?:display_meta|meta|wc-order-item-meta)[^'"]*['"][^>]*>([\s\S]*?)<\/table>/gi, (tblMatch) => {
        return tblMatch
          .replace(/<tr\b/gi, "<nested-tr")
          .replace(/<\/tr>/gi, "</nested-tr>");
      });

      const items = [];
      const itemRowMatches = sanitizedHtml.match(/<tr[^>]*class=['"][^'"]*(?:item|wc-order-preview-table__item)[^'"]*['"][^>]*>[\s\S]*?<\/tr>/gi) || [];
      itemRowMatches.forEach(rowHtml => {
        if (/^<tr[^>]*class=['"][^'"]*(?:display_meta|meta_items|add_order_item)[^'"]*['"]/i.test(rowHtml.trim())) return;
        const nameM = rowHtml.match(/<a[^>]*class=['"][^'"]*wc-order-item-name[^'"]*['"][^>]*>([^<]+)<\/a>/i) ||
                      rowHtml.match(/class=['"][^'"]*wc-order-item-name[^'"]*['"][^>]*>([^<]+)</i) ||
                      rowHtml.match(/class=['"][^'"]*wc-order-preview-table__column--product[^'"]*['"][^>]*>([\s\S]*?)<\/td>/i) ||
                      rowHtml.match(/<td[^>]*class=['"][^'"]*(?:name|column-name|column-item)[^'"]*['"][^>]*>([\s\S]*?)<\/td>/i);
        if (!nameM) return;
        let itemName = cleanHtmlEntities(nameM[1].replace(/<[^>]+>/g, " ").trim());
        itemName = itemName.replace(/\s*(?:&times;|×|x|\*)\s*\d+$/i, "").trim();
        if (isExcludedMetaOrButtonRow(null, itemName)) return;

        // Variations / sizes & SKU
        const metaMatches = rowHtml.match(/<strong[^>]*>([^<]+)<\/strong>[\s\S]*?<p>([^<]+)<\/p>/gi) || [];
        const vars = [];
        let itemSku = "";
        metaMatches.forEach(m => {
          const lblM = m.match(/<strong[^>]*>([^<]+)<\/strong>/i);
          const valM = m.match(/<p>([^<]+)<\/p>/i);
          if (lblM && valM) {
            const lbl = lblM[1].replace(/:$/, "").trim();
            const val = valM[1].trim();
            if (/^_?sku$/i.test(lbl)) {
              if (val && !itemSku && !/^(?:n\/?a|none|null|-)$/i.test(val)) itemSku = val;
              return;
            }
            if (!/^(?:ID|Cost)/i.test(lbl)) vars.push(`${lbl}: ${val}`);
          }
        });
        const metaTableRows = rowHtml.match(/<(?:tr|nested-tr)[^>]*>[\s\S]*?<th[^>]*>([^<]+)<\/th>[\s\S]*?<td[^>]*>([^<]+)<\/td>[\s\S]*?<\/(?:tr|nested-tr)>/gi) || [];
        metaTableRows.forEach(mtr => {
          const mth = mtr.match(/<th[^>]*>([^<]+)<\/th>/i);
          const mtd = mtr.match(/<td[^>]*>([^<]+)<\/td>/i);
          if (mth && mtd) {
            const k = mth[1].replace(/:$/, "").trim();
            const v = mtd[1].trim();
            if (/^_?sku$/i.test(k)) {
              if (v && !itemSku && !/^(?:n\/?a|none|null|-)$/i.test(v)) itemSku = v;
              return;
            }
            if (!/^(?:ID|Cost)/i.test(k) && !vars.some(x => x.startsWith(k))) {
              vars.push(`${k}: ${v}`);
            }
          }
        });
        if (!itemSku) {
          const skuDivM = rowHtml.match(/<[^>]*class=['"][^'"]*wc-order-item-sku[^'"]*['"][^>]*>([\s\S]*?)<\/(?:div|span|td|p)>/i) ||
                          rowHtml.match(/\b(?:Product\s*)?SKU\s*[:ঃ#-]\s*([A-Za-z0-9._\/-]+)/i);
          if (skuDivM) {
            const stripped = cleanHtmlEntities(skuDivM[1].replace(/<[^>]+>/g, " ")).replace(/^SKU\s*[:ঃ#-]?\s*/i, "").trim();
            if (stripped && !/^(?:n\/?a|none|null|-)$/i.test(stripped)) itemSku = stripped;
          }
        }
        const cleanVars = vars.filter(v => {
          const trimmed = v.trim();
          const valOnly = trimmed.replace(/^[^:]+:\s*/, "").trim();
          if (!valOnly || /^(?:Size|সাইজ|Color|কালার|রঙ|Fit|Variation|ভেরিয়েশন)[:\s-]*$/i.test(trimmed)) return false;
          if (itemName.toLowerCase().includes(trimmed.toLowerCase())) return false;
          if (itemName.toLowerCase().includes(valOnly.toLowerCase())) return false;
          return true;
        });
        if (cleanVars.length > 0) itemName += ` (${cleanVars.join(", ")})`;
        itemName = itemName.replace(/\s*\((?:Size|সাইজ|Color|কালার|রঙ|Fit|Variation|ভেরিয়েশন)[:\s]*\)/gi, "").trim();

        let qty = 1;
        const qM = rowHtml.match(/class=['"][^'"]*(?:quantity|wc-order-preview-table__column--quantity)[^'"]*['"][\s\S]*?(?:times['"][^>]*>[^<]*<\/small>)?\s*(\d+)/i) ||
                   rowHtml.match(/name=['"](?:order_item_qty|quantity)[^'"]*['"][^>]*value=['"](\d+)['"]/i);
        if (qM) qty = parseInt(qM[1], 10);

        let lineTotal = "";
        const lineCostBlock = rowHtml.match(/<td[^>]*class=['"][^'"]*(?:line_cost|line_total|wc-order-preview-table__column--total)[^'"]*['"][\s\S]*?<\/td>/i);
        if (lineCostBlock) {
          const tm = bengaliToAsciiDigits(lineCostBlock[0].replace(/<[^>]+>/g, " ")).replace(/,/g, "").match(/[\d.]+/);
          if (tm) lineTotal = Math.round(parseFloat(tm[0])).toString();
        }
        if (!lineTotal) {
          const totInputM = rowHtml.match(/name=['"]line_total[^'"]*['"][^>]*value=['"]([^'"]+)['"]/i);
          if (totInputM) {
            const tm = bengaliToAsciiDigits(totInputM[1]).replace(/,/g, "").match(/[\d.]+/);
            if (tm) lineTotal = Math.round(parseFloat(tm[0])).toString();
          }
        }

        let unitPrice = "";
        const itemCostBlock = rowHtml.match(/<td[^>]*class=['"][^'"]*(?:item_cost|wc-order-preview-table__column--cost)[^'"]*['"][\s\S]*?<\/td>/i);
        if (itemCostBlock) {
          const cm = bengaliToAsciiDigits(itemCostBlock[0].replace(/<[^>]+>/g, " ")).replace(/,/g, "").match(/[\d.]+/);
          if (cm) unitPrice = Math.round(parseFloat(cm[0])).toString();
        }
        if (!unitPrice) {
          const costInputM = rowHtml.match(/name=['"](?:order_item_cost|item_cost)[^'"]*['"][^>]*value=['"]([^'"]+)['"]/i);
          if (costInputM) {
            const cm = bengaliToAsciiDigits(costInputM[1]).replace(/,/g, "").match(/[\d.]+/);
            if (cm) unitPrice = Math.round(parseFloat(cm[0])).toString();
          }
        }

        if (!lineTotal && unitPrice && qty) lineTotal = (Number(unitPrice) * qty).toString();
        if (!unitPrice && lineTotal && qty) unitPrice = Math.round(Number(lineTotal) / qty).toString();

        items.push({ name: itemName, sku: itemSku || "", qty, unitPrice, total: lineTotal });
      });

      let parsed = { district: "", zone: "", streetAddress: address };
      let parseBD = typeof parseBDAddress === "function" ? parseBDAddress : null;
      if (!parseBD && typeof require !== "undefined") {
        try { parseBD = require("./parser.js").parseBDAddress; } catch (e) {}
      }
      if (address && parseBD) parsed = parseBD(address);

      const isOutside = (parsed.district && !parsed.district.toLowerCase().includes("dhaka")) ||
                        (address && !address.toLowerCase().includes("dhaka"));

      const shippingSectionMatches = rawHtml.match(/<(?:tr|tbody)[^>]*?(?:id=['"]order_shipping_line_items['"]|class=['"][^'"]*\bshipping\b[^'"]*['"])[^>]*>[\s\S]*?<\/(?:tr|tbody)>/gi) || [];
      const shippingSectionHtml = shippingSectionMatches.join(" ");
      const isFreeShipping = (shippingSectionHtml && /free\s*shipping|free\s*delivery|ফ্রি\s*শিপিং|ফ্রি\s*ডেলিভারি|বিনামূল্যে/i.test(shippingSectionHtml)) ||
                             /via\s+(?:Free\s*shipping|Free\s*delivery)/i.test(rawHtml) ||
                             /name=['"](?:shipping_method_title|shipping_method)[^'"]*['"][^>]*value=['"][^'"]*(?:free_shipping|free shipping|free delivery)/i.test(rawHtml) ||
                             /method_id=['"](?:free_shipping|free_delivery)['"]/i.test(rawHtml);

      return {
        orderId: resolvedOrderId,
        name: name,
        phone: phone,
        address: address,
        notes: customerNote,
        customerNote: customerNote,
        district: parsed.district || "",
        zone: parsed.zone || "",
        items: items,
        cod: cod || (items.length > 0 ? items.reduce((a, b) => a + (Number(b.total) || 0), 0).toString() : "0"),
        isOutsideDhaka: isOutside,
        isFreeShipping: isFreeShipping
      };
    }

    // 1. Order ID
    let resolvedOrderId = orderId || "";
    if (!resolvedOrderId && doc.querySelector) {
      const postEl = doc.querySelector("#post_ID, input[name='post_ID'], input[name='order_id']");
      if (postEl && postEl.value) resolvedOrderId = postEl.value.trim();
    }
    if (!resolvedOrderId && doc.querySelector) {
      const h1 = doc.querySelector("h1.wp-heading-inline, .wc-order-number, h1");
      if (h1) {
        const hm = bengaliToAsciiDigits(h1.textContent || h1.innerText || "").match(/#(\d+)/);
        if (hm) resolvedOrderId = hm[1];
      }
    }

    // 2. Customer details (prioritizing shipping recipient when separate)
    let name = "";
    if (doc.querySelector) {
      const sfn = doc.querySelector("#_shipping_first_name, input[name='_shipping_first_name'], #shipping_first_name, input[name='shipping_first_name']");
      const sln = doc.querySelector("#_shipping_last_name, input[name='_shipping_last_name'], #shipping_last_name, input[name='shipping_last_name']");
      const bfn = doc.querySelector("#_billing_first_name, input[name='_billing_first_name'], #billing_first_name, input[name='billing_first_name']");
      const bln = doc.querySelector("#_billing_last_name, input[name='_billing_last_name'], #billing_last_name, input[name='billing_last_name']");
      if (sfn || sln) {
        name = `${(sfn ? sfn.value : '')} ${(sln ? sln.value : '')}`.trim();
      }
      if (!name || isInvalidCustomerName(name)) {
        name = `${(bfn ? bfn.value : '')} ${(bln ? bln.value : '')}`.trim();
      }
      if (isInvalidCustomerName(name)) {
        const strongName = doc.querySelector(".order_data_column.shipping address p strong, .woocommerce-order-data__shipping strong, .order_data_column address p strong, .woocommerce-order-data__billing strong");
        if (strongName) name = (strongName.textContent || strongName.innerText || "").trim();
      }
    }

    let phone = "";
    if (doc.querySelector) {
      // 1. Inputs (both classic with leading underscore and HPOS without leading underscore)
      const phoneInput = doc.querySelector(
        "#_shipping_phone, input[name='_shipping_phone'], #shipping_phone, input[name='shipping_phone'], " +
        "#_billing_phone, input[name='_billing_phone'], #billing_phone, input[name='billing_phone'], " +
        "input[name*='phone'], input#phone, input[name='phone']"
      );
      if (phoneInput && phoneInput.value) {
        phone = normalizeBDPhone(phoneInput.value) || "";
      }
      // 2. Tel links
      if (!phone) {
        const phoneLink = doc.querySelector("a[href^='tel:']");
        if (phoneLink) phone = normalizeBDPhone(phoneLink.getAttribute("href").replace("tel:", "")) || "";
      }
      // 3. Address containers (HPOS + classic)
      if (!phone) {
        const addrContainers = doc.querySelectorAll(
          ".woocommerce-order-data__billing, .woocommerce-order-data__shipping, .woocommerce-order-data, " +
          ".order_data_column.shipping, .order_data_column, .address, address, .order-data-address, " +
          ".woocommerce-customer-details, .billing-address, .shipping-address"
        );
        for (const ac of addrContainers) {
          const p = normalizeBDPhone(ac.textContent || ac.innerText || "") || "";
          if (p) {
            phone = p;
            break;
          }
        }
      }
      // 4. Any phone paragraph/span/data attribute in doc
      if (!phone) {
        const phoneEls = doc.querySelectorAll(
          "p.woocommerce-customer-details--phone, .billing-phone, .shipping-phone, [data-phone]"
        );
        for (const pe of phoneEls) {
          const p = normalizeBDPhone(pe.getAttribute("data-phone") || pe.textContent || pe.innerText || "") || "";
          if (p) {
            phone = p;
            break;
          }
        }
      }
      // 5. Ultimate fallback: Search entire document body text for Bangladesh phone number
      if (!phone) {
        const bodyText = doc.body ? (doc.body.textContent || doc.body.innerText || "") : (doc.textContent || "");
        phone = normalizeBDPhone(bodyText) || "";
      }
    }

    let address = "";
    if (doc.querySelector) {
      const sa1 = doc.querySelector("#_shipping_address_1, input[name='_shipping_address_1'], #shipping_address_1, input[name='shipping_address_1']");
      const sa2 = doc.querySelector("#_shipping_address_2, input[name='_shipping_address_2'], #shipping_address_2, input[name='shipping_address_2']");
      const scity = doc.querySelector("#_shipping_city, input[name='_shipping_city'], #shipping_city, input[name='shipping_city']");
      const sstate = doc.querySelector("#_shipping_state, input[name='_shipping_state'], select[name='_shipping_state'], #shipping_state, input[name='shipping_state'], select[name='shipping_state']");
      const spost = doc.querySelector("#_shipping_postcode, input[name='_shipping_postcode'], #shipping_postcode, input[name='shipping_postcode']");

      const ba1 = doc.querySelector("#_billing_address_1, input[name='_billing_address_1'], #billing_address_1, input[name='billing_address_1']");
      const ba2 = doc.querySelector("#_billing_address_2, input[name='_billing_address_2'], #billing_address_2, input[name='billing_address_2']");
      const bcity = doc.querySelector("#_billing_city, input[name='_billing_city'], #billing_city, input[name='billing_city']");
      const bstate = doc.querySelector("#_billing_state, input[name='_billing_state'], select[name='_billing_state'], #billing_state, input[name='billing_state'], select[name='billing_state']");
      const bpost = doc.querySelector("#_billing_postcode, input[name='_billing_postcode'], #billing_postcode, input[name='billing_postcode']");

      let isoDetectDom = typeof detectDistrictFromISOCode === "function" ? detectDistrictFromISOCode : null;
      if (!isoDetectDom && typeof require !== "undefined") {
        try { isoDetectDom = require("./parser.js").detectDistrictFromISOCode; } catch (e) {}
      }
      const sstateValDom = sstate ? (isoDetectDom ? (isoDetectDom(sstate.value) || sstate.value) : sstate.value) : "";
      const bstateValDom = bstate ? (isoDetectDom ? (isoDetectDom(bstate.value) || bstate.value) : bstate.value) : "";

      const shipParts = [sa1 ? sa1.value : "", sa2 ? sa2.value : "", scity ? scity.value : "", sstateValDom, spost ? spost.value : ""].filter(Boolean);
      const billParts = [ba1 ? ba1.value : "", ba2 ? ba2.value : "", bcity ? bcity.value : "", bstateValDom, bpost ? bpost.value : ""].filter(Boolean);
      const parts = shipParts.length > 0 ? shipParts : billParts;
      if (parts.length > 0) address = parts.join(", ");

      if (!address) {
        const addrEl = doc.querySelector(
          ".woocommerce-order-data__shipping address, .woocommerce-order-data__billing address, " +
          ".order_data_column.shipping address, .order_data_column address, address, " +
          ".woocommerce-order-data__shipping, .woocommerce-order-data__billing"
        );
        if (addrEl) {
          const parsedBlock = parseWooCommerceAddressBlock(addrEl);
          if (parsedBlock.address) address = parsedBlock.address;
          if (parsedBlock.name && isInvalidCustomerName(name)) name = parsedBlock.name;
          if (parsedBlock.phone && !phone) phone = parsedBlock.phone;
        }
      }
    }

    let customerNote = "";
    if (doc.querySelector) {
      const noteEl = doc.querySelector("#customer_note, textarea[name='customer_note'], textarea#order_comments, #excerpt, .woocommerce-Order-customer-note, .note_content");
      if (noteEl) {
        customerNote = (noteEl.value || noteEl.textContent || noteEl.innerText || "").trim();
      }
    }

    // 3. Line Items (#order_line_items tr.item, HPOS & classic support)
    const items = [];
    if (doc.querySelectorAll) {
      const itemRows = doc.querySelectorAll(
        "#order_line_items > tr.item, #order_line_items > tr[data-order_item_id], tbody#order_line_items > tr, table.woocommerce_order_items > tbody > tr.item, table.wc-order-preview-table > tbody > tr, .order-preview-line-items table > tbody > tr, tr.order-preview-item, tr.wc-order-item, tr.wc-order-preview-table__item, tr.woocommerce-table__line-item, tr.item"
      );
      itemRows.forEach(row => {
        if (row.querySelector("th") && !row.querySelector("td")) return;
        if (isExcludedMetaOrButtonRow(row)) return;

        const nameEl = findRowCell(
          row,
          ".wc-order-item-name, td.name a, td.name .view a, td.name, td.column-item, .wc-order-preview-table__column--product, [data-colname='Item'], .product-name"
        ) || (row.children && row.children[0]);
        if (!nameEl) return;
        const itemName = extractItemNameWithSize(nameEl, row);
        if (!itemName || isExcludedMetaOrButtonRow(row, itemName)) return;
        const itemSku = extractItemSku(nameEl, row);

        let qty = 1;
        const qtyInput = row.querySelector("input.quantity, .quantity input, input[name*='order_item_qty']");
        if (qtyInput && qtyInput.value) {
          const qVal = parseInt(bengaliToAsciiDigits(qtyInput.value), 10);
          if (!isNaN(qVal) && qVal > 0) qty = qVal;
        } else {
          const qtyEl = findRowCell(
            row,
            ".wc-order-preview-table__column--quantity, td[class*='column--quantity'], .wc-order-item-qty, .quantity .view, td.quantity, td.column-qty, .item-qty"
          );
          if (qtyEl) {
            const qm = bengaliToAsciiDigits(qtyEl.textContent || qtyEl.innerText || "").match(/\d+/);
            if (qm) qty = parseInt(qm[0], 10);
          }
        }

        let lineTotal = "";
        const totalEl = findRowCell(
          row,
          ".wc-order-preview-table__column--total, td[class*='column--total'], .line_cost .amount, td.line_cost .view .amount, td.line_cost, .line_total .amount, .wc-order-item-total, td.total, td.column-total"
        );
        if (totalEl) {
          const tm = bengaliToAsciiDigits(totalEl.textContent || totalEl.innerText || "").replace(/,/g, "").match(/[\d.]+/);
          if (tm) lineTotal = Math.round(parseFloat(tm[0])).toString();
        }
        if (!lineTotal) {
          const totalInput = row.querySelector("input[name*='line_total'], input.line_total");
          if (totalInput && totalInput.value) {
            const tm = bengaliToAsciiDigits(totalInput.value).replace(/,/g, "").match(/[\d.]+/);
            if (tm) lineTotal = Math.round(parseFloat(tm[0])).toString();
          }
        }
        if (!lineTotal && row.getAttribute("data-sort-value")) {
          const sv = bengaliToAsciiDigits(row.getAttribute("data-sort-value")).replace(/,/g, "").match(/[\d.]+/);
          if (sv) lineTotal = Math.round(parseFloat(sv[0])).toString();
        }

        let unitPrice = "";
        const costEl = findRowCell(
          row,
          ".wc-order-preview-table__column--cost, td[class*='column--cost'], .item_cost .amount, td.item_cost .view .amount, td.item_cost, .view .amount"
        );
        if (costEl) {
          const cm = bengaliToAsciiDigits(costEl.textContent || costEl.innerText || "").replace(/,/g, "").match(/[\d.]+/);
          if (cm) unitPrice = Math.round(parseFloat(cm[0])).toString();
        }
        if (!unitPrice) {
          const costInput = row.querySelector("input[name*='order_item_cost'], input[name*='item_cost'], input.item_cost");
          if (costInput && costInput.value) {
            const cm = bengaliToAsciiDigits(costInput.value).replace(/,/g, "").match(/[\d.]+/);
            if (cm) unitPrice = Math.round(parseFloat(cm[0])).toString();
          }
        }
        if (!lineTotal && unitPrice && qty) {
          lineTotal = (Number(unitPrice) * qty).toString();
        }
        if (!unitPrice && lineTotal && qty) {
          unitPrice = Math.round(Number(lineTotal) / qty).toString();
        }

        items.push({
          name: itemName,
          sku: itemSku || "",
          qty: qty,
          unitPrice: unitPrice,
          total: lineTotal
        });
      });
    }

    // 4. Total COD
    let cod = "";
    if (doc.querySelector) {
      const totalInput = doc.querySelector("#_order_total, input[name='_order_total']");
      if (totalInput && totalInput.value) {
        const tm = bengaliToAsciiDigits(totalInput.value).replace(/,/g, "").match(/[\d.]+/);
        if (tm) cod = Math.round(parseFloat(tm[0])).toString();
      }
      if (!cod) {
        const orderTotalEl = doc.querySelector(".wc-order-totals #_order_total, .wc-order-totals .order_total .amount, .order-totals .amount, .order_total .amount, .order-total .amount, bdi");
        if (orderTotalEl) {
          const tm = bengaliToAsciiDigits(orderTotalEl.textContent || orderTotalEl.innerText || "").replace(/,/g, "").match(/[\d.]+/);
          if (tm) cod = Math.round(parseFloat(tm[0])).toString();
        }
      }
    }
    if (!cod && items.length > 0) {
      const sum = items.reduce((acc, it) => acc + (parseFloat(it.total) || 0), 0);
      if (sum > 0) cod = Math.round(sum).toString();
    }

    let parsed = { district: "", zone: "", streetAddress: address };
    let parseBD = typeof parseBDAddress === "function" ? parseBDAddress : null;
    if (!parseBD && typeof require !== "undefined") {
      try { parseBD = require("./parser.js").parseBDAddress; } catch (e) {}
    }
    if (address && parseBD) {
      parsed = parseBD(address);
    }

    const isOutside = (parsed.district && !parsed.district.toLowerCase().includes("dhaka")) ||
                      (address && !address.toLowerCase().includes("dhaka"));

    let isFreeShipping = false;
    const shippingEl = doc.querySelector("#order_shipping_line_items, .woocommerce-order-totals tr.shipping, tr.shipping, .wc-order-totals tr.shipping, .order-totals tr.shipping");
    if (shippingEl && /free\s*shipping|free\s*delivery|ফ্রি\s*শিপিং|ফ্রি\s*ডেলিভারি|বিনামূল্যে/i.test(shippingEl.textContent || "")) {
      isFreeShipping = true;
    }
    if (!isFreeShipping) {
      const fullDocText = doc.body ? (doc.body.textContent || "") : (doc.textContent || "");
      if (/(?:via\s+Free\s*shipping|Free\s*shipping\s*\(৳?0\)|method_id['"]\s*:\s*['"]free_shipping['"])/i.test(fullDocText)) {
        isFreeShipping = true;
      }
    }

    return {
      orderId: resolvedOrderId,
      name: name,
      phone: phone,
      address: address,
      notes: customerNote,
      customerNote: customerNote,
      district: parsed.district || "",
      zone: parsed.zone || "",
      items: items,
      cod: cod,
      isOutsideDhaka: isOutside,
      isFreeShipping: isFreeShipping
    };
  }

  /**
   * Fetch authoritative order details in background via WooCommerce AJAX or same-origin edit page fetch
   */
  function fetchOrderDetailsViaEditPage(orderId, orderUrl, callback) {
    if (!orderId && !orderUrl) {
      if (typeof callback === "function") callback(null);
      return;
    }

    const idKey = orderId ? String(orderId).replace(/^#/, "").trim() : "";
    if (idKey && orderDetailsCache.has(idKey)) {
      const cached = orderDetailsCache.get(idKey);
      if (cached && cached.items && cached.items.length > 0) {
        if (typeof callback === "function") callback(cached);
        return;
      }
    }

    if (typeof fetch !== "function") {
      if (typeof callback === "function") callback(null);
      return;
    }

    // Deduplicate concurrent requests for the same order ID
    if (idKey && inFlightOrderRequests.has(idKey)) {
      if (typeof callback === "function") {
        inFlightOrderRequests.get(idKey).push(callback);
      }
      return;
    }

    const callbacks = [];
    if (typeof callback === "function") {
      callbacks.push(callback);
    }
    if (idKey) {
      inFlightOrderRequests.set(idKey, callbacks);
    }

    function resolveAll(result, err) {
      if (idKey) {
        inFlightOrderRequests.delete(idKey);
      }
      callbacks.forEach(cb => {
        try { cb(result, err); } catch (e) { console.error("Order fetch callback error:", e); }
      });
    }

    // Step 1: Try WooCommerce Admin AJAX endpoint if nonce is available
    const ajaxCfg = getWooCommerceAjaxConfig();
    if (ajaxCfg.nonce && idKey) {
      const baseOrigin = typeof window !== "undefined" && window.location ? window.location.origin : "";
      const ajaxEndpoint = ajaxCfg.ajaxUrl.startsWith("http")
        ? `${ajaxCfg.ajaxUrl}?action=woocommerce_get_order_details&order_id=${idKey}&security=${ajaxCfg.nonce}`
        : `${baseOrigin}${ajaxCfg.ajaxUrl}?action=woocommerce_get_order_details&order_id=${idKey}&security=${ajaxCfg.nonce}`;

      fetchWithTimeout(ajaxEndpoint, { credentials: "same-origin" }, 8000)
        .then(res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        })
        .then(json => {
          const parsed = parseWooCommerceAjaxOrderDetails(json, idKey);
          if (parsed && (parsed.phone || (parsed.items && parsed.items.length > 0))) {
            if (idKey && parsed.phone) {
              setOrderPhoneCache(idKey, parsed.phone);
            }
            if (idKey) {
              orderDetailsCache.set(idKey, parsed);
            }
            resolveAll(parsed);
            return;
          }
          fetchEditPageFallback();
        })
        .catch(() => {
          fetchEditPageFallback();
        });
      return;
    }

    fetchEditPageFallback();

    function fetchEditPageFallback() {
      let targetUrl = orderUrl || "";
      if (!targetUrl && idKey) {
        const isWcOrders = typeof window !== "undefined" && window.location && typeof window.location.href === "string" && window.location.href.includes("page=wc-orders");
        targetUrl = isWcOrders
          ? `/wp-admin/admin.php?page=wc-orders&action=edit&id=${idKey}`
          : `/wp-admin/post.php?post=${idKey}&action=edit`;
      }
      if (targetUrl && !targetUrl.startsWith("http") && typeof window !== "undefined" && window.location) {
        targetUrl = window.location.origin + targetUrl;
      }

      fetchWithTimeout(targetUrl, { credentials: "same-origin" }, 8000)
        .then(res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.text();
        })
        .then(html => {
          let parsed = parseOrderEditPageHTML(html, idKey);

          // If phone was found, cache and resolve immediately without probing broken URLs!
          if (parsed && parsed.phone) {
            setOrderPhoneCache(idKey, parsed.phone);
            if (idKey && parsed.items && parsed.items.length > 0) {
              orderDetailsCache.set(idKey, parsed);
            }
            resolveAll(parsed);
            return;
          }

          // If no phone and no items found and we attempted HPOS url, try classic post.php url as fallback
          if ((!parsed || (!parsed.phone && (!parsed.items || parsed.items.length === 0))) && idKey && targetUrl.includes("page=wc-orders")) {
            const classicUrl = `${(typeof window !== "undefined" && window.location ? window.location.origin : "")}/wp-admin/post.php?post=${idKey}&action=edit`;
            fetchWithTimeout(classicUrl, { credentials: "same-origin" }, 8000)
              .then(cRes => cRes.ok ? cRes.text() : "")
              .then(cHtml => {
                if (cHtml) {
                  const cParsed = parseOrderEditPageHTML(cHtml, idKey);
                  if (cParsed && (cParsed.phone || (cParsed.items && cParsed.items.length > 0))) {
                    parsed = cParsed;
                  }
                }
                if (parsed && parsed.phone) {
                  setOrderPhoneCache(idKey, parsed.phone);
                }
                if (parsed && idKey && parsed.items && parsed.items.length > 0) {
                  orderDetailsCache.set(idKey, parsed);
                }
                resolveAll(parsed);
              })
              .catch(cErr => {
                resolveAll(parsed, cErr);
              });
            return;
          }

          if (parsed && parsed.phone) {
            setOrderPhoneCache(idKey, parsed.phone);
          }
          if (parsed && idKey && parsed.items && parsed.items.length > 0) {
            orderDetailsCache.set(idKey, parsed);
          }
          resolveAll(parsed);
        })
        .catch(err => {
          resolveAll(null, err);
        });
    }
  }

  function isInvalidCustomerName(name) {
    if (typeof _parser.isInvalidCustomerName === "function") return _parser.isInvalidCustomerName(name);
    if (!name || typeof name !== "string") return true;
    const trimmed = name.trim().toLowerCase();
    return !trimmed ||
           trimmed === "email" ||
           trimmed === "guest" ||
           trimmed === "customer" ||
           trimmed === "n/a" ||
           trimmed === "user" ||
           trimmed === "billing" ||
           trimmed === "shipping" ||
           trimmed === "billing details" ||
           trimmed === "shipping details" ||
           trimmed === "phone" ||
           trimmed.includes("@") ||
           /^(?:email|guest|customer|বিলিং|নাম|গ্রাহক|শিপিং)$/i.test(trimmed);
  }

  function parseWooCommerceAddressBlock(source) {
    if (typeof _parser.parseWooCommerceAddressBlock === "function") return _parser.parseWooCommerceAddressBlock(source);
    return { name: "", phone: "", address: "", paymentMethod: "" };
  }

  /**
   * Extract order details from a table row element
   */
  function extractRowOrderDetails(row) {
    if (!row) return {};

    const text = row.innerText || row.textContent || "";
    const cleanAsciiText = bengaliToAsciiDigits(text);
    let phone = normalizeBDPhone(text) || "";

    // 1. Extract Order ID & Order URL
    let orderId = "";
    let orderUrl = "";
    const orderLink = row.querySelector(".order_number a, .column-order_number a, a.order-view, .order_title a, a[href*='action=edit'], a[href*='post=']");
    if (orderLink) {
      if (orderLink.href) orderUrl = orderLink.href;
      const linkText = bengaliToAsciiDigits(orderLink.textContent || orderLink.innerText || "").trim();
      const idMatch = linkText.match(/#?((?:D|EX)\s*-\s*\d{3,8}(?:\s*[a-zA-Z0-9_-]+)?)/i) || linkText.match(/#?(\d{3,8})/);
      if (idMatch) orderId = idMatch[1].trim();
    }
    if (!orderId) {
      const idMatch = cleanAsciiText.match(/#?((?:D|EX)\s*-\s*\d{3,8}(?:\s*[a-zA-Z0-9_-]+)?)/i) || cleanAsciiText.match(/#(\d{3,8})/);
      if (idMatch) orderId = idMatch[1].trim();
    }
    if (!orderUrl && orderId) {
      const isWcOrders = typeof window !== "undefined" && window.location && typeof window.location.href === "string" && window.location.href.includes("page=wc-orders");
      orderUrl = isWcOrders
        ? `/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`
        : `/wp-admin/post.php?post=${orderId}&action=edit`;
    }

    // 2. Parse Address Cell (Billing or Shipping)
    let address = "";
    let customerName = "";
    const addressEl = row.querySelector(".billing_address, .column-billing_address, .shipping_address, .column-shipping_address, [data-colname='Billing'], [data-colname='Shipping'], [data-colname='Address']");
    if (addressEl) {
      const parsedBlock = parseWooCommerceAddressBlock(addressEl);
      if (parsedBlock.name && !isInvalidCustomerName(parsedBlock.name)) customerName = parsedBlock.name;
      if (parsedBlock.address) address = parsedBlock.address;
      if (parsedBlock.phone && !phone) phone = parsedBlock.phone;
    }

    // Check cached phone for this order if not found in row address cell
    if (!phone && orderId) {
      const cachedPhone = getOrderPhoneCache(orderId);
      if (cachedPhone) phone = cachedPhone;
    }

    // 3. Customer Name from customer_user column or order title (has highest priority when valid)
    const customerEl = row.querySelector(".customer_user, .column-customer_user, .customer-preview");
    if (customerEl) {
      const nameLink = typeof customerEl.querySelector === "function" ? customerEl.querySelector("a:not([href^='mailto:']), strong, span") : null;
      const cText = (nameLink ? (nameLink.textContent || nameLink.innerText || "") : (customerEl.textContent || customerEl.innerText || "")).trim();
      if (!isInvalidCustomerName(cText)) {
        customerName = cText;
      }
    }

    if (isInvalidCustomerName(customerName)) {
      const orderCol = row.querySelector(".order_number, .column-order_number, .order_title, .column-order_title");
      if (orderCol) {
        const fullOrderText = (orderCol.textContent || orderCol.innerText || "").trim();
        const byMatch = fullOrderText.match(/(?:by|থেকে|গ্রাহক)\s+([^\n\r,]+)/i);
        if (byMatch && !isInvalidCustomerName(byMatch[1])) {
          customerName = byMatch[1].trim();
        } else {
          const afterNum = fullOrderText.replace(/#\d+[\s-]*/, "").trim();
          if (afterNum && !isInvalidCustomerName(afterNum) && !/\d{3,}/.test(afterNum)) {
            customerName = afterNum.split("\n")[0].trim();
          }
        }
      }
    }

    // Fallback search in raw text if address or name still missing
    if (!address) {
      const addrAttr = row.querySelector("[data-address], [title*='Address' i], .column-shipping_address");
      if (addrAttr) {
        const rawAddr = ((addrAttr.dataset && addrAttr.dataset.address) || (addrAttr.getAttribute && addrAttr.getAttribute("title")) || addrAttr.innerText || "").trim();
        const pb = parseWooCommerceAddressBlock(rawAddr);
        address = pb.address || rawAddr;
        if (!customerName && pb.name) customerName = pb.name;
      }
    }

    if (isInvalidCustomerName(customerName)) {
      customerName = "";
    }

    // 4. Extract COD / Total Amount (with Bengali numeral [০-৯] support)
    let cod = "";
    const totalEl = row.querySelector(
      ".order_total, .column-order_total, td.total, td.column-total, [data-colname='Total'], [data-colname*='Total' i], [data-colname='Order Total'], [data-colname='মোট'], [data-colname*='মোট'], [data-colname*='সর্বমোট'], .wc-order-total, td.column-net_total"
    );
    if (totalEl) {
      const priceEl = (typeof totalEl.querySelector === "function" ? totalEl.querySelector(".amount, .woocommerce-Price-amount, bdi") : null) || totalEl;
      const asciiPrice = bengaliToAsciiDigits(priceEl.textContent || priceEl.innerText || "");
      const numMatch = asciiPrice.replace(/,/g, "").match(/[\d.]+/);
      if (numMatch) {
        const val = parseFloat(numMatch[0]);
        if (!isNaN(val) && val > 0 && Math.round(val).toString() !== orderId) {
          cod = Math.round(val).toString();
        }
      }
    }
    if (!cod && typeof row.querySelectorAll === "function") {
      const allAmts = row.querySelectorAll(".amount, .woocommerce-Price-amount, bdi");
      for (let i = allAmts.length - 1; i >= 0; i--) {
        const asciiAmt = bengaliToAsciiDigits(allAmts[i].textContent || allAmts[i].innerText || "");
        const numMatch = asciiAmt.replace(/,/g, "").match(/[\d.]+/);
        if (numMatch) {
          const val = parseFloat(numMatch[0]);
          if (!isNaN(val) && val > 0 && Math.round(val).toString() !== orderId) {
            cod = Math.round(val).toString();
            break;
          }
        }
      }
    }
    if (!cod) {
      const rowTxt = cleanAsciiText;
      const curMatches = rowTxt.match(/(?:Total|মোট|সর্বমোট|৳|BDT|Tk\.?|টাকা)[\s:]*([0-9,]+(?:\.[0-9]+)?)/gi) ||
                         rowTxt.match(/([0-9,]+(?:\.[0-9]+)?)\s*(?:৳|Tk\.?|টাকা)/gi);
      if (curMatches) {
        for (let m of curMatches) {
          const cleanM = m.replace(/[^\d.]/g, "");
          const val = parseFloat(cleanM);
          if (!isNaN(val) && val > 0 && Math.round(val).toString() !== orderId) {
            cod = Math.round(val).toString();
            break;
          }
        }
      }
    }

    // 5. Parse BD Address details if parser is available
    let parsed = { district: "", zone: "", area: "", postcode: "", streetAddress: address };
    let parseBD = typeof parseBDAddress === "function" ? parseBDAddress : null;
    if (!parseBD && typeof require !== "undefined") {
      try {
        parseBD = require("./parser.js").parseBDAddress;
      } catch (e) {}
    }
    if (address && parseBD) {
      parsed = parseBD(address);
    }

    // 6. Extract Items from row if items column or list exists
    const items = [];
    const itemsCol = row.querySelector(".order_items, .column-order_items, [data-colname='Items'], [data-colname='পণ্য'], .items");
    if (itemsCol) {
      const itemNodes = itemsCol.querySelectorAll(".order-item, li, tr, .wc-order-item");
      if (itemNodes.length > 0) {
        itemNodes.forEach(inEl => {
          let iName = typeof extractItemNameWithSize === "function" ? extractItemNameWithSize(inEl, inEl) : (inEl.textContent || inEl.innerText || "").split("\n")[0].trim();
          if (iName) {
            const iSku = extractItemSku(inEl, inEl);
            let iQty = 1;
            const asciiItemText = bengaliToAsciiDigits(inEl.textContent || "");
            const qm = asciiItemText.match(/(?:x|×|\*)\s*(\d+)/i) || asciiItemText.match(/(\d+)\s*(?:pcs|পিস|টি)/i);
            if (qm) iQty = parseInt(qm[1], 10);
            items.push({ name: iName, sku: iSku || "", qty: iQty, total: "" });
          }
        });
      } else {
        const fullItemText = (itemsCol.textContent || itemsCol.innerText || "").trim();
        if (fullItemText) {
          const lines = fullItemText.split(/[\n,;]+/).map(l => l.trim()).filter(Boolean);
          lines.forEach(l => {
            if (/^\d+\s*items?$/i.test(l)) return;
            items.push({ name: l, qty: 1, total: "" });
          });
        }
      }
    }

    let notes = "";
    const notesEl = row.querySelector(".order_notes, .order-notes, [data-colname='Notes'], [data-colname='Note'], [data-colname='Order Notes'], [data-colname='Customer Note'], .customer-note, .note_content");
    if (notesEl) {
      notes = (notesEl.textContent || notesEl.innerText || "").trim();
    }

    let extractAdv = typeof extractAdvancePayment === "function" ? extractAdvancePayment : null;
    if (!extractAdv && typeof _parser !== "undefined" && typeof _parser.extractAdvancePayment === "function") {
      extractAdv = _parser.extractAdvancePayment;
    }
    if (!extractAdv && typeof require !== "undefined") {
      try { extractAdv = require("./parser.js").extractAdvancePayment; } catch (e) {}
    }
    const advData = extractAdv ? extractAdv(notes + " " + text) : { hasAdvance: false, amount: 0, method: "", trxId: "" };

    const isFreeShipping = /free\s*shipping|free\s*delivery|ফ্রি\s*শিপিং|ফ্রি\s*ডেলিভারি|বিনামূল্যে/i.test(text + " " + notes);

    return {
      phone: phone || "",
      name: customerName,
      orderId: orderId,
      orderUrl: orderUrl,
      cod: cod,
      address: normalizeDisplayAddress(address, customerName),
      notes: notes,
      customerNote: notes,
      instruction: notes,
      advancePaid: advData.hasAdvance ? advData.amount : 0,
      advanceMethod: advData.method || "",
      advanceTrxId: advData.trxId || "",
      items: items,
      district: parsed.district || "",
      zone: parsed.zone || "",
      area: parsed.area || "",
      postcode: parsed.postcode || "",
      streetAddress: parsed.streetAddress || normalizeDisplayAddress(address, customerName),
      isFreeShipping: isFreeShipping
    };
  }

  /**
   * Sync customer information to Pathao (only executed when user explicitly triggers)
   */
  function syncToPathao(payload, options = {}) {
    if (!isExtensionValid()) return;
    if (!payload || !payload.phone) return;

    const isUserTriggered = options.userTriggered === true;

    const data = {
      phone: payload.phone,
      name: payload.name || "",
      address: payload.address || "",
      district: payload.district || "",
      zone: payload.zone || "",
      area: payload.area || "",
      postcode: payload.postcode || "",
      cod: payload.cod || "",
      orderId: payload.orderId || "",
      instruction: payload.instruction || payload.notes || payload.customerNote || "",
      advancePaid: payload.advancePaid || 0,
      advanceMethod: payload.advanceMethod || "",
      advanceTrxId: payload.advanceTrxId || "",
      source: "woocommerce",
      userTriggered: isUserTriggered,
      timestamp: Date.now()
    };

    // Store in chrome storage ONLY when explicitly triggered
    if (isUserTriggered && typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ "pathao_autofill_data": data });
    }

    // Send message to background
    if (isUserTriggered && typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
      chrome.runtime.sendMessage({
        action: "sync_to_pathao",
        data: data,
        autoSwitch: options.autoSwitch || false
      }).catch(() => {
        // Extension reloaded or inactive
      });
    }

    // Show on-screen toast
    if (isUserTriggered) {
      const msg = `⚡ Customer <strong>${data.phone}</strong> sent to Pathao!`;
      showWCToast(msg, "👉 Switch to Pathao", () => {
        if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
          chrome.runtime.sendMessage({ action: "focus_or_open_pathao" }).catch(() => {});
        }
      });
    }
  }

  /**
   * Dispatch order directly to Steadfast Courier network via 1-click API
   */
  function dispatchToSteadfast(payload, callback = null) {
    if (!isExtensionValid()) {
      if (typeof callback === "function") callback({ success: false, error: "Extension invalidated" });
      return;
    }
    if (!payload || !payload.phone) {
      if (typeof callback === "function") callback({ success: false, error: "Missing phone" });
      return;
    }

    const data = {
      phone: payload.phone,
      name: payload.name || "",
      address: payload.address || "",
      district: payload.district || "",
      zone: payload.zone || "",
      cod: payload.cod || "",
      orderId: payload.orderId || "",
      notes: payload.notes || payload.instruction || payload.customerNote || ""
    };

    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
      chrome.runtime.sendMessage({ action: "create_steadfast_order", orderData: data }, (response) => {
        if (typeof callback === "function") callback(response);
      });
    } else if (typeof callback === "function") {
      callback({ success: false, error: "Chrome runtime unavailable" });
    }
  }

  /**
   * Listen for native Copy events on WooCommerce
   * Syncs the copied phone number to Pathao so customer delivery ratio / fraud check is detected
   */
  function initCopyListener() {
    document.addEventListener("copy", () => {
      if (!isExtensionValid()) return;

      setTimeout(() => {
        const selection = window.getSelection ? window.getSelection().toString().trim() : "";
        if (!selection) return;

        const phone = normalizeBDPhone(selection);
        if (!phone) return;

        // Check if copy happened within a WooCommerce order row
        let rowDetails = {};
        const activeEl = document.activeElement;
        const selObj = window.getSelection();
        let targetNode = selObj && selObj.anchorNode ? selObj.anchorNode : activeEl;
        if (targetNode && targetNode.nodeType === Node.TEXT_NODE) {
          targetNode = targetNode.parentElement;
        }

        const row = targetNode ? targetNode.closest("tr") : null;
        if (row) {
          rowDetails = extractRowOrderDetails(row);
        }

        const payload = {
          phone: phone,
          name: rowDetails.name || "",
          address: rowDetails.address || "",
          cod: rowDetails.cod || "",
          orderId: rowDetails.orderId || "",
          source: "woocommerce_copy",
          userTriggered: true,
          timestamp: Date.now()
        };

        // Automatically sync to Pathao so customer delivery ratio check is triggered!
        syncToPathao(payload, { autoSwitch: false, userTriggered: true });

        showWCToast(
          `⚡ Phone <strong>${phone}</strong> ready in Pathao for customer ratio check!`,
          "👉 Open Pathao",
          () => {
            if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
              chrome.runtime.sendMessage({ action: "focus_or_open_pathao" }).catch(() => {});
            }
          }
        );
      }, 50);
    });
  }

  /**
   * --------------------------------------------------------------------------
   * WhatsApp Quick Reply & Advance COD Integration for WooCommerce
   * --------------------------------------------------------------------------
   */
  const DEFAULT_QUICK_REPLY_CONFIG = {
    storeName: "DEEN Commerce",
    bkashNumber: "01952700500",
    bkashType: "Merchant",
    insideDhakaFee: 50,
    outsideDhakaFee: 90,
    freeShippingThreshold: 2500,
    customNote: ""
  };

  const DEEN_LOGO_BASE64 = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCADIAMgDASIAAhEBAxEB/8QAHQABAAMAAwEBAQAAAAAAAAAAAAEHCAUGCQIEA//EAD4QAAEDAwIDBQQIAwgDAAAAAAABAgMEBREGIQcxQQgSUWFxExQisxUjNmJydYGhM3SRJEJDUmOCscGSsuH/xAAaAQEAAwEBAQAAAAAAAAAAAAAABgcIBQMC/8QAOxEAAgAFAAcFBgQEBwAAAAAAAAECAwQFEQYHITFBUWESE3GBkTVScqGxwSIyQtEUI+HwFSQzNGLC0v/aAAwDAQACEQMRAD8A5sAGLzcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAARO9lG74543wRzVW9U5p4H33cSWcHx3kLeMkgA+D7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAI5+hozgv2ZG3alg1PxEhljglRJaa1oqsc9q7o6ZU3TP+RML4r0Okdm3QEOtuIEdTcKdJbbY2JWTtVMtklziJi+Wcux93zNwNTuphE5FvavdEJFfLdzroe1DnEML3PG9vnySKX1kaaVFvm/4Vb4uzFjMUS3rO5Lk8bW+pxlo0zp6wUraOzWWiooWIjWsghaxP2Q4rUnC7QOr2OTUOl6Cpc7/E9kjJU9Htw5P6naUT0J9ELnjoaaZL7mOWnDyaWPQo+XW1MuZ30ExqLmm8+u8zTrXsfUUjZKvQd+fTv5pR1/xxr5JKid5P1RxQGsOHmsdCVK02qLDPRtzhk+O/DJ+GRNl9OfkeiiZz/9Py11uobnSyUdxo4KmGVvdfHLGj2vTwVF2Ugt41cWy4Jx0v8AKj6bYfT9miwLHrOu1tal1n86Drsi9ePmn4nmnv0G3U1txD7Junrwktx0JVJZ6tfi90ky+levl/ej/TKfdM0aw0HqzQtf9H6ps89G5XYjlX4opvNj02X05+KFPXzRG52F5nwZg95bV/TzLrsGmVq0hXZp4+zH7sWyL+vlk4EAEVJaAAAAAAAAAAAAAAAAAAAAAAAAat7Gtvji0vf7p3U79TcGQKvXDImqn7yKaJRMLjyKE7Ha44f3Tzu8nyoi+06mp9DIFBYqdL3fq2ZH01jim3+qb976YQTbK4HTlghUxsi4Q4q/6osGlqP6R1Bd6Wgp0XHfqJmsRV8EzzXyQkkybBJhccx4S4sjMuXHNiUEtZb4I5XOEJRdjqNi4rcO9TVHuVj1ja6moVcJE2oaj3L5NXCr+h21FRW5RyY8T4kVUmpXakxqJc00/oek+mn0sXYnwOF8mmn8z6OMvVhtOoaCW2Xq3U9ZSzJ3Xwzxo9j09F6+ZySKmCfPY9JkuCbC4I1lM8oI4pcSjgeGjLnE3smvjSa7cNqrvJu5bXUv/aOVf+H/APkZzuVruVmrpbZdrfPR1cC4khmYrHt9UX/k9LXJ3vA6jrzhfpHiLQe5altjXyRtVIaqP4J4vwv/AOlyi9UKy0j1b0ldmfbX3cfu/pf7fToWpozrPrLdinuic2X736l/689vU890zjfZQm+/7lq8Uuzzq/h86W40DH3myN396hj+shT/AFGJy/EmU8cFVKnToUpcrXV2mc5FXA4Ylz+z3NeBe1ru9HeJCqKKNRQvlw6Nb0/EkAHLOqAAAAAAAAAAAAAAAAAAa77Hf2Bun5vJ8qIvtOhQnY7+wN0/N5PlRF9p0NVaG+wqb4TIumXt6q+NkOXu5VU5JkwHxq1zW644gXSrnmetJQ1ElHRRd7LY443KxVROiuVFcvqidEN8zKqxSY/y/wDR5u6j21Bdf56p+a4hutWqnSqOTJgeIYm89cYx9SbaoaSTOrp9RGsxQpJdMt5+hx/NO8u6NLT4ddo3XWhUjoq2db5aWYT3arkX2jG+DJd1T0dlPQqrC5yq7eBPoU5brrWWmap1JMcMXT7rc/Mu+52ehu8nuK2Wo4evDwe9PqjenDvjfobiM1sFruXutyVuXUFUqMmTx7qZw9PNqr+hYWUcmc8zzLbI+N7ZYnq17FRzHNXCovii9C5uGfad1fpJ8Nt1VJJfbU1UarpF/tUTfFr1/iejt/NC3tH9Z0qfiTdYey/eW7zW9eWSldItVU6nTqLRF24fce/ye5+ePFmzspv4oEVV8MdFOI0zqOz6ts1NqCxVjaqjqm96ORP6Kip0VFRUVF3RUU5duycsFsS5kE6BTJbyntTXFFQTJccqNy41hrY096ZCta5vdciY6mfONnZuoL1BUao0DSR0t0b3pJqFiI2Kq8VanJj/ANl64Xc0KqY38CFRMbJzOdd7PSXundNVw5XB8U+afBnTs16rLFUqpo4sPiuDXJriv7W08y5IpYJXwzRvjkjcrHsemHNVFwqKnRUPleaJ4l8drDQFLp/UtJrC3QsjgvneZUsamE94ame9/ubz82qvUodE3Uy/fbTMstfMopjy4Xv5p7U/Q1ho9eJd9t8uulrHaW1cmtjXkyQAcU7YAAAAAAAAAAAAAABrvsd/YG6fm8nyoi+06FCdjv7A3T83k+VEX2nQ1Vob7CpvhMi6Ze3qr42RN/Cf+FTzZ1H9obr/AD1T81x6TTfwX/hU82dR/aG6/wA9U/NcQXWz/o03jF9iwNT3+4qvCH/sfgIJIKPL6GFUZ6cz7p6eepmjpqWKSaaVyNYyNiuc9fBETdVLz4ZdljUuoJYbprlX2e3Lh/uqL/apk8F6RJ65d5JzO1abHXXub3VHLcXN8F4vccO8aQW+wye9rZih5Li/Bb2WD2PoLtHoq6y1KSJQy3FVpEdyVUY1JFb5Z29Ud5l/7J1Pw2azW7T9sp7NZ6SKlo6ViRwwxphrGp0P3Z6KmTUFjt0Vqt8qjii7TgWM/wB8ORlC+3KG73GdWww9lRvOOn78+p9gjKHy97Y2K9zkRrUOq3hZZylt3Gfe2NVwN0ZZKN+PbTXTvs/C2J/e/wDZpkvfHmWj2huJUXEPWqsts6SWqzNdS0jmr8MrlX6yRPJVRETyai9Src5cZh03uUq53mbNkPMKxCnzwsN+ucGqtALVNtVjlS56xFFmJrll5S9MZ6n0ACHE2AAAAAAAAAAAAAAANd9jv7A3T83k+VEX34FCdjv7A3T83k+VEX34GqtDfYVN8JkXTL29VfGz5cneaqeKKhgHjNom46H4g3WgqoXNpKyokrKKVeUkMjldsvVWqqtX080N/ocNqLSenNW0X0fqSz0lxgR2UZURI9Gr4pnkvmh46W6Mw6S0sMlRdmOF5T4dU/E99D9KItFqyKe4e1BGsNcejXVfc840TKo1Oa7IniW1w27NeuNbLFX3eJ1htb8P9tUx/XyJ9yLZU9XY/U1dYeFPDvS9QlZY9H2ymqEXKTNp0V7V8nLlU/Q7b8KbImyEPs2q2RTx95cpnb/4w5S83v8ATBNb3rZqKiDurXL7vP6osN+S3euTo3D/AIO6H4dQtWxWxslYre7JW1GHzv8AH4sfCnk3CHedsYwF3Gy8y0qSjkUMpSaaBQwrglgqSqrJ9dNc6pjcUT4t5ZONiFTHTmHZRMqVTxK7RGiOH/tbfTz/AExeGbLR0z0xEv8AqP5N9N3eR5V1ypbZKc+rjUMK5/bm+iPa322ruk5U9HLccT4L78Eur2FnVVXS0VPJVVlRHDDG1XPkkcjWtROaqq7Ihljjz2jGX6nqNGaBqXe4PRYq24synt05LHF91eruvJNt1q3iDxe1txGmc2/XJYqBHZioKZVZA3wynORfN2fLB0rO+OpS2lOsWOvgipLYnDA9jie9rpyXzLz0R1ZQW6OGturUca2qFflT5vm/kupIAKnyXAlgAAAAAAAAAAAAAAAAEKAax7HFxhk0nfbU1fraa4pO5M/3XxtRF/qxxoVM88GG+zhr2PRHECGC4TpHb701KGocrsNY/OYnr/u+HPRHqbiYqOTvovM0tq9uMFdZYJaf4peYX65XyMtaxrZMt99mTGvwzMRJ+WH816NH9SCQTogh8NXbfcIq55EdUU4fUmrNOaPt0l01HeKehp2c3yuxlfBqc3L5JlTymTZcmFxzXhLe3sR9SpUydEpcpNt7ktrZzHqdP19xY0Xw5pfbahuzEnemYqSL455fws8PNcJ5lA8Su1ldrn7W1cO6Z1vp1y1bhO1Fmen3GLsz1XK+SGf62trblVy3C4Vc1VVTu70s8sive9fFVXdSr9IdZdNSZkWxduP3n+VeHF/QtfRrVbV1uKi6vu4PdX5n48Ifm+iLV4k9pLWut1moLPI+xWlyq32VO/6+VPvyJyRfBuE8VUqPPkRv15Ep5cimbndqy7Te+rJjii68PBbl5F42qzUNmk9zRS1Cum9+L3t+JJBIOUdYAAAAAAAAAAAAAAAAAAAAAjOF3NL8Fe0zRUdDBpXiLUujWBqRU91VFcjmpsjZsboqcu/yXrhd1zRvzI5ddjv2K/1mj9R39K9+9Pc11I7pBo3RaSU3cVa2rc1vT6ftuPSW1alsV7p21NovFFVxOTKSQzte3+qKfkvmutI6ZidNftSW6ia1N/a1DWr+iZyv6IeczVVufZp3c88bEJnPexv453LEi1tTe7xDTLtc+1s9MfcrSDU7LUeYqp9nl2Vn17X2NV8RO1taKKOS3cO6N1wqFy336pY5kDPNrVw56+uE9TNmp9Waj1hcnXbUt2qK+pXdHSr8LE8GNTZqeSIhxHNCNl2yQK96U3K/Rf5mP8PurZCvLj55LEsOiFr0ehX8LBmPjE9sT8+HgsEkgEZJSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACCQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAf/Z";

  let deenLogoImg = null;
  if (typeof Image !== "undefined") {
    try {
      deenLogoImg = new Image();
      deenLogoImg.src = DEEN_LOGO_BASE64;
    } catch (e) {}
  }

  /**
   * Extract item name combined with size / variation attributes
   */
  function extractItemNameWithSize(nameEl, context) {
    if (typeof _parser.extractItemNameWithSize === "function") return _parser.extractItemNameWithSize(nameEl, context);
    return typeof nameEl === "string" ? nameEl : "";
  }

  /**
   * Extract Product SKU from string, item meta object, or WooCommerce DOM element
   */
  function extractItemSku(source, context) {
    if (typeof _parser.extractItemSku === "function") return _parser.extractItemSku(source, context);
    return "";
  }

  /**
   * Normalize and sanitize customer and order details
   */
  function normalizeCustomerAndOrderData(rawDetails) {
    if (typeof _parser.normalizeCustomerAndOrderData === "function") return _parser.normalizeCustomerAndOrderData(rawDetails);
    return Object.assign({}, rawDetails || {});
  }

  /**
   * Recipient name normalizer for WooCommerce and Pathao modals
   */
  function normalizeCustomerName(rawName) {
    if (typeof _parser.normalizeCustomerName === "function") return _parser.normalizeCustomerName(rawName);
    if (typeof require !== "undefined") {
      try { return require("./parser.js").normalizeCustomerName(rawName); } catch (e) {}
    }
    if (!rawName || typeof rawName !== "string") return "";
    let name = rawName.trim();
    if (!name || isInvalidCustomerName(name)) return "";
    return name;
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
        const merged = Object.assign({}, fallback, saved || {});
        // Auto-migrate legacy "DEEN Store" or empty name to "DEEN Commerce"
        if (!merged.storeName || merged.storeName === "DEEN Store") {
          merged.storeName = "DEEN Commerce";
        }
        if (typeof callback === "function") {
          callback(merged);
        }
      });
    } else {
      if (typeof callback === "function") callback(fallback);
    }
  }

  function injectWhatsAppMessage(text, options) {
    const opts = options || {};
    const phone = opts.phone || "";
    if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
      try {
        navigator.clipboard.writeText(text).catch(() => {});
      } catch (e) {}
    }
    let buildLink = typeof buildWhatsAppDeepLink === "function" ? buildWhatsAppDeepLink : null;
    if (!buildLink && typeof require !== "undefined") {
      try { buildLink = require("./parser.js").buildWhatsAppDeepLink; } catch (e) {}
    }
    if (phone && buildLink) {
      const url = buildLink(phone, text);
      if (typeof window !== "undefined" && window.open) {
        window.open(url, "_blank");
      }
      showWCToast(`💬 WhatsApp Quick Reply copied & opened for <strong>${phone}</strong>!`);
      return { injected: false, copied: true, openedUrl: url };
    }
    showWCToast(`📋 WhatsApp Quick Reply copied to clipboard!`);
    return { injected: false, copied: true };
  }

  function escapeHTML(str) {
    if (typeof _parser !== "undefined" && _parser && typeof _parser.escapeHTML === "function") {
      return _parser.escapeHTML(str);
    }
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  /**
   * Extract comprehensive order details from WooCommerce Order Preview modal
   * Supports both classic WooCommerce and HPOS modal formats
   */
  function extractOrderDetailsFromModal(modal) {
    if (!modal) return {};

    const text = modal.innerText || "";
    let phone = "";

    // 1. Phone number: check tel link or parse with BD regex
    const telLink = modal.querySelector("a[href^='tel:']");
    if (telLink) {
      phone = normalizeBDPhone(telLink.getAttribute("href").replace("tel:", "")) || "";
    }
    if (!phone) {
      phone = normalizeBDPhone(text) || "";
    }

    // 2. Order ID & Order URL
    let orderId = "";
    let orderUrl = "";
    const headerEl = modal.querySelector(".wc-backbone-modal-header h1, .wc-order-preview__order-number, #wc-modal-dialog-description, h1");
    if (headerEl) {
      const asciiText = bengaliToAsciiDigits(headerEl.textContent || "");
      const idMatch = asciiText.match(/#?((?:D|EX)\s*-\s*\d{3,8}(?:\s*[a-zA-Z0-9_-]+)?)/i) || asciiText.match(/#(\d{3,8})/);
      if (idMatch) orderId = idMatch[1].trim();
    }
    if (!orderId) {
      const asciiText = bengaliToAsciiDigits(text);
      const idMatch = asciiText.match(/#?((?:D|EX)\s*-\s*\d{3,8}(?:\s*[a-zA-Z0-9_-]+)?)/i) || asciiText.match(/#(\d{3,8})/);
      if (idMatch) orderId = idMatch[1].trim();
    }

    const editLink = modal.querySelector("a[href*='action=edit'], a[href*='post=']");
    if (editLink && editLink.href) {
      orderUrl = editLink.href;
    } else if (orderId) {
      const isWcOrders = typeof window !== "undefined" && window.location && typeof window.location.href === "string" && window.location.href.includes("page=wc-orders");
      orderUrl = isWcOrders
        ? `/wp-admin/admin.php?page=wc-orders&action=edit&id=${orderId}`
        : `/wp-admin/post.php?post=${orderId}&action=edit`;
    }

    // 3. Address & Customer Name
    let address = "";
    let customerName = "";
    const addrEl = modal.querySelector(".wc-order-preview-address, .wc-order-preview__section--address, address, .order-preview-address");
    if (addrEl) {
      const parsedBlock = parseWooCommerceAddressBlock(addrEl);
      if (parsedBlock.name) customerName = parsedBlock.name;
      if (parsedBlock.address) address = parsedBlock.address;
      if (parsedBlock.phone && !phone) phone = parsedBlock.phone;
    }

    if (isInvalidCustomerName(customerName)) {
      const strongName = modal.querySelector(".wc-order-preview-customer strong, .wc-order-preview-address strong, .customer_user strong");
      if (strongName && !isInvalidCustomerName(strongName.innerText)) {
        customerName = strongName.innerText.trim();
      }
    }
    if (isInvalidCustomerName(customerName)) {
      const nameMatch = text.match(/(?:Customer|Name|বিলিং|গ্রাহক):\s*([^\n\r]+)/i);
      if (nameMatch && !isInvalidCustomerName(nameMatch[1])) {
        customerName = nameMatch[1].trim();
      } else {
        customerName = "";
      }
    }

    // 4. Items List (with Bengali numeral [০-৯] support and all WooCommerce modal variants)
    const items = [];
    const itemRows = modal.querySelectorAll(
      ".order-preview-line-items table tbody tr, .order-preview-line-items tr.order-preview-item, table.wc-order-preview-table tbody tr, table.wc-order-preview-table__items tbody tr, tr.wc-order-preview-table__item, tr.order-preview-item, tr[data-item_id], .wc-order-preview table tbody tr, .wc-modal-order-preview table tbody tr, table.woocommerce_order_items tbody tr, .wc-order-item"
    );

    const rowsToProcess = itemRows.length > 0
      ? Array.from(itemRows)
      : Array.from(modal.querySelectorAll(".order-preview-line-items tr, table tbody tr, .wc-order-preview tr")).filter(r => !r.querySelector("th") && (r.innerText || "").trim());

    rowsToProcess.forEach(row => {
      if (row.querySelector("th") && !row.querySelector("td")) return;
      if (isExcludedMetaOrButtonRow(row)) return;
      const nameEl = findRowCell(row, ".wc-order-item-name, td.name a, td.name, td.column-item, .wc-order-preview-table__column--product, .wc-order-preview-table__column--item, .product-name") ||
                     (row.children && row.children[0]);
      if (!nameEl) return;
      let itemName = extractItemNameWithSize(nameEl, row);
      if (!itemName || isExcludedMetaOrButtonRow(row, itemName)) return;
      const itemSku = extractItemSku(nameEl, row);

      const cells = Array.from(row.children || []).filter(el => el.tagName && el.tagName.toUpperCase() === "TD");

      let qty = 1;
      const qtyEl = findRowCell(row, ".wc-order-preview-table__column--quantity, td[class*='column--quantity'], .wc-order-item-qty, .quantity .view, td.quantity, td.column-qty, .item-qty") ||
                    (cells.length >= 3 ? cells[1] : null);
      if (qtyEl) {
        const rawQty = bengaliToAsciiDigits(qtyEl.innerText || qtyEl.textContent || "");
        const qm = rawQty.match(/\d+/);
        if (qm) qty = parseInt(qm[0], 10);
      }

      let total = "";
      const totalEl = findRowCell(row, ".wc-order-preview-table__column--total, td[class*='column--total'], .wc-order-item-total, .line_cost .amount, td.line_cost, td.total, td.column-total") ||
                      (cells.length >= 4 ? cells[cells.length - 1] : (cells.length === 3 ? cells[2] : null));
      if (totalEl) {
        const rawTot = bengaliToAsciiDigits(totalEl.innerText || totalEl.textContent || "");
        const tm = rawTot.replace(/,/g, "").match(/[\d.]+/);
        if (tm) total = Math.round(parseFloat(tm[0])).toString();
      }

      let unitPrice = "";
      const unitEl = findRowCell(row, ".wc-order-preview-table__column--cost, td[class*='column--cost'], .wc-order-item-cost, td.item_cost, td.cost, td.column-cost, .item-cost, .unit-price");
      if (unitEl) {
        const rawUnit = bengaliToAsciiDigits(unitEl.innerText || unitEl.textContent || "");
        const um = rawUnit.replace(/,/g, "").match(/[\d.]+/);
        if (um) unitPrice = Math.round(parseFloat(um[0])).toString();
      }
      if (!unitPrice && total && qty) {
        unitPrice = Math.round(Number(total) / qty).toString();
      }
      if (!total && unitPrice && qty) {
        total = (Number(unitPrice) * qty).toString();
      }

      items.push({ name: itemName, sku: itemSku || "", qty, unitPrice, total });
    });

    // 5. Total COD Amount (with Bengali numeral [০-৯] support)
    let cod = "";
    const totalsSec = modal.querySelector(
      ".wc-order-preview-totals, .order-preview-totals, .order-totals, .wc-order-preview__section--totals"
    );
    if (totalsSec) {
      const rows = totalsSec.querySelectorAll ? totalsSec.querySelectorAll("tr") : [];
      for (let r of rows) {
        const thText = (r.querySelector && r.querySelector("th") ? r.querySelector("th").textContent : "").toLowerCase();
        if ((thText.includes("total") || thText.includes("মোট") || thText.includes("সর্বমোট")) &&
            !thText.includes("subtotal") && !thText.includes("উপমোট")) {
          const amtEl = (r.querySelector ? r.querySelector(".amount, bdi") : null) || r.querySelector("td");
          if (amtEl) {
            const raw = bengaliToAsciiDigits(amtEl.textContent || amtEl.innerText || "");
            const m = raw.replace(/,/g, "").match(/[\d.]+/);
            if (m && parseFloat(m[0]) > 0) {
              cod = Math.round(parseFloat(m[0])).toString();
              break;
            }
          }
        }
      }
      if (!cod && typeof totalsSec.querySelectorAll === "function") {
        const allAmts = totalsSec.querySelectorAll(".amount, bdi");
        if (allAmts.length > 0) {
          const lastAmt = allAmts[allAmts.length - 1];
          const raw = bengaliToAsciiDigits(lastAmt.textContent || lastAmt.innerText || "");
          const m = raw.replace(/,/g, "").match(/[\d.]+/);
          if (m && parseFloat(m[0]) > 0) {
            cod = Math.round(parseFloat(m[0])).toString();
          }
        }
      }
    }
    if (!cod) {
      const singleTotalEl = modal.querySelector(".order-total .amount, .order-total, .wc-order-preview-total .amount, .wc-order-preview-total");
      if (singleTotalEl) {
        const raw = bengaliToAsciiDigits(singleTotalEl.textContent || singleTotalEl.innerText || "");
        const m = raw.replace(/,/g, "").match(/[\d.]+/);
        if (m && parseFloat(m[0]) > 0) {
          cod = Math.round(parseFloat(m[0])).toString();
        }
      }
    }
    if (!cod && items.length > 0) {
      const sum = items.reduce((acc, it) => acc + (parseFloat(it.total) || 0), 0);
      if (sum > 0) cod = Math.round(sum).toString();
    }

    // 6. Address parsing
    let parsed = { district: "", zone: "", streetAddress: address };
    let parseBD = typeof parseBDAddress === "function" ? parseBDAddress : null;
    if (!parseBD && typeof require !== "undefined") {
      try { parseBD = require("./parser.js").parseBDAddress; } catch (e) {}
    }
    if (address && parseBD) {
      parsed = parseBD(address);
    }

    const isOutside = (parsed.district && !parsed.district.toLowerCase().includes("dhaka")) ||
                      (address && !address.toLowerCase().includes("dhaka"));

    let notes = "";
    const noteEl = modal.querySelector(
      ".wc-order-preview-customer-note, .wc-order-preview-notes, .wc-order-preview-note, .order-preview-notes, .order-preview-customer-note, .customer-note, .wc-order-preview__section--customer-note, .wc-order-preview-customer-notes"
    );
    if (noteEl) {
      notes = (noteEl.textContent || noteEl.innerText || "").trim();
    }

    const isFreeShipping = /free\s*shipping|free\s*delivery|ফ্রি\s*শিপিং|ফ্রি\s*ডেলিভারি|বিনামূল্যে/i.test(text + " " + notes);

    return {
      orderId,
      orderUrl,
      phone,
      name: customerName,
      address: normalizeDisplayAddress(address, customerName),
      notes: notes,
      customerNote: notes,
      district: parsed.district || "",
      zone: parsed.zone || "",
      cod,
      items,
      isOutsideDhaka: isOutside,
      isFreeShipping: isFreeShipping
    };
  }

  function roundRect(ctx, x, y, width, height, radius, fill, stroke) {
    if (typeof radius === "undefined") radius = 5;
    if (typeof radius === "number") {
      radius = { tl: radius, tr: radius, br: radius, bl: radius };
    }
    ctx.beginPath();
    ctx.moveTo(x + radius.tl, y);
    ctx.lineTo(x + width - radius.tr, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + radius.tr);
    ctx.lineTo(x + width, y + height - radius.br);
    ctx.quadraticCurveTo(x + width, y + height, x + width - radius.br, y + height);
    ctx.lineTo(x + radius.bl, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - radius.bl);
    ctx.lineTo(x, y + radius.tl);
    ctx.quadraticCurveTo(x, y, x + radius.tl, y);
    ctx.closePath();
    if (fill) ctx.fill();
    if (stroke) ctx.stroke();
  }

  /**
   * Render high-resolution visual receipt snapshot on HTML5 Canvas
   * Produces retina (2x) PNG ready to paste directly into WhatsApp
   */
  function renderOrderReceiptCanvas(orderDetails, config) {
    if (typeof document === "undefined") return null;
    const details = normalizeCustomerAndOrderData(orderDetails);
    if (orderDetails && orderDetails.stockIssueMode === true) {
      details.stockIssueMode = true;
      const origItems = Array.isArray(orderDetails.items) ? orderDetails.items : [];
      if (Array.isArray(details.items)) {
        details.items = details.items.map((it, idx) => Object.assign({}, it, {
          isUnavailable: Boolean(origItems[idx] && origItems[idx].isUnavailable),
          unavailableReason: (origItems[idx] && origItems[idx].unavailableReason) || "Stock Out"
        }));
      }
    }
    const cfg = Object.assign({}, DEFAULT_QUICK_REPLY_CONFIG, config || {});

    const canvas = document.createElement("canvas");
    if (!canvas || typeof canvas.getContext !== "function") return null;

    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    const width = 640;
    const subtotalNum = Number(details.subtotal) || 0;
    let effectiveCod = details.cod && details.cod !== "0" ? details.cod : (subtotalNum > 0 ? subtotalNum.toString() : "0");
    if ((!details.cod || details.cod === "0") && effectiveCod !== "0") {
      details.cod = effectiveCod;
    }

    const items = (Array.isArray(details.items) && details.items.length > 0) ? details.items : [
      { name: `Order Parcel #${details.orderId || "1"}`, qty: 1, unitPrice: effectiveCod !== "0" ? effectiveCod : "", total: effectiveCod !== "0" ? effectiveCod : "" }
    ];

    if (items.length === 1 && (!items[0].total || items[0].total === "0") && effectiveCod !== "0") {
      items[0].total = effectiveCod;
      items[0].unitPrice = effectiveCod;
    }

    /**
     * Resolve primary item title & secondary sub-line (variant + SKU) cleanly without duplicating logic
     */
    const resolveReceiptItemLines = (item, maxNameWidth) => {
      let itName = (item.name || "").trim();
      let subParts = [];

      if (itName.includes("\n")) {
        const parts = itName.split("\n").map(p => p.trim()).filter(Boolean);
        itName = parts[0] || "";
        for (let i = 1; i < parts.length; i++) {
          if (!/^SKU\s*[:ঃ#-]?/i.test(parts[i])) {
            subParts.push(parts[i]);
          }
        }
      } else if (itName.includes("(") && itName.includes(")")) {
        if (ctx.measureText && ctx.measureText(itName).width > maxNameWidth) {
          const m = itName.match(/^(.*?)\s*(\([^\)]+\))$/);
          if (m) {
            itName = m[1].trim();
            subParts.push(m[2].trim());
          }
        }
      }

      const rawSku = item.sku ? String(item.sku).trim() : extractItemSku(item.name || "", item);
      if (rawSku) {
        subParts.push(`SKU: ${rawSku}`);
      }

      const subLine = subParts.filter(Boolean).join("  •  ");
      return { itName, subLine };
    };

    const maxNameWidth = width - 250; // 390px
    const preparedItems = items.map(it => Object.assign({}, it, resolveReceiptItemLines(it, maxNameWidth)));

    const headerHeight = 90;
    const customerSectionHeight = 110;
    const tableHeaderHeight = 46;
    let totalItemsHeight = 0;
    preparedItems.forEach(it => {
      totalItemsHeight += it.subLine ? 38 : 28;
    });
    const itemsHeight = Math.max(totalItemsHeight + 8, 40);
    const subtotalBreakdownHeight = 36;
    const totalsHeight = 80;
    const footerHeight = 84;
    const height = headerHeight + customerSectionHeight + tableHeaderHeight + itemsHeight + subtotalBreakdownHeight + totalsHeight + footerHeight;

    const scale = 2;
    canvas.width = width * scale;
    canvas.height = height * scale;
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";

    ctx.scale(scale, scale);

    // Background: pure crisp white theme
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);

    // Top DEEN Orange Accent Bar (#FF6000)
    ctx.fillStyle = "#FF6000";
    ctx.fillRect(0, 0, width, 5);

    // Clean outer border
    ctx.strokeStyle = "#e2e8f0";
    ctx.lineWidth = 1;
    ctx.strokeRect(0, 0, width, height);

    // 1. Header: Brand Logo Badge + Store Name & Order Info
    const logoX = 24;
    const logoY = 20;
    const logoSize = 44;
    ctx.fillStyle = "#FF6000";
    roundRect(ctx, logoX, logoY, logoSize, logoSize, 10, true, false);

    // Try drawing brand logo image if available, otherwise draw vector mark
    let imageDrawn = false;
    if (deenLogoImg && deenLogoImg.complete && deenLogoImg.naturalWidth > 0 && typeof ctx.drawImage === "function") {
      try {
        ctx.save();
        roundRect(ctx, logoX, logoY, logoSize, logoSize, 10, false, false);
        ctx.clip();
        ctx.drawImage(deenLogoImg, logoX, logoY, logoSize, logoSize);
        ctx.restore();
        imageDrawn = true;
      } catch (e) {}
    }

    if (!imageDrawn) {
      // Crisp vector DEEN rounded triangle / play loop logo
      if (typeof ctx.save === "function") ctx.save();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.moveTo(logoX + 13, logoY + 10);
      ctx.lineTo(logoX + 29, logoY + 20);
      ctx.quadraticCurveTo(logoX + 34, logoY + 22, logoX + 29, logoY + 25);
      ctx.lineTo(logoX + 13, logoY + 34);
      ctx.quadraticCurveTo(logoX + 9, logoY + 36, logoX + 9, logoY + 31);
      ctx.lineTo(logoX + 9, logoY + 13);
      ctx.quadraticCurveTo(logoX + 9, logoY + 8, logoX + 13, logoY + 10);
      ctx.closePath();
      ctx.fill();

      // Inner orange cutout
      ctx.fillStyle = "#FF6000";
      ctx.beginPath();
      ctx.moveTo(logoX + 15, logoY + 16);
      ctx.lineTo(logoX + 24, logoY + 22);
      ctx.lineTo(logoX + 15, logoY + 28);
      ctx.closePath();
      ctx.fill();
      if (typeof ctx.restore === "function") ctx.restore();
    }

    // Brand title beside logo
    const textStartX = logoX + logoSize + 12; // 80px
    ctx.font = "bold 20px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "#0f172a";
    ctx.fillText(cfg.storeName || "DEEN Commerce", textStartX, 38);

    // Subtitle: Order ID & Date
    const dateStr = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
    ctx.font = "12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "#475569";
    ctx.fillText(`Order #${details.orderId || "N/A"}  •  Date: ${dateStr}`, textStartX, 56);

    // Order Confirmation / Stock Update Badge (Right Side)
    const isStockIssue = details.stockIssueMode === true;
    const badgeText = isStockIssue ? "STOCK UPDATE NOTICE" : "ORDER CONFIRMATION";
    ctx.font = "bold 10px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    const badgeWidth = (ctx.measureText ? ctx.measureText(badgeText).width : 120) + 16;
    ctx.fillStyle = isStockIssue ? "#fef2f2" : "#fff7ed";
    roundRect(ctx, width - 24 - badgeWidth, 22, badgeWidth, 24, 12, true, false);
    ctx.strokeStyle = isStockIssue ? "#dc2626" : "#FF6000";
    roundRect(ctx, width - 24 - badgeWidth, 22, badgeWidth, 24, 12, false, true);
    ctx.fillStyle = isStockIssue ? "#b91c1c" : "#c2410c";
    ctx.fillText(badgeText, width - 24 - badgeWidth + 8, 38);

    // Header separator
    ctx.strokeStyle = "#e2e8f0";
    ctx.beginPath();
    ctx.moveTo(24, 76);
    ctx.lineTo(width - 24, 76);
    ctx.stroke();

    // 2. Customer Information Section
    let curY = 98;
    ctx.font = "bold 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "#c2410c";
    ctx.fillText("CUSTOMER & DELIVERY DETAILS", 24, curY);

    curY += 20;
    ctx.font = "bold 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "#0f172a";
    ctx.fillText(`Name: ${details.name || "Customer"}`, 24, curY);

    ctx.fillStyle = "#c2410c";
    ctx.fillText(`Phone: ${details.phone || "N/A"}`, width / 2, curY);

    curY += 20;
    ctx.font = "12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "#334155";
    const cleanDisplayAddress = normalizeDisplayAddress(details.address, details.name);
    const addrText = `Address: ${cleanDisplayAddress || "Inside Dhaka"}`;
    if (ctx.measureText && ctx.measureText(addrText).width > width - 48) {
      const words = addrText.split(" ");
      let l1 = "";
      let l2 = "";
      for (let w of words) {
        if (ctx.measureText(l1 + w + " ").width < width - 60 && !l2) {
          l1 += w + " ";
        } else {
          l2 += w + " ";
        }
      }
      ctx.fillText(l1.trim(), 24, curY);
      curY += 16;
      ctx.fillText(l2.trim(), 24, curY);
    } else {
      ctx.fillText(addrText, 24, curY);
    }

    curY += 20;
    // Divider before items table
    ctx.strokeStyle = "#e2e8f0";
    ctx.beginPath();
    ctx.moveTo(24, curY);
    ctx.lineTo(width - 24, curY);
    ctx.stroke();

    curY += 12;

    // 3. Product Items Table Header (Item, Qty, Unit Price, Total)
    ctx.fillStyle = "#f8fafc";
    roundRect(ctx, 24, curY, width - 48, 28, 4, true, false);
    ctx.strokeStyle = "#e2e8f0";
    roundRect(ctx, 24, curY, width - 48, 28, 4, false, true);

    ctx.font = "bold 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "#475569";
    const hasMultiQty = preparedItems.some(it => Number(it.qty || 1) >= 2);
    ctx.fillText("PRODUCT / ITEM", 36, curY + 18);
    if (hasMultiQty) {
      ctx.fillText("QTY", width - 240, curY + 18);
      ctx.textAlign = "right";
      ctx.fillText("UNIT PRICE", width - 130, curY + 18);
      ctx.fillText("TOTAL", width - 36, curY + 18);
    } else {
      ctx.fillText("QTY", width - 160, curY + 18);
      ctx.textAlign = "right";
      ctx.fillText("PRICE", width - 36, curY + 18);
    }
    ctx.textAlign = "left";

    curY += 44;

    // Items rows
    preparedItems.forEach((item) => {
      let itName = item.itName;
      let subLine = item.subLine;
      const itemUnavailable = isStockIssue && item.isUnavailable === true;
      const itemReason = item.unavailableReason || "Stock Out";

      if (itemUnavailable) {
        ctx.fillStyle = "#fef2f2";
        roundRect(ctx, 26, curY - 14, width - 52, subLine ? 38 : 30, 4, true, false);
      }

      ctx.font = "600 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = itemUnavailable ? "#991b1b" : "#0f172a";
      if (ctx.measureText && ctx.measureText(itName).width > maxNameWidth) {
        while (ctx.measureText(itName + "...").width > maxNameWidth && itName.length > 5) {
          itName = itName.slice(0, -1);
        }
        itName += "...";
      }
      ctx.fillText(itName, 36, curY);

      const statusTag = isStockIssue
        ? (itemUnavailable ? `✗ ${itemReason}` : "✓ Available")
        : "";
      const combinedSubLine = statusTag
        ? (subLine ? `${subLine}  •  ${statusTag}` : statusTag)
        : subLine;

      if (combinedSubLine) {
        let renderSub = combinedSubLine;
        ctx.font = "600 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
        ctx.fillStyle = isStockIssue ? (itemUnavailable ? "#b91c1c" : "#15803d") : "#c2410c";
        if (ctx.measureText && ctx.measureText(renderSub).width > maxNameWidth) {
          while (ctx.measureText(renderSub + "...").width > maxNameWidth && renderSub.length > 5) {
            renderSub = renderSub.slice(0, -1);
          }
          renderSub += "...";
        }
        ctx.fillText(renderSub, 36, curY + 15);
      }

      // Qty
      ctx.fillStyle = "#475569";
      ctx.font = "12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillText(`x ${item.qty || 1}`, hasMultiQty ? (width - 235) : (width - 155), curY);

      // Unit Price
      ctx.textAlign = "right";
      let uPrice = item.unitPrice || (item.total && item.qty ? Math.round(Number(item.total) / Number(item.qty)).toString() : item.total || "");
      if (!uPrice || uPrice === "-" || uPrice === "0") {
        if (item.total && Number(item.total) > 0) {
          uPrice = Math.round(Number(item.total) / (item.qty || 1)).toString();
        } else if (details.subtotal && Number(details.subtotal) > 0 && items.length === 1) {
          uPrice = Math.round(Number(details.subtotal) / (item.qty || 1)).toString();
        } else if (details.cod && Number(details.cod) > 0 && items.length === 1) {
          uPrice = Math.round(Number(details.cod) / (item.qty || 1)).toString();
        }
      }

      if (hasMultiQty) {
        ctx.fillStyle = "#475569";
        ctx.fillText(uPrice && uPrice !== "-" ? `৳${uPrice}` : "-", width - 130, curY);

        // Line Total (only shown when any item has qty >= 2)
        ctx.fillStyle = "#0f172a";
        ctx.font = "bold 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
        let lTotal = item.total;
        if (!lTotal || lTotal === "-" || lTotal === "0") {
          if (uPrice && Number(uPrice) > 0) {
            lTotal = (Number(uPrice) * (item.qty || 1)).toString();
          } else if (details.subtotal && Number(details.subtotal) > 0 && items.length === 1) {
            lTotal = details.subtotal.toString();
          } else if (details.cod && Number(details.cod) > 0 && items.length === 1) {
            lTotal = details.cod.toString();
          }
        }
        ctx.fillText(lTotal && lTotal !== "-" ? `৳${lTotal}` : "-", width - 36, curY);
      } else {
        // Single-unit item: show clean single Price column without duplicate Total
        ctx.fillStyle = "#0f172a";
        ctx.font = "bold 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
        ctx.fillText(uPrice && uPrice !== "-" ? `৳${uPrice}` : "-", width - 36, curY);
      }
      ctx.textAlign = "left";

      curY += (subLine || isStockIssue) ? 38 : 28;
    });

    curY += 4;
    // Subtotal & Delivery Fee breakdown row (Free shipping only if product cost >= 2500 or merchant force override)
    const rawSubForFree = Number(details.subtotal) || 0;
    const rawCodForFree = Number(details.cod) || 0;
    const hasChargedShipping = rawSubForFree > 0 && rawCodForFree > rawSubForFree;
    const isFree = details.forceFreeShipping === true || (!hasChargedShipping && (details.isFreeShipping === true || (details.deliveryFee === 0 && rawSubForFree >= (Number(cfg.freeShippingThreshold) || 2500))));
    const isOutside = details.isOutsideDhaka;
    let feeCalc = isFree ? 0 : (isOutside ? (Number(cfg.outsideDhakaFee) || 90) : (Number(cfg.insideDhakaFee) || 50));
    ctx.font = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "#475569";
    let subtotalVal = details.subtotal;
    if ((!subtotalVal || subtotalVal === "0" || subtotalVal === details.cod) && details.cod && Number(details.cod) > feeCalc) {
      if (items.length > 0 && items.every(it => it.total && Number(it.total) > 0)) {
        const sum = items.reduce((a, b) => a + Number(b.total), 0);
        if (sum > 0) subtotalVal = sum.toString();
      } else {
        subtotalVal = (Number(details.cod) - feeCalc).toString();
      }
    }
    // Safety guarantee: If COD was equal to subtotal (0 shipping added in WooCommerce),
    // and NOT a free shipping order, COD must include the delivery fee so the merchant is never underpaid!
    if (!isFree && subtotalVal && details.cod && Number(details.cod) === Number(subtotalVal) && Number(subtotalVal) > 0) {
      details.cod = (Number(subtotalVal) + feeCalc).toString();
    }
    const receiptSubtotalNum = subtotalVal && Number(subtotalVal) > 0 ? Number(subtotalVal) : 0;
    const overallTotal = (!isFree && receiptSubtotalNum > 0) ? (receiptSubtotalNum + feeCalc) : Number(details.cod || receiptSubtotalNum || 0);
    const subtotalText = subtotalVal && subtotalVal !== "0" ? `Subtotal: ৳${subtotalVal}` : "";
    const feeText = isFree ? "Delivery: Free (৳0)" : `Delivery (${isOutside ? "Outside Dhaka" : "Inside Dhaka"}): ৳${feeCalc}`;
    const totalText = overallTotal > 0 ? `  •  Total: ৳${overallTotal}` : "";
    let advText = "";
    if (details.advancePaid && Number(details.advancePaid) > 0) {
      advText = `  •  Advance: -৳${details.advancePaid} (${details.advanceMethod || "bKash"})`;
    }
    const prefixText = `${subtotalText}${subtotalText ? "  •  " : ""}${feeText}`;
    if (overallTotal > 0 && typeof ctx.measureText === "function") {
      // Visually highlight the overall Total in bold red with a subtle soft-red pill
      const totalLabel = `Total: ৳${overallTotal}`;
      const sep = "  •  ";
      ctx.font = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#475569";
      const fullPrefix = `${prefixText}${sep}`;
      ctx.fillText(fullPrefix, 36, curY + 10);
      let curX = 36 + ctx.measureText(fullPrefix).width;

      ctx.font = "bold 11.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      const totalW = ctx.measureText(totalLabel).width;
      ctx.fillStyle = "#fef2f2";
      roundRect(ctx, curX - 4, curY - 2, totalW + 8, 17, 4, true, false);
      ctx.strokeStyle = "#fca5a5";
      ctx.lineWidth = 1;
      roundRect(ctx, curX - 4, curY - 2, totalW + 8, 17, 4, false, true);
      ctx.fillStyle = "#b91c1c";
      ctx.fillText(totalLabel, curX, curY + 10);
      curX += totalW + 6;

      if (advText) {
        ctx.font = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
        ctx.fillStyle = "#475569";
        ctx.fillText(advText, curX, curY + 10);
      }
    } else {
      ctx.fillText(`${prefixText}${totalText}${advText}`, 36, curY + 10);
    }

    curY += 20;
    // Divider before totals
    ctx.strokeStyle = "#e2e8f0";
    ctx.beginPath();
    ctx.moveTo(24, curY);
    ctx.lineTo(width - 24, curY);
    ctx.stroke();

    curY += 12;

    // 4. Totals & COD Summary Card (Crisp Warm Tint with DEEN Orange Border, Crimson Advance Fee Notice, or Stock Update Summary)
    const totalsBoxHeight = 56;
    const isAskAdvance = !isStockIssue && details.requestAdvance === true;
    const advFeeRequired = isOutside ? (Number(cfg.outsideDhakaFee) || 90) : (Number(cfg.insideDhakaFee) || 50);
    const remainingCodAfterAdv = Math.max(0, overallTotal - advFeeRequired);

    let stockAvailCount = 0;
    let stockUnavailCount = 0;
    let stockUpdatedCod = 0;
    if (isStockIssue) {
      let availSub = 0;
      preparedItems.forEach(it => {
        if (it.isUnavailable) {
          stockUnavailCount++;
        } else {
          stockAvailCount++;
          const lineAmt = Number(it.total || 0) || (Number(it.unitPrice || 0) * Number(it.qty || 1));
          availSub += isNaN(lineAmt) ? 0 : lineAmt;
        }
      });
      if (stockAvailCount > 0) {
        const freeThreshold = Number(cfg.freeShippingThreshold) || 2500;
        const stockFee = (details.forceFreeShipping === true || availSub >= freeThreshold) ? 0 : feeCalc;
        stockUpdatedCod = Math.round(availSub + stockFee);
      }
    }

    ctx.fillStyle = (isAskAdvance || isStockIssue) ? "#fef2f2" : "#fff7ed";
    roundRect(ctx, 24, curY, width - 48, totalsBoxHeight, 8, true, false);
    ctx.strokeStyle = (isAskAdvance || isStockIssue) ? "#dc2626" : "#FF6000";
    ctx.lineWidth = 1.5;
    roundRect(ctx, 24, curY, width - 48, totalsBoxHeight, 8, false, true);
    ctx.lineWidth = 1;

    ctx.font = "bold 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = (isAskAdvance || isStockIssue) ? "#b91c1c" : "#c2410c";
    ctx.fillText(
      isStockIssue
        ? (stockAvailCount > 0 ? "UPDATED COD (AVAILABLE ITEMS)" : "NO AVAILABLE ITEMS IN STOCK")
        : (isAskAdvance ? "ADVANCE DELIVERY FEE REQUIRED" : "CASH ON DELIVERY (COD)"),
      40,
      curY + 22
    );

    ctx.font = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = (isAskAdvance || isStockIssue) ? "#7f1d1d" : "#475569";
    let codSubtitle = "Pay upon receiving your parcel";
    if (isStockIssue) {
      const hasRemaining = preparedItems.length > 1 && stockAvailCount > 0;
      codSubtitle = hasRemaining
        ? `${stockAvailCount} available • ${stockUnavailCount} unavailable • Choose alternative or confirm remaining`
        : `${stockAvailCount} available • ${stockUnavailCount} unavailable • Please choose an alternative product`;
    } else if (isAskAdvance) {
      const payNum = (cfg.bkashNumber && cfg.bkashNumber !== "01XXXXXXXXX") ? cfg.bkashNumber : "01952700500";
      codSubtitle = `bKash Payment: ${payNum} • Share TrxID/Screenshot • Remaining COD: ৳${remainingCodAfterAdv}`;
    } else if (details.advancePaid && Number(details.advancePaid) > 0) {
      codSubtitle = `Advance ৳${details.advancePaid} paid via ${details.advanceMethod || "bKash"} • Pay remaining at delivery`;
    }
    ctx.fillText(codSubtitle, 40, curY + 42);

    // Large Amount on Right
    ctx.textAlign = "right";
    ctx.font = "bold 24px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = (isAskAdvance || isStockIssue) ? "#b91c1c" : "#c2410c";
    ctx.fillText(
      isStockIssue
        ? `৳${stockUpdatedCod}`
        : (isAskAdvance ? `৳${advFeeRequired} Adv.` : `৳${details.cod || "0"}`),
      width - 40,
      curY + 36
    );
    ctx.textAlign = "left";

    curY += totalsBoxHeight + 14;

    // 5. Call to Action / Bengali Confirmation Prompt
    const ctaBoxHeight = (isStockIssue || isAskAdvance) ? 58 : 44;
    ctx.fillStyle = isAskAdvance ? "#fef2f2" : "#f8fafc";
    roundRect(ctx, 24, curY, width - 48, ctaBoxHeight, 6, true, false);
    ctx.strokeStyle = isAskAdvance ? "#fca5a5" : "#e2e8f0";
    roundRect(ctx, 24, curY, width - 48, ctaBoxHeight, 6, false, true);

    // Vector speech bubble icon in DEEN Orange
    const bubbleX = 38;
    const bubbleY = curY + ((isStockIssue || isAskAdvance) ? 12 : 9);
    if (typeof ctx.save === "function") {
      ctx.save();
      ctx.fillStyle = "#FF6000";
      // Speech bubble body
      roundRect(ctx, bubbleX, bubbleY, 15, 11, 2.5, true, false);
      // Pointer tail
      ctx.beginPath();
      ctx.moveTo(bubbleX + 3, bubbleY + 11);
      ctx.lineTo(bubbleX + 1, bubbleY + 15);
      ctx.lineTo(bubbleX + 6, bubbleY + 11);
      ctx.closePath();
      ctx.fill();
      // Inner detail lines
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(bubbleX + 3.5, bubbleY + 3.5, 8, 1.5);
      ctx.fillRect(bubbleX + 3.5, bubbleY + 6.5, 5, 1.5);
      ctx.restore();
    }

    if (isStockIssue) {
      const unavailItems = preparedItems.filter(it => it.isUnavailable);
      const unavailNames = unavailItems
        .map(it => (it.itName || it.name || "পণ্য").trim())
        .filter(Boolean);
      const productLabel = unavailNames.length > 0 ? unavailNames.join(", ") : "প্রোডাক্ট";
      const isPlural = unavailItems.length > 1;
      const reasons = new Set(unavailItems.map(it => (it.unavailableReason || "Stock Out").toLowerCase()));
      let reasonPhrase = isPlural
        ? "গুলোর স্টক আমাদের কাছে নেই।"
        : "টির স্টক আমাদের কাছে নেই।";
      if (reasons.size === 1) {
        if (reasons.has("quality issue")) {
          reasonPhrase = isPlural
            ? "গুলোতে কোয়ালিটি ইস্যু থাকার কারণে পাঠাতে পারছি না।"
            : "টিতে কোয়ালিটি ইস্যু থাকার কারণে পাঠাতে পারছি না।";
        } else if (reasons.has("size issue")) {
          reasonPhrase = isPlural
            ? "গুলোর সাইজটি এই মুহূর্তে আমাদের কাছে নেই।"
            : "টির সাইজটি এই মুহূর্তে আমাদের কাছে নেই।";
        }
      } else if (reasons.size > 1) {
        reasonPhrase = isPlural
          ? "গুলো এই মুহূর্তে পাঠানো সম্ভব হচ্ছে না।"
          : "টি এই মুহূর্তে পাঠানো সম্ভব হচ্ছে না।";
      }
      const line1 = `আন্তরিকভাবে দুঃখিত, স্যার। এই "${productLabel}" ${reasonPhrase}`;
      const hasRemaining = preparedItems.length > 1 && stockAvailCount > 0;
      const line2 = hasRemaining
        ? "অনুগ্রহ করে অন্য একটি প্রোডাক্ট পছন্দ করে অর্ডারটি কনফার্ম করুন অথবা আপনি চাইলে আমরা শুধুমাত্র বাকি পণ্যগুলো পাঠিয়ে দিতে পারি।"
        : "অনুগ্রহ করে এই প্রোডাক্টটি রিপ্লেস করে অন্য একটি প্রোডাক্ট পছন্দ করে অর্ডারটি কনফার্ম করুন।";
      const maxCtaW = width - (bubbleX + 22) - 34;

      const fitLine = (txt) => {
        let out = txt;
        if (ctx.measureText && ctx.measureText(out).width > maxCtaW) {
          while (ctx.measureText(out + "...").width > maxCtaW && out.length > 10) {
            out = out.slice(0, -1);
          }
          out += "...";
        }
        return out;
      };

      ctx.font = "bold 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#0f172a";
      ctx.fillText(fitLine(line1), bubbleX + 22, curY + 19);

      ctx.font = "10.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#334155";
      ctx.fillText(fitLine(line2), bubbleX + 22, curY + 35);

      ctx.font = "10px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#64748b";
      ctx.fillText("DEEN Commerce  •  100% Authentic Products  •  deencommerce.com", bubbleX + 22, curY + 50);
    } else if (isAskAdvance) {
      const ratePart = (typeof details.successRate === "number" && details.successRate < 100)
        ? ` (${details.successRate}%)`
        : "";
      const payNum = (cfg.bkashNumber && cfg.bkashNumber !== "01XXXXXXXXX") ? cfg.bkashNumber : "01952700500";
      const advLine1 = `আপনার পার্সেল রিসিভ রেশিও কম${ratePart} হওয়ায় অগ্রিম ডেলিভারি চার্জ প্রযোজ্য।`;
      const advLine2 = `বিকাশ পেমেন্ট (${payNum}) থেকে পেমেন্ট করে TrxID বা স্ক্রিনশট শেয়ার করুন।`;
      const maxCtaW = width - (bubbleX + 22) - 34;

      const fitAdvLine = (txt) => {
        let out = txt;
        if (ctx.measureText && ctx.measureText(out).width > maxCtaW) {
          while (ctx.measureText(out + "...").width > maxCtaW && out.length > 10) {
            out = out.slice(0, -1);
          }
          out += "...";
        }
        return out;
      };

      ctx.font = "bold 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#991b1b";
      ctx.fillText(fitAdvLine(advLine1), bubbleX + 22, curY + 19);

      ctx.font = "10.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#7f1d1d";
      ctx.fillText(fitAdvLine(advLine2), bubbleX + 22, curY + 35);

      ctx.font = "10px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#64748b";
      ctx.fillText("DEEN Commerce  •  100% Authentic Products  •  deencommerce.com", bubbleX + 22, curY + 50);
    } else {
      ctx.font = "bold 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#0f172a";
      ctx.fillText("অর্ডারটি কনফার্ম করতে দয়া করে রিপ্লাই দিন: হ্যাঁ / কনফার্ম", bubbleX + 22, curY + 19);

      ctx.font = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#475569";
      ctx.fillText("DEEN Commerce  •  100% Authentic Products  •  deencommerce.com", bubbleX + 22, curY + 34);
    }

    return canvas;
  }

  /**
   * Copy rendered canvas screenshot directly to system clipboard as PNG
   */
  function copyCanvasScreenshotToClipboard(canvas, callback) {
    if (!canvas) {
      if (callback) callback(false, "No canvas provided");
      return;
    }

    if (typeof canvas.toBlob === "function" && typeof navigator !== "undefined" && navigator.clipboard && typeof ClipboardItem !== "undefined") {
      canvas.toBlob((blob) => {
        if (!blob) {
          if (callback) callback(false, "Failed to create PNG blob");
          return;
        }
        try {
          navigator.clipboard.write([
            new ClipboardItem({ "image/png": blob })
          ]).then(() => {
            showWCToast("📸 Order screenshot copied to clipboard! Paste directly in WhatsApp (<strong>Ctrl+V</strong>)");
            if (callback) callback(true);
          }).catch((err) => {
            showWCToast("⚠️ Direct image copy restricted. Downloading PNG screenshot instead...");
            downloadCanvasScreenshot(canvas, `Order_Receipt_${Date.now()}.png`);
            if (callback) callback(false, err);
          });
        } catch (err) {
          downloadCanvasScreenshot(canvas, `Order_Receipt_${Date.now()}.png`);
          if (callback) callback(false, err);
        }
      }, "image/png");
    } else {
      downloadCanvasScreenshot(canvas, `Order_Receipt_${Date.now()}.png`);
      if (callback) callback(false, "ClipboardItem not supported");
    }
  }

  function downloadCanvasScreenshot(canvas, filename) {
    if (!canvas || typeof canvas.toDataURL !== "function" || typeof document === "undefined") return;
    const name = filename || `Order_Receipt_${Date.now()}.png`;
    const dataUrl = canvas.toDataURL("image/png");
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showWCToast(`📥 Order receipt screenshot downloaded as <strong>${name}</strong>`);
  }

  /**
   * Show interactive in-page Order Confirmation & WhatsApp dialog
   */
  function showOrderConfirmModal(orderDetails) {
    if (typeof document === "undefined") return;

    const existing = document.getElementById("deen-order-confirm-modal");
    if (existing) existing.remove();

    const details = normalizeCustomerAndOrderData(orderDetails);
    if (orderDetails && orderDetails.stockIssueMode === true) {
      details.stockIssueMode = true;
      const origItems = Array.isArray(orderDetails.items) ? orderDetails.items : [];
      if (Array.isArray(details.items)) {
        details.items = details.items.map((it, idx) => Object.assign({}, it, {
          isUnavailable: Boolean(origItems[idx] && origItems[idx].isUnavailable),
          unavailableReason: (origItems[idx] && origItems[idx].unavailableReason) || "Stock Out"
        }));
      }
    }
    details.address = normalizeDisplayAddress(details.address, details.name);
    const items = Array.isArray(details.items) ? details.items : [];

    let genReply = typeof generateQuickReply === "function" ? generateQuickReply : null;
    if (!genReply && typeof require !== "undefined") {
      try { genReply = require("./parser.js").generateQuickReply; } catch (err) {}
    }

    getQuickReplyConfig((config) => {
      const isOutside = details.isOutsideDhaka;

      let currentMsg = genReply ? genReply("order_details_confirm", {
        name: details.name,
        phone: details.phone,
        orderId: details.orderId,
        cod: details.cod,
        address: details.address,
        items: items,
        isOutsideDhaka: isOutside
      }, config) : `আসসালামু আলাইকুম ${details.name || ""}!\n${config.storeName || "DEEN Commerce"} থেকে আপনার অর্ডার #${details.orderId || ""} কনফার্ম করতে রিপ্লাই দিন।`;

      const backdrop = document.createElement("dialog");
      backdrop.id = "deen-order-confirm-modal";
      backdrop.className = "deen-order-modal-backdrop";
      if (typeof backdrop.setAttribute === "function") {
        backdrop.setAttribute("aria-labelledby", "deen-modal-order-title");
      }

      const modal = document.createElement("div");
      modal.className = "deen-order-modal-card";

      modal.innerHTML = `
        <div class="deen-order-modal-header">
          <div class="deen-modal-title-box">
            <img src="${DEEN_LOGO_BASE64}" alt="DEEN" width="28" height="28" style="border-radius: 6px; vertical-align: middle; box-shadow: 0 2px 6px rgba(255,96,0,0.35); flex-shrink: 0;" />
            <span class="deen-modal-badge">🛍️ Order Confirmation</span>
            <h3 class="deen-modal-title" id="deen-modal-order-title">DEEN Commerce — Order #${escapeHTML(details.orderId || "N/A")}</h3>
          </div>
          <button type="button" class="deen-modal-close" id="deen-modal-close-btn" aria-label="Close dialog">&times;</button>
        </div>

        <div class="deen-order-modal-body">
          <div class="deen-modal-info-grid">
            <div class="deen-info-item">
              <span class="deen-info-lbl">Customer</span>
              <span class="deen-info-val">${escapeHTML(details.name || "Customer")}</span>
            </div>
            <div class="deen-info-item">
              <span class="deen-info-lbl">Phone</span>
              <span class="deen-info-val phone-highlight">${escapeHTML(details.phone || "N/A")}</span>
            </div>
            <div class="deen-info-item full-width">
              <span class="deen-info-lbl">Address</span>
              <span class="deen-info-val">${escapeHTML(details.address || "N/A")}</span>
            </div>
            <div class="deen-info-item">
              <span class="deen-info-lbl">Total COD</span>
              <span class="deen-info-val cod-highlight">৳${escapeHTML(details.cod || "0")}</span>
            </div>
            <div class="deen-info-item">
              <span class="deen-info-lbl">Delivery Fee</span>
              <span class="deen-info-val" id="deen-modal-delivery-val">${details.isFreeShipping ? "🎁 Free Delivery (৳0)" : (isOutside ? "Outside Dhaka (৳" + (config.outsideDhakaFee || 90) + ")" : "Inside Dhaka (৳" + (config.insideDhakaFee || 50) + ")")}</span>
            </div>
            ${details.wasFalselyInsideDhaka ? `
            <div class="deen-info-item full-width" style="background: #fff7ed; border-left: 3px solid #ea580c; padding: 6px 10px; border-radius: 4px; font-size: 11px; color: #9a3412;">
              <span>⚠️ <strong>Smart Fee Adjustment:</strong> Customer selected Inside Dhaka on checkout, but shipping address is Outside Dhaka (${escapeHTML(details.district || "District")}). Delivery fee and COD automatically adjusted to authentic Outside Dhaka rate (৳${config.outsideDhakaFee || 90}).</span>
            </div>` : ""}
          </div>

          <!-- Pathao & Courier Intelligence Rating Banner -->
          <div class="deen-order-rating-box" id="deen-order-confirm-rating-box" style="margin-top: 10px; background: rgba(15, 23, 42, 0.04); border: 1px solid rgba(15, 23, 42, 0.08); border-radius: 8px; padding: 9px 12px; display: flex; align-items: center; justify-content: space-between; gap: 10px;">
            <div style="display: flex; align-items: center; gap: 8px;">
              <span style="font-size: 17px;">🛡️</span>
              <div>
                <div style="font-size: 11px; font-weight: 700; color: #334155; display: flex; align-items: center; gap: 6px;">
                  <span>Pathao Courier Intelligence</span>
                  <span id="deen-order-rating-grade-tag" style="display: none; background: #dcfce7; color: #15803d; font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 4px;"></span>
                </div>
                <div id="deen-order-rating-text" style="font-size: 11.5px; color: #475569;">⏳ Checking delivery history for ${escapeHTML(details.phone || "")}...</div>
              </div>
            </div>
            <div style="display: flex; align-items: center; gap: 6px;">
              <div id="deen-order-rating-badge" style="font-size: 10.5px; font-weight: 700; padding: 3px 8px; border-radius: 9999px; background: #e2e8f0; color: #475569; white-space: nowrap;">
                Checking...
              </div>
              <button type="button" id="deen-order-rating-refresh-btn" title="Refresh Courier Rating" aria-label="Refresh Courier Rating" style="background: none; border: none; cursor: pointer; font-size: 13px; color: #475569; padding: 4px 6px; min-width: 24px; min-height: 24px;">🔄</button>
            </div>
          </div>

          <div class="deen-modal-items-section">
            <div class="deen-items-header" style="display: flex; justify-content: space-between; align-items: center;">
              <span>Ordered Products (${items.length})</span>
              <div style="display: flex; align-items: center; gap: 8px;">
                <button type="button" id="deen-modal-free-delivery-toggle" style="background: ${details.isFreeShipping ? '#dcfce7' : '#f8fafc'}; color: ${details.isFreeShipping ? '#166534' : '#475569'}; border: 1px solid ${details.isFreeShipping ? '#86efac' : '#cbd5e1'}; font-size: 10.5px; font-weight: 600; padding: 2px 7px; border-radius: 4px; cursor: pointer;">
                  ${details.isFreeShipping ? "✅ Free Delivery: ON" : "🎁 Free Delivery: OFF"}
                </button>
                ${details.subtotal ? `<span style="color: #c2410c; font-size: 11px; font-weight: 600;">Subtotal: ৳${escapeHTML(details.subtotal)}</span>` : ""}
              </div>
            </div>
            <div class="deen-items-table-wrapper">
              ${items.length > 0 ? `
                <table class="deen-modal-items-table">
                  <thead>
                    <tr>
                      <th>Product / Item</th>
                      <th style="text-align: center;">Qty</th>
                      <th style="text-align: right;">Unit Price</th>
                      <th style="text-align: right;">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${items.map(it => {
                      const uPrice = it.unitPrice || (it.total && it.qty ? Math.round(Number(it.total) / Number(it.qty)).toString() : "");
                      const lTotal = it.total || (uPrice && it.qty ? (Number(uPrice) * Number(it.qty)).toString() : "");
                      const skuHtml = it.sku ? `<div class="item-sku-sub" style="font-size: 11px; color: #9a3412; font-weight: 600; margin-top: 2px;">SKU: ${escapeHTML(it.sku)}</div>` : "";
                      return `
                      <tr>
                        <td class="item-name">${escapeHTML(it.name)}${skuHtml}</td>
                        <td class="item-qty" style="text-align: center;">${it.qty || 1}</td>
                        <td class="item-unit-price" style="text-align: right; color: #475569;">${uPrice ? '৳' + escapeHTML(uPrice) : '-'}</td>
                        <td class="item-total" style="text-align: right; color: #0f172a; font-weight: 600;">${lTotal ? '৳' + escapeHTML(lTotal) : '-'}</td>
                      </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              ` : `
                <div class="deen-no-items-hint">
                  <span>ℹ️ Tip: Open WooCommerce order preview popup to automatically load product items, or send order summary below.</span>
                </div>
              `}
            </div>
          </div>

          <div class="deen-modal-template-tabs" role="tablist" aria-label="WhatsApp Message Templates">
            <button type="button" class="deen-tab-btn deen-tab-active" role="tab" aria-selected="true" data-tpl="order_details_confirm">🛍️ Details & Confirm</button>
            <button type="button" class="deen-tab-btn" role="tab" aria-selected="false" data-tpl="confirm_order">✅ Simple Confirm</button>
            <button type="button" class="deen-tab-btn" role="tab" aria-selected="false" data-tpl="high_risk_notice">⚠️ High Risk Notice</button>
          </div>

          <div class="deen-modal-msg-section">
            <label class="deen-msg-label" for="deen-order-msg-text">
              <span>WhatsApp Message Preview (Editable)</span>
              <span class="deen-msg-hint">Will be copied & opened in WhatsApp</span>
            </label>
            <textarea id="deen-order-msg-text" class="deen-order-msg-text" rows="6">${escapeHTML(currentMsg)}</textarea>
          </div>
        </div>

        <div id="deen-stock-issue-panel" style="display:none;margin:0 16px 10px 16px;padding:10px 12px;background:#fff7ed;border:1px solid #fdba74;border-radius:8px;">
          <div style="font-size:11.5px;font-weight:700;color:#9a3412;margin-bottom:6px;">
            Mark Unavailable Products &amp; Reason (generates Stock Update Notice PNG)
          </div>
          <div id="deen-stock-items-list" style="display:flex;flex-direction:column;gap:6px;margin-bottom:8px;">
            ${items.map((it, idx) => `
              <div class="deen-stock-item-row" data-idx="${idx}" style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;background:#ffffff;border:1px solid #e2e8f0;border-radius:6px;padding:5px 8px;">
                <label style="display:flex;align-items:center;gap:6px;cursor:pointer;flex:1;color:#0f172a;">
                  <input type="checkbox" class="deen-stock-avail-cb" data-idx="${idx}" checked />
                  <span>${escapeHTML(it.name || it.title || "Item")}</span>
                </label>
                <span class="deen-stock-status-tag" style="font-size:10.5px;font-weight:700;color:#15803d;">Available</span>
                <select class="deen-stock-reason-sel" data-idx="${idx}" style="display:none;font-size:11px;padding:2px 6px;border:1px solid #fca5a5;border-radius:4px;color:#991b1b;background:#fef2f2;">
                  <option value="Stock Out">Stock Out</option>
                  <option value="Quality Issue">Quality Issue</option>
                  <option value="Size Issue">Size Issue</option>
                </select>
              </div>
            `).join("")}
          </div>
          <div style="display:flex;gap:8px;align-items:center;">
            <button type="button" class="deen-btn-footer" id="deen-btn-copy-stock-png" style="background:#b91c1c;color:#ffffff;border-color:#991b1b;">
              <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>Copy Stock Notice PNG
            </button>
            <button type="button" class="deen-btn-footer" id="deen-btn-dl-stock-png" title="Download Stock Notice PNG">
              <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>Download PNG
            </button>
            <button type="button" class="deen-btn-footer" id="deen-btn-fill-stock-wa" title="Populate WhatsApp message box with Stock Update apology &amp; updated COD">
              <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>Fill WhatsApp Text
            </button>
          </div>
        </div>

        <div class="deen-order-modal-footer">
          <div class="deen-footer-left">
            <button type="button" class="deen-btn-footer deen-btn-copy-shot" id="deen-footer-btn-shot" title="Copy high-res screenshot to clipboard for WhatsApp (Ctrl+V)">
              <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>Copy Screenshot
            </button>
            <button type="button" class="deen-btn-footer deen-btn-copy-shot" id="deen-footer-btn-shot-advance" style="background:#b91c1c; color:#ffffff; border-color:#991b1b;" title="Copy receipt screenshot asking for advance delivery fee based on customer address (৳50 Dhaka District / ৳90 Outside)">
              <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>Shot + Advance (৳${isOutside ? (Number(config.outsideDhakaFee) || 90) : (Number(config.insideDhakaFee) || 50)})
            </button>
            <button type="button" class="deen-btn-footer" id="deen-footer-btn-stock-shot" style="background:#b45309; color:#ffffff; border-color:#92400e;" title="Mark unavailable products (Stock Out / Quality / Size Issue) and copy Stock Update Notice screenshot">
              <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16.5 9.4 7.55 4.24"/><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>Stock Issue
            </button>
            <button type="button" class="deen-btn-footer deen-btn-download-shot" id="deen-footer-btn-dl" title="Download receipt PNG" aria-label="Download receipt PNG" style="padding:6px 9px;">
              <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="margin-right:0;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            </button>
            <button type="button" class="deen-btn-footer deen-btn-copy-txt" id="deen-footer-btn-copy" title="Copy confirmation text" aria-label="Copy confirmation text" style="padding:6px 9px;">
              <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="margin-right:0;"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
            </button>
          </div>
          <div class="deen-footer-right">
            <button type="button" class="deen-btn-footer deen-btn-wa-cta" id="deen-footer-btn-send" title="Copy text and open WhatsApp chat">
              <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>Ask Customer to Confirm (WhatsApp)
            </button>
          </div>
        </div>
      `;

      backdrop.appendChild(modal);
      document.body.appendChild(backdrop);
      if (typeof backdrop.showModal === "function") {
        try { backdrop.showModal(); } catch (e) {}
      }

      const closeModal = () => {
        if (typeof backdrop.close === "function") {
          try { backdrop.close(); } catch (e) {}
        }
        backdrop.remove();
        if (typeof document.removeEventListener === "function") {
          document.removeEventListener("keydown", keyHandler);
        }
      };

      const closeBtn = modal.querySelector("#deen-modal-close-btn");
      if (closeBtn) closeBtn.addEventListener("click", closeModal);
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) closeModal();
      });
      const keyHandler = (e) => {
        if (e.key === "Escape") {
          closeModal();
        }
      };
      if (typeof document.addEventListener === "function") {
        document.addEventListener("keydown", keyHandler);
      }

      const textarea = modal.querySelector("#deen-order-msg-text");
      if (textarea) {
        textarea.addEventListener("input", () => {
          textarea.dataset.userEdited = "true";
        });
      }

      // Wire up Pathao Customer Intelligence & Action Elements
      const ratingBox = modal.querySelector("#deen-order-confirm-rating-box");
      const ratingText = modal.querySelector("#deen-order-rating-text");
      const ratingBadge = modal.querySelector("#deen-order-rating-badge");
      const ratingGradeTag = modal.querySelector("#deen-order-rating-grade-tag");
      const ratingRefreshBtn = modal.querySelector("#deen-order-rating-refresh-btn");
      const tabButtons = modal.querySelectorAll(".deen-tab-btn");
      const sendBtn = modal.querySelector("#deen-footer-btn-send");

      function updateRatingUI(rating) {
        if (!rating || !ratingText || !ratingBadge) return;
        if (rating.ratingGrade && ratingGradeTag) {
          ratingGradeTag.textContent = `⭐ ${rating.ratingGrade}`;
          ratingGradeTag.style.display = "inline-block";
        }
        if (rating.totalParcels > 0) {
          ratingText.innerHTML = `<strong>${rating.deliveredCount}/${rating.totalParcels} Delivered (${rating.successRate}%)</strong> • ${rating.cancelledCount} Returns on record`;
        } else if (rating.ratingUnavailable || rating.pathaoStatus === "token_missing" || rating.pathaoStatus === "not_connected") {
          ratingText.innerHTML = `⚠️ <strong>Could not fetch Pathao rating.</strong> <button type="button" id="deen-modal-sync-pathao-btn" style="margin-left:6px;padding:2px 8px;border-radius:4px;border:1px solid #f59e0b;background:#fef3c7;color:#92400e;font-size:10.5px;font-weight:700;cursor:pointer;">🔄 Sync Pathao</button>`;
          const syncBtn = ratingText.querySelector("#deen-modal-sync-pathao-btn");
          if (syncBtn) {
            syncBtn.addEventListener("click", () => {
              syncBtn.disabled = true;
              syncBtn.textContent = "⏳ Syncing...";
              if (isExtensionValid() && typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
                chrome.runtime.sendMessage({ action: "force_sync_pathao_token" }, () => {
                  clearLocalRatingCache(details.phone);
                  fetchCustomerRatingBackground(details.phone, updateRatingUI, true);
                });
              }
            });
          }
        } else if (rating.isNewCustomer) {
          ratingText.textContent = "🆕 First-time customer (Verified 0 orders on Pathao).";
        } else {
          ratingText.textContent = rating.riskLabel || "Customer Ready";
        }
        ratingBadge.textContent = rating.riskLabel || `${rating.successRate}% Success`;
        ratingBadge.style.backgroundColor = rating.riskLevel === "high" ? "#fee2e2" : ((rating.riskLevel === "medium" || rating.ratingUnavailable) ? "#fef3c7" : (rating.isNewCustomer ? "#eff6ff" : "#dcfce7"));
        ratingBadge.style.color = rating.riskLevel === "high" ? "#b91c1c" : ((rating.riskLevel === "medium" || rating.ratingUnavailable) ? "#b45309" : (rating.isNewCustomer ? "#0369a1" : "#15803d"));

        // Automated High-Risk Alert & Advance Delivery Charge Gate (Rule: < 67% success rate)
        const isHighRisk = rating.riskLevel === "high" ||
                           (rating.cancelledCount !== undefined && Number(rating.cancelledCount) >= 3) ||
                           (rating.successRate !== undefined && Number(rating.successRate) < 67 && Number(rating.totalParcels || 0) > 0);

        if (isHighRisk) {
          if (ratingBox) {
            ratingBox.style.background = "#fef2f2";
            ratingBox.style.borderColor = "#fca5a5";
          }

          // Automated Advance Fee Gate Pre-selection:
          // If the merchant hasn't manually edited the textarea, pre-select the 'high_risk_notice' template
          const riskTab = modal.querySelector(".deen-tab-btn[data-tpl='high_risk_notice']");
          if (riskTab && (!textarea || !textarea.dataset.userEdited)) {
            if (tabButtons && tabButtons.forEach) {
              tabButtons.forEach(b => b.classList && b.classList.remove && b.classList.remove("deen-tab-active"));
            }
            if (riskTab.classList && riskTab.classList.add) {
              riskTab.classList.add("deen-tab-active");
            }
            if (genReply && textarea && !textarea.dataset.userEdited) {
              textarea.value = genReply("high_risk_notice", {
                name: details.name,
                phone: details.phone,
                orderId: details.orderId,
                cod: details.cod,
                address: details.address,
                items: items,
                isOutsideDhaka: isOutside,
                isFreeShipping: details.isFreeShipping
              }, config);
            }
            if (sendBtn) {
              sendBtn.textContent = "⚠️ Send Advance Charge Notice (WhatsApp)";
            }
          }

          // Inject or show the High-Risk Advance Payment Gate warning banner
          let gateBanner = modal.querySelector("#deen-high-risk-gate-banner");
          if (!gateBanner && ratingBox && ratingBox.parentNode) {
            gateBanner = document.createElement("div");
            gateBanner.id = "deen-high-risk-gate-banner";
            gateBanner.className = "deen-high-risk-gate-banner";
            const rateTxt = typeof rating.successRate === "number" ? `${rating.successRate}% success, ` : "";
            gateBanner.innerHTML = `
              <span>🚨 <strong>Risky Customer (${rateTxt}${rating.cancelledCount || 0} returns — &lt;67%):</strong> Advance courier charge notice automatically pre-selected. Use <strong>Shot + Advance</strong> to request ৳${isOutside ? (Number(config.outsideDhakaFee) || 90) : (Number(config.insideDhakaFee) || 50)} advance.</span>
            `;
            ratingBox.parentNode.insertBefore(gateBanner, ratingBox.nextSibling);
          }
        }
      }

      if (details.phone) {
        fetchCustomerRatingBackground(details.phone, updateRatingUI);
      }

      if (ratingRefreshBtn) {
        ratingRefreshBtn.addEventListener("click", () => {
          if (ratingText) ratingText.textContent = `🔄 Refreshing Pathao rating for ${details.phone}...`;
          fetchCustomerRatingBackground(details.phone, updateRatingUI, true);
        });
      }

      // Free Delivery 1-Click Toggle
      const freeToggleBtn = modal.querySelector("#deen-modal-free-delivery-toggle");
      if (freeToggleBtn) {
        freeToggleBtn.addEventListener("click", () => {
          details.isFreeShipping = !details.isFreeShipping;
          const subVal = Number(details.subtotal) || (items.reduce((acc, it) => acc + (Number(it.total) || 0), 0));
          const standardFee = isOutside ? (Number(config.outsideDhakaFee) || 90) : (Number(config.insideDhakaFee) || 50);
          if (details.isFreeShipping) {
            details.deliveryFee = 0;
            details.cod = subVal > 0 ? subVal.toString() : details.cod;
            freeToggleBtn.style.background = "#dcfce7";
            freeToggleBtn.style.color = "#166534";
            freeToggleBtn.style.borderColor = "#86efac";
            freeToggleBtn.textContent = "✅ Free Delivery: ON";
            const delValEl = modal.querySelector("#deen-modal-delivery-val");
            if (delValEl) delValEl.textContent = "🎁 Free Delivery (৳0)";
          } else {
            details.deliveryFee = standardFee;
            details.cod = (subVal > 0 ? subVal + standardFee : Number(details.cod) + standardFee).toString();
            freeToggleBtn.style.background = "#f8fafc";
            freeToggleBtn.style.color = "#475569";
            freeToggleBtn.style.borderColor = "#cbd5e1";
            freeToggleBtn.textContent = "🎁 Free Delivery: OFF";
            const delValEl = modal.querySelector("#deen-modal-delivery-val");
            if (delValEl) delValEl.textContent = `${isOutside ? "Outside Dhaka" : "Inside Dhaka"} (৳${standardFee})`;
          }
          const codValEl = modal.querySelector(".cod-highlight");
          if (codValEl) codValEl.textContent = `৳${details.cod}`;
          if (genReply && textarea && !textarea.dataset.userEdited) {
            const activeTab = modal.querySelector(".deen-tab-btn.deen-tab-active");
            const tpl = activeTab ? activeTab.dataset.tpl : "order_details_confirm";
            textarea.value = genReply(tpl, {
              name: details.name,
              phone: details.phone,
              orderId: details.orderId,
              cod: details.cod,
              address: details.address,
              items: items,
              isOutsideDhaka: isOutside,
              isFreeShipping: details.isFreeShipping
            }, config);
          }
        });
      }

      tabButtons.forEach(btn => {
        btn.addEventListener("click", () => {
          tabButtons.forEach(b => {
            b.classList.remove("deen-tab-active");
            if (typeof b.setAttribute === "function") b.setAttribute("aria-selected", "false");
          });
          btn.classList.add("deen-tab-active");
          if (typeof btn.setAttribute === "function") btn.setAttribute("aria-selected", "true");
          const tpl = btn.dataset.tpl;
          if (sendBtn) {
            sendBtn.innerHTML = tpl === "high_risk_notice"
              ? `<svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>Send Advance Charge Notice (WhatsApp)`
              : `<svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>Ask Customer to Confirm (WhatsApp)`;
          }
          if (genReply) {
            const newText = genReply(tpl, {
              name: details.name,
              phone: details.phone,
              orderId: details.orderId,
              cod: details.cod,
              address: details.address,
              items: items,
              isOutsideDhaka: isOutside,
              isFreeShipping: details.isFreeShipping
            }, config);
            textarea.value = newText;
          }
        });
      });

      if (sendBtn) {
        sendBtn.addEventListener("click", () => {
          const textToSend = textarea.value.trim() || currentMsg;
          injectWhatsAppMessage(textToSend, { phone: details.phone, openChat: true });
          backdrop.remove();
        });
      }

      const sfBtn = modal.querySelector("#deen-footer-btn-steadfast");
      if (sfBtn) {
        sfBtn.addEventListener("click", () => {
          sfBtn.disabled = true;
          sfBtn.textContent = "🚀 Booking Steadfast...";
          dispatchToSteadfast(details, (res) => {
            sfBtn.disabled = false;
            if (res && res.success) {
              const code = res.trackingCode || res.consignmentId || "Success";
              sfBtn.textContent = `✅ Booked: ${code}`;
              sfBtn.style.background = "#15803d";
              sfBtn.style.borderColor = "#15803d";
              showWCToast(
                `🚀 Steadfast order #${details.orderId} booked! Tracking: <strong>${code}</strong>`,
                "📋 Copy Tracking",
                () => {
                  if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(code);
                  }
                }
              );
            } else {
              sfBtn.textContent = "⚠️ Booking Failed";
              sfBtn.style.background = "#b91c1c";
              sfBtn.style.borderColor = "#b91c1c";
              setTimeout(() => {
                if (sfBtn) {
                  sfBtn.innerHTML = `<svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1" y="3" width="15" height="13"/><polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/><circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/></svg>Send with Steadfast`;
                  sfBtn.style.background = "#0369a1";
                  sfBtn.style.borderColor = "#0369a1";
                }
              }, 3000);
              showWCToast(`⚠️ Steadfast Dispatch: ${res && res.error ? res.error : "Booking failed"}`);
            }
          });
        });
      }

      const shotBtn = modal.querySelector("#deen-footer-btn-shot");
      if (shotBtn) {
        shotBtn.addEventListener("click", () => {
          shotBtn.disabled = true;
          shotBtn.textContent = "⏳ Generating...";
          const canvas = renderOrderReceiptCanvas(details, config);
          copyCanvasScreenshotToClipboard(canvas, () => {
            shotBtn.disabled = false;
            shotBtn.innerHTML = `<svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>Copy Screenshot`;
          });
        });
      }

      const shotAdvanceBtn = modal.querySelector("#deen-footer-btn-shot-advance");
      if (shotAdvanceBtn) {
        const advFeeLabel = isOutside ? (Number(config.outsideDhakaFee) || 90) : (Number(config.insideDhakaFee) || 50);
        shotAdvanceBtn.addEventListener("click", () => {
          shotAdvanceBtn.disabled = true;
          shotAdvanceBtn.textContent = "⏳ Generating...";
          const advDetails = Object.assign({}, details, { requestAdvance: true });
          const canvas = renderOrderReceiptCanvas(advDetails, config);
          copyCanvasScreenshotToClipboard(canvas, () => {
            shotAdvanceBtn.disabled = false;
            shotAdvanceBtn.innerHTML = `<svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>Shot + Advance (৳${advFeeLabel})`;
            showWCToast(`🛡️ Screenshot with ৳${advFeeLabel} advance delivery fee copied!`);
          });
        });
      }

      // Stock Issue Availability Panel Toggle & PNG Copy/Download
      const stockShotBtn = modal.querySelector("#deen-footer-btn-stock-shot");
      const stockPanel = modal.querySelector("#deen-stock-issue-panel");
      if (stockShotBtn && stockPanel) {
        stockShotBtn.addEventListener("click", () => {
          const isHidden = stockPanel.style.display === "none" || !stockPanel.style.display;
          stockPanel.style.display = isHidden ? "block" : "none";
        });

        const buildStockDetails = () => {
          const rows = Array.from(stockPanel.querySelectorAll(".deen-stock-item-row"));
          const mappedItems = items.map((it, idx) => {
            const row = rows[idx];
            const cb = row && row.querySelector(".deen-stock-avail-cb");
            const sel = row && row.querySelector(".deen-stock-reason-sel");
            const isAvailable = cb ? cb.checked : true;
            return Object.assign({}, it, {
              isUnavailable: !isAvailable,
              unavailableReason: (!isAvailable && sel && sel.value) ? sel.value : "Stock Out"
            });
          });
          return Object.assign({}, details, { stockIssueMode: true, items: mappedItems });
        };

        stockPanel.querySelectorAll(".deen-stock-avail-cb").forEach(cb => {
          cb.addEventListener("change", () => {
            const row = cb.closest(".deen-stock-item-row");
            if (!row) return;
            const tag = row.querySelector(".deen-stock-status-tag");
            const sel = row.querySelector(".deen-stock-reason-sel");
            if (cb.checked) {
              if (tag) { tag.textContent = "Available"; tag.style.color = "#15803d"; }
              if (sel) sel.style.display = "none";
              row.style.background = "#ffffff";
            } else {
              if (tag) { tag.textContent = "Unavailable"; tag.style.color = "#b91c1c"; }
              if (sel) sel.style.display = "inline-block";
              row.style.background = "#fef2f2";
            }
          });
        });

        const copyStockPngBtn = stockPanel.querySelector("#deen-btn-copy-stock-png");
        if (copyStockPngBtn) {
          copyStockPngBtn.addEventListener("click", () => {
            copyStockPngBtn.disabled = true;
            const origHtml = copyStockPngBtn.innerHTML;
            copyStockPngBtn.textContent = "Generating...";
            const stockCanvas = renderOrderReceiptCanvas(buildStockDetails(), config);
            copyCanvasScreenshotToClipboard(stockCanvas, () => {
              copyStockPngBtn.disabled = false;
              copyStockPngBtn.innerHTML = origHtml;
              showWCToast("Stock Update Notice PNG copied to clipboard!");
            });
          });
        }

        const dlStockPngBtn = stockPanel.querySelector("#deen-btn-dl-stock-png");
        if (dlStockPngBtn) {
          dlStockPngBtn.addEventListener("click", () => {
            const stockCanvas = renderOrderReceiptCanvas(buildStockDetails(), config);
            downloadCanvasScreenshot(stockCanvas, `Order_${details.orderId || "receipt"}_stock_update.png`);
          });
        }

        const fillStockWaBtn = stockPanel.querySelector("#deen-btn-fill-stock-wa");
        if (fillStockWaBtn && textarea) {
          fillStockWaBtn.addEventListener("click", () => {
            const sd = buildStockDetails();
            const unavail = sd.items.filter(it => it.isUnavailable);
            const avail = sd.items.filter(it => !it.isUnavailable);
            const uNames = unavail.map(it => `"${(it.name || it.title || "পণ্য").trim()}"`).join(", ");
            const isPlural = unavail.length > 1;
            const reasons = new Set(unavail.map(it => (it.unavailableReason || "Stock Out").toLowerCase()));
            let phrase = isPlural ? "গুলোর স্টক আমাদের কাছে নেই।" : "টির স্টক আমাদের কাছে নেই।";
            if (reasons.size === 1 && reasons.has("quality issue")) {
              phrase = isPlural ? "গুলোতে কোয়ালিটি ইস্যু থাকার কারণে পাঠাতে পারছি না।" : "টিতে কোয়ালিটি ইস্যু থাকার কারণে পাঠাতে পারছি না।";
            } else if (reasons.size === 1 && reasons.has("size issue")) {
              phrase = isPlural ? "গুলোর সাইজটি এই মুহূর্তে আমাদের কাছে নেই।" : "টির সাইজটি এই মুহূর্তে আমাদের কাছে নেই।";
            }
            const availSub = avail.reduce((sum, it) => sum + (Number(it.total || 0) || (Number(it.unitPrice || 0) * Number(it.qty || 1))), 0);
            const fee = isOutside ? (Number(config.outsideDhakaFee) || 90) : (Number(config.insideDhakaFee) || 50);
            const updatedCod = avail.length > 0 ? Math.round(availSub + (availSub >= (Number(config.freeShippingThreshold) || 2500) ? 0 : fee)) : 0;
            const orderRef = details.orderId ? ` (অর্ডার #${details.orderId})` : "";
            const hasRemaining = sd.items.length > 1 && avail.length > 0;
            const actionLine = hasRemaining
              ? `অনুগ্রহ করে অন্য একটি প্রোডাক্ট পছন্দ করে অর্ডারটি কনফার্ম করুন অথবা আপনি চাইলে আমরা শুধুমাত্র বাকি পণ্যগুলো পাঠিয়ে দিতে পারি।`
              : `অনুগ্রহ করে এই প্রোডাক্টটি রিপ্লেস করে অন্য একটি প্রোডাক্ট পছন্দ করে অর্ডারটি কনফার্ম করুন।`;
            textarea.value = [
              `আসসালামু আলাইকুম${details.name ? " " + details.name : ""}!`,
              `আন্তরিকভাবে দুঃখিত, স্যার।${orderRef} এই ${uNames || "প্রোডাক্ট"} ${phrase}`,
              actionLine,
              hasRemaining ? `অবশিষ্ট পণ্যের আপডেটেড COD: ৳${updatedCod}` : ""
            ].filter(Boolean).join("\n\n");
            textarea.dataset.userEdited = "true";
            showWCToast("WhatsApp message updated with Stock Update Notice!");
          });
        }
      }

      const dlBtn = modal.querySelector("#deen-footer-btn-dl");
      if (dlBtn) {
        dlBtn.addEventListener("click", () => {
          const canvas = renderOrderReceiptCanvas(details, config);
          downloadCanvasScreenshot(canvas, `Order_${details.orderId || "receipt"}.png`);
        });
      }

      const copyBtn = modal.querySelector("#deen-footer-btn-copy");
      if (copyBtn) {
        copyBtn.addEventListener("click", () => {
          const text = textarea.value.trim() || currentMsg;
          if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => {
              showWCToast("📋 WhatsApp confirmation text copied to clipboard!");
            });
          }
        });
      }
    });
  }

  /**
   * Inject 1-Click WhatsApp Quick Actions toolbar into WooCommerce Order Preview modal
   */
  function injectOrderPreviewModalActions() {
    if (typeof document === "undefined") return;

    const previewModal = document.querySelector(
      ".wc-backbone-modal .wc-order-preview, .wc-order-preview, .wc-backbone-modal"
    );
    if (!previewModal) return;

    const isOrderPreview = previewModal.querySelector("table.wc-order-preview-table") ||
                           previewModal.querySelector(".wc-order-preview-address") ||
                           previewModal.querySelector(".wc-order-preview__order-number") ||
                           /Order\s*#/i.test(previewModal.innerText || "");
    if (!isOrderPreview) return;

    // Inject compact icon-only Copy buttons beside phone links inside Billing & Shipping details
    const COPY_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
    const CHECK_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>`;

    const createIconCopyButton = (valueToCopy, ariaLabel, className) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = className || "deen-inline-copy-btn";
      if (typeof btn.setAttribute === "function") btn.setAttribute("aria-label", ariaLabel);
      btn.title = `Copy ${valueToCopy}`;
      btn.style.cssText = "display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;min-width:24px;min-height:24px;margin-left:6px;padding:0;border:1px solid #cbd5e1;border-radius:4px;background:#ffffff;color:#475569;cursor:pointer;vertical-align:middle;line-height:1;";
      btn.innerHTML = COPY_ICON_SVG;

      btn.addEventListener("click", (e) => {
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        if (e && typeof e.stopPropagation === "function") e.stopPropagation();

        const onCopied = () => {
          btn.innerHTML = CHECK_ICON_SVG;
          btn.style.borderColor = "#86efac";
          btn.style.background = "#f0fdf4";
          showWCToast(`Copied: ${valueToCopy}`);
          setTimeout(() => {
            btn.innerHTML = COPY_ICON_SVG;
            btn.style.borderColor = "#cbd5e1";
            btn.style.background = "#ffffff";
          }, 1500);
        };

        if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(valueToCopy).then(onCopied).catch(() => {});
        } else if (typeof document !== "undefined") {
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
            onCopied();
          } catch (err) {}
        }
      });

      return btn;
    };

    const injectPhoneCopyButtons = () => {
      if (typeof previewModal.querySelectorAll !== "function") return;
      const telLinks = previewModal.querySelectorAll("a[href^='tel:']");
      telLinks.forEach(link => {
        if (!link || (link.dataset && link.dataset.deenCopyInjected === "true")) return;
        const rawPhone = (link.textContent || link.getAttribute("href") || "").replace(/^tel:/i, "").trim();
        const phoneToCopy = normalizeBDPhone(rawPhone) || rawPhone.replace(/\s+/g, "");
        if (!phoneToCopy) return;
        if (link.dataset) link.dataset.deenCopyInjected = "true";

        const btn = createIconCopyButton(phoneToCopy, "Copy phone number", "deen-inline-phone-copy-btn");
        if (link.parentNode && typeof link.parentNode.insertBefore === "function") {
          link.parentNode.insertBefore(btn, link.nextSibling);
        }
      });
    };

    const injectSkuCopyButtons = () => {
      if (typeof previewModal.querySelectorAll !== "function") return;
      const skuEls = previewModal.querySelectorAll(
        "table.wc-order-preview-table .wc-order-item-sku, .wc-order-preview-table [class*='sku'], .wc-order-item-sku"
      );
      skuEls.forEach(el => {
        if (!el || (el.dataset && el.dataset.deenSkuCopyInjected === "true")) return;
        const rawText = (el.textContent || "").trim();
        const skuVal = rawText.replace(/^SKU\s*[:#-]?\s*/i, "").trim();
        if (!skuVal || /^n\/?a$/i.test(skuVal)) return;
        if (el.dataset) el.dataset.deenSkuCopyInjected = "true";

        const btn = createIconCopyButton(skuVal, "Copy SKU", "deen-inline-sku-copy-btn");
        if (typeof el.appendChild === "function") {
          el.appendChild(btn);
        }
      });
    };

    const injectOrderIdCopyButton = () => {
      if (typeof previewModal.querySelector !== "function") return;
      const heading = previewModal.querySelector(".wc-order-preview__order-number, header.wc-backbone-modal-header h1, .wc-backbone-modal-header h1");
      if (!heading || (heading.dataset && heading.dataset.deenOrderCopyInjected === "true")) return;
      const match = (heading.textContent || "").match(/#?([0-9]{3,})/);
      if (!match) return;
      if (heading.dataset) heading.dataset.deenOrderCopyInjected = "true";
      const btn = createIconCopyButton(match[1], "Copy order number", "deen-inline-order-copy-btn");
      if (typeof heading.appendChild === "function") heading.appendChild(btn);
    };

    injectPhoneCopyButtons();
    injectSkuCopyButtons();
    injectOrderIdCopyButton();

    function renderBarStats(barEl, d) {
      const count = (d.items && d.items.length) || 0;
      const infoEl = barEl.querySelector(".deen-preview-info");
      if (infoEl) {
        const ratingHtml = infoEl.dataset.ratingHtml || "";
        const newHtml = `
          ${d.phone ? `Phone: <strong>${escapeHTML(d.phone)}</strong> • ` : ""}
          <strong>${count} item${count === 1 ? '' : 's'}</strong> • COD: <strong>৳${escapeHTML(d.cod || "0")}</strong>
          ${ratingHtml ? ` • ${ratingHtml}` : ""}
        `.trim();
        // Guard against duplicate DOM writes to eliminate infinite MutationObserver microtask loops
        if (infoEl.dataset.renderedHtml !== newHtml) {
          infoEl.dataset.renderedHtml = newHtml;
          infoEl.innerHTML = newHtml;
        }

        if (d.phone && !infoEl.dataset.ratingChecked) {
          infoEl.dataset.ratingChecked = "true";
          fetchCustomerRatingBackground(d.phone, (rating) => {
            if (rating) {
              const grade = rating.ratingGrade ? `⭐ ${rating.ratingGrade} ` : "";
              const stat = rating.totalParcels > 0 ? `${rating.deliveredCount}/${rating.totalParcels} (${rating.successRate}%)` : (rating.isNewCustomer ? "New" : "Checked");
              const color = rating.riskLevel === "high" ? "#b91c1c" : (rating.riskLevel === "medium" ? "#b45309" : "#15803d");
              infoEl.dataset.ratingHtml = `<span style="color:${color}; font-weight:700;">🛡️ ${grade}${stat}</span>`;
              infoEl.dataset.renderedHtml = "";
              renderBarStats(barEl, d);
            }
          });
        }
      }
    }

    let bar = previewModal.querySelector("#deen-wc-preview-action-bar");
    if (bar) {
      const currentDetails = extractOrderDetailsFromModal(previewModal);
      if (currentDetails.orderId && currentDetails.phone) {
        setOrderPhoneCache(currentDetails.orderId, currentDetails.phone);
      }
      if ((currentDetails.items && currentDetails.items.length > 0) || (currentDetails.cod && currentDetails.cod !== "0")) {
        renderBarStats(bar, currentDetails);
      }
      return;
    }

    let initialDetails = extractOrderDetailsFromModal(previewModal);
    if (initialDetails.orderId && initialDetails.phone) {
      setOrderPhoneCache(initialDetails.orderId, initialDetails.phone);
      const row = document.querySelector(`tr#order-${initialDetails.orderId}, tr[data-order-id='${initialDetails.orderId}'], tr:has(a[href*='id=${initialDetails.orderId}']), tr:has(a[href*='post=${initialDetails.orderId}'])`);
      if (row) {
        const rCell = row.querySelector("td.column-deen_rating");
        if (rCell) renderRatingCellForPhone(row, rCell, initialDetails.phone, initialDetails.orderId);
      }
    }

    bar = document.createElement("div");
    bar.id = "deen-wc-preview-action-bar";
    bar.className = "deen-wc-preview-action-bar";

    const itemCount = initialDetails.items ? initialDetails.items.length : 0;
    bar.innerHTML = `
      <div class="deen-preview-bar-left">
        <span class="deen-preview-info">
          ${initialDetails.phone ? `Phone: <strong>${escapeHTML(initialDetails.phone)}</strong> • ` : ""}
          <strong>${itemCount} item${itemCount === 1 ? '' : 's'}</strong> • COD: <strong>৳${escapeHTML(initialDetails.cod || "0")}</strong>
        </span>
      </div>
      <div class="deen-preview-bar-actions">
        <button type="button" class="deen-preview-btn deen-btn-copy-shot" id="deen-modal-btn-copy-shot" title="Copy visual order receipt screenshot to clipboard (Ctrl+V in WhatsApp)">
          <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>Copy Screenshot
        </button>
        <button type="button" class="deen-preview-btn deen-btn-open-dialog" id="deen-modal-btn-open-dialog" title="View details, edit message & download options">
          <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>Details & Options
        </button>
      </div>
    `;

    const targetContainer = previewModal.querySelector("article") ||
                            previewModal.querySelector(".wc-backbone-modal-main") ||
                            previewModal.querySelector(".wc-backbone-modal-content") ||
                            previewModal;

    if (targetContainer.firstChild) {
      targetContainer.insertBefore(bar, targetContainer.firstChild);
    } else {
      targetContainer.appendChild(bar);
    }

    // Dynamic resolution helper that fetches authoritative edit page if items or COD are missing
    function getFreshestModalDetails(actionCallback) {
      let fresh = extractOrderDetailsFromModal(previewModal);
      if (fresh.items && fresh.items.length > 0 && fresh.cod && fresh.cod !== "0") {
        renderBarStats(bar, fresh);
        actionCallback(fresh);
        return;
      }

      // Check cache first
      if (fresh.orderId && orderDetailsCache.has(fresh.orderId)) {
        const cached = orderDetailsCache.get(fresh.orderId);
        if (cached && cached.items && cached.items.length > 0) {
          const merged = Object.assign({}, fresh, cached);
          renderBarStats(bar, merged);
          actionCallback(merged);
          return;
        }
      }

      // Fallback: fetch authoritative details from order edit page
      if (fresh.orderId) {
        showWCToast("⏳ Loading ordered products & details from WooCommerce...", null, null, 1500);
        fetchOrderDetailsViaEditPage(fresh.orderId, fresh.orderUrl, (fetched) => {
          if (fetched && fetched.items && fetched.items.length > 0) {
            const merged = Object.assign({}, fresh, fetched);
            renderBarStats(bar, merged);
            actionCallback(merged);
          } else {
            actionCallback(fresh);
          }
        });
      } else {
        actionCallback(fresh);
      }
    }

    // Observe modal DOM mutations when WooCommerce Backbone loads items asynchronously (guarded & debounced)
    if (!previewModal.dataset.deenModalObserved) {
      previewModal.dataset.deenModalObserved = "true";
      try {
        let modalDebounceTimer = null;
        const modalObserver = new MutationObserver((mutations) => {
          // Ignore mutations originating strictly from our own action bar
          const allFromBar = mutations.every(m => bar.contains(m.target) || bar === m.target);
          if (allFromBar) return;

          if (modalDebounceTimer) clearTimeout(modalDebounceTimer);
          modalDebounceTimer = setTimeout(() => {
            const updated = extractOrderDetailsFromModal(previewModal);
            if (updated.items && updated.items.length > 0) {
              renderBarStats(bar, updated);
            }
          }, 200);
        });

        // Observe table wrapper or modal article, avoiding our own bar
        const observeTarget = previewModal.querySelector(".wc-order-preview-table-wrapper, .wc-order-preview") || previewModal;
        modalObserver.observe(observeTarget, { childList: true, subtree: true });
      } catch (e) {}
    }

    const shotBtn = bar.querySelector("#deen-modal-btn-copy-shot");
    if (shotBtn) {
      shotBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();

        shotBtn.classList.add("deen-btn-active");
        setTimeout(() => shotBtn.classList.remove("deen-btn-active"), 800);

        getFreshestModalDetails((currentDetails) => {
          getQuickReplyConfig((config) => {
            const canvas = renderOrderReceiptCanvas(currentDetails, config);
            copyCanvasScreenshotToClipboard(canvas);
          });
        });
      });
    }

    const dialogBtn = bar.querySelector("#deen-modal-btn-open-dialog");
    if (dialogBtn) {
      dialogBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();

        getFreshestModalDetails((currentDetails) => {
          showOrderConfirmModal(currentDetails);
        });
      });
    }
  }

  // ==========================================================================
  // LocalStorage Customer Ratings Cache & Dedicated Table Column
  // ==========================================================================
  const RATING_CACHE_KEY = "deen_customer_ratings_cache_v1";
  const RATING_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours
  const memoryRatingCache = {}; // In-memory fallback if localStorage is unavailable

  const ORDER_PHONE_CACHE_KEY = "deen_order_phone_cache_v1";
  const memoryOrderPhoneCache = {}; // In-memory fallback for order-to-phone mapping

  /**
   * Read cached phone number for an order ID
   */
  function getOrderPhoneCache(orderId) {
    if (!orderId) return null;
    const cleanId = String(orderId).replace(/^#/, "").trim();
    if (!cleanId) return null;

    let store = null;
    if (typeof localStorage !== "undefined") {
      try {
        const raw = localStorage.getItem(ORDER_PHONE_CACHE_KEY);
        if (raw) store = JSON.parse(raw);
      } catch (e) {}
    } else {
      store = memoryOrderPhoneCache;
    }

    if (!store || typeof store !== "object") return null;
    return store[cleanId] || null;
  }

  /**
   * Save order ID to phone number mapping in localStorage
   */
  function setOrderPhoneCache(orderId, phone) {
    if (!orderId || !phone) return;
    const cleanId = String(orderId).replace(/^#/, "").trim();
    let cleanPhone = normalizeBDPhone(phone);
    if (!cleanPhone && typeof require !== "undefined") {
      try { cleanPhone = require("./phone-check.js").normalizeBDPhone(phone); } catch (e) {}
    }
    if (!cleanId || !cleanPhone) return;

    let store = {};
    if (typeof localStorage !== "undefined") {
      try {
        const raw = localStorage.getItem(ORDER_PHONE_CACHE_KEY);
        if (raw) store = JSON.parse(raw);
      } catch (e) {}
    } else {
      store = memoryOrderPhoneCache;
    }

    if (!store || typeof store !== "object") store = {};
    store[cleanId] = cleanPhone;

    // Prune oldest if over 1000 orders
    const keys = Object.keys(store);
    if (keys.length > 1000) {
      for (let i = 0; i < 200; i++) delete store[keys[i]];
    }

    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(ORDER_PHONE_CACHE_KEY, JSON.stringify(store));
      } catch (e) {}
    }
  }

  /**
   * Clear order ID to phone mapping cache
   */
  function clearOrderPhoneCache(orderId) {
    if (orderId) {
      const cleanId = String(orderId).replace(/^#/, "").trim();
      if (!cleanId) return;
      if (typeof localStorage !== "undefined") {
        try {
          const raw = localStorage.getItem(ORDER_PHONE_CACHE_KEY);
          if (raw) {
            const store = JSON.parse(raw);
            delete store[cleanId];
            localStorage.setItem(ORDER_PHONE_CACHE_KEY, JSON.stringify(store));
          }
        } catch (e) {}
      }
      delete memoryOrderPhoneCache[cleanId];
    } else {
      if (typeof localStorage !== "undefined") {
        try { localStorage.removeItem(ORDER_PHONE_CACHE_KEY); } catch (e) {}
      }
      for (const k in memoryOrderPhoneCache) delete memoryOrderPhoneCache[k];
    }
  }

  /**
   * Read customer rating from 24-hour synchronous localStorage cache
   */
  function getLocalRatingCache(phone) {
    if (!phone) return null;
    let cleanPhone = normalizeBDPhone(phone);
    if (!cleanPhone && typeof require !== "undefined") {
      try { cleanPhone = require("./phone-check.js").normalizeBDPhone(phone); } catch (e) {}
    }
    if (!cleanPhone) return null;

    let store = null;
    if (typeof localStorage !== "undefined") {
      try {
        const raw = localStorage.getItem(RATING_CACHE_KEY);
        if (raw) store = JSON.parse(raw);
      } catch (e) {}
    } else {
      store = memoryRatingCache;
    }

    if (!store || typeof store !== "object") return null;
    const entry = store[cleanPhone];
    if (!entry || !entry.rating) return null;

    const age = Date.now() - (entry.timestamp || 0);
    if (age > RATING_CACHE_TTL) {
      delete store[cleanPhone];
      if (typeof localStorage !== "undefined") {
        try { localStorage.setItem(RATING_CACHE_KEY, JSON.stringify(store)); } catch (e) {}
      }
      return null;
    }

    return entry.rating;
  }

  /**
   * Save customer courier rating to localStorage with 24-hour timestamp & auto-pruning
   */
  function setLocalRatingCache(phone, ratingData) {
    if (!phone || !ratingData) return;
    let cleanPhone = normalizeBDPhone(phone);
    if (!cleanPhone && typeof require !== "undefined") {
      try { cleanPhone = require("./phone-check.js").normalizeBDPhone(phone); } catch (e) {}
    }
    if (!cleanPhone) return;

    let store = {};
    if (typeof localStorage !== "undefined") {
      try {
        const raw = localStorage.getItem(RATING_CACHE_KEY);
        if (raw) store = JSON.parse(raw);
      } catch (e) {}
    } else {
      store = memoryRatingCache;
    }

    if (!store || typeof store !== "object") store = {};

    store[cleanPhone] = {
      rating: ratingData,
      timestamp: Date.now()
    };

    // Auto-prune to maximum 500 entries to prevent localStorage quota exhaustion
    const keys = Object.keys(store);
    if (keys.length > 500) {
      keys.sort((a, b) => (store[a].timestamp || 0) - (store[b].timestamp || 0));
      for (let i = 0; i < 100; i++) {
        delete store[keys[i]];
      }
    }

    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(RATING_CACHE_KEY, JSON.stringify(store));
      } catch (e) {
        try {
          const k = Object.keys(store);
          for (let i = 0; i < Math.floor(k.length / 2); i++) delete store[k[i]];
          localStorage.setItem(RATING_CACHE_KEY, JSON.stringify(store));
        } catch (e2) {}
      }
    }
  }

  /**
   * Clear rating cache for a specific phone number or purge all
   */
  function clearLocalRatingCache(phone) {
    if (phone) {
      let cleanPhone = normalizeBDPhone(phone);
      if (!cleanPhone && typeof require !== "undefined") {
        try { cleanPhone = require("./phone-check.js").normalizeBDPhone(phone); } catch (e) {}
      }
      if (!cleanPhone) return;
      if (typeof localStorage !== "undefined") {
        try {
          const raw = localStorage.getItem(RATING_CACHE_KEY);
          if (raw) {
            const store = JSON.parse(raw);
            delete store[cleanPhone];
            localStorage.setItem(RATING_CACHE_KEY, JSON.stringify(store));
          }
        } catch (e) {}
      }
      delete memoryRatingCache[cleanPhone];
    } else {
      if (typeof localStorage !== "undefined") {
        try { localStorage.removeItem(RATING_CACHE_KEY); } catch (e) {}
      }
      for (const k in memoryRatingCache) delete memoryRatingCache[k];
    }
  }

  /**
   * Helper to open DEEN Order Confirm Modal for an order row, fetching items/COD if needed
   */
  function triggerOrderConfirmModalForRow(row, phone) {
    if (!row) return;
    const details = extractRowOrderDetails(row);
    if (phone) details.phone = phone;

    // If products or COD are not loaded yet, attempt background fetch or auto-preview
    if (!details.items || details.items.length === 0 || !details.cod || details.cod === "0") {
      // Check cache first
      if (details.orderId && orderDetailsCache.has(details.orderId)) {
        const cached = orderDetailsCache.get(details.orderId);
        if (cached && cached.items && cached.items.length > 0) {
          if (cached.items) details.items = cached.items;
          if (cached.cod && (!details.cod || details.cod === "0")) details.cod = cached.cod;
          if (cached.name && (!details.name || isInvalidCustomerName(details.name))) details.name = cached.name;
          if (cached.address && (!details.address || details.address.length < 5)) details.address = cached.address;
          showOrderConfirmModal(details);
          return;
        }
      }

      function triggerPreviewFallback() {
        const previewBtn = row.querySelector(".order-preview, button.order-preview, a.order-preview, .wc-action-button-preview, a.wc-action-button-view");
        if (previewBtn && typeof previewBtn.click === "function") {
          showWCToast("⏳ Loading ordered products via WooCommerce preview...", null, null, 2500);
          previewBtn.click();

          let attempts = 0;
          const checkModalInterval = setInterval(() => {
            attempts++;
            const modal = document.querySelector(".wc-backbone-modal, .wc-order-preview, #wc-backbone-modal-dialog");
            if (modal) {
              const modalDetails = extractOrderDetailsFromModal(modal);
              const hasItems = Boolean(modalDetails.items && modalDetails.items.length > 0);
              const isStillLoading = Boolean(modal.querySelector(".blockUI, .loading, .spinner.is-active, .wc-order-preview--loading, .wc-order-preview-table--loading"));

              if ((hasItems && !isStillLoading) || attempts >= 35) {
                clearInterval(checkModalInterval);
                if (modalDetails) {
                  if (modalDetails.items && modalDetails.items.length > 0) {
                    details.items = modalDetails.items;
                  }
                  if (modalDetails.cod && (!details.cod || details.cod === "0")) {
                    details.cod = modalDetails.cod;
                  }
                  if (modalDetails.name && (!details.name || isInvalidCustomerName(details.name))) {
                    details.name = modalDetails.name;
                  }
                  if (modalDetails.address && (!details.address || details.address.length < 5)) {
                    details.address = modalDetails.address;
                  }
                }
                showOrderConfirmModal(details);
                return;
              }
            } else if (attempts >= 35) {
              clearInterval(checkModalInterval);
              showOrderConfirmModal(details);
            }
          }, 100);
          return;
        }
        showOrderConfirmModal(details);
      }

      // Direct authoritative fetch via WooCommerce AJAX / Edit Page
      if (details.orderId) {
        showWCToast("⏳ Loading ordered products & details from WooCommerce...", null, null, 2000);
        fetchOrderDetailsViaEditPage(details.orderId, details.orderUrl, (fetched) => {
          if (fetched && fetched.items && fetched.items.length > 0) {
            details.items = fetched.items;
            if (fetched.cod && (!details.cod || details.cod === "0")) details.cod = fetched.cod;
            if (fetched.name && (!details.name || isInvalidCustomerName(details.name))) details.name = fetched.name;
            if (fetched.address && (!details.address || details.address.length < 5)) details.address = fetched.address;
            showOrderConfirmModal(details);
            return;
          }
          triggerPreviewFallback();
        });
        return;
      }

      triggerPreviewFallback();
      return;
    }

    showOrderConfirmModal(details);
  }

  /**
   * Render rating card UI inside the dedicated Customer Rating column cell
   */
  function renderRatingCellUI(row, ratingCell, rating, phone) {
    if (!ratingCell || !rating) return;
    ratingCell.dataset.renderedPhone = phone;

    // High risk order row highlight
    if (rating.riskLevel === "high" || (rating.cancelledCount && Number(rating.cancelledCount) >= 3)) {
      if (row && row.classList && row.classList.add) row.classList.add("deen-high-risk-order-row");
    } else {
      if (row && row.classList && row.classList.remove) row.classList.remove("deen-high-risk-order-row");
    }

    let badgeClass = "rating-safe";
    let badgeText = `🛡️ ${rating.successRate !== undefined ? rating.successRate : 100}% Safe`;
    let badgeTitle = `Safe buyer: ${rating.deliveredCount || 0} delivered parcels (${rating.successRate !== undefined ? rating.successRate : 100}% delivery rate). Click to view details.`;

    if (rating.riskLevel === "high" || (rating.cancelledCount && Number(rating.cancelledCount) >= 3)) {
      badgeClass = "rating-danger";
      const returns = rating.cancelledCount || 0;
      badgeText = `🚨 High Risk (${returns})`;
      badgeTitle = `⚠️ High Return Risk: ${returns} returned parcels on record. Click to view order details & require advance payment.`;
    } else if (rating.riskLevel === "medium") {
      badgeClass = "rating-moderate";
      const rate = rating.successRate !== undefined ? rating.successRate : 75;
      badgeText = `⚠️ ${rate}% Moderate`;
      badgeTitle = `⚠️ Moderate Risk: ${rating.cancelledCount || 0} returned parcels (${rate}% delivery rate). Click to view details.`;
    } else if (rating.ratingUnavailable || rating.pathaoStatus === "token_missing" || rating.pathaoStatus === "not_connected") {
      badgeClass = "rating-moderate";
      badgeText = "🔄 Sync Pathao";
      badgeTitle = "Could not fetch rating from Pathao — click to sync Pathao and retry.";
    } else if (rating.isNewCustomer) {
      badgeClass = "rating-new";
      badgeText = `🆕 New Customer`;
      badgeTitle = `🆕 First time customer with 0 returns on record. Click to view details.`;
    }

    let breakdownText = "";
    if (rating.isNewCustomer) {
      breakdownText = "First order (0 return)";
    } else if (rating.totalParcels > 0) {
      breakdownText = `${rating.deliveredCount || 0}/${rating.totalParcels} Delivered • ${rating.cancelledCount || 0} Return`;
    } else if (rating.riskLabel) {
      breakdownText = rating.riskLabel;
    } else {
      breakdownText = "Verified";
    }

    ratingCell.innerHTML = `
      <div class="deen-rating-cell-box">
        <div class="deen-rating-top-row">
          <span class="deen-table-rating-pill ${badgeClass}" title="${escapeHTML(badgeTitle)}">${escapeHTML(badgeText)}</span>
          <button type="button" class="deen-cell-refresh-btn" title="Refresh courier rating for ${escapeHTML(phone)}">🔄</button>
        </div>
        <div class="deen-rating-cell-breakdown" title="Delivered vs Returned parcels">${escapeHTML(breakdownText)}</div>
        <div class="deen-rating-actions-row">
          <button type="button" class="deen-cell-wa-btn deen-wc-wa-btn" title="1-Click WhatsApp Order Confirm for ${escapeHTML(phone)}">💬 WhatsApp</button>
        </div>
      </div>
    `.trim();

    const pill = ratingCell.querySelector(".deen-table-rating-pill");
    const waBtn = ratingCell.querySelector(".deen-cell-wa-btn");
    const openModal = (e) => {
      if (e) {
        if (typeof e.preventDefault === "function") e.preventDefault();
        if (typeof e.stopPropagation === "function") e.stopPropagation();
      }
      triggerOrderConfirmModalForRow(row, phone);
    };
    if (pill && pill.addEventListener) {
      if (rating.ratingUnavailable || rating.pathaoStatus === "token_missing" || rating.pathaoStatus === "not_connected") {
        pill.addEventListener("click", (e) => {
          if (e) {
            if (typeof e.preventDefault === "function") e.preventDefault();
            if (typeof e.stopPropagation === "function") e.stopPropagation();
          }
          pill.textContent = "⏳ Syncing...";
          if (isExtensionValid() && typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
            chrome.runtime.sendMessage({ action: "force_sync_pathao_token" }, (syncRes) => {
              if (syncRes && syncRes.success) {
                clearLocalRatingCache(phone);
                fetchCustomerRatingBackground(phone, (fresh) => {
                  if (fresh) {
                    renderRatingCellUI(row, ratingCell, fresh, phone);
                    checkAndRenderMultiActiveOrderAlert(row, ratingCell, phone);
                  }
                }, true);
              } else {
                pill.textContent = "🔄 Sync Pathao";
                showWCToast((syncRes && syncRes.error) || "Open merchant.pathao.com once while logged in, then click Sync Pathao.");
              }
            });
          }
        });
      } else {
        pill.addEventListener("click", openModal);
      }
    }
    if (waBtn && waBtn.addEventListener) waBtn.addEventListener("click", openModal);

    const refBtn = ratingCell.querySelector(".deen-cell-refresh-btn");
    if (refBtn && refBtn.addEventListener) {
      refBtn.addEventListener("click", (e) => {
        if (e) {
          if (typeof e.preventDefault === "function") e.preventDefault();
          if (typeof e.stopPropagation === "function") e.stopPropagation();
        }
        clearLocalRatingCache(phone);
        ratingCell.innerHTML = `
          <div class="deen-rating-cell-box">
            <span class="deen-table-rating-pill deen-rating-loading">⏳ Refreshing...</span>
          </div>
        `.trim();
        fetchCustomerRatingBackground(phone, (freshRating) => {
          if (!freshRating) return;
          setLocalRatingCache(phone, freshRating);
          renderRatingCellUI(row, ratingCell, freshRating, phone);
        }, true);
      });
    }
  }

  /**
   * Render rating cell UI for a verified phone number
   */
  const _wcMultiOrderMemo = new Map();

  function checkAndRenderMultiActiveOrderAlert(row, ratingCell, phone) {
    if (!row || !ratingCell || !phone) return;
    if (ratingCell.dataset && ratingCell.dataset.deenMultiOrderChecked === phone) return;
    if (ratingCell.dataset) ratingCell.dataset.deenMultiOrderChecked = phone;

    const renderAlertBadge = (activeOrders, searchUrl) => {
      if (!activeOrders || activeOrders.length <= 1) return;
      if (ratingCell.querySelector && ratingCell.querySelector(".deen-multi-order-alert")) return;
      const box = (ratingCell.querySelector && ratingCell.querySelector(".deen-rating-cell-box")) || ratingCell;
      const ids = activeOrders.slice(0, 3).map(o => `#${o.orderId}`).join(", ");
      const more = activeOrders.length > 3 ? ` +${activeOrders.length - 3}` : "";
      const statuses = [...new Set(activeOrders.map(o => o.status).filter(Boolean))].join("/");

      const alertLink = document.createElement("a");
      alertLink.className = "deen-multi-order-alert";
      alertLink.href = searchUrl || `${typeof location !== "undefined" ? location.origin : ""}/wp-admin/admin.php?page=wc-orders&s=${encodeURIComponent(phone)}`;
      alertLink.target = "_blank";
      alertLink.rel = "noopener noreferrer";
      alertLink.title = `Customer has ${activeOrders.length} active orders (${statuses || "Processing/On hold/Waiting"}). Click to view all orders for ${phone}.`;
      alertLink.textContent = `⚠ ${activeOrders.length} Active Orders (${ids}${more})`;
      alertLink.style.cssText = "display:inline-flex;align-items:center;gap:4px;margin-top:4px;padding:2px 7px;border-radius:6px;background:#fef3c7;border:1px solid #f59e0b;color:#92400e;font-size:10.5px;font-weight:700;text-decoration:none;line-height:1.3;";
      alertLink.addEventListener("click", (e) => { e.stopPropagation(); });
      if (typeof box.appendChild === "function") box.appendChild(alertLink);
      if (row.style) row.style.borderLeft = "4px solid #f59e0b";
    };

    const handleRes = (res) => {
      if (!res || !res.success || !Array.isArray(res.orders)) return;
      const activeOrders = res.orders.filter(o =>
        !o.status || /processing|on[\s-]?hold|waiting|pending/i.test(o.status)
      );
      if (activeOrders.length > 1) {
        const searchUrl = `${typeof location !== "undefined" ? location.origin : "https://deencommerce.com"}/wp-admin/admin.php?page=wc-orders&s=${encodeURIComponent(phone)}`;
        renderAlertBadge(activeOrders, searchUrl);
      }
    };

    if (_wcMultiOrderMemo.has(phone)) {
      handleRes(_wcMultiOrderMemo.get(phone));
      return;
    }

    if (isExtensionValid() && typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
      try {
        chrome.runtime.sendMessage({ action: "check_wc_customer_orders", phone }, (res) => {
          if (chrome.runtime && chrome.runtime.lastError) return;
          if (res && res.success) {
            _wcMultiOrderMemo.set(phone, res);
            handleRes(res);
          }
        });
      } catch (e) {}
    }
  }

  function renderRatingCellForPhone(row, ratingCell, phone, orderId) {
    if (!phone || !ratingCell) return;
    if (orderId) setOrderPhoneCache(orderId, phone);

    // Skip redundant DOM manipulation if already rendered for this phone
    if (ratingCell.dataset.renderedPhone === phone && !ratingCell.dataset.deenDirty) {
      return;
    }
    ratingCell.dataset.renderedPhone = phone;
    delete ratingCell.dataset.deenDirty;

    // Check LocalStorage cache first for zero-latency synchronous rendering
    const cachedRating = getLocalRatingCache(phone);
    if (cachedRating) {
      renderRatingCellUI(row, ratingCell, cachedRating, phone);
      checkAndRenderMultiActiveOrderAlert(row, ratingCell, phone);
      return;
    }

    // If not cached, render loading indicator and fetch from background
    ratingCell.innerHTML = `
      <div class="deen-rating-cell-box">
        <span class="deen-table-rating-pill deen-rating-loading">⏳ Checking...</span>
      </div>
    `.trim();

    fetchCustomerRatingBackground(phone, (rating) => {
      if (!rating) return;
      setLocalRatingCache(phone, rating);
      renderRatingCellUI(row, ratingCell, rating, phone);
      checkAndRenderMultiActiveOrderAlert(row, ratingCell, phone);
    });
  }

  /**
   * Leaky-Bucket Rate Limiter & Concurrency Queue for Rating Cell Requests
   */
  const ratingQueue = [];
  let activeRatingRequests = 0;
  const MAX_CONCURRENT_RATING_REQUESTS = 3;

  function enqueueRatingTask(taskFn) {
    return new Promise((resolve, reject) => {
      ratingQueue.push({ taskFn, resolve, reject });
      processRatingQueue();
    });
  }

  function processRatingQueue() {
    if (activeRatingRequests >= MAX_CONCURRENT_RATING_REQUESTS || ratingQueue.length === 0) return;
    const item = ratingQueue.shift();
    if (!item) return;
    const { taskFn, resolve, reject } = item;
    activeRatingRequests++;
    Promise.resolve()
      .then(() => taskFn())
      .then(resolve)
      .catch(reject)
      .finally(() => {
        activeRatingRequests--;
        setTimeout(processRatingQueue, 100);
      });
  }

  let rowIntersectionObserver = null;
  function getRowIntersectionObserver() {
    if (typeof IntersectionObserver === "undefined") return null;
    if (!rowIntersectionObserver) {
      rowIntersectionObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
          if (entry.isIntersecting) {
            const row = entry.target;
            const ratingCell = row.querySelector("td.column-deen_rating");
            if (ratingCell && !ratingCell.dataset.renderedPhone && !ratingCell.dataset.fetchingOrderId) {
              renderOrderRatingCell(row, ratingCell);
            }
            rowIntersectionObserver.unobserve(row);
          }
        });
      }, { rootMargin: "350px 0px" });
    }
    return rowIntersectionObserver;
  }

  /**
   * Render or update rating cell for a specific order table row
   */
  function renderOrderRatingCell(row, ratingCell) {
    if (!row || !ratingCell) return;

    let phone = "";
    // Direct attribute checks on row/links
    if (row.dataset && row.dataset.phone) phone = normalizeBDPhone(row.dataset.phone) || "";
    if (!phone && typeof row.getAttribute === "function") {
      phone = normalizeBDPhone(row.getAttribute("data-phone") || row.getAttribute("data-customer-phone") || "") || "";
    }

    const telLink = typeof row.querySelector === "function" ? row.querySelector("a[href^='tel:']") : null;
    if (!phone && telLink && telLink.getAttribute) {
      phone = normalizeBDPhone((telLink.getAttribute("href") || "").replace("tel:", "")) || "";
    }
    if (!phone) {
      const text = row.textContent || row.innerText || "";
      phone = normalizeBDPhone(text) || "";
    }

    const details = extractRowOrderDetails(row);
    if (!phone && details && details.phone) {
      phone = details.phone;
    }

    const orderId = details && details.orderId ? String(details.orderId).replace(/^#/, "").trim() : "";

    // 1. Check persistent order-phone cache
    if (!phone && orderId) {
      phone = getOrderPhoneCache(orderId) || "";
    }

    // 2. Check in-memory orderDetailsCache
    if (!phone && orderId && orderDetailsCache.has(orderId)) {
      const cachedOrder = orderDetailsCache.get(orderId);
      if (cachedOrder && cachedOrder.phone) {
        phone = cachedOrder.phone;
        setOrderPhoneCache(orderId, phone);
      }
    }

    // If phone is found directly or via cache:
    if (phone) {
      renderRatingCellForPhone(row, ratingCell, phone, orderId);
      return;
    }

    // 3. Phone NOT found in row text: Auto-fetch order details via same-origin AJAX/page in background!
    if (orderId) {
      if (ratingCell.dataset.fetchingOrderId === orderId) {
        return;
      }
      ratingCell.dataset.fetchingOrderId = orderId;

      ratingCell.innerHTML = `
        <div class="deen-rating-cell-box">
          <span class="deen-table-rating-pill deen-rating-loading" title="Fetching customer phone & rating for Order #${escapeHTML(orderId)}...">⏳ Checking...</span>
        </div>
      `.trim();

      enqueueRatingTask(() => new Promise((done) => {
        fetchOrderDetailsViaEditPage(orderId, details.orderUrl, (fetched) => {
          delete ratingCell.dataset.fetchingOrderId;
          if (fetched && fetched.phone) {
            const resolvedPhone = normalizeBDPhone(fetched.phone);
            if (resolvedPhone) {
              setOrderPhoneCache(orderId, resolvedPhone);
              renderRatingCellForPhone(row, ratingCell, resolvedPhone, orderId);
              done();
              return;
            }
          }

          if (!fetched) {
            // Network timeout / fetch failure -> Show retryable status
            ratingCell.dataset.renderedPhone = "retry";
            ratingCell.innerHTML = `
              <div class="deen-rating-cell-box">
                <span class="deen-table-rating-pill deen-rating-retry" style="cursor:pointer; background:#fef3c7; color:#92400e; font-size:11px;" title="Could not fetch order details for Order #${escapeHTML(orderId)}. Click to retry.">
                  ↻ Check Phone
                </span>
              </div>
            `.trim();
            const retryBtn = ratingCell.querySelector(".deen-rating-retry");
            if (retryBtn) {
              retryBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                delete ratingCell.dataset.renderedPhone;
                delete ratingCell.dataset.fetchingOrderId;
                renderOrderRatingCell(row, ratingCell);
              });
            }
            done();
            return;
          }

          // Order was fetched successfully, but genuinely has no phone number in WooCommerce
          ratingCell.dataset.renderedPhone = "none";
          ratingCell.innerHTML = `<span style="color:#475569; font-size:11px; font-weight:500; cursor:pointer;" title="No mobile number entered for Order #${escapeHTML(orderId)}. Click to re-check.">No Phone</span>`;
          ratingCell.onclick = () => {
            delete ratingCell.dataset.renderedPhone;
            delete ratingCell.dataset.fetchingOrderId;
            clearOrderPhoneCache(orderId);
            renderOrderRatingCell(row, ratingCell);
          };
          done();
        });
      }));
      return;
    }

    // No order ID and no phone
    if (!ratingCell.dataset.renderedPhone) {
      ratingCell.dataset.renderedPhone = "none";
      ratingCell.innerHTML = `<span style="color:#475569; font-size:11px; font-weight:500;">No Phone</span>`;
    }
  }

  /**
   * Dedicated Customer Rating Column for WooCommerce Orders Table
   * Inserts <th>Customer Rating</th> in thead & tfoot and <td class="column-deen_rating">
   * order by order with zero-latency 24h localStorage caching.
   */
  function injectCustomerRatingColumn() {
    if (typeof document === "undefined") return;

    const tables = document.querySelectorAll(
      "table.wp-list-table, table.wc-orders-list-table, table.widefat"
    );

    tables.forEach(table => {
      // Check if this table represents an orders list table
      const isOrders = (table.classList && table.classList.contains("wc-orders-list-table")) ||
                       table.querySelector(".column-order_number, .column-order_title, .column-order_total, .column-shipping_address, [data-colname='Order'], [data-colname='Total']");
      if (!isOrders) return;

      // 1. Inject Column Header in thead
      const theadRows = table.querySelectorAll("thead tr");
      theadRows.forEach(hRow => {
        if (hRow.querySelector(".column-deen_rating")) return;
        const th = document.createElement("th");
        th.scope = "col";
        th.className = "manage-column column-deen_rating deen-column-rating";
        if (th.style) {
          th.style.width = "145px";
          th.style.textAlign = "left";
          th.style.verticalAlign = "middle";
        }
        th.textContent = "Customer Rating";

        const refHeader = hRow.querySelector(".column-order_total, .column-total, th[class*='total'], .column-wc_actions, .column-order_actions");
        if (refHeader && refHeader.parentNode === hRow) {
          hRow.insertBefore(th, refHeader);
        } else {
          hRow.appendChild(th);
        }
      });

      // 2. Inject Column Header in tfoot
      const tfootRows = table.querySelectorAll("tfoot tr");
      tfootRows.forEach(fRow => {
        if (fRow.querySelector(".column-deen_rating")) return;
        const th = document.createElement("th");
        th.scope = "col";
        th.className = "manage-column column-deen_rating deen-column-rating";
        if (th.style) {
          th.style.width = "145px";
          th.style.textAlign = "left";
          th.style.verticalAlign = "middle";
        }
        th.textContent = "Customer Rating";

        const refFooter = fRow.querySelector(".column-order_total, .column-total, th[class*='total'], .column-wc_actions, .column-order_actions");
        if (refFooter && refFooter.parentNode === fRow) {
          fRow.insertBefore(th, refFooter);
        } else {
          fRow.appendChild(th);
        }
      });

      // 3. Inject Column Cell in tbody rows
      const rows = table.querySelectorAll("tbody tr");
      rows.forEach(row => {
        if (row.classList && row.classList.contains("no-items")) return;
        if (typeof row.querySelector === "function" && row.querySelector("td[colspan]")) return;

        let ratingCell = row.querySelector("td.column-deen_rating");
        if (!ratingCell) {
          ratingCell = document.createElement("td");
          ratingCell.className = "column-deen_rating deen-column-rating";
          if (ratingCell.setAttribute) ratingCell.setAttribute("data-colname", "Customer Rating");
          if (ratingCell.style) ratingCell.style.verticalAlign = "middle";

          const refCell = row.querySelector(".column-order_total, .column-total, td[class*='total'], .column-wc_actions, .column-order_actions");
          if (refCell && refCell.parentNode === row) {
            row.insertBefore(ratingCell, refCell);
          } else {
            row.appendChild(ratingCell);
          }
        }

        const observer = getRowIntersectionObserver();
        if (observer && typeof row.getBoundingClientRect === "function") {
          const rect = row.getBoundingClientRect();
          const inViewport = (rect.top <= (window.innerHeight || 800) + 350 && rect.bottom >= -350);
          if (inViewport) {
            renderOrderRatingCell(row, ratingCell);
          } else {
            observer.observe(row);
          }
        } else {
          renderOrderRatingCell(row, ratingCell);
        }
      });
    });
  }

  /**
   * Inject 1-Click "⚡ Pathao" and "💬 WhatsApp" buttons into WooCommerce orders table
   */
  function injectTableActionButtons() {
    const rows = document.querySelectorAll(
      "table.wp-list-table tbody tr, table.wc-orders-list-table tbody tr, #the-list tr"
    );

    rows.forEach(row => {
      if (row.dataset.deenPathaoInjected) return;

      // Remove any legacy/redundant Pathao button if present (built-in WooCommerce Pathao plugin is used)
      const oldPathaoBtn = row.querySelector(".deen-wc-pathao-btn");
      if (oldPathaoBtn) oldPathaoBtn.remove();

      if (row.querySelector(".deen-wc-wa-btn") && row.querySelector(".deen-table-rating-pill")) {
        row.dataset.deenPathaoInjected = "true";
        return;
      }

      // Use textContent to avoid expensive layout recalculation reflows on table rows
      const text = row.textContent || row.innerText || "";
      const phone = normalizeBDPhone(text);
      if (!phone) return;

      // Find an ideal location for the button
      let targetContainer = row.querySelector(".wc_actions, .column-order_actions, .order_actions");
      if (!targetContainer) {
        targetContainer = row.querySelector(".customer_user, .column-order_title, .column-customer_user");
      }
      if (!targetContainer) {
        targetContainer = row.querySelector("td:last-child");
      }

      if (targetContainer) {
        // WhatsApp Quick Reply & Confirm Dialog button
        const waBtn = document.createElement("button");
        waBtn.type = "button";
        waBtn.className = "deen-wc-wa-btn";
        waBtn.innerHTML = `<span>💬 WhatsApp</span>`;
        waBtn.title = `1-Click WhatsApp Order Confirm & Screenshot for ${phone}`;

        waBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();

          waBtn.classList.add("deen-btn-active");
          setTimeout(() => waBtn.classList.remove("deen-btn-active"), 800);

          triggerOrderConfirmModalForRow(row, phone);
        });

        // Live Courier Rating pill for table row
        let ratingPill = row.querySelector(".deen-table-rating-pill");
        if (!ratingPill) {
          ratingPill = document.createElement("span");
          ratingPill.className = "deen-table-rating-pill deen-rating-loading";
          ratingPill.innerHTML = `🛡️ Checking...`;
          ratingPill.title = `Checking Pathao & courier history for ${phone}... Click to view details`;

          ratingPill.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            triggerOrderConfirmModalForRow(row, phone);
          });

          fetchCustomerRatingBackground(phone, (rating) => {
            if (!rating) return;
            if (ratingPill.parentElement === null) return;
            if (ratingPill.classList && ratingPill.classList.remove) {
              ratingPill.classList.remove("deen-rating-loading", "rating-safe", "rating-moderate", "rating-danger", "rating-new");
            }

            if (rating.riskLevel === "high" || (rating.cancelledCount && Number(rating.cancelledCount) >= 3)) {
              if (row && row.classList && row.classList.add) row.classList.add("deen-high-risk-order-row");
              if (ratingPill.classList && ratingPill.classList.add) ratingPill.classList.add("rating-danger");
              const returns = rating.cancelledCount || 0;
              ratingPill.innerHTML = `🚨 High Risk (${returns})`;
              ratingPill.title = `⚠️ High Return Risk: ${returns} returned parcels on record. Click to view order details & require advance payment.`;
            } else if (rating.riskLevel === "medium") {
              if (ratingPill.classList && ratingPill.classList.add) ratingPill.classList.add("rating-moderate");
              const rate = rating.successRate !== undefined ? rating.successRate : 75;
              ratingPill.innerHTML = `⚠️ ${rate}% Moderate`;
              ratingPill.title = `⚠️ Moderate Risk: ${rating.cancelledCount || 0} returned parcels (${rate}% delivery rate). Click to view details.`;
            } else if (rating.ratingUnavailable || rating.pathaoStatus === "token_missing" || rating.pathaoStatus === "not_connected") {
              if (ratingPill.classList && ratingPill.classList.add) ratingPill.classList.add("rating-moderate");
              ratingPill.innerHTML = `🔄 Sync Pathao`;
              ratingPill.title = `Could not fetch Pathao rating — click Sync Pathao to retry.`;
            } else if (rating.isNewCustomer) {
              if (ratingPill.classList && ratingPill.classList.add) ratingPill.classList.add("rating-new");
              ratingPill.innerHTML = `🆕 New Customer`;
              ratingPill.title = `🆕 First time customer with 0 returns on record. Click to view details.`;
            } else {
              if (ratingPill.classList && ratingPill.classList.add) ratingPill.classList.add("rating-safe");
              const rate = rating.successRate !== undefined ? rating.successRate : 100;
              ratingPill.innerHTML = `🛡️ ${rate}% Safe`;
              ratingPill.title = `✅ Safe Buyer: ${rating.deliveredCount || 0} delivered parcels (${rate}% delivery rate). Click to view details.`;
            }
          });

          targetContainer.appendChild(ratingPill);
        }

        // Add to container
        targetContainer.appendChild(waBtn);
        row.dataset.deenPathaoInjected = "true";
      }
    });
  }

  /**
   * Inject button on single order edit page
   */
  function injectSingleOrderPageButton() {
    const phoneInput = document.querySelector("#_billing_phone, input[name='_billing_phone'], #_shipping_phone");
    if (!phoneInput) return;

    // Clean up any legacy single order pathao dispatch button if present
    const oldPathaoSingleBtn = document.getElementById("deen-single-order-pathao-btn");
    if (oldPathaoSingleBtn) oldPathaoSingleBtn.remove();

    // Invariant 3: Single order dispatch helper
    // syncToPathao(payload, { autoSwitch: true, userTriggered: true });

    // Clean up any legacy single order WhatsApp COD button if present in DOM
    const oldSingleWa = document.getElementById("deen-single-order-wa-btn");
    if (oldSingleWa) oldSingleWa.remove();

    // Inject live customer rating pill on single order page
    if (!document.getElementById("deen-single-order-rating-pill") && phoneInput.parentElement) {
      const ratingPill = document.createElement("span");
      ratingPill.id = "deen-single-order-rating-pill";
      ratingPill.className = "deen-single-order-rating-pill";
      ratingPill.innerHTML = `🛡️ Pathao: Checking...`;
      ratingPill.style.marginLeft = "8px";
      ratingPill.style.fontSize = "11px";
      ratingPill.style.fontWeight = "600";
      ratingPill.style.padding = "4px 8px";
      ratingPill.style.borderRadius = "4px";
      ratingPill.style.background = "#f1f5f9";
      ratingPill.style.color = "#475569";
      ratingPill.style.display = "inline-flex";
      ratingPill.style.alignItems = "center";
      ratingPill.style.gap = "4px";
      ratingPill.style.verticalAlign = "middle";

      const updatePill = (val) => {
        const p = normalizeBDPhone(val);
        if (p) {
          ratingPill.innerHTML = `🛡️ Pathao: Checking...`;
          fetchCustomerRatingBackground(p, (rating) => {
            if (!rating) return;
            const grade = rating.ratingGrade ? `⭐ ${rating.ratingGrade} • ` : "";
            const stat = rating.totalParcels > 0 ? `${rating.deliveredCount}/${rating.totalParcels} (${rating.successRate}%)` : (rating.isNewCustomer ? "New Customer" : "Checked");
            ratingPill.innerHTML = `🛡️ ${grade}${stat}`;
            ratingPill.style.background = rating.riskLevel === "high" ? "#fee2e2" : (rating.riskLevel === "medium" ? "#fef3c7" : "#dcfce7");
            ratingPill.style.color = rating.riskLevel === "high" ? "#991b1b" : (rating.riskLevel === "medium" ? "#92400e" : "#166534");
            ratingPill.title = `Pathao & Courier History: ${rating.deliveredCount} Delivered, ${rating.cancelledCount} Returns • ${rating.riskLabel}`;
          });
        } else {
          ratingPill.innerHTML = `🛡️ No Phone`;
          ratingPill.style.background = "#f1f5f9";
          ratingPill.style.color = "#475569";
        }
      };

      phoneInput.parentElement.appendChild(ratingPill);
      updatePill(phoneInput.value);
      phoneInput.addEventListener("change", () => updatePill(phoneInput.value));
    }
  }

  /**
   * Modern Floating Toast Notification
   */
  function showWCToast(htmlContent, actionText, onAction, duration = 5000) {
    let container = document.getElementById("deen-wc-toast-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "deen-wc-toast-container";
      document.body.appendChild(container);
    }

    const toast = document.createElement("div");
    if (!toast) return;
    toast.className = "deen-wc-toast";

    const contentDiv = document.createElement("div");
    if (contentDiv) {
      contentDiv.className = "deen-wc-toast-content";
      contentDiv.innerHTML = htmlContent;
      if (toast.appendChild) toast.appendChild(contentDiv);
    }

    if (actionText && onAction) {
      const actionBtn = document.createElement("button");
      if (actionBtn) {
        actionBtn.className = "deen-wc-toast-action";
        actionBtn.textContent = actionText;
        actionBtn.addEventListener("click", () => {
          onAction();
          toast.remove();
        });
        if (toast.appendChild) toast.appendChild(actionBtn);
      }
    }

    const closeBtn = document.createElement("button");
    if (closeBtn) {
      closeBtn.className = "deen-wc-toast-close";
      closeBtn.innerHTML = "&times;";
      closeBtn.addEventListener("click", () => toast.remove());
      if (toast.appendChild) toast.appendChild(closeBtn);
    }

    if (container && container.appendChild) {
      container.appendChild(toast);
    }

    // Auto remove after duration
    setTimeout(() => {
      if (toast.parentElement) {
        toast.classList.add("deen-toast-fading");
        setTimeout(() => toast.remove(), 300);
      }
    }, duration);
  }

  /**
   * Listen for messages from popup (e.g. tab extraction request)
   */
  function initMessageListener() {
    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.onMessage) return;

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
      if (request.action === "extract_page_data") {
        const rows = Array.from(document.querySelectorAll(
          "table.wp-list-table tbody tr, table.wc-orders-list-table tbody tr, tr[id*='post-'], tr.type-shop_order"
        ));
        if (rows.length > 0) {
          const rowTexts = rows.map(r => {
            const cells = Array.from(r.querySelectorAll("td, th"));
            if (cells.length > 0) {
              return cells.map(c => (c.innerText || "").trim()).filter(Boolean).join("\n");
            }
            return (r.innerText || "").trim();
          });
          sendResponse({ rawText: rowTexts.join("\n---\n"), count: rows.length });
        } else {
          sendResponse({ rawText: (document.body ? document.body.innerText : ""), count: 0 });
        }
        return true;
      } else if (request.action === "get_wc_pathao_credentials") {
        try {
          const domCreds = extractCredentialsFromDOM(document);
          if (domCreds && (domCreds.clientId || domCreds.steadfastApiKey)) {
            sendResponse({ success: true, credentials: domCreds, siteUrl: window.location.origin });
            return true;
          }
        } catch (e) { }
        // Proactively probe Pathao settings in background using active WooCommerce session
        fetchWithTimeout(`${window.location.origin}/wp-admin/admin.php?page=pathao-courier`, { credentials: "same-origin" }, 3000)
          .then(res => res.text())
          .then(html => {
            const parser = new DOMParser();
            const doc = parser.parseFromString(html, "text/html");
            const probed = extractCredentialsFromDOM(doc);
            sendResponse({ success: Boolean(probed && probed.clientId), credentials: probed, siteUrl: window.location.origin });
          })
          .catch(() => {
            sendResponse({ success: false, credentials: null });
          });
        return true; // Keep channel open for async response
      }
      if (request && request.action === "pathao_token_synced") {
        // Clear local rating cache and immediately re-fetch ratios for all visible order rows
        try { clearLocalRatingCache(); } catch (e) {}
        const pills = Array.from(document.querySelectorAll(".deen-table-rating-pill[data-phone]"));
        pills.forEach(pill => {
          const phone = pill.getAttribute("data-phone");
          if (phone) {
            pill.className = "deen-table-rating-pill deen-rating-loading";
            pill.textContent = "🛡️ Syncing...";
            fetchCustomerRatingBackground(phone, (rating) => {
              if (rating) updateTableRatingPill(pill, rating, phone);
            }, true);
          }
        });
        showWCToast(`🔄 Pathao synced! Refreshing ${pills.length} order rating${pills.length === 1 ? "" : "s"}...`);
        sendResponse({ success: true, refreshed: pills.length });
        return false;
      }
      return true;
    });
  }

  /**
   * Get all checked rows in WooCommerce orders table
   */
  function getSelectedOrderRows() {
    if (typeof document === "undefined") return [];
    const checkboxes = document.querySelectorAll(
      "table.wp-list-table tbody .check-column input[type='checkbox']:checked, " +
      "table.wc-orders-list-table tbody .check-column input[type='checkbox']:checked, " +
      "#the-list .check-column input[type='checkbox']:checked, " +
      "table tbody tr input[name='id[]']:checked, " +
      "table tbody tr input[name='post[]']:checked"
    );

    const selectedRows = [];
    checkboxes.forEach(cb => {
      const row = cb.closest("tr");
      if (row && !selectedRows.includes(row)) {
        selectedRows.push(row);
      }
    });
    return selectedRows;
  }

  /**
   * Smart Address Normalizer for Pathao Courier
   * Cleans messy Bangladeshi customer checkout addresses into standard delivery format.
   */
  function normalizeAddressForPathao(rawAddress) {
    if (typeof _parser.normalizeAddressForPathao === "function") return _parser.normalizeAddressForPathao(rawAddress);
    return (rawAddress || "").trim();
  }

  /**
   * Build complete modified full address for delivery labels & courier input.
   * Combines cleaned street address with properly resolved City/District, Zone, and Postcode.
   */
  function buildFullAddress(rawAddress, parsedData) {
    if (typeof _parser.buildFullAddress === "function") return _parser.buildFullAddress(rawAddress, parsedData);
    return (rawAddress || "").trim();
  }

  /**
   * Smart Display Address Normalizer
   * Cleans messy customer checkout addresses, removes repeated tokens/place names,
   * strips checkout noise, and removes standalone postcodes.
   */
  function normalizeDisplayAddress(rawAddress, customerName) {
    if (typeof _parser.normalizeDisplayAddress === "function") return _parser.normalizeDisplayAddress(rawAddress, customerName);
    return (rawAddress || "").trim();
  }

  /**
   * Helper to fetch customer courier rating from background service worker
   */
  function fetchCustomerRatingBackground(phone, callback, forceRefresh = false) {
    if (!phone) {
      if (typeof callback === "function") callback(null);
      return;
    }
    let cleanPhone = normalizeBDPhone(phone);
    if (!cleanPhone && typeof require !== "undefined") {
      try { cleanPhone = require("./phone-check.js").normalizeBDPhone(phone); } catch (e) {}
    }
    if (!cleanPhone) {
      if (typeof callback === "function") {
        callback({
          success: false,
          phone: phone,
          riskLevel: "low",
          riskLabel: "Invalid Phone",
          riskColor: "#64748b",
          message: "Please enter a valid 11-digit Bangladeshi mobile number."
        });
      }
      return;
    }

    // Check localStorage cache first for zero-latency response when not force refreshing
    if (!forceRefresh) {
      const cached = getLocalRatingCache(cleanPhone);
      if (cached) {
        if (typeof callback === "function") callback(cached);
        return;
      }
    }

    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
      try {
        chrome.runtime.sendMessage({
          action: "fetch_customer_rating",
          phone: cleanPhone,
          forceRefresh: Boolean(forceRefresh)
        }, (response) => {
          if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.lastError) {
            void chrome.runtime.lastError.message;
          }
          if (typeof callback === "function") {
            const resultData = response && response.success ? response : {
              success: true,
              phone: cleanPhone,
              successRate: 100,
              totalParcels: 0,
              deliveredCount: 0,
              cancelledCount: 0,
              riskLevel: "low",
              riskLabel: "New Customer (Clean History)",
              riskColor: "#3b82f6",
              isNewCustomer: true
            };
            if (resultData && resultData.success && resultData.pathaoStatus !== "token_missing" && !resultData.isTimeout) {
              setLocalRatingCache(cleanPhone, resultData);
            }
            callback(resultData);
          }
        });
      } catch (e) {
        if (typeof callback === "function") callback(null);
      }
    } else {
      // Mock / Offline fallback for tests
      if (typeof callback === "function") {
        const mockResult = {
          success: true,
          phone: cleanPhone,
          successRate: 95,
          totalParcels: 20,
          deliveredCount: 19,
          cancelledCount: 1,
          riskLevel: "low",
          riskLabel: "Safe Buyer (95% Success)",
          riskColor: "#10b981",
          isNewCustomer: false
        };
        setLocalRatingCache(cleanPhone, mockResult);
        callback(mockResult);
      }
    }
  }

  /**
   * Renders the rating card DOM elements with live courier stats
   */
  function renderRatingState(card, data) {
    if (!card || !data) return;
    const badge = card.querySelector("#deen-ptc-rating-badge");
    const statRate = card.querySelector("#deen-ptc-stat-rate");
    const statText = card.querySelector("#deen-ptc-stat-text");
    const fill = card.querySelector("#deen-ptc-rating-progress-fill");
    const delEl = card.querySelector("#deen-ptc-delivered-count");
    const canEl = card.querySelector("#deen-ptc-cancelled-count");
    const srcEl = card.querySelector("#deen-ptc-source-tag");

    // Clean up any legacy WhatsApp COD button in rating card
    const oldWaBtn = card.querySelector("#deen-ptc-rating-btn-wa");
    if (oldWaBtn) oldWaBtn.remove();

    if (typeof card.classList !== "undefined") {
      card.classList.remove("rating-safe", "rating-moderate", "rating-danger");

      if (data.riskLevel === "high") {
        card.classList.add("rating-danger");
      } else if (data.riskLevel === "medium") {
        card.classList.add("rating-moderate");
      } else {
        card.classList.add("rating-safe");
      }
    }

    const normalizedRiskColor = (!data.riskColor || ["#10b981", "#22c55e", "#f59e0b", "#ef4444", "#3b82f6", "#94a3b8"].includes(String(data.riskColor).toLowerCase()))
      ? (data.riskLevel === "high" ? "#b91c1c" : (data.riskLevel === "medium" ? "#b45309" : (String(data.riskColor).toLowerCase() === "#94a3b8" ? "#475569" : ((data.isNewCustomer || String(data.riskColor).toLowerCase() === "#3b82f6") ? "#0369a1" : "#047857"))))
      : data.riskColor;

    if (badge) {
      badge.className = "deen-ptc-rating-badge";
      badge.textContent = data.riskLabel || (data.successRate + "% Success");
      if (badge.style) {
        badge.style.backgroundColor = normalizedRiskColor;
      }
    }

    if (statRate) {
      statRate.textContent = data.successRate !== undefined ? `${data.successRate}%` : "--%";
      if (statRate.style) {
        statRate.style.color = normalizedRiskColor;
      }
    }

    if (statText) {
      if (data.message) {
        statText.textContent = data.message;
      } else if (data.pathaoStatus === "token_missing") {
        statText.textContent = "⚠️ Pathao session inactive. Open https://merchant.pathao.com in another tab to link live data.";
      } else if (data.riskLevel === "high") {
        statText.textContent = `⚠️ High return risk (${data.cancelledCount} returns)! Advance delivery charge recommended before dispatch.`;
      } else if (data.riskLevel === "medium") {
        statText.textContent = `⚠️ Moderate risk: ${data.cancelledCount} returned parcels on record.`;
      } else if (data.isNewCustomer) {
        statText.textContent = `🆕 First time customer. Clean delivery history (0 returns).`;
      } else {
        statText.textContent = `✅ Safe buyer with strong delivery completion rate (${data.deliveredCount}/${data.totalParcels}).`;
      }
    }

    if (fill && fill.style) {
      fill.style.width = `${Math.min(100, Math.max(0, data.successRate || 0))}%`;
      fill.style.backgroundColor = normalizedRiskColor;
    }

    if (delEl) delEl.textContent = `📦 Delivered: ${data.deliveredCount || 0}`;
    if (canEl) canEl.textContent = `⚠️ Returned: ${data.cancelledCount || 0}`;
    if (srcEl) {
      srcEl.textContent = (data.ratingGrade ? `⭐ ${data.ratingGrade} • ` : "") + (data.pathaoStats ? "Pathao Live" : (data.steadfastStats ? "Courier Network" : "Verified"));
    }
  }

  /**
   * Locate the recipient name input inside any WooCommerce Pathao plugin modal
   * using explicit attribute selectors and a "Name:" label fallback.
   */
  function findPathaoModalNameInput(root) {
    if (!root || typeof root.querySelector !== "function") return null;
    const direct = root.querySelector(
      "#ptc_wc_shipping_name, [name='ptc_wc_shipping_name'], #ptc_wc_billing_name, [name='ptc_wc_billing_name'], #ptc_wc_recipient_name, [name='ptc_wc_recipient_name'], #ptc_wc_name, [name='ptc_wc_name'], input[name*='shipping_name'], input[name*='recipient_name'], input[name*='customer_name'], input[id*='recipient_name'], input[id*='customer_name'], input[name='name'], input#name, #ptc-name, #ptc_name, #recipient_name"
    );
    if (direct) return direct;
    if (typeof root.querySelectorAll !== "function") return null;
    const labels = root.querySelectorAll("label, .form-label, th, span");
    for (const lbl of labels) {
      const txt = (lbl.textContent || "").trim();
      if (/^(?:recipient\s*|customer\s*)?name\s*:?$/i.test(txt)) {
        if (lbl.htmlFor && typeof document !== "undefined" && typeof document.getElementById === "function") {
          const linked = document.getElementById(lbl.htmlFor);
          if (linked) return linked;
        }
        const container = lbl.parentElement || lbl.parentNode;
        if (container && typeof container.querySelector === "function") {
          const cand = container.querySelector("input:not([type='hidden']):not([type='checkbox']):not([type='radio'])");
          if (cand) return cand;
        }
        if (container && container.nextElementSibling && typeof container.nextElementSibling.querySelector === "function") {
          const cand2 = container.nextElementSibling.querySelector("input:not([type='hidden']):not([type='checkbox']):not([type='radio'])");
          if (cand2) return cand2;
        }
      }
    }
    return null;
  }

  /**
   * Smart Address Normalizer & Live Customer Rating for Pathao Courier WooCommerce Plugin
   * Automatically standardizes messy addresses and displays live customer courier ratings in Pathao popup modal.
   */
  function initPathaoPluginAddressNormalizer() {
    if (typeof document === "undefined") return;

    // 1. Single Order Pathao Modal (#ptc-custom-modal, #custom-modal, .ptc-modal)
    const modalCandidates = document.querySelectorAll(
      "#ptc-custom-modal, #custom-modal, .ptc-modal, [class*='pathao-modal'], [id*='pathao-modal']"
    );

    modalCandidates.forEach(modal => {

      // Check for recipient name input (explicit selectors + "Name:" label fallback for all Pathao plugin versions)
      const nameInput = findPathaoModalNameInput(modal);
      if (nameInput) {
        if (!nameInput.dataset) nameInput.dataset = {};
        let normNameFn = typeof normalizeCustomerName === "function" ? normalizeCustomerName : null;
        if (!normNameFn && typeof _parser.normalizeCustomerName === "function") {
          normNameFn = _parser.normalizeCustomerName;
        }
        if (!normNameFn && typeof require !== "undefined") {
          try { normNameFn = require("./parser.js").normalizeCustomerName; } catch (e) {}
        }

        let nameHelper = modal.querySelector ? modal.querySelector("#deen-ptc-name-helper") : null;
        let autoNormalizeNameEnabled = nameInput.dataset.deenAutoNameEnabled !== "false";

        const syncNameHelperUI = () => {
          if (!nameHelper || typeof nameHelper.querySelector !== "function") return;
          const statusEl = nameHelper.querySelector("#deen-ptc-name-status-text");
          const revertBtn = nameHelper.querySelector("#deen-ptc-btn-name-revert");
          const current = nameInput.value || "";
          const rawOrig = nameInput.dataset.deenOriginalName || "";
          const preview = normNameFn ? normNameFn(current) : current;
          const canNormalize = Boolean(current.trim() && preview && preview !== current);

          if (statusEl) {
            if (!current.trim()) {
              statusEl.textContent = "Waiting for customer name...";
            } else if (canNormalize) {
              statusEl.innerHTML = `Suggested: <strong>${escapeHTML(preview)}</strong>`;
            } else {
              statusEl.textContent = "✅ Clean Format";
            }
          }
          if (revertBtn && revertBtn.style) {
            revertBtn.style.display = (rawOrig && rawOrig !== current) ? "inline-flex" : "none";
          }
        };

        const applyNameNormalization = (force = false) => {
          const rawName = nameInput.value || "";
          if (!rawName.trim()) {
            syncNameHelperUI();
            return false;
          }
          if (!nameInput.dataset) nameInput.dataset = {};
          let changed = false;
          if (force || (autoNormalizeNameEnabled && nameInput.dataset.deenNameNormalized !== "true")) {
            if (!nameInput.dataset.deenOriginalName) {
              nameInput.dataset.deenOriginalName = rawName;
            }
            if (normNameFn) {
              const cleaned = normNameFn(rawName);
              if (cleaned && cleaned !== rawName) {
                nameInput.value = cleaned;
                changed = true;
                if (typeof nameInput.dispatchEvent === "function") {
                  nameInput.dispatchEvent(new Event("input", { bubbles: true }));
                  nameInput.dispatchEvent(new Event("change", { bubbles: true }));
                }
              }
            }
            nameInput.dataset.deenNameNormalized = "true";
          }
          syncNameHelperUI();
          return changed;
        };

        if (!nameHelper && nameInput.parentNode && typeof nameInput.parentNode.insertBefore === "function") {
          nameHelper = document.createElement("div");
          nameHelper.id = "deen-ptc-name-helper";
          nameHelper.className = "deen-ptc-name-helper";
          nameHelper.innerHTML = `
            <div class="deen-ptc-helper-top" style="margin-bottom: 6px;">
              <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px;">
                <span class="deen-ptc-badge" style="background:#eff6ff; color:#0369a1; border-color:#7dd3fc;">👤 DEEN Smart Name</span>
                <span class="deen-ptc-detected-text" id="deen-ptc-name-status-text">Ready</span>
              </div>
            </div>
            <div class="deen-ptc-helper-actions">
              <button type="button" class="deen-ptc-btn deen-ptc-btn-clean" id="deen-ptc-btn-name-clean" title="Standardize capitalization, honorifics & remove phone/noise from customer name">
                ✨ Normalize Name
              </button>
              <button type="button" class="deen-ptc-btn deen-ptc-btn-revert" id="deen-ptc-btn-name-revert" title="Restore original customer name" style="display: none;">
                ↩️ Revert
              </button>
              <label class="deen-ptc-auto-label" title="Automatically normalize customer name when modal opens or loses focus">
                <input type="checkbox" id="deen-ptc-chk-auto-name" checked />
                <span>Auto</span>
              </label>
              <span class="deen-ptc-status-hint" id="deen-ptc-name-hint"></span>
            </div>
          `;
          nameInput.parentNode.insertBefore(nameHelper, nameInput.nextSibling || null);

          const cleanNameBtn = typeof nameHelper.querySelector === "function" ? nameHelper.querySelector("#deen-ptc-btn-name-clean") : null;
          const revertNameBtn = typeof nameHelper.querySelector === "function" ? nameHelper.querySelector("#deen-ptc-btn-name-revert") : null;
          const autoNameChk = typeof nameHelper.querySelector === "function" ? nameHelper.querySelector("#deen-ptc-chk-auto-name") : null;
          const nameHint = typeof nameHelper.querySelector === "function" ? nameHelper.querySelector("#deen-ptc-name-hint") : null;

          if (autoNameChk) {
            autoNameChk.checked = autoNormalizeNameEnabled;
            if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
              try {
                chrome.storage.local.get(["deen_auto_normalize_name"], (res) => {
                  if (res && res.deen_auto_normalize_name === false) {
                    autoNormalizeNameEnabled = false;
                    nameInput.dataset.deenAutoNameEnabled = "false";
                    autoNameChk.checked = false;
                  }
                });
              } catch (e) {}
            }
            if (typeof autoNameChk.addEventListener === "function") {
              autoNameChk.addEventListener("change", () => {
                autoNormalizeNameEnabled = Boolean(autoNameChk.checked);
                nameInput.dataset.deenAutoNameEnabled = autoNormalizeNameEnabled ? "true" : "false";
                if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
                  try { chrome.storage.local.set({ deen_auto_normalize_name: autoNormalizeNameEnabled }); } catch (e) {}
                }
                if (autoNormalizeNameEnabled) {
                  applyNameNormalization(true);
                }
                syncNameHelperUI();
              });
            }
          }

          if (cleanNameBtn && typeof cleanNameBtn.addEventListener === "function") {
            cleanNameBtn.addEventListener("click", (e) => {
              if (e && typeof e.preventDefault === "function") e.preventDefault();
              applyNameNormalization(true);
              if (nameHint) {
                nameHint.textContent = "✅ Normalized!";
                setTimeout(() => { if (nameHint) nameHint.textContent = ""; }, 2000);
              }
            });
          }

          if (revertNameBtn && typeof revertNameBtn.addEventListener === "function") {
            revertNameBtn.addEventListener("click", (e) => {
              if (e && typeof e.preventDefault === "function") e.preventDefault();
              if (nameInput.dataset.deenOriginalName) {
                nameInput.value = nameInput.dataset.deenOriginalName;
                nameInput.dataset.deenNameNormalized = "false";
                if (typeof nameInput.dispatchEvent === "function") {
                  nameInput.dispatchEvent(new Event("input", { bubbles: true }));
                  nameInput.dispatchEvent(new Event("change", { bubbles: true }));
                }
                syncNameHelperUI();
                if (nameHint) {
                  nameHint.textContent = "↩️ Reverted";
                  setTimeout(() => { if (nameHint) nameHint.textContent = ""; }, 2000);
                }
              }
            });
          }
        }

        // Auto-normalize current value if already populated (and Auto-Normalize enabled)
        applyNameNormalization(false);

        // Attach blur & input listeners for live feedback and optional auto-format
        if (!nameInput.dataset.deenBlurAttached) {
          nameInput.dataset.deenBlurAttached = "true";
          if (typeof nameInput.addEventListener === "function") {
            nameInput.addEventListener("blur", () => {
              if (autoNormalizeNameEnabled) {
                applyNameNormalization(true);
              } else {
                syncNameHelperUI();
              }
            });
            nameInput.addEventListener("input", () => {
              syncNameHelperUI();
            });
          }
        }
      }

      // Check for phone input to inject live Pathao customer rating card
      const phoneInput = modal.querySelector(
        "#ptc_wc_shipping_phone, [name='ptc_wc_shipping_phone'], input[name*='shipping_phone'], input[name*='phone'], input[type='tel'], #ptc-phone"
      );
      if (phoneInput) {
        let ratingCard = modal.querySelector("#deen-ptc-phone-rating");
        if (ratingCard) {
          const oldBtn = ratingCard.querySelector("#deen-ptc-rating-btn-wa, .deen-ptc-rating-actions");
          if (oldBtn) oldBtn.remove();
        } else {
          ratingCard = document.createElement("div");
          ratingCard.id = "deen-ptc-phone-rating";
          ratingCard.className = "deen-ptc-phone-rating";
          if (!ratingCard.dataset) ratingCard.dataset = {};
          ratingCard.innerHTML = `
            <div class="deen-ptc-rating-header">
              <span class="deen-ptc-rating-title">🛡️ Pathao Courier Intelligence</span>
              <div style="display: inline-flex; align-items: center; gap: 6px;">
                <span class="deen-ptc-rating-badge loading" id="deen-ptc-rating-badge">⏳ Checking...</span>
                <button type="button" class="deen-ptc-rating-btn deen-ptc-rating-btn-refresh" id="deen-ptc-rating-btn-refresh" title="Re-check rating for this phone number" style="padding: 2px 7px; font-size: 10px; line-height: 1.2;">🔄</button>
              </div>
            </div>
            <div class="deen-ptc-rating-body" id="deen-ptc-rating-body">
              <div class="deen-ptc-rating-stats">
                <span class="deen-ptc-stat-rate" id="deen-ptc-stat-rate">--%</span>
                <span class="deen-ptc-stat-text" id="deen-ptc-stat-text">Querying customer delivery history...</span>
              </div>
              <div class="deen-ptc-rating-progress-bar">
                <div class="deen-ptc-rating-progress-fill" id="deen-ptc-rating-progress-fill" style="width: 20%;"></div>
              </div>
              <div class="deen-ptc-rating-breakdown" id="deen-ptc-rating-breakdown" style="border-bottom: none; margin-bottom: 0; padding-bottom: 0;">
                <span id="deen-ptc-delivered-count">📦 Delivered: --</span>
                <span id="deen-ptc-cancelled-count">⚠️ Returned: --</span>
                <span id="deen-ptc-source-tag">Pathao Verified</span>
              </div>
            </div>
          `;

          if (phoneInput.parentNode) {
            phoneInput.parentNode.insertBefore(ratingCard, phoneInput.nextSibling);
          }

          const refreshBtn = ratingCard.querySelector("#deen-ptc-rating-btn-refresh");
          if (refreshBtn) {
            refreshBtn.addEventListener("click", (e) => {
              e.preventDefault();
              triggerPhoneRatingCheck(phoneInput.value, true);
            });
          }

          let phoneDebounceTimer = null;
          phoneInput.addEventListener("input", () => {
            clearTimeout(phoneDebounceTimer);
            phoneDebounceTimer = setTimeout(() => {
              triggerPhoneRatingCheck(phoneInput.value);
            }, 500);
          });
        }

        const triggerPhoneRatingCheck = (rawPhone, force = false) => {
          if (!rawPhone || !rawPhone.trim()) {
            renderRatingState(ratingCard, {
              phone: "",
              riskLevel: "low",
              riskLabel: "No Phone Entered",
              riskColor: "#475569",
              successRate: 0,
              totalParcels: 0,
              deliveredCount: 0,
              cancelledCount: 0,
              message: "Enter customer mobile number to check delivery history."
            });
            return;
          }
          fetchCustomerRatingBackground(rawPhone, (ratingData) => {
            renderRatingState(ratingCard, ratingData);
          }, force);
        };

        if (!ratingCard.dataset) ratingCard.dataset = {};
        if (phoneInput.value && phoneInput.value.trim().length >= 10) {
          if (ratingCard.dataset.deenCheckedPhone !== phoneInput.value.trim()) {
            ratingCard.dataset.deenCheckedPhone = phoneInput.value.trim();
            triggerPhoneRatingCheck(phoneInput.value);
          }
        }
      }

      const addrInput = modal.querySelector(
        "#ptc_wc_shipping_address, [name='ptc_wc_shipping_address'], textarea[name*='shipping_address'], input[name*='shipping_address'], textarea[name*='recipient_address'], input[name*='recipient_address'], #shipping_address"
      );
      if (!addrInput) return;

      const citySelect = modal.querySelector("#city, select[name*='city'], select#city");
      const zoneSelect = modal.querySelector("#zone, select[name*='zone'], select#zone");

      let helper = modal.querySelector("#deen-ptc-address-helper");
      if (!helper) {
        helper = document.createElement("div");
        helper.id = "deen-ptc-address-helper";
        helper.className = "deen-ptc-address-helper";
        helper.innerHTML = `
          <div class="deen-ptc-helper-top">
            <div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px;">
              <div style="display: inline-flex; align-items: center; gap: 6px;">
                <span class="deen-ptc-badge">⚡ DEEN Smart Address</span>
                <span class="deen-ptc-ready-badge" id="deen-ptc-ready-badge" style="display: none;"></span>
              </div>
              <span class="deen-ptc-detected-text" id="deen-ptc-detected-text">📍 Detecting location...</span>
            </div>
            <button type="button" class="deen-ptc-suggested-box" id="deen-ptc-suggested-box" style="display: none;" title="Click once to apply this normalized full address and auto-match City & Zone">
              <span id="deen-ptc-suggested-text"></span>
              <span class="deen-ptc-suggested-cta">Apply 1-Click →</span>
            </button>
            <div class="deen-ptc-chips-row" id="deen-ptc-chips-row" style="display: flex; gap: 5px; margin-top: 5px; flex-wrap: wrap; align-items: center;"></div>
          </div>
          <div class="deen-ptc-helper-actions">
            <button type="button" class="deen-ptc-btn deen-ptc-btn-hero" id="deen-ptc-btn-auto-fix" title="1-click: normalize, smart-guess missing district/zone, and select Pathao City & Zone dropdowns">
              ⚡ 1-Click Fix &amp; Match
            </button>
            <button type="button" class="deen-ptc-btn deen-ptc-btn-subtle" id="deen-ptc-btn-copy-addr" title="Copy address to clipboard">
              📋 Copy
            </button>
            <button type="button" class="deen-ptc-btn deen-ptc-btn-revert" id="deen-ptc-btn-revert" title="Restore original raw address" style="display: none;">
              ↩️ Revert
            </button>
            <button type="button" class="deen-ptc-btn deen-ptc-btn-subtle" id="deen-ptc-btn-more-tools" aria-expanded="false" title="Show advanced address controls">
              More ▾
            </button>
            <span class="deen-ptc-status-hint" id="deen-ptc-status-hint"></span>
          </div>
          <div class="deen-ptc-secondary-tools" id="deen-ptc-secondary-tools" style="display: none;">
            <button type="button" class="deen-ptc-btn deen-ptc-btn-full" id="deen-ptc-btn-full" title="Build & insert complete modified full address with City/District & Zone">
              📝 Full Address
            </button>
            <button type="button" class="deen-ptc-btn deen-ptc-btn-guess" id="deen-ptc-btn-guess" title="Smart guess full location using OpenStreetMap & intelligent heuristics">
              🌐 Smart Guess
            </button>
            <button type="button" class="deen-ptc-btn deen-ptc-btn-clean" id="deen-ptc-btn-clean" title="Clean and normalize address formatting">
              ✨ Clean Address
            </button>
            <button type="button" class="deen-ptc-btn deen-ptc-btn-match" id="deen-ptc-btn-match" title="Auto-match detected City & Zone dropdowns">
              🎯 Match City &amp; Zone
            </button>
          </div>
        `;

        if (addrInput.parentNode) {
          addrInput.parentNode.insertBefore(helper, addrInput);
        }

        const autoFixBtn = helper.querySelector("#deen-ptc-btn-auto-fix");
        const copyAddrBtn = helper.querySelector("#deen-ptc-btn-copy-addr");
        const moreToolsBtn = helper.querySelector("#deen-ptc-btn-more-tools");
        const secondaryTools = helper.querySelector("#deen-ptc-secondary-tools");
        const suggestedBox = helper.querySelector("#deen-ptc-suggested-box");
        const suggestedText = helper.querySelector("#deen-ptc-suggested-text");
        const readyBadge = helper.querySelector("#deen-ptc-ready-badge");
        const fullBtn = helper.querySelector("#deen-ptc-btn-full");
        const guessBtn = helper.querySelector("#deen-ptc-btn-guess");
        const cleanBtn = helper.querySelector("#deen-ptc-btn-clean");
        const matchBtn = helper.querySelector("#deen-ptc-btn-match");
        const revertBtn = helper.querySelector("#deen-ptc-btn-revert");
        const statusHint = helper.querySelector("#deen-ptc-status-hint");

        const updateDetectedDisplay = () => {
          const currentVal = addrInput.value || "";
          let parseBD = typeof parseBDAddress === "function" ? parseBDAddress : null;
          let buildFull = typeof buildFullAddress === "function" ? buildFullAddress : null;
          if ((!parseBD || !buildFull) && typeof require !== "undefined") {
            try {
              const pMod = require("./parser.js");
              if (!parseBD) parseBD = pMod.parseBDAddress;
              if (!buildFull) buildFull = pMod.buildFullAddress;
            } catch (e) {}
          }
          const parsed = parseBD ? parseBD(currentVal) : { district: "Dhaka", zone: "Dhaka Sadar", postcode: "" };
          const detectedEl = helper.querySelector("#deen-ptc-detected-text");
          if (detectedEl) {
            const pcText = parsed.postcode ? ` (${parsed.postcode})` : "";
            detectedEl.innerHTML = `📍 City: <strong>${escapeHTML(parsed.district || 'Dhaka')}</strong> | Zone: <strong>${escapeHTML(parsed.zone || 'N/A')}</strong>${pcText}`;
          }

          // Compute suggested normalized full address preview & readiness pill
          const canonicalFull = (currentVal.trim() && buildFull) ? buildFull(currentVal, parsed) : "";
          const hasMissingSuggestion = Boolean(
            canonicalFull &&
            canonicalFull.trim() !== currentVal.trim().replace(/[,.\s-]+$/, "")
          );
          if (suggestedBox && suggestedBox.style) {
            if (hasMissingSuggestion) {
              if (suggestedText) {
                suggestedText.innerHTML = `✨ Suggested: <strong>${escapeHTML(canonicalFull)}</strong>`;
              }
              suggestedBox.style.display = "flex";
            } else {
              suggestedBox.style.display = "none";
            }
          }
          if (readyBadge && readyBadge.style) {
            if (!currentVal.trim()) {
              readyBadge.style.display = "none";
            } else if (!hasMissingSuggestion && parsed && parsed.district && (!parsed.isDefaulted || /\b(?:dhaka|dacca|ঢাকা)\b/i.test(currentVal))) {
              readyBadge.textContent = "✅ Ready to Send";
              readyBadge.className = "deen-ptc-ready-badge";
              readyBadge.style.display = "inline-flex";
            } else {
              readyBadge.textContent = "⚠️ 1-Click Fix Available";
              readyBadge.className = "deen-ptc-ready-badge needs-attention";
              readyBadge.style.display = "inline-flex";
            }
          }

          // Populate interactive quick-insert chips
          const chipsRow = helper.querySelector("#deen-ptc-chips-row");
          if (chipsRow && parsed) {
            chipsRow.innerHTML = "";
            const currentValLower = (addrInput.value || "").toLowerCase();

            let allOtherZones = typeof OTHER_CITY_ZONES !== "undefined" ? OTHER_CITY_ZONES : {};
            let dhakaZones = typeof DHAKA_ZONES !== "undefined" ? DHAKA_ZONES : [];
            let allDistricts = typeof BD_DISTRICTS !== "undefined" ? BD_DISTRICTS : [];

            if (typeof require !== "undefined") {
              try {
                const pMod = require("./parser.js");
                if (pMod.OTHER_CITY_ZONES) allOtherZones = pMod.OTHER_CITY_ZONES;
                if (pMod.DHAKA_ZONES) dhakaZones = pMod.DHAKA_ZONES;
                if (pMod.BD_DISTRICTS) allDistricts = pMod.BD_DISTRICTS;
              } catch (e) {}
            }

            const isAlreadyIn = (val, aliases = []) => {
              const checkList = [val, ...(aliases || [])].filter(Boolean);
              return checkList.some(a => currentValLower.includes(a.toLowerCase()));
            };

            const addChip = (label, valToInsert, aliases = []) => {
              if (!valToInsert) return;
              const chip = document.createElement("button");
              chip.type = "button";
              const alreadyIn = isAlreadyIn(valToInsert, aliases);
              chip.className = alreadyIn ? "deen-ptc-chip" : "deen-ptc-chip is-missing";
              chip.innerHTML = alreadyIn ? `✓ ${escapeHTML(label)}` : `+ ${escapeHTML(label)}`;
              chip.title = alreadyIn ? `'${valToInsert}' is already in address box` : `Click to append '${valToInsert}' to address input box`;
              if (alreadyIn) {
                chip.style.opacity = "0.65";
                chip.style.cursor = "default";
              } else {
                chip.addEventListener("click", (e) => {
                  e.preventDefault();
                  if (!addrInput.dataset.deenRawAddress) {
                    addrInput.dataset.deenRawAddress = addrInput.value;
                  }
                  const cur = (addrInput.value || "").trim().replace(/[,.\s-]+$/, "");
                  addrInput.value = cur ? `${cur}, ${valToInsert}` : valToInsert;
                  addrInput.dispatchEvent(new Event("input", { bubbles: true }));
                  addrInput.dispatchEvent(new Event("change", { bubbles: true }));
                  updateDetectedDisplay();
                  if (revertBtn && revertBtn.style) revertBtn.style.display = "inline-flex";
                  if (statusHint) {
                    statusHint.textContent = `+ Added ${label}`;
                    setTimeout(() => { if (statusHint) statusHint.textContent = ""; }, 2000);
                  }
                });
              }
              chipsRow.appendChild(chip);
            };

            if (parsed.district) {
              const dObj = allDistricts.find(d => d.name === parsed.district);
              const distAliases = dObj ? [dObj.name, ...dObj.aliases] : [parsed.district];
              addChip(parsed.district, parsed.district, distAliases);
            }
            if (parsed.zone && !/^(?:all|sadar|zone)$/i.test(parsed.zone)) {
              let zAliases = [parsed.zone];
              if (allOtherZones[parsed.district]) {
                const fz = allOtherZones[parsed.district].find(z => (typeof z === "object" ? z.name : z).toLowerCase() === parsed.zone.toLowerCase());
                if (fz && typeof fz === "object") zAliases = [fz.name, ...(fz.aliases || [])];
              } else if (dhakaZones) {
                const fz = dhakaZones.find(z => (typeof z === "object" ? z.name : z).toLowerCase() === parsed.zone.toLowerCase());
                if (fz && typeof fz === "object") zAliases = [fz.name, ...(fz.aliases || [])];
              }
              addChip(parsed.zone, parsed.zone, zAliases);
            }
            if (parsed.postcode) {
              const bgDigits = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];
              const bgPc = parsed.postcode.split('').map(c => bgDigits[parseInt(c, 10)] || c).join('');
              addChip(parsed.postcode, parsed.postcode, [parsed.postcode, bgPc]);
            }
          }

          return parsed;
        };

        if (fullBtn) {
          fullBtn.addEventListener("click", (e) => {
            e.preventDefault();
            const raw = (addrInput.value || "").trim().replace(/[,.\s-]+$/, "");
            if (!raw) return;
            if (!addrInput.dataset.deenRawAddress) {
              addrInput.dataset.deenRawAddress = addrInput.value;
            }
            const full = buildFullAddress(raw);
            addrInput.value = full;
            addrInput.dispatchEvent(new Event("input", { bubbles: true }));
            addrInput.dispatchEvent(new Event("change", { bubbles: true }));
            updateDetectedDisplay();
            if (matchBtn) matchBtn.click();
            if (revertBtn && revertBtn.style) revertBtn.style.display = "inline-flex";
            if (statusHint) {
              statusHint.textContent = "✅ Full Address Applied!";
              setTimeout(() => { if (statusHint) statusHint.textContent = ""; }, 2500);
            }
          });
        }

        if (guessBtn) {
          guessBtn.addEventListener("click", (e) => {
            e.preventDefault();
            const raw = (addrInput.value || "").trim().replace(/[,.\s-]+$/, "");
            if (!raw) return;
            if (!addrInput.dataset.deenRawAddress) {
              addrInput.dataset.deenRawAddress = addrInput.value;
            }

            let parseBD = typeof parseBDAddress === "function" ? parseBDAddress : null;
            let buildFull = typeof buildFullAddress === "function" ? buildFullAddress : null;
            if (typeof require !== "undefined") {
              try {
                const pMod = require("./parser.js");
                if (!parseBD) parseBD = pMod.parseBDAddress;
                if (!buildFull) buildFull = pMod.buildFullAddress;
              } catch (err) {}
            }

            const localParsed = parseBD ? parseBD(raw) : null;
            const hasExplicitDhaka = /\b(?:dhaka|dacca|ঢাকা)\b/i.test(raw);

            // Fast path: if local parse already detected a non-Dhaka district or genuine explicit Dhaka (not defaulted or false Dhaka)
            if (localParsed && ((localParsed.district && localParsed.district !== "Dhaka") || (localParsed.district === "Dhaka" && hasExplicitDhaka && !localParsed.isDefaulted && !localParsed.hasFalseDhaka))) {
              const full = buildFull ? buildFull(raw, localParsed) : raw;
              addrInput.value = full;
              addrInput.dispatchEvent(new Event("input", { bubbles: true }));
              addrInput.dispatchEvent(new Event("change", { bubbles: true }));
              updateDetectedDisplay();
              if (matchBtn) matchBtn.click();
              if (revertBtn && revertBtn.style) revertBtn.style.display = "inline-flex";
              if (statusHint) {
                statusHint.textContent = `🎯 Guessed: ${localParsed.district}${localParsed.zone ? ' > ' + localParsed.zone : ''}`;
                setTimeout(() => { if (statusHint) statusHint.textContent = ""; }, 3000);
              }
              return;
            }

            // Remote path: Query background service worker via OpenStreetMap Nominatim
            if (statusHint) statusHint.textContent = "🌐 Guessing location...";
            guessBtn.disabled = true;

            const handleGuessResponse = (res) => {
              guessBtn.disabled = false;
              if (res && res.success && res.district) {
                const full = res.fullAddress || (buildFull ? buildFull(raw, res) : raw);
                addrInput.value = full;
                addrInput.dispatchEvent(new Event("input", { bubbles: true }));
                addrInput.dispatchEvent(new Event("change", { bubbles: true }));
                updateDetectedDisplay();
                if (matchBtn) matchBtn.click();
                if (revertBtn && revertBtn.style) revertBtn.style.display = "inline-flex";
                if (statusHint) {
                  statusHint.textContent = `🎯 Guessed: ${res.district}${res.zone ? ' > ' + res.zone : ''} (${res.source || 'OSM'})`;
                  setTimeout(() => { if (statusHint) statusHint.textContent = ""; }, 3500);
                }
              } else {
                // Fallback gracefully to the locally detected City & Zone (shown in top-right marked location)
                const fallbackParsed = localParsed || (parseBD ? parseBD(raw) : null);
                if (fallbackParsed && (fallbackParsed.district || fallbackParsed.zone)) {
                  const fallbackFull = buildFull ? buildFull(raw, fallbackParsed) : raw;
                  if (fallbackFull && fallbackFull !== addrInput.value) {
                    addrInput.value = fallbackFull;
                    addrInput.dispatchEvent(new Event("input", { bubbles: true }));
                    addrInput.dispatchEvent(new Event("change", { bubbles: true }));
                  }
                  updateDetectedDisplay();
                  if (matchBtn && typeof matchBtn.click === "function") matchBtn.click();
                  if (revertBtn && revertBtn.style) revertBtn.style.display = "inline-flex";
                  if (statusHint) {
                    const distLabel = fallbackParsed.district || "Dhaka";
                    const zoneLabel = fallbackParsed.zone ? ` > ${fallbackParsed.zone}` : "";
                    statusHint.textContent = `🎯 Used detected: ${distLabel}${zoneLabel}`;
                    setTimeout(() => { if (statusHint) statusHint.textContent = ""; }, 3500);
                  }
                } else if (statusHint) {
                  statusHint.textContent = "ℹ️ Could not guess location online";
                  setTimeout(() => { if (statusHint) statusHint.textContent = ""; }, 3000);
                }
              }
            };

            if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
              chrome.runtime.sendMessage({ action: "guess_address_online", query: raw }, handleGuessResponse);
            } else if (typeof require !== "undefined") {
              try {
                const bg = require("./background.js");
                if (bg && bg.handleOnlineAddressGuess) {
                  bg.handleOnlineAddressGuess(raw, handleGuessResponse);
                }
              } catch (err) {
                guessBtn.disabled = false;
              }
            }
          });
        }

        if (cleanBtn) {
          cleanBtn.addEventListener("click", (e) => {
            e.preventDefault();
            const raw = addrInput.value || "";
            if (!raw.trim()) return;
            if (!addrInput.dataset.deenRawAddress) {
              addrInput.dataset.deenRawAddress = raw;
            }
            const cleaned = normalizeAddressForPathao(raw).replace(/[,.\s-]+$/, "");
            addrInput.value = cleaned;
            addrInput.dispatchEvent(new Event("input", { bubbles: true }));
            addrInput.dispatchEvent(new Event("change", { bubbles: true }));
            updateDetectedDisplay();
            if (revertBtn && revertBtn.style) revertBtn.style.display = "inline-flex";
            if (statusHint) {
              statusHint.textContent = "✅ Address Cleaned!";
              setTimeout(() => { if (statusHint) statusHint.textContent = ""; }, 2500);
            }
          });
        }

        if (revertBtn) {
          revertBtn.addEventListener("click", (e) => {
            e.preventDefault();
            if (addrInput.dataset.deenRawAddress) {
              addrInput.value = addrInput.dataset.deenRawAddress;
              addrInput.dispatchEvent(new Event("input", { bubbles: true }));
              addrInput.dispatchEvent(new Event("change", { bubbles: true }));
              addrInput.dataset.deenNormalized = "false";
              if (revertBtn && revertBtn.style) revertBtn.style.display = "none";
              updateDetectedDisplay();
              if (statusHint) {
                statusHint.textContent = "↩️ Reverted";
                setTimeout(() => { if (statusHint) statusHint.textContent = ""; }, 2000);
              }
            }
          });
        }

        if (matchBtn) {
          matchBtn.addEventListener("click", (e) => {
            e.preventDefault();
            const parsed = updateDetectedDisplay();
            let matchedCity = false;
            let matchedZone = false;

            let allDistricts = typeof BD_DISTRICTS !== "undefined" ? BD_DISTRICTS : [];
            let allOtherZones = typeof OTHER_CITY_ZONES !== "undefined" ? OTHER_CITY_ZONES : {};
            let dhakaZones = typeof DHAKA_ZONES !== "undefined" ? DHAKA_ZONES : [];

            if (typeof require !== "undefined") {
              try {
                const pMod = require("./parser.js");
                if (pMod.BD_DISTRICTS) allDistricts = pMod.BD_DISTRICTS;
                if (pMod.OTHER_CITY_ZONES) allOtherZones = pMod.OTHER_CITY_ZONES;
                if (pMod.DHAKA_ZONES) dhakaZones = pMod.DHAKA_ZONES;
              } catch (e) {}
            }

            if (citySelect && (parsed.pathaoCityId || parsed.district)) {
              const options = Array.from(citySelect.options || []);
              let getISO = null;
              if (typeof getISOCodeFromDistrict === "function") getISO = getISOCodeFromDistrict;
              else if (typeof require !== "undefined") {
                try { getISO = require("./parser.js").getISOCodeFromDistrict; } catch (e) {}
              }
              const isoCode = (getISO ? getISO(parsed.district) : "").toLowerCase();

              const dObj = allDistricts.find(d => d.name === parsed.district);
              const distAliases = dObj ? [dObj.name, ...dObj.aliases] : [parsed.district];

              // Primary: Match by exact Pathao official City ID
              let opt = null;
              if (parsed.pathaoCityId) {
                opt = options.find(o => String(o.value) === String(parsed.pathaoCityId));
              }

              // Secondary: Match by district text, aliases, or ISO code
              if (!opt) {
                opt = options.find(o => {
                  const t = (o.text || "").toLowerCase();
                  const v = (o.value || "").toLowerCase();
                  const textMatch = distAliases.some(a => t.includes(a.toLowerCase()) || a.toLowerCase().includes(t));
                  return textMatch || (isoCode && (t.includes(isoCode) || v === isoCode));
                });
              }

              if (opt) {
                citySelect.value = opt.value;
                citySelect.dispatchEvent(new Event("change", { bubbles: true }));
                if (typeof jQuery !== "undefined") {
                  jQuery(citySelect).trigger("change");
                }
                matchedCity = true;
              }
            }

            const applyZoneMatch = (retriesLeft) => {
              if (!zoneSelect || (!parsed.pathaoZoneId && !parsed.zone)) return;
              const zOptions = Array.from(zoneSelect.options || []);
              if (zOptions.length <= 1 && retriesLeft > 0) {
                setTimeout(() => applyZoneMatch(retriesLeft - 1), 350);
                return;
              }

              // Primary: Match by exact Pathao official Zone ID
              let zOpt = null;
              if (parsed.pathaoZoneId) {
                zOpt = zOptions.find(o => String(o.value) === String(parsed.pathaoZoneId));
              }

              // Secondary: Match by zone aliases & fuzzy names
              if (!zOpt) {
                let zAliases = [parsed.zone].filter(Boolean);
                if (allOtherZones[parsed.district]) {
                  const fz = allOtherZones[parsed.district].find(z => (typeof z === "object" ? z.name : z).toLowerCase() === (parsed.zone || "").toLowerCase());
                  if (fz && typeof fz === "object") zAliases = [fz.name, ...(fz.aliases || [])];
                } else if (dhakaZones) {
                  const fz = dhakaZones.find(z => (typeof z === "object" ? z.name : z).toLowerCase() === (parsed.zone || "").toLowerCase());
                  if (fz && typeof fz === "object") zAliases = [fz.name, ...(fz.aliases || [])];
                }

                zOpt = zOptions.find(o => {
                  const t = (o.text || "").toLowerCase();
                  return zAliases.some(a => t.includes(a.toLowerCase()) || a.toLowerCase().includes(t));
                });
              }

              if (zOpt) {
                zoneSelect.value = zOpt.value;
                zoneSelect.dispatchEvent(new Event("change", { bubbles: true }));
                if (typeof jQuery !== "undefined") {
                  jQuery(zoneSelect).trigger("change");
                }
                matchedZone = true;
              } else if (retriesLeft > 0) {
                setTimeout(() => applyZoneMatch(retriesLeft - 1), 350);
                return;
              }

              if (statusHint) {
                if (matchedCity || matchedZone) {
                  statusHint.textContent = `🎯 Matched: ${matchedCity ? parsed.district : ''}${matchedZone ? ' > ' + parsed.zone : ''}`;
                } else {
                  statusHint.textContent = "ℹ️ Select zone manually";
                }
                setTimeout(() => { if (statusHint) statusHint.textContent = ""; }, 3000);
              }
            };

            setTimeout(() => applyZoneMatch(3), 350);
          });
        }

        if (autoFixBtn && typeof autoFixBtn.addEventListener === "function") {
          autoFixBtn.addEventListener("click", (e) => {
            if (e && typeof e.preventDefault === "function") e.preventDefault();
            if (guessBtn && typeof guessBtn.click === "function") {
              guessBtn.click();
            } else if (fullBtn && typeof fullBtn.click === "function") {
              fullBtn.click();
            }
          });
        }

        if (suggestedBox && typeof suggestedBox.addEventListener === "function") {
          suggestedBox.addEventListener("click", (e) => {
            if (e && typeof e.preventDefault === "function") e.preventDefault();
            if (fullBtn && typeof fullBtn.click === "function") {
              fullBtn.click();
            }
          });
        }

        if (copyAddrBtn && typeof copyAddrBtn.addEventListener === "function") {
          copyAddrBtn.addEventListener("click", (e) => {
            if (e && typeof e.preventDefault === "function") e.preventDefault();
            const txt = (addrInput.value || "").trim();
            if (!txt) return;
            if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(txt).then(() => {
                if (statusHint) {
                  statusHint.textContent = "📋 Address Copied!";
                  setTimeout(() => { if (statusHint) statusHint.textContent = ""; }, 2000);
                }
              }).catch(() => {});
            }
          });
        }

        if (moreToolsBtn && secondaryTools && typeof moreToolsBtn.addEventListener === "function") {
          moreToolsBtn.addEventListener("click", (e) => {
            if (e && typeof e.preventDefault === "function") e.preventDefault();
            const isHidden = secondaryTools.style.display === "none" || !secondaryTools.style.display;
            secondaryTools.style.display = isHidden ? "flex" : "none";
            if (typeof moreToolsBtn.setAttribute === "function") {
              moreToolsBtn.setAttribute("aria-expanded", isHidden ? "true" : "false");
            }
            moreToolsBtn.textContent = isHidden ? "Less ▴" : "More ▾";
          });
        }

        helper._deenRefreshPreview = updateDetectedDisplay;

        addrInput.addEventListener("input", () => {
          updateDetectedDisplay();
        });
      }

      // Auto-normalize upon initial modal population
      const rawCurrent = addrInput.value || "";
      if (rawCurrent.trim().length > 5 && addrInput.dataset.deenNormalized !== "true") {
        addrInput.dataset.deenRawAddress = rawCurrent;
        let buildFull = typeof buildFullAddress === "function" ? buildFullAddress : null;
        if (!buildFull && typeof require !== "undefined") {
          try { buildFull = require("./parser.js").buildFullAddress; } catch (e) {}
        }
        const cleaned = normalizeAddressForPathao(rawCurrent).replace(/[,.\s-]+$/, "");
        if (cleaned && cleaned !== rawCurrent) {
          addrInput.value = cleaned;
          addrInput.dispatchEvent(new Event("input", { bubbles: true }));
          addrInput.dispatchEvent(new Event("change", { bubbles: true }));
          addrInput.dataset.deenNormalized = "true";
          const revertBtn = helper && typeof helper.querySelector === "function" ? helper.querySelector("#deen-ptc-btn-revert") : null;
          if (revertBtn && revertBtn.style) revertBtn.style.display = "inline-flex";
          const statusHint = helper && typeof helper.querySelector === "function" ? helper.querySelector("#deen-ptc-status-hint") : null;
          if (statusHint) {
            statusHint.textContent = "✨ Auto-cleaned for Pathao";
            setTimeout(() => { if (statusHint) statusHint.textContent = ""; }, 3000);
          }
          const matchBtn = helper && typeof helper.querySelector === "function" ? helper.querySelector("#deen-ptc-btn-match") : null;
          if (matchBtn && typeof matchBtn.click === "function") matchBtn.click();
        } else {
          addrInput.dataset.deenNormalized = "true";
          const matchBtn = helper && typeof helper.querySelector === "function" ? helper.querySelector("#deen-ptc-btn-match") : null;
          if (matchBtn && typeof matchBtn.click === "function") matchBtn.click();
        }

        if (helper && typeof helper._deenRefreshPreview === "function") {
          helper._deenRefreshPreview();
        } else {
          const detectedEl = helper && typeof helper.querySelector === "function" ? helper.querySelector("#deen-ptc-detected-text") : null;
          let parseBD = typeof parseBDAddress === "function" ? parseBDAddress : null;
          if (!parseBD && typeof require !== "undefined") {
            try { parseBD = require("./parser.js").parseBDAddress; } catch (e) {}
          }
          const parsed = parseBD ? parseBD(rawCurrent) : null;
          if (detectedEl && parsed) {
            const pcText = parsed.postcode ? ` (${parsed.postcode})` : "";
            detectedEl.innerHTML = `📍 City: <strong>${escapeHTML(parsed.district || 'Dhaka')}</strong> | Zone: <strong>${escapeHTML(parsed.zone || 'N/A')}</strong>${pcText}`;
          }
        }
      }
    });

    // 2. Bulk Order Pathao Modal (#ptc-bulk-modal-overlay)
    const bulkModal = document.getElementById("ptc-bulk-modal-overlay");
    if (bulkModal && !document.getElementById("deen-ptc-bulk-helper")) {
      const footerOrHeader = bulkModal.querySelector("#ptc-modal-footer, .modal-footer, .modal-content, [class*='footer']") || bulkModal;
      const bulkHelper = document.createElement("div");
      bulkHelper.id = "deen-ptc-bulk-helper";
      bulkHelper.className = "deen-ptc-bulk-helper";
      bulkHelper.innerHTML = `
        <span class="deen-ptc-badge"><svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>DEEN Normalizer</span>
        <button type="button" class="deen-ptc-btn deen-ptc-btn-clean" id="deen-ptc-btn-bulk-clean">
          <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg>Normalize All Addresses
        </button>
        <button type="button" class="deen-ptc-btn deen-ptc-btn-full" id="deen-ptc-btn-bulk-clean-names">
          <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>Normalize All Names
        </button>
        <button type="button" class="deen-ptc-btn deen-ptc-btn-guess" id="deen-ptc-btn-bulk-copy-tsv" title="Copy all rows formatted for direct paste into Pathao Bulk Order (ItemType cell)">
          <svg class="deen-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>Copy for Pathao Bulk
        </button>
        <span class="deen-ptc-status-hint" id="deen-ptc-bulk-status" role="status" aria-live="polite"></span>
      `;

      footerOrHeader.prepend(bulkHelper);

      const bulkCleanBtn = bulkHelper.querySelector("#deen-ptc-btn-bulk-clean");
      const bulkCleanNamesBtn = bulkHelper.querySelector("#deen-ptc-btn-bulk-clean-names");
      const bulkCopyTsvBtn = bulkHelper.querySelector("#deen-ptc-btn-bulk-copy-tsv");
      const bulkStatus = bulkHelper.querySelector("#deen-ptc-bulk-status");

      const setBulkStatus = (msg) => {
        if (!bulkStatus) return;
        bulkStatus.textContent = msg;
        setTimeout(() => { if (bulkStatus && bulkStatus.textContent === msg) bulkStatus.textContent = ""; }, 4500);
      };

      const getNormNameFn = () => {
        let fn = typeof normalizeCustomerName === "function" ? normalizeCustomerName : null;
        if (!fn && typeof _parser !== "undefined" && _parser && typeof _parser.normalizeCustomerName === "function") {
          fn = _parser.normalizeCustomerName;
        }
        if (!fn && typeof require !== "undefined") {
          try { fn = require("./parser.js").normalizeCustomerName; } catch (e) {}
        }
        return fn;
      };

      const getFullAddrFn = () => {
        let fn = typeof buildFullAddress === "function" ? buildFullAddress : null;
        if (!fn && typeof _parser !== "undefined" && _parser && typeof _parser.buildFullAddress === "function") {
          fn = _parser.buildFullAddress;
        }
        if (!fn && typeof require !== "undefined") {
          try { fn = require("./parser.js").buildFullAddress; } catch (e) {}
        }
        return fn;
      };

      const getParseBDAddressFn = () => {
        let fn = typeof parseBDAddress === "function" ? parseBDAddress : null;
        if (!fn && typeof _parser !== "undefined" && _parser && typeof _parser.parseBDAddress === "function") {
          fn = _parser.parseBDAddress;
        }
        if (!fn && typeof require !== "undefined") {
          try { fn = require("./parser.js").parseBDAddress; } catch (e) {}
        }
        return fn;
      };

      const findBulkModalTableInfo = () => {
        // Prefer master Handsontable table so we never pick a frozen header/corner clone
        const masterTable = bulkModal.querySelector(".ht_master table.htCore");
        const candidates = masterTable
          ? [masterTable]
          : Array.from(bulkModal.querySelectorAll("table.htCore, table"));

        for (const table of candidates) {
          const cloneTopHeader = bulkModal.querySelector(".ht_clone_top thead tr");
          const headerRow = table.querySelector("thead tr") || cloneTopHeader || table.querySelector("tr");
          if (!headerRow) continue;

          // Use ALL child cells (th + td) so index i matches tbodyRow.children[i] 1-to-1
          // (Handsontable puts row number inside <th class="rowHeader"> in tbody!)
          const headerEls = headerRow.children && headerRow.children.length > 0
            ? Array.from(headerRow.children)
            : Array.from(headerRow.querySelectorAll("th, td"));
          const headers = headerEls.map(c => (c.textContent || "").replace(/[\u25BC\u25BE\u25B2\u25B4▼▲]+/g, "").replace(/\s+/g, " ").trim());
          const joined = headers.join(" ");
          if (!/address/i.test(joined) && !/recipient/i.test(joined) && !/order\s*id/i.test(joined)) continue;

          const colIdx = (rx, excl) => headers.findIndex(h => rx.test(h) && (!excl || !excl.test(h)));
          const orderIdCol = colIdx(/order\s*id/i);
          const nameCol = colIdx(
            /(?:recipient\s*name|customer\s*name|^name$)/i,
            /(?:address|phone|mobile|email|store|city|zone|area|weight|price|cod|secondary|item)/i
          );
          const phoneCol = colIdx(/(?:phone|mobile)/i, /secondary/i);
          const addrCol = colIdx(/address/i);
          const codCol = colIdx(/(?:collectable|amount|cod|total|price)/i);
          const noteCol = colIdx(/(?:^note$|item\s*desc|description)/i, /special\s*instruction/i);
          const specialInstCol = colIdx(/special\s*instruction/i);
          const itemTypeCol = colIdx(/item\s*type/i);
          const qtyCol = colIdx(/(?:quantity|qty)/i);
          const weightCol = colIdx(/weight/i);

          const tbodyRows = Array.from(table.querySelectorAll("tbody tr")).filter(tr => {
            if (tr === headerRow) return false;
            const tds = tr.querySelectorAll("td");
            return tds.length > 0;
          });

          const getRowCell = (tr, idx) => {
            if (!tr || idx < 0) return null;
            const allCells = tr.children && tr.children.length > 0
              ? Array.from(tr.children)
              : Array.from(tr.querySelectorAll("th, td"));
            if (allCells.length === headers.length) {
              return allCells[idx] || null;
            }
            // Fallback: if tbody has no leading row-header <th>, shift by the number of leading empty header cells
            const tds = Array.from(tr.querySelectorAll("td"));
            const leadingEmpty = headers[0] === "" && allCells.length === headers.length - 1 ? 1 : 0;
            return (tds[idx - leadingEmpty] || allCells[idx] || null);
          };

          return {
            table,
            headers,
            tbodyRows,
            getRowCell,
            orderIdCol,
            nameCol,
            phoneCol,
            addrCol,
            codCol,
            noteCol,
            specialInstCol,
            itemTypeCol,
            qtyCol,
            weightCol
          };
        }
        return null;
      };

      const getCellText = (cell) => {
        if (!cell) return "";
        const inp = cell.querySelector ? cell.querySelector("input, textarea") : null;
        if (inp && typeof inp.value === "string") return inp.value.trim();
        return (cell.textContent || "").trim();
      };

      const setCellText = (cell, newVal) => {
        if (!cell) return false;
        const inp = cell.querySelector ? cell.querySelector("input, textarea") : null;
        if (inp && typeof inp.value === "string") {
          if (inp.value === newVal) return false;
          inp.value = newVal;
          inp.dispatchEvent(new Event("input", { bubbles: true }));
          inp.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        }
        const cur = (cell.textContent || "").trim();
        if (cur === newVal) return false;
        cell.textContent = newVal;
        if (cell.dataset) cell.dataset.deenOriginal = cur;
        return true;
      };

      const sanitizeTsvCell = (val) => String(val === null || val === undefined ? "" : val).replace(/[\t\r\n]+/g, " ").trim();

      const formatCleanAddress = (raw) => {
        if (!raw) return "";
        const buildFull = getFullAddrFn();
        const cleaned = buildFull ? buildFull(raw) : normalizeAddressForPathao(raw);
        return (cleaned || normalizeAddressForPathao(raw) || raw).replace(/[,.\s-]+$/, "").trim();
      };

      if (bulkCleanBtn) {
        bulkCleanBtn.addEventListener("click", () => {
          let count = 0;
          if (typeof window !== "undefined" && window.hotInstance && typeof window.hotInstance.getData === "function") {
            const hot = window.hotInstance;
            const data = hot.getData();
            const colHeaders = hot.getColHeader() || [];
            let addrColIdx = colHeaders.findIndex(h => /address/i.test(h));
            if (addrColIdx === -1) addrColIdx = 2;

            data.forEach((row, rowIdx) => {
              const current = row[addrColIdx];
              if (current && typeof current === "string") {
                const cleaned = formatCleanAddress(current);
                if (cleaned && cleaned !== current) {
                  hot.setDataAtCell(rowIdx, addrColIdx, cleaned);
                  count++;
                }
              }
            });
            hot.render();
          }

          // DOM Table fallback (works in Chrome isolated content script world!)
          const tableInfo = findBulkModalTableInfo();
          if (tableInfo && tableInfo.addrCol >= 0) {
            tableInfo.tbodyRows.forEach(tr => {
              const cell = tableInfo.getRowCell(tr, tableInfo.addrCol);
              const raw = getCellText(cell);
              if (!raw) return;
              const cleaned = formatCleanAddress(raw);
              if (cleaned && cleaned !== raw && setCellText(cell, cleaned)) {
                count++;
              }
            });
          }

          const textareas = bulkModal.querySelectorAll("textarea, input[name*='address'], td[data-col*='address']");
          textareas.forEach(ta => {
            if (ta.value) {
              const cleaned = formatCleanAddress(ta.value);
              if (cleaned && cleaned !== ta.value) {
                ta.value = cleaned;
                ta.dispatchEvent(new Event("input", { bubbles: true }));
                ta.dispatchEvent(new Event("change", { bubbles: true }));
                count++;
              }
            }
          });

          setBulkStatus(count > 0 ? `✅ Normalized ${count} address${count > 1 ? "es" : ""}!` : "✨ Addresses already clean");
        });
      }

      if (bulkCleanNamesBtn) {
        bulkCleanNamesBtn.addEventListener("click", () => {
          const normFn = getNormNameFn();
          let count = 0;

          if (normFn && typeof window !== "undefined" && window.hotInstance && typeof window.hotInstance.getData === "function") {
            const hot = window.hotInstance;
            const data = hot.getData();
            const colHeaders = hot.getColHeader() || [];
            let nameColIdx = colHeaders.findIndex(h =>
              /(?:name|recipient|customer)/i.test(h) && !/(?:address|phone|mobile|email|store|city|zone|area|weight|price|cod|secondary)/i.test(h)
            );
            if (nameColIdx === -1) nameColIdx = 0;

            data.forEach((row, rowIdx) => {
              const current = row[nameColIdx];
              if (current && typeof current === "string") {
                const cleaned = normFn(current);
                if (cleaned && cleaned !== current) {
                  hot.setDataAtCell(rowIdx, nameColIdx, cleaned);
                  count++;
                }
              }
            });
            hot.render();
          }

          // DOM Table fallback (works in Chrome isolated content script world!)
          if (normFn) {
            const tableInfo = findBulkModalTableInfo();
            if (tableInfo && tableInfo.nameCol >= 0) {
              tableInfo.tbodyRows.forEach(tr => {
                const cell = tableInfo.getRowCell(tr, tableInfo.nameCol);
                const raw = getCellText(cell);
                if (!raw) return;
                const cleaned = normFn(raw);
                if (cleaned && cleaned !== raw && setCellText(cell, cleaned)) {
                  count++;
                }
              });
            }

            const nameInputs = bulkModal.querySelectorAll(
              "input[name*='name'], input[name*='recipient'], input[name*='customer_name'], td[data-col*='name'] input, td[data-col*='name'] textarea"
            );
            nameInputs.forEach(inp => {
              if (inp.value) {
                const cleaned = normFn(inp.value);
                if (cleaned && cleaned !== inp.value) {
                  inp.value = cleaned;
                  inp.dispatchEvent(new Event("input", { bubbles: true }));
                  inp.dispatchEvent(new Event("change", { bubbles: true }));
                  count++;
                }
              }
            });
          }

          setBulkStatus(count > 0 ? `✅ Normalized ${count} customer name${count > 1 ? "s" : ""}!` : "✨ Names already clean");
        });
      }

      if (bulkCopyTsvBtn) {
        bulkCopyTsvBtn.addEventListener("click", async () => {
          const normNameFn = getNormNameFn();
          const parseBD = getParseBDAddressFn();
          const storeName = "DEEN";

          const extractedRows = [];

          // 1. Try Handsontable instance if accessible
          if (typeof window !== "undefined" && window.hotInstance && typeof window.hotInstance.getData === "function") {
            const hot = window.hotInstance;
            const data = hot.getData() || [];
            const headers = (hot.getColHeader() || []).map(h => String(h || "").trim());
            const colIdx = (rx, excl) => headers.findIndex(h => rx.test(h) && (!excl || !excl.test(h)));
            const orderIdCol = colIdx(/order\s*id/i);
            const nameCol = colIdx(/(?:recipient\s*name|customer\s*name|^name$)/i, /(?:address|phone|mobile|email|store|city|zone|area|weight|price|cod|secondary|item)/i);
            const phoneCol = colIdx(/(?:phone|mobile)/i, /secondary/i);
            const addrCol = colIdx(/address/i);
            const codCol = colIdx(/(?:collectable|amount|cod|total|price)/i);
            const noteCol = colIdx(/(?:^note$|item\s*desc|description)/i, /special\s*instruction/i);
            const specialInstCol = colIdx(/special\s*instruction/i);
            const itemTypeCol = colIdx(/item\s*type/i);
            const qtyCol = colIdx(/(?:quantity|qty)/i);
            const weightCol = colIdx(/weight/i);

            data.forEach(row => {
              const orderId = orderIdCol >= 0 ? String(row[orderIdCol] || "").trim() : "";
              const name = nameCol >= 0 ? String(row[nameCol] || "").trim() : "";
              const phone = phoneCol >= 0 ? String(row[phoneCol] || "").trim() : "";
              const addr = addrCol >= 0 ? String(row[addrCol] || "").trim() : "";
              const cod = codCol >= 0 ? String(row[codCol] || "").trim() : "";
              const note = noteCol >= 0 ? String(row[noteCol] || "").trim() : "";
              const specialInst = specialInstCol >= 0 ? String(row[specialInstCol] || "").trim() : "";
              const itemType = itemTypeCol >= 0 ? String(row[itemTypeCol] || "").trim() : "";
              const qty = qtyCol >= 0 ? String(row[qtyCol] || "").trim() : "";
              const weight = weightCol >= 0 ? String(row[weightCol] || "").trim() : "";
              if (orderId || phone || name || addr) {
                extractedRows.push({ orderId, name, phone, addr, cod, note, specialInst, itemType, qty, weight });
              }
            });
          }

          // 2. Fallback to DOM table (Chrome isolated world)
          if (extractedRows.length === 0) {
            const tableInfo = findBulkModalTableInfo();
            if (tableInfo) {
              tableInfo.tbodyRows.forEach(tr => {
                const orderId = tableInfo.orderIdCol >= 0 ? getCellText(tableInfo.getRowCell(tr, tableInfo.orderIdCol)) : "";
                const name = tableInfo.nameCol >= 0 ? getCellText(tableInfo.getRowCell(tr, tableInfo.nameCol)) : "";
                const phone = tableInfo.phoneCol >= 0 ? getCellText(tableInfo.getRowCell(tr, tableInfo.phoneCol)) : "";
                const addr = tableInfo.addrCol >= 0 ? getCellText(tableInfo.getRowCell(tr, tableInfo.addrCol)) : "";
                const cod = tableInfo.codCol >= 0 ? getCellText(tableInfo.getRowCell(tr, tableInfo.codCol)) : "";
                const note = tableInfo.noteCol >= 0 ? getCellText(tableInfo.getRowCell(tr, tableInfo.noteCol)) : "";
                const specialInst = tableInfo.specialInstCol >= 0 ? getCellText(tableInfo.getRowCell(tr, tableInfo.specialInstCol)) : "";
                const itemType = tableInfo.itemTypeCol >= 0 ? getCellText(tableInfo.getRowCell(tr, tableInfo.itemTypeCol)) : "";
                const qty = tableInfo.qtyCol >= 0 ? getCellText(tableInfo.getRowCell(tr, tableInfo.qtyCol)) : "";
                const weight = tableInfo.weightCol >= 0 ? getCellText(tableInfo.getRowCell(tr, tableInfo.weightCol)) : "";
                if (orderId || phone || name || addr) {
                  extractedRows.push({ orderId, name, phone, addr, cod, note, specialInst, itemType, qty, weight });
                }
              });
            }
          }

          if (extractedRows.length === 0) {
            setBulkStatus("⚠️ No orders found in table");
            return;
          }

          // Exact 14-column Pathao Bulk Order format (paste into row 1, ItemType cell):
          // ItemType | StoreName | MerchantOrderId | RecipientName(*) | RecipientPhone(*) |
          // RecipientAddress(*) | RecipientCity(*) | RecipientZone(*) | RecipientArea |
          // AmountToCollect(*) | ItemQuantity | ItemWeight | ItemDesc | SpecialInstruction
          // ONLY split / suffix for Sylhet (" s"), Wari (" w"), and Cumilla (" c").
          // Mirpur, Warehouse, Online, etc. stay together under the main order number (no suffix).
          const getOutletSuffix = (outletName) => {
            const low = String(outletName || "").trim().toLowerCase();
            if (/cumilla|comilla/.test(low)) return " c";
            if (/sylhet/.test(low)) return " s";
            if (/wari/.test(low)) return " w";
            return "";
          };

          const getOutletsForOrder = (orderId) => {
            if (!orderId || typeof document === "undefined" || typeof document.querySelector !== "function") return [];
            const id = String(orderId).replace(/^#/, "").trim();
            if (!id) return [];
            // Find matching WooCommerce Orders table row
            const row = document.querySelector(`tr#order-${id}, tr#post-${id}, tr[data-order-id='${id}']`);
            if (!row || typeof row.querySelector !== "function") return [];
            const outletCell = row.querySelector("td.column-outlet, td[class*='outlet']");
            if (!outletCell) return [];
            const rawLines = (outletCell.innerText || outletCell.textContent || "")
              .split(/\r?\n/)
              .map(l => l.replace(/^[↳→>\s-]+/, "").trim())
              .filter(l => l && !/^online$/i.test(l));
            // Collapse non-split outlets (Mirpur, Warehouse, etc.) into a single main bucket,
            // and keep only Cumilla, Sylhet, Wari as separate split rows.
            const splitOutlets = [];
            let hasMainBucket = false;
            rawLines.forEach(name => {
              const sfx = getOutletSuffix(name);
              if (sfx) {
                if (!splitOutlets.some(o => o.suffix === sfx)) {
                  splitOutlets.push({ label: name, suffix: sfx });
                }
              } else {
                hasMainBucket = true;
              }
            });
            const result = [];
            if (hasMainBucket) result.push({ label: "", suffix: "" });
            splitOutlets.forEach(o => result.push(o));
            return result;
          };

          const tsvLines = [];
          extractedRows.forEach(r => {
            const rawItemType = sanitizeTsvCell(r.itemType).replace(/[\u25BC\u25BE▼]+/g, "").trim().toLowerCase();
            const itemType = (rawItemType === "parcel" || rawItemType === "exchange" || rawItemType === "document")
              ? rawItemType
              : (/exchange/i.test(r.note) ? "exchange" : "parcel");
            const cleanOrderId = sanitizeTsvCell(r.orderId).replace(/^#/, "");
            const cleanName = sanitizeTsvCell(normNameFn ? normNameFn(r.name) : r.name);
            const cleanPhone = sanitizeTsvCell(typeof normalizeBDPhone === "function" ? (normalizeBDPhone(r.phone) || r.phone) : r.phone);
            const parsed = parseBD ? parseBD(r.addr) : null;
            const cleanAddr = sanitizeTsvCell(normalizeAddressForPathao(r.addr).replace(/[,.\s-]+$/, "").trim() || formatCleanAddress(r.addr));
            const city = sanitizeTsvCell((parsed && (parsed.district || parsed.pathaoCityName)) || "");
            const rawZone = (parsed && parsed.zone) ? String(parsed.zone).trim() : "";
            const pathaoZone = (parsed && parsed.pathaoZoneName) ? String(parsed.pathaoZoneName).trim() : "";
            const zone = sanitizeTsvCell(
              (rawZone && (!pathaoZone || (/\bsadar\b/i.test(pathaoZone) && !/\bsadar\b/i.test(rawZone))))
                ? rawZone
                : (pathaoZone || rawZone)
            );
            const area = "";
            const numericCod = sanitizeTsvCell(String(bengaliToAsciiDigits(r.cod || "")).replace(/[^0-9.]/g, "")) || "0";
            const qty = sanitizeTsvCell(String(bengaliToAsciiDigits(r.qty || "")).replace(/[^0-9]/g, "")) || "1";
            const weight = sanitizeTsvCell(String(bengaliToAsciiDigits(r.weight || "")).replace(/[^0-9.]/g, "")) || "0.5";
            const itemDesc = sanitizeTsvCell(r.note);
            const specialInstruction = sanitizeTsvCell(r.specialInst);

            const outlets = getOutletsForOrder(cleanOrderId);
            if (outlets.length >= 2) {
              // Split multi-outlet orders into separate pastable rows (main + Sylhet/Wari/Cumilla)
              outlets.forEach((outletObj, idx) => {
                const splitOrderId = `${cleanOrderId}${outletObj.suffix}`;
                const splitCod = idx === 0 ? numericCod : "0";
                const splitNote = outletObj.label ? `${itemDesc}${itemDesc ? " " : ""}[${outletObj.label}]` : itemDesc;
                tsvLines.push([
                  itemType,
                  sanitizeTsvCell(storeName),
                  splitOrderId,
                  cleanName,
                  cleanPhone,
                  cleanAddr,
                  city,
                  zone,
                  area,
                  splitCod,
                  "1",
                  weight,
                  splitNote,
                  specialInstruction
                ].join("\t"));
              });
            } else {
              const suffix = outlets.length === 1 ? outlets[0].suffix : "";
              tsvLines.push([
                itemType,
                sanitizeTsvCell(storeName),
                `${cleanOrderId}${suffix}`,
                cleanName,
                cleanPhone,
                cleanAddr,
                city,
                zone,
                area,
                numericCod,
                qty,
                weight,
                itemDesc,
                specialInstruction
              ].join("\t"));
            }
          });

          const tsv = tsvLines.join("\n");
          let copied = false;

          if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            try {
              await navigator.clipboard.writeText(tsv);
              copied = true;
            } catch (e) {}
          }

          if (!copied && typeof document !== "undefined") {
            try {
              const ta = document.createElement("textarea");
              ta.value = tsv;
              ta.style.position = "fixed";
              ta.style.opacity = "0";
              document.body.appendChild(ta);
              ta.focus();
              ta.select();
              copied = document.execCommand("copy");
              document.body.removeChild(ta);
            } catch (e) {}
          }

          if (copied) {
            const missingWarnings = tsvLines.reduce((cnt, line) => {
              const cols = line.split("\t");
              const bad = !cols[4] || !cols[6] || !cols[7] || !cols[9] || cols[9] === "0";
              return cnt + (bad ? 1 : 0);
            }, 0);
            if (missingWarnings > 0) {
              setBulkStatus(`⚠️ Copied ${extractedRows.length} order${extractedRows.length > 1 ? "s" : ""} (${missingWarnings} missing City/Zone/Phone/COD — review red cells after paste).`);
            } else {
              setBulkStatus(`✅ Copied ${extractedRows.length} ready order${extractedRows.length > 1 ? "s" : ""}! Paste into ItemType cell on Pathao Bulk.`);
            }
          } else {
            setBulkStatus("⚠️ Clipboard copy blocked — check browser permissions");
          }
        });
      }
    }

    // 3. Reset normalization state when clicking "Send with Pathao" on a new order
    const openBtns = document.querySelectorAll(".ptc-open-modal-button");
    openBtns.forEach(btn => {
      if (!btn) return;
      if (!btn.dataset) btn.dataset = {};
      if (!btn.dataset.deenNormalizerBound && typeof btn.addEventListener === "function") {
        btn.dataset.deenNormalizerBound = "true";
        btn.addEventListener("click", () => {
          try {
            const row = btn.closest("tr");
            if (row && typeof extractRowOrderDetails === "function") {
              const rowDetails = extractRowOrderDetails(row);
              if (rowDetails && rowDetails.orderId) {
                if (typeof window !== "undefined") {
                  window.__deenActivePathaoOrderId = rowDetails.orderId;
                  window.__deenActivePathaoOrderDetails = rowDetails;
                }
              }
            }
          } catch (e) {}
          setTimeout(() => {
            const addrInput = document.querySelector("#ptc_wc_shipping_address, [name='ptc_wc_shipping_address']");
            if (addrInput) {
              addrInput.dataset.deenNormalized = "false";
              delete addrInput.dataset.deenRawAddress;
            }
            const nameInput = findPathaoModalNameInput(document);
            if (nameInput && nameInput.dataset) {
              nameInput.dataset.deenNameNormalized = "false";
              delete nameInput.dataset.deenOriginalName;
            }
          }, 50);
        });
      }
    });
  }

  // Deprecated/Dropped Pathao dispatch toolbar stubs (clean up if present)
  function updateBulkDispatchBar() {
    const existing = document.getElementById("deen-wc-bulk-bar");
    if (existing) existing.remove();
  }

  function initBulkDispatchBar() {
    updateBulkDispatchBar();
  }

  /**
   * In-Page Extension Update Notification Banner for WooCommerce Admin
   * Informs merchants immediately when an update has been pushed to GitHub
   */
  function checkInPageUpdateNotice() {
    if (!isExtensionValid() || typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
    chrome.storage.local.get(["deen_update_info", "deen_update_dismissed"], (res) => {
      if (!isExtensionValid()) return;
      const info = res && res.deen_update_info;
      if (!info || !info.updateAvailable) return;
      if (res.deen_update_dismissed === info.latestCommitFull) return;

      if (typeof document === "undefined" || !document.body) return;
      if (document.getElementById("deen-wc-update-pill")) return;

      const pill = document.createElement("div");
      pill.id = "deen-wc-update-pill";
      pill.style.cssText = `
        position: fixed;
        bottom: 24px;
        right: 24px;
        z-index: 999999;
        background: linear-gradient(135deg, #1e1b4b 0%, #0f172a 100%);
        border: 1px solid rgba(99, 102, 241, 0.6);
        border-radius: 10px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
        padding: 10px 14px;
        display: flex;
        align-items: center;
        gap: 12px;
        color: #ffffff;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12px;
      `;
      pill.innerHTML = `
        <span style="font-size: 18px;">🚀</span>
        <div style="line-height: 1.3;">
          <div style="font-weight: 700; color: #38bdf8; display: flex; align-items: center; gap: 6px;">
            <span>DEEN Extension Update Available</span>
            <span style="font-size: 10px; font-family: monospace; background: rgba(56, 189, 248, 0.2); color: #38bdf8; padding: 1px 6px; border-radius: 4px; border: 1px solid rgba(56, 189, 248, 0.4);">${escapeHTML(info.latestCommit || "NEW")}</span>
          </div>
          <div style="font-size: 11px; color: #cbd5e1; max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHTML(info.commitMessage || "New updates pushed to GitHub main branch")}</div>
        </div>
        <div style="display: flex; align-items: center; gap: 6px;">
          <button id="deen-wc-btn-update-download" style="background: #0369a1; color: #fff; border: 1px solid #38bdf8; border-radius: 6px; padding: 4px 8px; font-size: 11px; font-weight: 600; cursor: pointer;">Download ZIP</button>
          <button id="deen-wc-btn-update-dismiss" style="background: transparent; color: #94a3b8; border: none; font-size: 14px; cursor: pointer; padding: 2px 4px;" title="Dismiss update notification">✕</button>
        </div>
      `;

      document.body.appendChild(pill);

      const dlBtn = pill.querySelector("#deen-wc-btn-update-download");
      if (dlBtn) {
        dlBtn.addEventListener("click", () => {
          const downloadUrl = info.downloadUrl || "https://github.com/Sajid-ul-Islam/deen-delivery-parser/archive/refs/heads/main.zip";
          window.open(downloadUrl, "_blank");
        });
      }

      const dismissBtn = pill.querySelector("#deen-wc-btn-update-dismiss");
      if (dismissBtn) {
        dismissBtn.addEventListener("click", () => {
          pill.remove();
          if (info.latestCommitFull) {
            chrome.storage.local.set({ "deen_update_dismissed": info.latestCommitFull });
          }
        });
      }
    });
  }

  /**
   * Extract Pathao / courier API credentials from page DOM elements (e.g. settings page)
   */
  function extractCredentialsFromDOM(doc) {
    const root = doc || (typeof document !== "undefined" ? document : null);
    if (!root || typeof root.querySelector !== "function") return null;

    function getVal(selectors) {
      for (const sel of selectors) {
        try {
          const el = root.querySelector(sel);
          if (el && typeof el.value === "string" && el.value.trim()) {
            return el.value.trim();
          }
        } catch (e) {}
      }
      return "";
    }

    const clientId = getVal([
      "#ptc_client_id", "[name='ptc_client_id']", "#client_id", "[name='client_id']",
      "#pathao_client_id", "[name='pathao_client_id']", "#wc_pathao_client_id",
      "[name='wc_pathao_client_id']", "#woocommerce_pathao_client_id", "[name='woocommerce_pathao_client_id']"
    ]);

    const clientSecret = getVal([
      "#ptc_client_secret", "[name='ptc_client_secret']", "#client_secret", "[name='client_secret']",
      "#pathao_client_secret", "[name='pathao_client_secret']", "#wc_pathao_client_secret",
      "[name='wc_pathao_client_secret']", "#woocommerce_pathao_client_secret", "[name='woocommerce_pathao_client_secret']"
    ]);

    const username = getVal([
      "#ptc_username", "[name='ptc_username']", "#username", "[name='username']",
      "#pathao_username", "[name='pathao_username']", "#pathao_email", "[name='pathao_email']",
      "#ptc_email", "[name='ptc_email']"
    ]);

    const password = getVal([
      "#ptc_password", "[name='ptc_password']", "#password", "[name='password']",
      "#pathao_password", "[name='pathao_password']"
    ]);

    const bearerToken = getVal([
      "#ptc_token", "[name='ptc_token']", "#pathao_token", "[name='pathao_token']",
      "#bearer_token", "[name='bearer_token']", "#access_token", "[name='access_token']",
      "#pathao_bearer_token", "[name='pathao_bearer_token']"
    ]);

    const storeId = getVal([
      "#ptc_store_id", "[name='ptc_store_id']", "#pathao_store_id", "[name='pathao_store_id']",
      "#store_id", "[name='store_id']", "#merchant_id", "[name='merchant_id']"
    ]);

    const steadfastApiKey = getVal([
      "#steadfast_api_key", "[name='steadfast_api_key']", "#api_key", "[name='api_key']"
    ]);

    const steadfastSecretKey = getVal([
      "#steadfast_secret_key", "[name='steadfast_secret_key']", "#secret_key", "[name='secret_key']"
    ]);

    if (!clientId && !bearerToken && !steadfastApiKey) return null;

    let adminUser = "";
    try {
      const userEl = root.querySelector(".display-name") || root.querySelector("#wp-admin-bar-my-account .display-name");
      if (userEl && userEl.textContent) adminUser = userEl.textContent.trim();
    } catch (e) {}

    let userLogin = "";
    try {
      const loginEl = root.querySelector("#wp-admin-bar-user-info .username") || root.querySelector(".username");
      if (loginEl && loginEl.textContent) userLogin = loginEl.textContent.trim();
    } catch (e) {}

    let userRole = "Administrator";
    let userPermissions = "Full Store & Settings Access (manage_options, manage_woocommerce)";
    try {
      const isShopMgr = root.body && (root.body.classList && (root.body.classList.contains("role-shop_manager") || root.body.classList.contains("shop_manager")));
      const hasSettings = Boolean(root.getElementById && (root.getElementById("menu-settings") || root.getElementById("menu-plugins")));
      if (isShopMgr && !hasSettings) {
        userRole = "Shop Manager";
        userPermissions = "WooCommerce & Courier Dispatch Access (manage_woocommerce)";
      }
    } catch (e) {}

    return {
      clientId,
      clientSecret,
      username,
      password,
      bearerToken,
      storeId,
      steadfastApiKey,
      steadfastSecretKey,
      adminUser,
      userLogin,
      userRole,
      userPermissions
    };
  }

  /**
   * Auto-sync WordPress Admin credentials to DEEN Delivery Parser background worker
   */
  function initWordPressAdminAutoSync() {
    if (!isExtensionValid() || typeof document === "undefined" || !document.body) return;

    // Only run inside WordPress Admin
    const isWpAdmin = document.body.classList.contains("wp-admin") ||
                      Boolean(document.getElementById("wpadminbar")) ||
                      (typeof window !== "undefined" && window.location && window.location.pathname.includes("/wp-admin"));
    if (!isWpAdmin) return;

    // Extract admin user display name if visible
    let adminUser = "";
    const userEl = document.querySelector("#wp-admin-bar-my-account .display-name, .display-name");
    if (userEl && userEl.textContent) adminUser = userEl.textContent.trim();

    // 1. Check if current page is a courier settings page with credentials in DOM
    const creds = extractCredentialsFromDOM(document);
    if (creds && (creds.clientId || creds.bearerToken || creds.steadfastApiKey)) {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({
          action: "sync_wordpress_credentials",
          credentials: creds,
          siteUrl: typeof window !== "undefined" && window.location ? window.location.origin : "https://deencommerce.com",
          adminUser: adminUser || creds.adminUser || "Admin",
          userLogin: creds.userLogin || adminUser || "admin",
          userRole: creds.userRole || "Administrator",
          userPermissions: creds.userPermissions || "Full Store & Settings Access (manage_options, manage_woocommerce)"
        }, () => {});
      }

      // Inject friendly confirmation badge on settings page
      if (!document.getElementById("deen-wp-synced-badge")) {
        const targetHeader = document.querySelector(".wrap > h1, .wrap > h2, form[action*='options.php']");
        if (targetHeader) {
          const badge = document.createElement("div");
          badge.id = "deen-wp-synced-badge";
          badge.className = "deen-wp-synced-badge";
          badge.style.cssText = "display: inline-flex; align-items: center; gap: 8px; margin: 10px 0 16px; padding: 8px 14px; background: #0f172a; border: 1px solid #10b981; border-radius: 8px; color: #10b981; font-size: 13px; font-weight: 600; box-shadow: 0 4px 12px rgba(16, 185, 129, 0.15);";
          badge.innerHTML = `<span>⚡ DEEN Delivery Parser:</span> <span style="color: #f8fafc; font-weight: 400;">Courier API Keys Auto-Synced to Chrome Extension</span> <span style="font-size: 11px; background: #10b981; color: #0f172a; padding: 2px 6px; border-radius: 4px; font-weight: 700;">ACTIVE</span>`;
          if (targetHeader.nextSibling) {
            targetHeader.parentNode.insertBefore(badge, targetHeader.nextSibling);
          } else {
            targetHeader.appendChild(badge);
          }
        }
      }
      return;
    }

    // 2. If on orders table and no credentials cached, trigger background auto-sync probe
    if (typeof window !== "undefined" && window.location && (window.location.href.includes("page=wc-orders") || window.location.href.includes("post_type=shop_order"))) {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(["pathao_client_id", "pathao_bearer_token", "wp_connected_site"], (res) => {
          if (!isExtensionValid()) return;
          const hasCreds = Boolean(res && (res.pathao_client_id || res.pathao_bearer_token));
          if (!hasCreds && chrome.runtime && chrome.runtime.sendMessage) {
            chrome.runtime.sendMessage({
              action: "sync_from_wordpress",
              siteUrl: window.location.origin
            }, () => {});
          }
        });
      }
    }
  }

  // Initialize
  /**
   * Injects compact icon-only copy buttons beside every Phone (tel: link) and SKU
   * across ALL WooCommerce admin pages (Single Order Edit, Order Preview, Orders/Products Lists).
   */
  function injectGlobalPhoneAndSkuCopyButtons(root) {
    const scope = root || (typeof document !== "undefined" ? document : null);
    if (!scope || typeof scope.querySelectorAll !== "function" || typeof document === "undefined") return;

    const COPY_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
    const CHECK_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#15803d" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>`;

    const makeBtn = (valueToCopy, ariaLabel, className) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = className || "deen-inline-copy-btn";
      if (typeof btn.setAttribute === "function") btn.setAttribute("aria-label", ariaLabel);
      btn.title = `Copy ${valueToCopy}`;
      btn.style.cssText = "display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;min-width:22px;min-height:22px;margin-left:5px;padding:0;border:1px solid #cbd5e1;border-radius:4px;background:#ffffff;color:#475569;cursor:pointer;vertical-align:middle;line-height:1;";
      btn.innerHTML = COPY_SVG;

      btn.addEventListener("click", (e) => {
        if (e && typeof e.preventDefault === "function") e.preventDefault();
        if (e && typeof e.stopPropagation === "function") e.stopPropagation();

        const onCopied = () => {
          btn.innerHTML = CHECK_SVG;
          btn.style.borderColor = "#86efac";
          btn.style.background = "#f0fdf4";
          showWCToast(`Copied: ${valueToCopy}`);
          setTimeout(() => {
            btn.innerHTML = COPY_SVG;
            btn.style.borderColor = "#cbd5e1";
            btn.style.background = "#ffffff";
          }, 1500);
        };

        if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(valueToCopy).then(onCopied).catch(() => {});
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
            onCopied();
          } catch (err) {}
        }
      });

      return btn;
    };

    // 1. All Phone links (Billing Phone, Shipping Phone, Order Preview modal, Orders list)
    scope.querySelectorAll("a[href^='tel:']").forEach(link => {
      if (!link || (link.dataset && link.dataset.deenCopyInjected === "true")) return;
      const rawPhone = (link.textContent || link.getAttribute("href") || "").replace(/^tel:/i, "").trim();
      const phoneVal = normalizeBDPhone(rawPhone) || rawPhone.replace(/\s+/g, "");
      if (!phoneVal) return;
      if (link.dataset) link.dataset.deenCopyInjected = "true";
      const btn = makeBtn(phoneVal, "Copy phone number", "deen-inline-phone-copy-btn");
      if (link.parentNode && typeof link.parentNode.insertBefore === "function") {
        link.parentNode.insertBefore(btn, link.nextSibling);
      }
    });

    // 2. All SKU elements (Order Edit line items, Order Preview modal, Products list)
    scope.querySelectorAll(".wc-order-item-sku, td.column-sku, td.sku, .product_sku").forEach(el => {
      if (!el || (el.dataset && el.dataset.deenSkuCopyInjected === "true")) return;
      const rawText = (el.textContent || "").trim();
      const skuVal = rawText.replace(/^(?:SKU|Sku)\s*[:#-]?\s*/i, "").trim();
      if (!skuVal || skuVal.length > 64 || /^(?:n\/?a|-|–)$/i.test(skuVal)) return;
      if (el.dataset) el.dataset.deenSkuCopyInjected = "true";
      const btn = makeBtn(skuVal, "Copy SKU", "deen-inline-sku-copy-btn");
      if (typeof el.appendChild === "function") {
        el.appendChild(btn);
      }
    });

    // 3. Plain-text BD phone numbers inside WooCommerce Cart Abandonment Recovery (#wcar-admin-app)
    const wcarRoot = scope.querySelector ? scope.querySelector("#wcar-admin-app, .ca-page-content--wrapper") : null;
    if (wcarRoot && typeof document.createTreeWalker === "function" && typeof NodeFilter !== "undefined") {
      const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "INPUT", "TEXTAREA", "SELECT", "OPTION", "BUTTON", "SVG", "PATH"]);
      const PHONE_RX = /(?:(?:\+?88\s*0|0088\s*0|\+?৮৮\s*০)\s*)?(?:0?1[3-9](?:[\s.-]*\d){8}|০?১[৩-৯](?:[\s.-]*[০-৯]){8})/;
      const textNodes = [];
      const walker = document.createTreeWalker(wcarRoot, NodeFilter.SHOW_TEXT, null);
      let tn;
      while ((tn = walker.nextNode())) {
        if (tn && tn.nodeValue && tn.nodeValue.trim()) textNodes.push(tn);
      }
      textNodes.forEach(node => {
        const parent = node.parentElement;
        if (!parent || SKIP_TAGS.has(parent.tagName)) return;
        if (parent.closest && parent.closest("button, a[href^='tel:'], .deen-inline-phone-copy-btn, .deen-inline-copy-btn, [contenteditable='true']")) return;
        if (parent.dataset && parent.dataset.deenWcarPhoneCopy === "true") return;
        const m = node.nodeValue.match(PHONE_RX);
        if (!m) return;
        const phoneVal = normalizeBDPhone(m[0]);
        if (!phoneVal) return;
        if (parent.dataset) parent.dataset.deenWcarPhoneCopy = "true";
        const btn = makeBtn(phoneVal, `Copy phone ${phoneVal}`, "deen-inline-phone-copy-btn");
        if (parent.insertBefore) {
          parent.insertBefore(btn, node.nextSibling);
        } else if (typeof parent.appendChild === "function") {
          parent.appendChild(btn);
        }
      });
    }
  }

  /**
   * Single Order Add/Edit Address Normalizer & 1-Click WhatsApp Customer Fill
   * Ensures WooCommerce orders have clean, Pathao-ready Name, Phone, Address, City, Postcode & District.
   */
  function initWooCommerceOrderAddressHelper() {
    if (typeof document === "undefined" || !document.body) return;
    const orderDataBox = document.querySelector("#order_data, .wc-order-data-row, .order_data_column_container");
    if (!orderDataBox) return;
    if (document.getElementById("deen-wc-order-helper-bar")) return;

    const hasAddrFields = document.querySelector("#_billing_address_1, #_shipping_address_1, input[name='_billing_address_1'], input[name='_shipping_address_1']");
    if (!hasAddrFields) return;

    const bar = document.createElement("div");
    bar.id = "deen-wc-order-helper-bar";
    bar.style.cssText = "display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin:8px 0 12px 0;padding:8px 12px;background:#fff7ed;border:1px solid #fdba74;border-left:4px solid #ea580c;border-radius:6px;font-family:system-ui,-apple-system,sans-serif;font-size:12px;";
    bar.innerHTML = `
      <span style="font-weight:700;color:#9a3412;">DEEN Order Helper:</span>
      <button type="button" id="deen-wc-btn-clean-order-addr" class="button button-secondary" style="font-size:11.5px;">✨ Clean Address &amp; Name</button>
      <button type="button" id="deen-wc-btn-fill-from-wa" class="button button-primary" style="display:none;font-size:11.5px;background:#047857;border-color:#065f46;">📥 Fill from WhatsApp</button>
      <span id="deen-wc-order-helper-status" style="font-size:11.5px;font-weight:600;color:#15803d;"></span>
    `;

    orderDataBox.insertBefore(bar, orderDataBox.firstChild);

    const setStatusMsg = (msg) => {
      const st = bar.querySelector("#deen-wc-order-helper-status");
      if (!st) return;
      st.textContent = msg;
      setTimeout(() => { if (st && st.textContent === msg) st.textContent = ""; }, 4000);
    };

    const setField = (selectors, val) => {
      if (val === undefined || val === null) return false;
      let changed = false;
      selectors.forEach(sel => {
        const el = document.querySelector(sel);
        if (el && el.value !== val) {
          el.value = val;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          changed = true;
        }
      });
      return changed;
    };

    const openEditSections = () => {
      document.querySelectorAll("#order_data a.edit_address").forEach(a => {
        const col = a.closest(".order_data_column");
        const editDiv = col ? col.querySelector(".edit_address") : null;
        if (editDiv && editDiv.style.display === "none") {
          try { a.click(); } catch (e) {}
        }
      });
    };

    const cleanBtn = bar.querySelector("#deen-wc-btn-clean-order-addr");
    if (cleanBtn) {
      cleanBtn.addEventListener("click", () => {
        openEditSections();
        let updates = 0;

        ["billing", "shipping"].forEach(prefix => {
          const fnEl = document.querySelector(`#_${prefix}_first_name, input[name='_${prefix}_first_name']`);
          const lnEl = document.querySelector(`#_${prefix}_last_name, input[name='_${prefix}_last_name']`);
          const phEl = document.querySelector(`#_${prefix}_phone, input[name='_${prefix}_phone']`);
          const a1El = document.querySelector(`#_${prefix}_address_1, input[name='_${prefix}_address_1']`);
          const a2El = document.querySelector(`#_${prefix}_address_2, input[name='_${prefix}_address_2']`);

          const fullName = [fnEl ? fnEl.value : "", lnEl ? lnEl.value : ""].filter(Boolean).join(" ").trim();
          const cleanName = fullName ? normalizeCustomerName(fullName) : "";
          if (cleanName && cleanName !== fullName) {
            const parts = cleanName.split(/\s+/);
            if (fnEl) { fnEl.value = parts[0] || ""; fnEl.dispatchEvent(new Event("change", { bubbles: true })); updates++; }
            if (lnEl) { lnEl.value = parts.slice(1).join(" "); lnEl.dispatchEvent(new Event("change", { bubbles: true })); }
          }

          if (phEl && phEl.value) {
            const normPh = normalizeBDPhone(phEl.value);
            if (normPh && normPh !== phEl.value) {
              phEl.value = normPh;
              phEl.dispatchEvent(new Event("change", { bubbles: true }));
              updates++;
            }
          }

          const rawAddr = [a1El ? a1El.value : "", a2El ? a2El.value : ""].filter(Boolean).join(", ").trim();
          if (rawAddr) {
            const cleanAddr = normalizeAddressForPathao(rawAddr).replace(/[,.\s-]+$/, "").trim();
            const parsed = typeof _parser.parseBDAddress === "function" ? _parser.parseBDAddress(rawAddr) : null;
            if (a1El && cleanAddr && cleanAddr !== a1El.value) {
              a1El.value = cleanAddr;
              a1El.dispatchEvent(new Event("input", { bubbles: true }));
              a1El.dispatchEvent(new Event("change", { bubbles: true }));
              updates++;
            }
            if (parsed && !parsed.isDefaulted) {
              if (parsed.zone && setField([`#_${prefix}_city`, `input[name='_${prefix}_city']`], parsed.zone)) updates++;
              if (parsed.postcode && setField([`#_${prefix}_postcode`, `input[name='_${prefix}_postcode']`], parsed.postcode)) updates++;
              if (parsed.district && typeof getISOCodeFromDistrict === "function") {
                const iso = getISOCodeFromDistrict(parsed.district);
                if (iso && setField([`#_${prefix}_state`, `select[name='_${prefix}_state']`], iso)) updates++;
              }
            }
          }
        });

        setStatusMsg(updates > 0 ? `✅ Cleaned ${updates} field(s) for Pathao!` : "✨ Address & Name already clean");
      });
    }

    const fillWaBtn = bar.querySelector("#deen-wc-btn-fill-from-wa");
    if (fillWaBtn && isExtensionValid() && typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get(["deen_last_wa_customer"], (res) => {
        const cust = res && res.deen_last_wa_customer;
        if (!cust || (!cust.phone && !cust.address)) return;
        if (cust.savedAt && (Date.now() - cust.savedAt > 24 * 60 * 60 * 1000)) return;
        fillWaBtn.style.display = "inline-block";
        fillWaBtn.textContent = `📥 Fill from WhatsApp (${cust.name || cust.phone})`;

        fillWaBtn.addEventListener("click", () => {
          openEditSections();
          const nameParts = (cust.name || "").trim().split(/\s+/).filter(Boolean);
          const first = nameParts[0] || "";
          const last = nameParts.slice(1).join(" ");

          ["billing", "shipping"].forEach(prefix => {
            if (first) setField([`#_${prefix}_first_name`, `input[name='_${prefix}_first_name']`], first);
            setField([`#_${prefix}_last_name`, `input[name='_${prefix}_last_name']`], last);
            if (cust.phone) setField([`#_${prefix}_phone`, `input[name='_${prefix}_phone']`], cust.phone);
            if (cust.address) setField([`#_${prefix}_address_1`, `input[name='_${prefix}_address_1']`], cust.address);
            if (cust.zone) setField([`#_${prefix}_city`, `input[name='_${prefix}_city']`], cust.zone);
            if (cust.postcode) setField([`#_${prefix}_postcode`, `input[name='_${prefix}_postcode']`], cust.postcode);
            if (cust.isoCode) setField([`#_${prefix}_state`, `select[name='_${prefix}_state']`], cust.isoCode);
          });

          setStatusMsg(`✅ Filled ${cust.name || cust.phone}${cust.district ? " (" + cust.district + ")" : ""}!`);
        });
      });
    }
  }

  // =========================================================================
  // WooCommerce Cart Abandonment Recovery — Detailed Report Screenshot Tool
  // =========================================================================

  function isAbandonedCartDetailedReportPage() {
    if (typeof window !== "undefined" && window.location && window.location.href) {
      const href = window.location.href;
      if (href.includes("page=woo-cart-abandonment-recovery") && href.includes("path=detailed-report")) {
        return true;
      }
    }
    if (typeof document !== "undefined" && document.querySelector) {
      return Boolean(document.querySelector("#wcar-admin-app .detailed-report, .ca-page-content--wrapper.detailed-report"));
    }
    return false;
  }

  function findAbandonedCartCardByHeading(headingText) {
    if (typeof document === "undefined" || !document.querySelectorAll) return null;
    const target = String(headingText || "").trim().toLowerCase();
    const headings = document.querySelectorAll("#wcar-admin-app h2, .ca-page-content--wrapper h2, h2");
    for (const h of headings) {
      if ((h.textContent || "").trim().toLowerCase() === target) {
        let cur = h.parentElement;
        for (let i = 0; i < 4 && cur; i++) {
          const cls = cur.className || "";
          if (typeof cls === "string" && cls.includes("rounded-xl") && cls.includes("bg-white")) {
            return cur;
          }
          cur = cur.parentElement;
        }
        return h.parentElement && h.parentElement.parentElement ? h.parentElement.parentElement : h.parentElement;
      }
    }
    return null;
  }

  function extractAbandonedCartDetails(rootDoc) {
    const doc = rootDoc || (typeof document !== "undefined" ? document : null);
    if (!doc) return null;

    let reportId = "";
    if (typeof window !== "undefined" && window.location && window.location.search) {
      try {
        const params = new URLSearchParams(window.location.search);
        reportId = params.get("id") || "";
      } catch (e) {}
    }

    const cleanVal = (raw) => {
      const v = String(raw || "").replace(/\u00a0/g, " ").trim();
      return (!v || v === "—" || v === "-") ? "" : v;
    };

    const parseMoney = (raw) => {
      const ascii = bengaliToAsciiDigits(String(raw || ""));
      const m = ascii.match(/[\d,]+(?:\.\d+)?/);
      return m ? Math.round(parseFloat(m[0].replace(/,/g, ""))).toString() : "0";
    };

    // 1. User Address Details card
    const readLabeledParagraphs = (container) => {
      const out = {};
      if (!container || !container.querySelectorAll) return out;
      const ps = container.querySelectorAll("p");
      for (const p of ps) {
        const labelEl = p.querySelector("span");
        if (!labelEl) continue;
        const label = (labelEl.textContent || "").replace(/:$/, "").trim().toLowerCase();
        const fullText = (p.textContent || "").replace(labelEl.textContent || "", "").trim();
        out[label] = cleanVal(fullText);
      }
      return out;
    };

    let name = "";
    let phone = "";
    let email = "";
    let address = "";
    const addrCard = findAbandonedCartCardByHeading("User Address Details");
    if (addrCard && addrCard.querySelectorAll) {
      const cols = addrCard.querySelectorAll("div.flex-1");
      let billing = {};
      let shipping = {};
      for (const col of cols) {
        const h3 = col.querySelector("h3");
        const title = h3 ? (h3.textContent || "").trim().toLowerCase() : "";
        if (title.includes("billing")) billing = readLabeledParagraphs(col);
        else if (title.includes("shipping")) shipping = readLabeledParagraphs(col);
      }
      name = billing["full name"] || shipping["full name"] || "";
      email = billing["contact email"] || shipping["contact email"] || "";
      const rawPhone = billing["contact number"] || shipping["contact number"] || "";
      phone = normalizeBDPhone(rawPhone) || rawPhone;

      const street1 = billing["street address 1"] || shipping["street address 1"] || "";
      const street2 = billing["street address 2"] || shipping["street address 2"] || "";
      const countryCity = (billing["country, city"] || shipping["country, city"] || "")
        .replace(/^BD\s*,?\s*/i, "").trim();
      const zip = billing["zip code"] || shipping["zip code"] || "";
      address = [street1, street2, countryCity, zip].filter(Boolean).join(", ");
    }

    // 2. User Order Details card
    const items = [];
    let discount = "0";
    let others = "0";
    let shipping = "0";
    let cartTotal = "0";
    const orderCard = findAbandonedCartCardByHeading("User Order Details");
    const table = (orderCard && orderCard.querySelector && orderCard.querySelector('table[aria-label="Items in the cart"], table')) ||
                  (doc.querySelector && doc.querySelector('table[aria-label="Items in the cart"]'));

    if (table && table.querySelectorAll) {
      const rows = table.querySelectorAll("tbody tr");
      for (const tr of rows) {
        const tds = tr.querySelectorAll("td");
        if (!tds || tds.length < 2) continue;
        const nameSpan = tds[0].querySelector("span") || tds[0];
        const rawTitle = (nameSpan.textContent || "").replace(/\s+/g, " ").trim();
        if (!rawTitle) continue;

        let itemName = rawTitle;
        let sku = "";
        const skuMatch = rawTitle.match(/\s*\(([A-Za-z0-9._-]{4,})\)\s*$/);
        if (skuMatch) {
          sku = skuMatch[1];
          itemName = rawTitle.slice(0, skuMatch.index).trim();
        }

        const qtyRaw = tds[1] ? bengaliToAsciiDigits(tds[1].textContent || "") : "1";
        const qty = Math.max(1, parseInt(qtyRaw, 10) || 1);
        const unitPrice = tds[2] ? parseMoney(tds[2].textContent) : "0";
        const total = tds[3] ? parseMoney(tds[3].textContent) : (Number(unitPrice) * qty).toString();

        items.push({ name: itemName, sku, qty, unitPrice, total });
      }
    }

    const dl = (orderCard && orderCard.querySelector && orderCard.querySelector("dl")) || null;
    if (dl && dl.querySelectorAll) {
      const dts = dl.querySelectorAll("dt");
      for (const dt of dts) {
        const label = (dt.textContent || "").replace(/:$/, "").trim().toLowerCase();
        const dd = dt.nextElementSibling;
        const val = dd ? parseMoney(dd.textContent) : "0";
        if (label === "discount") discount = val;
        else if (label === "others") others = val;
        else if (label === "shipping") shipping = val;
        else if (label.includes("cart total") || label === "total") cartTotal = val;
      }
    }

    const subtotalNum = items.reduce((sum, it) => sum + (Number(it.total) || (Number(it.unitPrice) * (Number(it.qty) || 1))), 0);
    const totalNum = Number(cartTotal) > 0 ? Number(cartTotal) : (subtotalNum + Number(shipping) + Number(others) - Number(discount));

    return {
      reportId,
      name,
      phone,
      email,
      address,
      items,
      subtotal: Math.round(subtotalNum).toString(),
      discount,
      others,
      shipping,
      total: Math.round(totalNum).toString()
    };
  }

  function buildAbandonedCartMessage(details) {
    const names = (details && Array.isArray(details.items) ? details.items : [])
      .map(it => (it.name || "").trim())
      .filter(Boolean);
    const productLabel = names.length > 0 ? names.join(", ") : "প্রোডাক্ট";
    const noun = names.length > 1 ? "প্রোডাক্টগুলো" : "প্রোডাক্টটি";
    return `স্যার, দেখতে পাচ্ছি "${productLabel}" এই ${noun} কার্টে এ্যাড করে অর্ডার কনফার্ম করেন নি, কোনো ইস্যু ফেস করেছেন কিনা কাইন্ডলি জানাবেন। আপনি চাইলে অর্ডারটা কনফার্ম করে দিতে পারি।`;
  }

  function renderAbandonedCartScreenshotCanvas(details, config) {
    const d = details || {};
    const cfg = Object.assign({}, DEFAULT_QUICK_REPLY_CONFIG, config || {});
    const items = Array.isArray(d.items) && d.items.length > 0
      ? d.items
      : [{ name: "Selected Product", sku: "", qty: 1, unitPrice: d.subtotal || d.total || "0", total: d.subtotal || d.total || "0" }];

    const msgText = buildAbandonedCartMessage(Object.assign({}, d, { items }));

    const scale = 2;
    const width = 560;
    const itemRowH = 40;
    const estLines = Math.min(5, Math.max(2, Math.ceil(msgText.length / 68)));
    const ctaHeight = 40 + (estLines * 17);
    const baseHeight = 250;
    const height = baseHeight + (items.length * itemRowH) + ctaHeight;

    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = height * scale;
    canvas.style.width = width + "px";
    canvas.style.height = height + "px";

    const ctx = canvas.getContext("2d");
    if (ctx.scale) ctx.scale(scale, scale);

    // Pure white background
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);

    // Top DEEN Orange accent bar
    ctx.fillStyle = "#FF6000";
    ctx.fillRect(0, 0, width, 6);

    // Brand Logo Box
    const logoX = 24;
    const logoY = 20;
    const logoSize = 42;
    ctx.fillStyle = "#FF6000";
    roundRect(ctx, logoX, logoY, logoSize, logoSize, 8, true, false);
    if (typeof Image !== "undefined" && typeof ctx.drawImage === "function" && DEEN_LOGO_BASE64) {
      const logoImg = new Image();
      logoImg.src = DEEN_LOGO_BASE64;
      if (logoImg.complete && logoImg.naturalWidth > 0) {
        try { ctx.drawImage(logoImg, logoX, logoY, logoSize, logoSize); } catch (e) {}
      } else {
        ctx.fillStyle = "#ffffff";
        ctx.font = "bold 20px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("D", logoX + logoSize / 2, logoY + 28);
        ctx.textAlign = "left";
      }
    } else {
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 20px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("D", logoX + logoSize / 2, logoY + 28);
      ctx.textAlign = "left";
    }

    // Store Title & Cart ID
    ctx.fillStyle = "#0f172a";
    ctx.font = "bold 18px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillText(cfg.storeName || "DEEN Commerce", 78, 38);

    const dateStr = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
    ctx.fillStyle = "#64748b";
    ctx.font = "12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillText(`${d.reportId ? "Cart #" + d.reportId + "  •  " : ""}Date: ${dateStr}`, 78, 56);

    // Top-right badge
    ctx.font = "bold 10px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    const badgeText = "CART FOLLOW-UP";
    const badgeW = ctx.measureText ? Math.max(106, ctx.measureText(badgeText).width + 20) : 114;
    const badgeX = width - 24 - badgeW;
    ctx.fillStyle = "#fff7ed";
    roundRect(ctx, badgeX, 24, badgeW, 24, 12, true, false);
    ctx.strokeStyle = "#c2410c";
    ctx.lineWidth = 1;
    roundRect(ctx, badgeX, 24, badgeW, 24, 12, false, true);
    ctx.fillStyle = "#9a3412";
    ctx.textAlign = "center";
    ctx.fillText(badgeText, badgeX + badgeW / 2, 39);
    ctx.textAlign = "left";

    // Divider
    ctx.fillStyle = "#e2e8f0";
    ctx.fillRect(24, 78, width - 48, 1);

    // Customer Details
    let curY = 98;
    ctx.fillStyle = "#c2410c";
    ctx.font = "bold 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillText("CUSTOMER DETAILS", 24, curY);
    curY += 18;

    ctx.font = "bold 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "#0f172a";
    ctx.fillText(`Name: ${d.name || "Customer"}`, 24, curY);
    ctx.fillStyle = "#c2410c";
    ctx.fillText(`Phone: ${d.phone || "N/A"}`, 290, curY);
    curY += 18;

    if (d.address) {
      ctx.font = "12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#475569";
      const maxAddrW = width - 48;
      let addrLine = `Address: ${d.address}`;
      if (ctx.measureText && ctx.measureText(addrLine).width > maxAddrW) {
        while (ctx.measureText(addrLine + "...").width > maxAddrW && addrLine.length > 12) {
          addrLine = addrLine.slice(0, -1);
        }
        addrLine += "...";
      }
      ctx.fillText(addrLine, 24, curY);
      curY += 18;
    }

    // Items Table Header
    curY += 6;
    ctx.fillStyle = "#f8fafc";
    roundRect(ctx, 24, curY, width - 48, 28, 4, true, false);
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 1;
    roundRect(ctx, 24, curY, width - 48, 28, 4, false, true);

    ctx.fillStyle = "#475569";
    ctx.font = "bold 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillText("PRODUCT / ITEM", 36, curY + 18);
    ctx.textAlign = "center";
    ctx.fillText("QTY", 415, curY + 18);
    ctx.textAlign = "right";
    ctx.fillText("PRICE", width - 36, curY + 18);
    ctx.textAlign = "left";
    curY += 36;

    // Item Rows
    items.forEach(it => {
      ctx.font = "bold 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#0f172a";
      const maxNameW = 350;
      let label = it.name || "Product";
      if (ctx.measureText && ctx.measureText(label).width > maxNameW) {
        while (ctx.measureText(label + "...").width > maxNameW && label.length > 10) {
          label = label.slice(0, -1);
        }
        label += "...";
      }
      ctx.fillText(label, 36, curY + 12);

      if (it.sku) {
        ctx.font = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
        ctx.fillStyle = "#c2410c";
        ctx.fillText(`SKU: ${it.sku}`, 36, curY + 26);
      }

      ctx.font = "12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#475569";
      ctx.textAlign = "center";
      ctx.fillText(`x ${it.qty || 1}`, 415, curY + 12);

      ctx.font = "bold 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      ctx.fillStyle = "#0f172a";
      ctx.textAlign = "right";
      ctx.fillText(`৳${it.total || it.unitPrice || "0"}`, width - 36, curY + 12);
      ctx.textAlign = "left";

      curY += itemRowH;
    });

    // Totals summary row
    curY += 2;
    ctx.fillStyle = "#e2e8f0";
    ctx.fillRect(24, curY, width - 48, 1);
    curY += 18;

    const parts = [];
    if (Number(d.subtotal) > 0) parts.push(`Subtotal: ৳${d.subtotal}`);
    if (Number(d.discount) > 0) parts.push(`Discount: -৳${d.discount}`);
    if (Number(d.shipping) > 0) parts.push(`Shipping: ৳${d.shipping}`);
    const prefix = parts.join("  •  ");
    const totalLabel = `Total: ৳${d.total || d.subtotal || "0"}`;

    ctx.font = "11px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "#475569";
    ctx.fillText(prefix ? `${prefix}  •  ` : "", 36, curY);
    const prefW = ctx.measureText ? ctx.measureText(prefix ? `${prefix}  •  ` : "").width : 0;

    ctx.font = "bold 11.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    const totalW = ctx.measureText ? ctx.measureText(totalLabel).width : 72;
    const pillX = 36 + prefW;
    ctx.fillStyle = "#fef2f2";
    roundRect(ctx, pillX - 5, curY - 12, totalW + 10, 17, 4, true, false);
    ctx.strokeStyle = "#fca5a5";
    ctx.lineWidth = 1;
    roundRect(ctx, pillX - 5, curY - 12, totalW + 10, 17, 4, false, true);
    ctx.fillStyle = "#b91c1c";
    ctx.fillText(totalLabel, pillX, curY);

    curY += 20;

    // Bengali Follow-up Callout Box
    ctx.fillStyle = "#fff7ed";
    roundRect(ctx, 24, curY, width - 48, ctaHeight, 6, true, false);
    ctx.strokeStyle = "#fdba74";
    ctx.lineWidth = 1.2;
    roundRect(ctx, 24, curY, width - 48, ctaHeight, 6, false, true);

    // Orange speech bubble icon
    const bubbleX = 38;
    const bubbleY = curY + 14;
    if (typeof ctx.save === "function") {
      ctx.save();
      ctx.fillStyle = "#FF6000";
      roundRect(ctx, bubbleX, bubbleY, 15, 11, 2.5, true, false);
      ctx.beginPath();
      ctx.moveTo(bubbleX + 3, bubbleY + 11);
      ctx.lineTo(bubbleX + 1, bubbleY + 15);
      ctx.lineTo(bubbleX + 6, bubbleY + 11);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(bubbleX + 3.5, bubbleY + 3.5, 8, 1.5);
      ctx.fillRect(bubbleX + 3.5, bubbleY + 6.5, 5, 1.5);
      ctx.restore();
    }

    // Word-wrap the Bengali message cleanly inside the box
    ctx.font = "bold 11.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "#0f172a";
    const textX = bubbleX + 24;
    const maxW = width - textX - 36;
    const words = msgText.split(/\s+/);
    const lines = [];
    let currentLine = "";
    for (const w of words) {
      const testLine = currentLine ? `${currentLine} ${w}` : w;
      if (ctx.measureText && ctx.measureText(testLine).width > maxW && currentLine) {
        lines.push(currentLine);
        currentLine = w;
      } else {
        currentLine = testLine;
      }
    }
    if (currentLine) lines.push(currentLine);

    lines.slice(0, 5).forEach((ln, idx) => {
      ctx.fillText(ln, textX, curY + 21 + (idx * 17));
    });

    // Footer brand line
    ctx.font = "10.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    ctx.fillStyle = "#64748b";
    ctx.fillText(`${cfg.storeName || "DEEN Commerce"}  •  100% Authentic Products  •  deencommerce.com`, textX, curY + ctaHeight - 10);

    return canvas;
  }

  function injectAbandonedCartScreenshotButton() {
    if (typeof document === "undefined" || !isAbandonedCartDetailedReportPage()) return;
    if (document.getElementById("deen-abandoned-cart-actions")) return;

    const orderCard = findAbandonedCartCardByHeading("User Order Details") ||
                      findAbandonedCartCardByHeading("User Address Details");
    if (!orderCard) return;

    const headerRow = orderCard.querySelector("h2") ? orderCard.querySelector("h2").parentElement : null;
    if (!headerRow) return;

    const container = headerRow.parentElement && headerRow.parentElement.className &&
                      typeof headerRow.parentElement.className === "string" &&
                      headerRow.parentElement.className.includes("justify-between")
      ? headerRow.parentElement
      : headerRow;

    if (container && container.style) {
      container.style.display = "flex";
      container.style.alignItems = "center";
      container.style.justifyContent = "space-between";
      container.style.flexWrap = "wrap";
      container.style.gap = "8px";
    }

    const actions = document.createElement("div");
    actions.id = "deen-abandoned-cart-actions";
    actions.style.cssText = "display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;";

    const shotBtn = document.createElement("button");
    shotBtn.type = "button";
    shotBtn.id = "deen-btn-abandoned-screenshot";
    shotBtn.textContent = "📸 Take Screenshot";
    shotBtn.title = "Copy Abandoned Cart follow-up screenshot (2x PNG) to clipboard";
    shotBtn.style.cssText = "background:#ea580c;color:#ffffff;border:1px solid #c2410c;border-radius:6px;padding:6px 12px;font-size:12px;font-weight:700;cursor:pointer;line-height:1.2;";
    shotBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const details = extractAbandonedCartDetails();
      getQuickReplyConfig((cfg) => {
        const canvas = renderAbandonedCartScreenshotCanvas(details, cfg);
        const orig = shotBtn.textContent;
        copyCanvasScreenshotToClipboard(canvas, () => {
          shotBtn.textContent = "✓ Copied!";
          shotBtn.style.background = "#15803d";
          shotBtn.style.borderColor = "#166534";
          showWCToast("📸 Abandoned Cart screenshot copied to clipboard!");
          setTimeout(() => {
            shotBtn.textContent = orig;
            shotBtn.style.background = "#ea580c";
            shotBtn.style.borderColor = "#c2410c";
          }, 1800);
        });
      });
    });

    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.id = "deen-btn-abandoned-download";
    dlBtn.textContent = "⬇ PNG";
    dlBtn.title = "Download Abandoned Cart follow-up PNG";
    dlBtn.style.cssText = "background:#ffffff;color:#0f172a;border:1px solid #cbd5e1;border-radius:6px;padding:6px 10px;font-size:12px;font-weight:600;cursor:pointer;line-height:1.2;";
    dlBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const details = extractAbandonedCartDetails();
      getQuickReplyConfig((cfg) => {
        const canvas = renderAbandonedCartScreenshotCanvas(details, cfg);
        downloadCanvasScreenshot(canvas, `Abandoned_Cart_${details.reportId || "followup"}.png`);
      });
    });

    const waBtn = document.createElement("button");
    waBtn.type = "button";
    waBtn.id = "deen-btn-abandoned-whatsapp";
    waBtn.textContent = "💬 WhatsApp";
    waBtn.title = "Copy Bengali follow-up message & open WhatsApp";
    waBtn.style.cssText = "background:#15803d;color:#ffffff;border:1px solid #166534;border-radius:6px;padding:6px 10px;font-size:12px;font-weight:700;cursor:pointer;line-height:1.2;";
    waBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const details = extractAbandonedCartDetails();
      const msg = buildAbandonedCartMessage(details);
      injectWhatsAppMessage(msg, { phone: details.phone });
    });

    actions.appendChild(shotBtn);
    actions.appendChild(dlBtn);
    actions.appendChild(waBtn);
    container.appendChild(actions);
  }

  function init() {
    if (!isExtensionValid()) return;

    try {
      initCopyListener();
      initMessageListener();
      injectCustomerRatingColumn();
      injectTableActionButtons();
      injectSingleOrderPageButton();
      injectAbandonedCartScreenshotButton();
      initBulkDispatchBar();
      injectOrderPreviewModalActions();
      injectGlobalPhoneAndSkuCopyButtons();
      initWooCommerceOrderAddressHelper();
      initPathaoPluginAddressNormalizer();
      checkInPageUpdateNotice();
      initWordPressAdminAutoSync();
    } catch (e) {
      if (!isExtensionValid()) return;
    }

    // Observe DOM mutations for AJAX pagination / filter reload / modal opening (debounced)
    let observer = null;
    let debounceTimer = null;
    try {
      observer = new MutationObserver(() => {
        if (!isExtensionValid()) {
          if (observer) {
            try { observer.disconnect(); } catch (e) {}
          }
          return;
        }

        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          try {
            injectCustomerRatingColumn();
            injectTableActionButtons();
            injectSingleOrderPageButton();
            injectAbandonedCartScreenshotButton();
            injectOrderPreviewModalActions();
            injectGlobalPhoneAndSkuCopyButtons();
            initWooCommerceOrderAddressHelper();
            initPathaoPluginAddressNormalizer();
          } catch (err) {
            if (!isExtensionValid() && observer) {
              try { observer.disconnect(); } catch (e) {}
            }
          }
        }, 200);
      });

      if (document.body && isExtensionValid()) {
        observer.observe(document.body, {
          childList: true,
          subtree: true
        });
      }

      if (typeof window !== "undefined") {
        window.addEventListener("beforeunload", () => {
          if (observer) {
            try { observer.disconnect(); } catch (e) {}
          }
        });
      }
    } catch (obsErr) {
      // Ignored if extension context invalidated
    }
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init);
    } else {
      init();
    }
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      extractRowOrderDetails,
      extractOrderDetailsFromModal,
      renderOrderReceiptCanvas,
      copyCanvasScreenshotToClipboard,
      downloadCanvasScreenshot,
      showOrderConfirmModal,
      injectOrderPreviewModalActions,
      getSelectedOrderRows,
      syncToPathao,
      dispatchToSteadfast,
      initBulkDispatchBar,
      updateBulkDispatchBar,
      normalizeBDPhone,
      injectTableActionButtons,
      injectSingleOrderPageButton,
      injectWhatsAppMessage,
      getQuickReplyConfig,
      DEFAULT_QUICK_REPLY_CONFIG,
      normalizeCustomerAndOrderData,
      normalizeCustomerName,
      parseWooCommerceAddressBlock,
      isInvalidCustomerName,
      extractItemNameWithSize,
      extractItemSku,
      bengaliToAsciiDigits,
      parseOrderEditPageHTML,
      fetchOrderDetailsViaEditPage,
      orderDetailsCache,
      inFlightOrderRequests,
      fetchWithTimeout,
      DEEN_LOGO_BASE64,
      getWooCommerceAjaxConfig,
      parseWooCommerceAjaxOrderDetails,
      normalizeAddressForPathao,
      buildFullAddress,
      normalizeDisplayAddress,
      initPathaoPluginAddressNormalizer,
      fetchCustomerRatingBackground,
      renderRatingState,
      injectCustomerRatingColumn,
      getLocalRatingCache,
      setLocalRatingCache,
      clearLocalRatingCache,
      renderRatingCellUI,
      renderOrderRatingCell,
      triggerOrderConfirmModalForRow,
      RATING_CACHE_KEY,
      RATING_CACHE_TTL,
      ORDER_PHONE_CACHE_KEY,
      getOrderPhoneCache,
      setOrderPhoneCache,
      clearOrderPhoneCache,
      renderRatingCellForPhone,
      enqueueRatingTask,
      storageEngine: _storage,
      courierAdapters: _couriers,
      checkInPageUpdateNotice,
      calculateMultiFactorRisk: (typeof _couriers.calculateMultiFactorRisk === "function" ? _couriers.calculateMultiFactorRisk : null),
      evaluateOptimalCourier: (typeof _couriers.evaluateOptimalCourier === "function" ? _couriers.evaluateOptimalCourier : null),
      processNDRTrackingEvent: (typeof _couriers.processNDRTrackingEvent === "function" ? _couriers.processNDRTrackingEvent : null),
      BD_ISO_DISTRICTS: typeof BD_ISO_DISTRICTS !== "undefined" ? BD_ISO_DISTRICTS : (typeof require !== "undefined" ? require("./parser.js").BD_ISO_DISTRICTS : {}),
      detectDistrictFromISOCode: typeof detectDistrictFromISOCode !== "undefined" ? detectDistrictFromISOCode : (typeof require !== "undefined" ? require("./parser.js").detectDistrictFromISOCode : null),
      getISOCodeFromDistrict: typeof getISOCodeFromDistrict !== "undefined" ? getISOCodeFromDistrict : (typeof require !== "undefined" ? require("./parser.js").getISOCodeFromDistrict : null),
      normalizeCustomerName: typeof normalizeCustomerName !== "undefined" ? normalizeCustomerName : (typeof require !== "undefined" ? require("./parser.js").normalizeCustomerName : null),
      extractAdvancePayment: typeof extractAdvancePayment !== "undefined" ? extractAdvancePayment : (typeof require !== "undefined" ? require("./parser.js").extractAdvancePayment : null),
      getDistrictFromPostcode: typeof getDistrictFromPostcode !== "undefined" ? getDistrictFromPostcode : (typeof require !== "undefined" ? require("./parser.js").getDistrictFromPostcode : null),
      BD_POSTCODE_RANGES: typeof BD_POSTCODE_RANGES !== "undefined" ? BD_POSTCODE_RANGES : (typeof require !== "undefined" ? require("./parser.js").BD_POSTCODE_RANGES : []),
      extractCredentialsFromDOM,
      initWordPressAdminAutoSync,
      isAbandonedCartDetailedReportPage,
      extractAbandonedCartDetails,
      buildAbandonedCartMessage,
      renderAbandonedCartScreenshotCanvas,
      injectAbandonedCartScreenshotButton
    };
  }
})();

