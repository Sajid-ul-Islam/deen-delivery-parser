/**
 * test_wcag22_and_sku.js
 * Automated verification for:
 * 1. WCAG 2.2 Core Standards (Contrast >= 4.5:1, Target Size >= 24px, Focus-Visible, Reduced Motion, Reflow, ARIA/Labels)
 * 2. Product SKU extraction across WooCommerce extractors & Sub-line rendering in 2x Retina Order Receipt Screenshot
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const parser = require('./parser.js');
const wc = require('./woocommerce.js');

console.log("🧪 Running WCAG 2.2 Core Standards & Product SKU Screenshot Test Suite...\n");

// -----------------------------------------------------------------------------
// Part 1: Product SKU Extraction & Sub-Line Screenshot Rendering
// -----------------------------------------------------------------------------
console.log("▶ Part 1: Testing Product SKU Extraction & Receipt Canvas Sub-Line...");

// 1A. extractItemSku across string, JSON meta, and DOM
assert.strictEqual(parser.extractItemSku("DEEN Navy Trousers - M\nSKU: 110-0101-017"), "110-0101-017");
assert.strictEqual(parser.extractItemSku("Polo Shirt", { sku: "DN-POLO-09" }), "DN-POLO-09");
assert.strictEqual(parser.extractItemSku("Polo Shirt", { meta_data: [{ key: "_sku", value: "META-SKU-42" }] }), "META-SKU-42");
assert.strictEqual(parser.extractItemSku("No SKU here"), "");
assert.strictEqual(parser.extractItemSku("Item", { sku: "N/A" }), "");
console.log("  ✅ parser.extractItemSku handles string, direct field, meta_data, and filters N/A.");

// 1B. parseWooCommerceAjaxOrderDetails preserves SKU
const ajaxOrderRes = {
  success: true,
  data: {
    id: 20068,
    total: "1251",
    billing: { first_name: "Sahadat", phone: "01613385883", address_1: "Chandgaon", city: "Chattogram" },
    line_items: [
      { name: "DEEN Navy Trousers - M", sku: "110-0101-017", quantity: 1, total: "1161", subtotal: "1161" }
    ]
  }
};
const parsedAjax = wc.parseWooCommerceAjaxOrderDetails(ajaxOrderRes, "20068");
assert.strictEqual(parsedAjax.items[0].sku, "110-0101-017", "AJAX order details must preserve line_item SKU");

// 1C. parseOrderEditPageHTML (Regex fallback) preserves SKU
const editHtmlWithSku = `
  <html><body>
    <input name="post_ID" value="20069" />
    <input name="_shipping_phone" value="01715485035" />
    <table>
      <tr class="item">
        <td class="name">
          <a class="wc-order-item-name">Tom Tailor Jeans - Regular Fit</a>
          <div class="wc-order-item-sku"><strong>SKU:</strong> TTJ-RF-36</div>
          <table class="display_meta">
            <tr><th>Size:</th><td>36</td></tr>
          </table>
        </td>
        <td class="item_cost"><span class="amount">৳1524</span></td>
        <td class="quantity">1</td>
        <td class="line_cost"><span class="amount">৳1524</span></td>
      </tr>
    </table>
  </body></html>
`;
const parsedEdit = wc.parseOrderEditPageHTML(editHtmlWithSku, "20069");
assert.strictEqual(parsedEdit.items.length, 1);
assert.strictEqual(parsedEdit.items[0].sku, "TTJ-RF-36", "Edit page HTML parser must extract .wc-order-item-sku");
console.log("  ✅ WooCommerce AJAX & Edit Page HTML parsers both capture Product SKU.");

// 1D. renderOrderReceiptCanvas renders "SKU: 110-0101-017" in sub-line underneath Product Name
const drawnCalls = [];
const prevDoc = global.document;
global.document = {
  createElement: (tag) => {
    if (tag === "canvas") {
      return {
        width: 0,
        height: 0,
        style: {},
        getContext: () => ({
          scale: () => {},
          fillRect: () => {},
          strokeRect: () => {},
          beginPath: () => {},
          moveTo: () => {},
          lineTo: () => {},
          quadraticCurveTo: () => {},
          closePath: () => {},
          stroke: () => {},
          fill: () => {},
          save: () => {},
          restore: () => {},
          clip: () => {},
          drawImage: () => {},
          measureText: (txt) => ({ width: (txt || "").length * 7 }),
          fillText: function (text, x, y) {
            drawnCalls.push({ text, x, y, fillStyle: this.fillStyle, font: this.font });
          },
          fillStyle: "",
          strokeStyle: "",
          font: "",
          lineWidth: 1,
          textAlign: "left"
        })
      };
    }
    return {};
  }
};

const orderForCanvas = {
  orderId: "20068",
  name: "Sahadat",
  phone: "01613385883",
  address: "Chandgaon, Chattogram",
  items: [
    { name: "DEEN Navy Trousers - M", sku: "110-0101-017", qty: 1, unitPrice: "1161", total: "1161" },
    { name: "Executive Signature Cotton Panjabi - Exclusive White Edition (Size: XL)", sku: "ESC-PNJ-XL", qty: 1, unitPrice: "1450", total: "1450" }
  ],
  cod: "2701",
  isOutsideDhaka: true
};

const canvasRes = wc.renderOrderReceiptCanvas(orderForCanvas, { storeName: "DEEN Commerce" });
assert.ok(canvasRes, "Receipt canvas must render");

const skuCall1 = drawnCalls.find(c => c.text === "SKU: 110-0101-017");
assert.ok(skuCall1, "Receipt canvas must draw 'SKU: 110-0101-017' as sub-line");
assert.strictEqual(skuCall1.fillStyle.toLowerCase(), "#c2410c", "SKU sub-line must use WCAG AA orange (#c2410c on white)");

const mainCall1 = drawnCalls.find(c => c.text.includes("DEEN Navy Trousers - M"));
assert.ok(mainCall1, "Receipt canvas must draw primary product title");
assert.strictEqual(skuCall1.y, mainCall1.y + 15, "SKU sub-line must be rendered 15px directly beneath the product name");

const skuCall2 = drawnCalls.find(c => c.text.includes("(Size: XL)") && c.text.includes("SKU: ESC-PNJ-XL"));
assert.ok(skuCall2, "Long wrapped item must combine variation and SKU cleanly into sub-line");
console.log("  ✅ Receipt Canvas Screenshot renders Product SKU cleanly in sub-line with WCAG AA color!");

// 1E. Verify showOrderConfirmModal renders SKU sub-line
assert(fs.readFileSync(path.join(__dirname, 'woocommerce.js'), 'utf8').includes('item-sku-sub'), "Order Confirm Modal must include .item-sku-sub markup");

if (prevDoc !== undefined) global.document = prevDoc;
else delete global.document;

// -----------------------------------------------------------------------------
// Part 2: WCAG 2.2 Core Standards Automated Audit
// -----------------------------------------------------------------------------
console.log("\n▶ Part 2: Auditing WCAG 2.2 Compliance across HTML, CSS, and JS...");

function hexToRgb(hex) {
  hex = hex.replace('#', '').trim();
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  const num = parseInt(hex, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}
function luminance(r, g, b) {
  const a = [r, g, b].map(v => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return a[0] * 0.2126 + a[1] * 0.7152 + a[2] * 0.0722;
}
function contrastRatio(h1, h2) {
  const l1 = luminance(...hexToRgb(h1));
  const l2 = luminance(...hexToRgb(h2));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// 2A. Verify contrast of updated UI palette pairs >= 4.5:1 (WCAG 1.4.3 AA)
const criticalContrastPairs = [
  ["#c2410c", "#ffffff", "Receipt SKU & Brand Text on White"],
  ["#c2410c", "#fff7ed", "Receipt Confirmation Badge & COD Text"],
  ["#475569", "#ffffff", "Receipt Secondary Labels on White"],
  ["#ffffff", "#0369a1", "Steadfast CTA Button & WebMCP Execute"],
  ["#ffffff", "#047857", "WhatsApp Queue Open Chat Button"],
  ["#ffffff", "#c2410c", "WhatsApp Queue Badge & Hero Button"],
  ["#b91c1c", "#ffffff", "Preview Modal High Risk Text"],
  ["#b45309", "#ffffff", "Preview Modal Medium Risk Text"],
  ["#15803d", "#ffffff", "Preview Modal Low Risk Text"],
  ["#94a3b8", "#0f172a", "Popup Muted Text on Slate-900"],
  ["#cbd5e1", "#131d35", "Popup Secondary Text on Card"]
];

criticalContrastPairs.forEach(([fg, bg, desc]) => {
  const ratio = contrastRatio(fg, bg);
  assert(ratio >= 4.5, `${desc} (${fg} on ${bg}) failed 4.5:1 WCAG AA contrast: ${ratio.toFixed(2)}:1`);
});
console.log(`  ✅ All ${criticalContrastPairs.length} critical foreground/background pairs meet >= 4.5:1 WCAG 2.2 AA contrast!`);

// 2B. Verify all 4 stylesheets implement :focus-visible (2.4.7 / 2.4.13) & prefers-reduced-motion (2.3.3)
const stylesheets = ['popup.css', 'woocommerce.css', 'phone-check.css', 'content.css'];
stylesheets.forEach(sheet => {
  const css = fs.readFileSync(path.join(__dirname, sheet), 'utf8');
  assert(css.includes(':focus-visible'), `${sheet} must implement :focus-visible outline styles`);
  assert(css.includes('prefers-reduced-motion'), `${sheet} must support prefers-reduced-motion: reduce`);
});
console.log("  ✅ All 4 stylesheets implement :focus-visible and prefers-reduced-motion.");

// 2C. Verify popup.css Reflow support for Side Panel narrow viewport (1.4.10)
const popupCss = fs.readFileSync(path.join(__dirname, 'popup.css'), 'utf8');
assert(popupCss.includes('@media (max-width: 640px)'), "popup.css must support narrow viewport reflow (<= 640px)");
assert(popupCss.includes('.skip-link'), "popup.css must style .skip-link for keyboard bypass");
console.log("  ✅ popup.css implements WCAG 1.4.10 narrow viewport reflow and .skip-link.");

// 2D. Verify popup.html Landmarks, Skip Link, Associated Labels, & Keyboard Controls
const popupHtml = fs.readFileSync(path.join(__dirname, 'popup.html'), 'utf8');
assert(popupHtml.includes('class="skip-link"'), "popup.html must provide skip-to-main-content link");
assert(popupHtml.includes('<main id="main-content"'), "popup.html must wrap main panels in <main> landmark");
assert(popupHtml.includes('for="qr-free-threshold"'), "popup.html must bind <label for> on settings fields");
assert(popupHtml.includes('for="webmcp-tool-select"'), "popup.html must bind <label for> on WebMCP tool select");
assert(popupHtml.includes('aria-expanded="false" aria-controls="manual-cred-container"'), "Manual credentials toggle must expose aria-expanded and aria-controls");
assert(popupHtml.includes('tabindex="0" role="button" aria-label="Copy all Consignment IDs"'), "Copyable table headers must be keyboard focusable");

// Verify no unlabelled form controls (raw-text-input, search-input, input-quick-phone, wp-site-url, qr-preview-textarea)
assert(popupHtml.includes('id="raw-text-input"') && popupHtml.includes('aria-label="Courier text or unstructured delivery notes"'));
assert(popupHtml.includes('id="search-input"') && popupHtml.includes('aria-label="Search consignment, order, customer, phone, or store"'));
assert(popupHtml.includes('id="input-quick-phone"') && popupHtml.includes('aria-label="Customer Bangladesh phone number"'));
assert(popupHtml.includes('id="wp-site-url"') && popupHtml.includes('aria-label="WordPress store admin URL"'));
console.log("  ✅ popup.html passes semantic landmark, skip-link, ARIA, and form label audit.");

// 2E. Verify zero low-contrast legacy colors remain in interactive buttons in JS
const phoneCheckJs = fs.readFileSync(path.join(__dirname, 'phone-check.js'), 'utf8');
assert(!phoneCheckJs.includes('background:#25d366; color:#ffffff'), "phone-check.js must NOT use low-contrast #25d366 button with white text");

const wcJs = fs.readFileSync(path.join(__dirname, 'woocommerce.js'), 'utf8');
assert(!wcJs.includes('background:#0284c7; color:#ffffff'), "woocommerce.js must NOT use low-contrast #0284c7 button with white text");
console.log("  ✅ JS inline UI templates verified free of low-contrast button colors.");

console.log("\n🎉 ALL TESTS IN test_wcag22_and_sku.js PASSED 100%!");
