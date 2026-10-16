# Quyết định và delta v2.2 — Electron
Ngày 15/10/2026. Người dùng: “Vậy chốt phương án electron và cập nhập lại spec”.

## Accepted
- Electron + React/TypeScript/Vite desktop Windows x64, workspace độc lập Revit.
- Python/FastAPI backend chính, Python jobs; C# local agent/add-in.
- Backend foundation P1, cộng tác qua desktop P2; web Next.js chuyển W1.
- Main/preload bridge có allowlist/schema; renderer không native quyền rộng hoặc token.
- Giữ các guards Revit của review v2.1; wire contract2.1 giữ nguyên.
- Bổ sung chương22–23, IPC registry/schemas/examples, WBS/test/fixtures và sơ đồ.

## Superseded
ADR2-02 WPF/WebView2 shell và ADR2-12 Python optional worker của v2.1. Không thay UI reference hoặc nội dung review nguồn lịch sử.

## Evidence boundary
Tài liệu/schema/reader validation là kiểm tra artifact. Product tasks NOT_STARTED, product tests NOT_RUN; live Electron/Windows/Revit PoC chưa thực hiện. Exact runtime/build/signing/hosting còn OPEN theo decision register.
