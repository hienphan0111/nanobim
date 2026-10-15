> Spec v2.2 · 15/10/2026 · Stack Electron đã được người dùng chọn; implementation và kiểm thử sản phẩm chưa hoàn thành.


# 21 — Nguồn, thuật ngữ và giới hạn

## Nguồn đầu vào của người dùng

UI version6 là baseline bố cục/interaction, được sao chép nguyên byte tại `reference/baseline-ui.html`. Gói `mep-bim-ai-spec-v1.1.zip` là nguồn constraints/75 REQ và resolutions. SHA-256 của hai nguồn trong `source-manifest.json`. Các yêu cầu hội thoại bổ sung: tools/skills; quản lý issue có assignee/ảnh/focus; 4 submenu thiết kế +2 panels; project Revit connections/tài liệu; model/document review hai panels và results tab; Family filter catalog/type/search. Không suy có backend production từ UI samples.

## Nguồn kỹ thuật chính thức đã đối chiếu ngày14/10/2026

| ID | Nguồn / link | Dùng cho |
|---|---|---|
| S01 | [Autodesk — .NET8 migration, Revit2025](https://help.autodesk.com/cloudhelp/2025/CHS/Revit-API/files/Revit_API_Developers_Guide/Introduction/Getting_Started/Using_the_Autodesk_Revit_API/Revit_API_Revit_API_Developers_Guide_Introduction_Getting_Started_Using_the_Autodesk_Revit_API_NET8_Update_html.html) | Runtime lane tham chiếu; không xác nhận phiên bản user |
| S02 | [Autodesk — External Events](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API/files/Revit_API_Developers_Guide/Advanced_Topics/Revit_API_Revit_API_Developers_Guide_Advanced_Topics_External_Events_html.html) | Pattern modeless UI/API context; exact lane vẫn cần PoC |
| S03 | [MCP2025-11-25 — Transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) | Transport profile pin, sessions/origin/auth; không gọi là latest |
| S04 | [MCP2025-11-25 — Authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) | HTTP authorization boundary và token audience |
| S05 | [MCP2025-11-25 — Tools](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2025-11-25/server/tools.mdx) | Schema/tool contract, metadata không là trust |

Kiến trúc phân lớp, DB, phase sequencing, budgets và contract names là **đề xuất thiết kế của bộ spec**, không là yêu cầu Autodesk/MCP. Không quote lại tiêu chuẩn thiết kế bản quyền hoặc khẳng định một TCVN/IEC/NFPA cụ thể đang áp dụng. SME/project phải xác nhận bản quyền, revision và applicability của từng source.

## Thuật ngữ

| Từ | Nghĩa trong spec |
|---|---|
| Binding | Liên kết identity model với project, khác Revit session đang mở |
| Session / epoch | Một lần mở model/process; counter thay đổi chỉ so trong session |
| Snapshot | Dữ liệu đọc immutable của scope tại epoch; có coverage |
| Viewpoint | Ảnh + target capture cùng context; upload ảnh chưa có target |
| Finding / issue | Kết quả kiểm tra bất biến / công việc có lifecycle, người chịu trách nhiệm |
| SourceRevision / basis | Nội dung nguồn bất biến / bộ căn cứ áp dụng được duyệt |
| Method / run | Thuật toán deterministic có version / lần tính với inputs đã chốt |
| Proposal / approval | Gợi ý chưa có quyền effect / xác nhận người có quyền trên exact scope/hash |
| ChangeSet / receipt | Plan trước/sau / dấu vết commit cùng transaction để đối chiếu |
| Tool / skill | Use case có implementation/schema / workflow hoặc hướng dẫn ghép các tool/nguồn |
| Published / enabled / ready | Đã phát hành / project chọn dùng / runtime đủ điều kiện |
| Scope / filter | Tập dữ liệu nghiệp vụ đã chốt / cách hiển thị hoặc tìm trong tập |
| LIVE / DEMO / CACHED | Dữ liệu xác minh từ integration / mẫu / dữ liệu lưu từ lần trước |
| Stale | Dependency hiện tại khác dependency của artifact, không đồng nghĩa lịch sử sai |

## Giới hạn của bàn giao

Đây là đặc tả và kế hoạch có kiểm tra tính nhất quán, không phải implementation app. Chưa chạy Revit/Windows, provider, DB shared hoặc pilot. Các JSON/API ví dụ là synthetic và không chứa secret thật. Diagrams minh họa kiến trúc/workflow đề xuất; không là ảnh chụp tính năng đã triển khai. Decisions mở được ghi rõ owner/gate, không giấu trong giả định ngầm. HTML reader hoạt động offline và không gửi nội dung ra mạng.

## Nguồn Autodesk bổ sung cho v2.1

- S06 — [DataStorage](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API-MainReference/files/html/015081b6-3a45-1b4c-991a-93419e9acd51.htm): phần tử tổ chức ExtensibleStorage; dùng cho lựa chọn receipt container.
- S07 — [SchemaBuilder](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API-MainReference/files/html/e74f9357-cc3c-558e-73b8-38ce6d247869.htm): tạo schema theo GUID, field và access levels.
- S08 — [Schema](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API-MainReference/files/html/9817e7db-8367-ea4e-1769-0488f3faa37f.htm): immutable schema và yêu cầu giữ model storage nhỏ.
- S09 — [WorksharingUtils](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API-MainReference/files/html/ae7857a0-4e9b-f9c1-84c7-8b250af68068.htm): checkout/update queries dùng cached state, không đảm bảo edit ngay.
- S10 — [ModelUpdatesStatus](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API-MainReference/files/html/2fc35e00-cdf2-8368-e6a6-032725492cbe.htm): CurrentWithCentral/NotYetInCentral/DeletedInCentral/UpdatedInCentral.

Đối chiếu14/10/2026. Trang API2026 dùng giải thích concepts; target lane2025 vẫn cần compile/PoC, không suy mọi overload tương thích. GUID/payload fields/limits/retention/strict rejection là thiết kế ứng dụng, không quy tắc mặc định Autodesk.

## Nguồn xác minh cho quyết định Electron — 15/10/2026

| ID | Nguồn chính thức | Căn cứ |
|---|---|---|
| S11 | [Electron process model](https://www.electronjs.org/docs/latest/tutorial/process-model) | Main/preload/renderer và IPC |
| S12 | [Electron security](https://www.electronjs.org/docs/latest/tutorial/security) | Context isolation, sandbox và kiểm sender |
| S13 | [Electron Forge](https://www.electronjs.org/docs/latest/tutorial/forge-overview) | Pipeline đóng gói/phát hành |
| S14 | [Electron updates](https://www.electronjs.org/docs/latest/tutorial/updates) | App update feed; không thay installer Revit |
| S15 | [FastAPI deployment concepts](https://fastapi.tiangolo.com/deployment/concepts/) | Process, memory và triển khai API |
| S16 | [FastAPI background tasks](https://fastapi.tiangolo.com/tutorial/background-tasks/) | Phân biệt tác vụ nhỏ và worker xử lý nặng |
| S17 | [Next.js static exports](https://nextjs.org/docs/app/guides/static-exports) | Desktop React/Vite riêng, Next.js W1; server features có giới hạn khi export |
| S18 | [RFC8252](https://www.rfc-editor.org/rfc/rfc8252) | OAuth native app qua external browser/PKCE |
| S19 | [Microsoft .NET lifecycle](https://learn.microsoft.com/en-us/lifecycle/products/microsoft-net-and-net-core) | Agent LTS tách runtime add-in |
| S20 | [Autodesk2026 development requirements](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API/files/Revit_API_Developers_Guide/Introduction/Getting_Started/Welcome_to_the_Revit_Platform_API/Revit_API_Revit_API_Developers_Guide_Introduction_Getting_Started_Welcome_to_the_Revit_Platform_API_Development_Requirements_html.html) | Revit2026 .NET8; exact build vẫn cần test |
| S21 | [PDF.js](https://mozilla.github.io/pdf.js/getting_started/) | Viewer/display worker; app pins vẫn phải xây |
| S22 | [React Flow](https://reactflow.dev/) | React DAG editor, không thực thi tool |
| S23 | [TanStack virtualization](https://tanstack.com/table/latest/docs/framework/react/guide/virtualization) | Virtualization khác backend pagination |

Named pipe framing, IPC caps, job lease/fencing, repository, phase gates và performance budgets là quyết định thiết kế ứng dụng; không trình bày chúng như yêu cầu mặc định của các framework. Không có Electron/Windows/Revit benchmark mới trong đợt cập nhật tài liệu này.
