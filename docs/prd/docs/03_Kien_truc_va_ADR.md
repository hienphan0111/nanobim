> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.

# 03 — Kiến trúc đã chọn và ADR

![Kiến trúc triển khai](../diagrams/01-architecture.svg)

## Quyết định ngày 15/10/2026

Electron + React/TypeScript là desktop chính thức trên Windows x64. React build bằng Vite, assets được đóng gói cùng app. Python/FastAPI là backend nghiệp vụ và Python job worker là tầng xử lý nền. C#/.NET LocalAgent và Revit add-in là hai process boundary khác nhau. Next.js/TypeScript thuộc W1, triển khai sau desktop/backend/Revit; không là điều kiện hoàn thành P0–P7.

Flet, Tauri và WPF/WebView2 không còn là phương án triển khai chính của baseline này. Thay stack cần ADR mới; PoC xác minh cách triển khai Electron, không mở lại quyết định chỉ vì chưa có benchmark. Add-in ban đầu chỉ có launcher/status tối thiểu; toàn bộ workspace chạy ngoài process Revit.

## Profile theo giai đoạn

**P1 — desktop + backend foundation.** Electron gọi agent cục bộ qua main process. Local registry/snapshot dùng SQLite thuộc agent; không dựng PostgreSQL hoặc backend nghiệp vụ trên từng máy người dùng. FastAPI foundation chạy trong môi trường dev/integration với contracts và health, chưa tuyên bố cộng tác production. Một backend mất kết nối không làm hỏng local read đã được policy cho phép.

**P2 — cộng tác qua các desktop.** Hai người dùng Electron trên hai máy kết nối cùng FastAPI/OIDC/PostgreSQL/object store. Project, membership, issue, revision và notification authoritative ở shared backend. Triển khai server nội bộ hoặc cloud do DEC2-04/10 xác nhận. P2 không yêu cầu website Next.js.

**W1 — web sau desktop.** Next.js dùng chung REST contracts, UI packages và platform ports; routing/auth deployment riêng. Web focus/capture qua thiết bị người dùng đã pair và kết nối outbound được xác thực. Chưa có W1 gate thì browser-to-device capability unavailable. HTTP loopback/MCP của prototype chỉ là development compatibility, default off trong production.

## Thành phần và ownership

