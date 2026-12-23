# Changelog

格式依 [Keep a Changelog](https://keepachangelog.com/zh-TW/1.1.0/)。每一版寫對 api 使用者（Web、App、Bot）的影響，版號規則見 [docs/versioning.md](docs/versioning.md)。

## [0.2.1] - 2026-12-23

### 變更

- stage 的 `/api/health` 改為回報自己的測試版號，正式環境照舊回報正式版號（#147）。

## [0.2.0] - 2026-12-23

### 新增

- `GET /api/health` 回報目前執行的 `version`，部署時有帶 commit 就一併回報 `sha`；`/openapi.json` 的 `info.version` 與它一致。
- 目的地可以存國家，行程會記錄哪些國家是由目的地帶入的；既有資料已回填（trip-planner#1891）。

## [0.1.0] - 2026-12-16

- 起始版本：從舊入口拆出的 api 與既有功能。
