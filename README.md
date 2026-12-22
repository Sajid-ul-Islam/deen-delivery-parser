# ⚡ DEEN Delivery Parser

[![Manifest V3](https://img.shields.io/badge/Manifest-V3-brightgreen.svg)](https://developer.chrome.com/docs/extensions/mv3/intro/)
[![WebMCP Standard](https://img.shields.io/badge/W3C-WebMCP_Standard-blue.svg)](https://webmachinelearning.github.io/webmcp/)
[![Test Suite](https://img.shields.io/badge/Tests-26%20Suites-success.svg)](run_all_suites.js)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A Chrome Extension (Manifest V3) built for **DEEN Commerce** to streamline WooCommerce order processing, courier dispatch (Pathao & Steadfast), customer fraud checks, Bangladesh address normalization, WhatsApp confirmations, and AI-assisted workflows.

---

## ✨ Key Features

- **📦 WooCommerce & Courier Dispatch**: Extract order details, check delivery fees (৳50 inside Dhaka / ৳90 outside Dhaka, with free shipping & advance payment handling), and dispatch directly to **Pathao** or **Steadfast**.
- **🛡️ Live Customer Fraud Check**: Look up delivery success rates and return risk across Pathao and Steadfast from the popup, WooCommerce orders, WhatsApp Web, or any webpage by highlighting/copying a phone number.
- **📍 Smart BD Address Normalizer**: Automatically cleans checkout addresses and resolves all **64 districts**, ~495 upazilas, postal codes, and ISO codes (`BD-*`) without corrupting Bengali names.
- **💬 WhatsApp & Order Receipts**: Generate Bengali quick-reply messages (`wa.me` links) and **2x Retina order receipt images** ready to paste into WhatsApp.
- **📊 Pathao Portal Exporter**: One-click export of parcel tables on `merchant.pathao.com` to **Excel (.xls)**, **CSV**, or **TSV**, plus automated NDR rescue alerts.
- **🌐 WordPress SSO**: Connect via your active `wp-admin` session or WordPress credentials to auto-sync Pathao and Steadfast API keys.
- **🤖 AI & WebMCP Tools**: Built-in **DEEN Assistant** for quick KPI queries and **W3C WebMCP** tools (`navigator.modelContext`) for browser AI agents.

---

## 🚀 Installation

1. **Clone or download** this repository:
   ```bash
   git clone https://github.com/Sajid-ul-Islam/deen-delivery-parser.git
   ```
2. **Load in Chrome**:
   - Open `chrome://extensions` and enable **Developer mode**.
   - Click **Load unpacked** and select the repository folder.
3. **Connect your store**:
   - Open the extension popup → **🌐 Store Connect** tab and sync from your WordPress admin session (or add a `.env` file based on `.env.example`).

### Updating
- **Windows**: Run `update.bat`
- **Mac / Linux**: Run `./update.sh`
- **In-app**: Click **🔄 Reload App** in the popup.

---

## 🧪 Running Tests

Run all 26 automated test suites with:

```bash
node run_all_suites.js
```

---

## 📂 Key Files

| File | Purpose |
| :--- | :--- |
| [`manifest.json`](manifest.json) | Chrome Extension Manifest V3 configuration |
| [`popup.html`](popup.html) / [`popup.js`](popup.js) | 5-tab extension UI (`Deliveries`, `Courier Check`, `Store Connect`, `WhatsApp`, `AI Tools`) |
| [`background.js`](background.js) | Service worker for Pathao/Steadfast APIs, WordPress SSO, and caching |
| [`parser.js`](parser.js) | Order parser, BD address normalizer, fee calculator, and message generator |
| [`woocommerce.js`](woocommerce.js) | WooCommerce order extraction, receipt canvas, and Pathao/Steadfast dispatch |
| [`phone-check.js`](phone-check.js) | Universal phone lookup pill, sidebar drawer, and WhatsApp Web integration |
| [`content.js`](content.js) | Pathao merchant portal table exporter and NDR rescue detector |
| [`deen-assistant.js`](deen-assistant.js) | In-browser KPI query engine, chart generator, and note interpreter |
| [`webmcp-provider.js`](webmcp-provider.js) | W3C WebMCP tool registry for browser AI agents |

---

## 📚 Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — System architecture and data flows
- [WEBMCP.md](WEBMCP.md) — W3C WebMCP tool schemas and agent guide
- [TESTING.md](TESTING.md) — Test strategy and suite breakdown
- [DEPLOYMENT.md](DEPLOYMENT.md) — Setup and publishing guide
- [AGENTS.md](AGENTS.md) — Coding invariants and guidelines for AI agents

---

## 📄 License

MIT License — built for **DEEN Commerce**.
