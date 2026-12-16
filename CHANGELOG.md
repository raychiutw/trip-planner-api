# Changelog

格式依 [Keep a Changelog](https://keepachangelog.com/zh-TW/1.1.0/)。每個版本的段落寫這版對 api 使用者（web、Flutter、第三方 MCP）的影響，不寫內部實作。
發版時 GitHub Release 的說明取自對應版本的段落。

## [Unreleased]

## 0.2.0

- 「已連結的應用程式」清單不再列出自家應用，只顯示第三方；撤銷第三方授權時也會先確認授權確實存在，避免誤判。
- 新增 stage 與 production 兩個環境，並自動化發版流程（合併後自動部署 stage、正式版經確認後手動部署）；健康檢查多回報目前執行的版本。

## [0.1.0] - 2026-12-16

- 起始版本：從舊入口拆出的 api 骨架與既有功能。
