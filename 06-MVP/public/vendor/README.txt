PDF.js 5.4.149 (Mozilla, Apache-2.0)
=====================================

本目录必须包含：
- pdf.min.mjs
- pdf.worker.min.mjs
- LICENSE.pdfjs

服务启动时会尝试从 /tmp/pdfjs 只读复制 pdf.min.mjs 与 pdf.worker.min.mjs
（这是本项目开发环境中的 5.4.149 发布文件）。如果启动后仍缺失，请手动放入
pdfjs-dist@5.4.149 的 build/pdf.min.mjs 与 build/pdf.worker.min.mjs。
本应用不加载 CDN，也不会在分析时从网络抓取 PDF.js。

页面通过：
  import * as pdfjsLib from './vendor/pdf.min.mjs';
  pdfjsLib.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';
使用本地 Worker。Canvas 渲染仅发生在浏览器内，PDF 文件不会上传到服务器。
