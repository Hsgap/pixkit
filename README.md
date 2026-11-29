<div align="center">

<img src="icons/icon-192.png" alt="PixKit Studio Logo" width="84" height="84" />

# PixKit Studio

**Calm, minimal, 100% on-device image studio, format converter & PDF toolkit.**  
Zero cloud uploads · Zero accounts · Works offline on Web, Phone & Tablet.

<p>
  <a href="https://pixkit.site">
    <img src="https://img.shields.io/badge/Web_Studio-pixkit.site-d7f36a?style=for-the-badge&labelColor=121310&logo=googlechrome&logoColor=d7f36a" alt="Open Web Studio" />
  </a>
  <a href="https://play.google.com/store/apps/details?id=com.pixkit.studio">
    <img src="https://img.shields.io/badge/Google_Play-v1.0.6-d7f36a?style=for-the-badge&labelColor=121310&logo=googleplay&logoColor=d7f36a" alt="Get it on Google Play" />
  </a>
  <img src="https://img.shields.io/badge/Privacy-100%25_On--Device-242b14?style=for-the-badge&labelColor=121310" alt="100% On-Device" />
  <img src="https://img.shields.io/badge/Tools-25%2B_Built--In-242b14?style=for-the-badge&labelColor=121310" alt="25+ Tools" />
</p>

<br />

<img src="icons/pixkit-preview.png" alt="PixKit Studio Preview" width="100%" />

</div>

---

## ✨ What's New in v1.0.6

| Feature | Highlights |
| :--- | :--- |
| **⊞ Tablet & Large-Screen UI** | Full-screen portrait, landscape side-by-side workspace, and Android split-screen support. |
| **⚡ 3× Faster 50-File Batches** | Process up to 50 images, conversions, or PDFs with parallel encoding and CPU/GPU keep-awake. |
| **◔ Live Ring & Background Bar** | Browse other tools or switch apps while a live circular ring and Android notification track progress. |
| **▣ Batch History in Recent** | Dedicated **Batch** filter with 4-image grid previews and an expandable list of every file. |

---

## 🧰 25+ Tools Across 3 Suites

<table>
  <tr>
    <td valign="top" width="33%">
      <h3>🎨 Image Edit Suite</h3>
      <ul>
        <li><b>Resize</b> — Exact pixels, scale &amp; presets</li>
        <li><b>Crop</b> — Aspect ratios, 3× loupe &amp; 1px nudge</li>
        <li><b>Rotate &amp; Flip</b> — 90° turns &amp; straighten</li>
        <li><b>Compress</b> — Target exact KB/MB limit</li>
        <li><b>Adjust</b> — Brightness, contrast, warmth</li>
        <li><b>Filters</b> — Curated studio presets</li>
        <li><b>Text, Draw &amp; Blur</b> — Annotate &amp; redact</li>
        <li><b>Batch Image Processor</b> — Up to 50 photos</li>
      </ul>
    </td>
    <td valign="top" width="33%">
      <h3>⇄ Convert Hub</h3>
      <ul>
        <li><b>Format Converter</b> — JPG, PNG, WebP, AVIF</li>
        <li><b>HEIC → JPG/PNG</b> — Apple photo decode</li>
        <li><b>SVG Vectorizer</b> — Clean vector trace</li>
        <li><b>ICO Favicon</b> — Multi-size app icons</li>
        <li><b>Base64</b> — Image ↔ Data URI</li>
        <li><b>Color Palette</b> — Extract hex swatches</li>
        <li><b>Batch Converter</b> — Multi-file export</li>
      </ul>
    </td>
    <td valign="top" width="33%">
      <h3>📄 PDF &amp; Docs</h3>
      <ul>
        <li><b>Merge PDF</b> — Combine multiple docs</li>
        <li><b>Split &amp; Extract</b> — Custom page ranges</li>
        <li><b>Reorder &amp; Rotate</b> — Drag &amp; fix pages</li>
        <li><b>Compress PDF</b> — Shrink file size</li>
        <li><b>Images → PDF</b> — Photo bundle export</li>
        <li><b>PDF → Images</b> — High-DPI PNG/JPG</li>
        <li><b>Watermark &amp; Sign</b> — Stamp locally</li>
        <li><b>Batch PDF</b> — Multi-document queue</li>
      </ul>
    </td>
  </tr>
</table>

---

## 🔒 100% On-Device Architecture

Every pixel and PDF page stays inside your browser or Android WebView memory — nothing is ever uploaded to a server.

```mermaid
flowchart LR
  A["Your Photo / PDF"] --> B["Local Canvas / JS Engine"]
  B --> C["In-Memory Processing"]
  C --> D["Download / Save to Device"]
  style A fill:#1a1c16,stroke:#292b23,color:#f2f3ec
  style B fill:#1a1c16,stroke:#d7f36a,color:#d7f36a
  style C fill:#1a1c16,stroke:#292b23,color:#f2f3ec
  style D fill:#242b14,stroke:#d7f36a,color:#d7f36a
```

---

## 🚀 Run Locally

```bash
git clone https://github.com/Hsgap/pixkit.git
cd pixkit
python3 server.py 3000
```

Then open **`http://localhost:3000`** in your browser.

---

<div align="center">

**PixKit Studio** · Built for speed and privacy · Questions? **[support@pixkit.site](mailto:support@pixkit.site)**

</div>