| Thành phần | Công nghệ / trách nhiệm | Ranh giới |
|---|---|---|
| desktop-renderer | React/TypeScript: 15 routes, panel, worksheet, PDF viewer, query/draft state | Không Node, filesystem, shell, token hay DB trực tiếp |
| desktop-preload | contextBridge, API có kiểu, event subscription có dispose | Không expose ipcRenderer/send/invoke thô |
| desktop-main | Electron/TypeScript: window, OIDC, OS vault, API proxy, file handles, update coordinator | Không giữ durable jobs hoặc quyết định nghiệp vụ cuối cùng |
| shared-ui / features | React/TypeScript component và feature packages | Không import electron hoặc next/*; nhận platform ports |
| shared-api | Python/FastAPI modular monolith | Project/ACL/versioning/approval/audit/outbox authoritative |
| domain / application | Python packages thuần cho server business use cases/calculation/rules | Không import Flet/Electron/Revit API; infrastructure qua ports |
| python-job-worker | OCR, indexing, AI orchestration, báo cáo, deterministic engine | Job lease, bounded retry, dữ liệu pin và quyền kiểm lại |
| local-agent | C#/.NET process theo Windows user; jobs/cache/IPC/MCP/connection | Không gọi Revit API ngoài add-in; sole writer local SQLite |
| revit-addin | C#, build theo exact Revit lane | ExternalEvent, capture/focus/snapshot/transaction; chỉ DTO qua pipe |
| contracts | OpenAPI/JSON Schema + IPC registry | Generate TS/Python/C# DTO; không shared runtime object |
| shared-data | PostgreSQL + object store; index có thể rebuild | Không dùng shared/network SQLite |
| future-web | Next.js/TypeScript, W1 | Không mở arbitrary localhost hoặc nhúng token thiết bị vào browser |

Nghiệp vụ dùng chung thực hiện ở Python application/domain. Agent/add-in vẫn kiểm lại policy, target, approval và giới hạn ghi tại thời điểm effect. Đây là kiểm tra tại ranh giới thực thi, không phải sao chép toàn bộ issue/project business logic sang C#. Nút bấm và MCP gọi cùng capability/use case qua contract.

## ADR register

| ADR | Trạng thái / lựa chọn | Điều kiện và phạm vi |
|---|---|---|
| ADR2-01 | ACCEPTED: C# local agent và add-in | Agent .NET 10 LTS là target đề xuất cần compile/packaging gate; add-in theo Revit lane (2025/2026 tham chiếu .NET 8), không ép cùng runtime |
| ADR2-02 | ACCEPTED/SUPERSEDES v2.1: Electron + React/TypeScript + Vite | Người dùng chốt 15/10/2026; Windows x64 trước; exact Electron/Node/Chromium pins trong release manifest |
| ADR2-03 | ACCEPTED: named pipe theo user | Main→agent và agent→add-in có ACL, peer validation, handshake và size limit |
| ADR2-04 | ACCEPTED: SQLite local / PostgreSQL shared | Agent sole writer cache/journal; shared resources authority tại backend |
| ADR2-05 | ACCEPTED: backend foundation P1, cộng tác desktop P2 | Không trì hoãn server vì chưa làm web; không triển khai server riêng mỗi máy |
| ADR2-06 | ACCEPTED: immutable versions + SHA-256 | Hash không thay permission/approval |
| ADR2-07 | ACCEPTED: MCP façade pin 2025-11-25 | UI CRUD dùng typed APIs; MCP cho tool exposure, không có quyền ghi mặc định |
| ADR2-08 | ACCEPTED: ghi Revit sau gate P5 | Preview, approval, receipt và verification vẫn bắt buộc |
| ADR2-09 | ACCEPTED DESIGN / POC OPEN: receipt cùng Transaction | Một DataStorage/operation batch; atomic/Undo/reconcile phải thử thật |
| ADR2-10 | ACCEPTED: RAG + deterministic tools | Nguồn/ACL và SME oracle trước fine-tuning |
| ADR2-11 | ACCEPTED: durable jobs/outbox, at-least-once | UI đóng không xóa job; lost ACK không tự replay mutation |
| ADR2-12 | ACCEPTED/SUPERSEDES v2.1: Python/FastAPI là backend chính | Python không còn là optional data worker; server jobs dùng Python |
| ADR2-13 | ACCEPTED: manifest phối hợp desktop/agent/add-in | Stage/verify trước switch; add-in locked chờ user đóng Revit |
| ADR2-14 | ACCEPTED: React packages + platform ports | Chia sẻ UI/DTO cho Next.js W1, không hứa tái dùng toàn bộ routing/auth |
| ADR2-15 | ACCEPTED: Electron renderer sandbox + narrow bridge | contextIsolation=true, nodeIntegration=false, sandbox=true; kiểm sender/frame/schema |
| ADR2-16 | ACCEPTED: server jobs PostgreSQL lease + Python runner ban đầu | Heartbeat, fencing token, retry classification; chưa cần broker riêng |
| ADR2-17 | ACCEPTED: web Next.js ở W1 sau desktop | Không để task P0–P7 phụ thuộc W1; E1 là hướng mở rộng độc lập |

## Authority, failure và recovery

Shared backend sở hữu project/issues/documents/approval/audit. Revit sở hữu trạng thái model hiện hành; snapshot chỉ là quan sát có epoch. Agent SQLite sở hữu journal/outbox local, không thay shared authority. Renderer chỉ giữ view state và draft chưa ACK.

Renderer crash: main/agent/backend còn độc lập; tạo renderer session mới, xác thực lại subscription và query job theo ID. Main crash: agent chỉ tiếp tục công việc đã nhận/được phép; không tự tái phát lệnh không rõ kết quả. Agent crash: reconcile journal/receipt trước nhận lại mutation. Mất API: cache/draft theo policy, không báo assignee đã nhận. Mất Revit: server workflows còn dùng được, capture/focus/apply unavailable.

Không phụ thuộc main process để tính toán dài; không nhúng Python runtime vào Revit. Calculation chính thức P5 chạy trong Python worker server; offline calculation có xác nhận parity chưa thuộc baseline.

## Safeguards giữ từ v2.1

Receipt MachBimOperationReceiptV1 GUID 6b9c4ef0-7a31-4a6e-9df5-2c70b381d946 gắn Entity trên một DataStorage cho mỗi operation batch. Local journal ghi INTENT trước enqueue. Schema immutable; thay fields/type cần schema major/GUID mới. Whole-batch worksharing rejection, no automatic Save/Sync/Reload, admission budgets và model identity không đổi.

Handshake vẫn yêu cầu adapterBuildHash == expectedAdapterBuildHash. Lệch build trả RESTART_REVIT_REQUIRED; Electron updater không tự thay DLL Revit đang mở. ContractVersion 2.1 của Revit wire DTO giữ nguyên; spec version 2.2 và desktopBridgeVersion 1 là các version khác nhau.
