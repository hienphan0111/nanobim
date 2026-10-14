# 15 — Nguồn kỹ thuật và giới hạn áp dụng

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải sign-off sản phẩm.

> [Mục lục](00_README.md) · Nguồn gốc đối chiếu 11/10/2026; mục Transaction Classes ở S04 và S12 kiểm tra lại ngày 12/10/2026 cho v1.1.

Bộ spec dựa trên yêu cầu công việc và bài hướng dẫn đã xây dựng trong cuộc trao đổi. Các quyết định kiến trúc, giới hạn batch, thời hạn approval, target performance và tiêu chí pilot là đề xuất sản phẩm. Nguồn dưới đây xác nhận đặc điểm nền tảng, không tự phê duyệt cấu hình thực tế của người dùng.

## S01 — Revit 2025 và .NET 8

[Autodesk — Migrating From .NET 4.8 to .NET 8](https://help.autodesk.com/cloudhelp/2025/CHS/Revit-API/files/Revit_API_Developers_Guide/Introduction/Getting_Started/Using_the_Autodesk_Revit_API/Revit_API_Revit_API_Developers_Guide_Introduction_Getting_Started_Using_the_Autodesk_Revit_API_NET8_Update_html.html)

Hỗ trợ quyết định phải chọn target Revit và build Add-in theo runtime phù hợp. Không suy rằng mọi bản Revit hiện tại/tương lai đều dùng cùng .NET hoặc một binary duy nhất.

## S02 — Đơn vị trong Revit API

[Autodesk — Units](https://help.autodesk.com/cloudhelp/2025/ENU/Revit-API/files/Revit_API_Developers_Guide/Introduction/Application_and_Document/Revit_API_Revit_API_Developers_Guide_Introduction_Application_and_Document_Units_html.html)

Cơ sở cho ranh giới chuyển đổi đơn vị, trong đó chiều dài nội bộ dùng feet. Unit/display formatting và schema trao đổi của sản phẩm cần được kiểm tra riêng.

## S03 — External Events

[Autodesk — External Events](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API/files/Revit_API_Developers_Guide/Advanced_Topics/Revit_API_Revit_API_Developers_Guide_Advanced_Topics_External_Events_html.html)

Cơ sở tổ chức yêu cầu từ giao diện modeless vào ngữ cảnh xử lý của Revit. Hàng đợi, session binding và approval là phần sản phẩm phải tự triển khai và kiểm thử.

## S04 — Transactions

[Autodesk — Transactions](https://help.autodesk.com/cloudhelp/2024/ENU/Revit-API/files/Revit_API_Developers_Guide/Basic_Interaction_with_Revit_Elements/Revit_API_Revit_API_Developers_Guide_Basic_Interaction_with_Revit_Elements_Transactions_html.html)

Thay đổi tài liệu cần Transaction trong workflow API được hỗ trợ. Không suy ra atomic giữa Revit và cơ sở dữ liệu/file của ứng dụng, hoặc khả năng rollback Transaction đã commit bất kỳ lúc nào.

[Autodesk — Transaction Classes, Undo và TransactionGroup.Assimilate](https://help.autodesk.com/cloudhelp/2024/ENU/Revit-API/files/Revit_API_Developers_Guide/Basic_Interaction_with_Revit_Elements/Transactions/Revit_API_Revit_API_Developers_Guide_Basic_Interaction_with_Revit_Elements_Transactions_Transaction_Classes_html.html)

Một Transaction đã commit tạo mục Undo theo tên; Assimilate gộp các Transaction trong group thành một mục. Hợp đồng một ChangeSet/một Undo của sản phẩm vẫn cần kiểm thử trên từng target build; không bảo đảm Undo xuyên session hoặc hoàn tác file/DB.

## S05 — Automation API

[Autodesk Platform Services — Automation API](https://aps.autodesk.com/developer/overview/automation-api)

Tham khảo hướng xử lý file/batch trên engine cloud trong tương lai. Cloud authoring không thuộc baseline G1; cần đánh giá engine, dependency, quyền và chi phí riêng.

## S06 — RAG và chỉ mục

[Microsoft Learn — Retrieval augmented generation (RAG) and indexes](https://learn.microsoft.com/en-us/azure/ai-foundry/concepts/retrieval-augmented-generation)

Cơ sở phân biệt việc truy hồi kiến thức riêng với fine-tuning hành vi. Spec không yêu cầu mua hoặc chọn nền tảng Microsoft; provider/search engine được lựa chọn qua benchmark và chính sách dữ liệu.

## S07 — DocumentChanged

[Autodesk — Application.DocumentChanged Event](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API-MainReference/files/html/988dd6cf-fcaa-85d2-622d-c50f13917a13.htm)

Sự kiện phục vụ theo dõi thay đổi khi commit/undo/redo và là sự kiện chỉ đọc. Adapter epoch/invalidation là thiết kế của sản phẩm; phải kiểm chứng trên target build.

## S08 — Worksharing và quyền chỉnh sửa

[Autodesk — WorksharingUtils](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API-MainReference/files/html/ae7857a0-4e9b-f9c1-84c7-8b250af68068.htm)

[Autodesk — CheckoutElements](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API-MainReference/files/html/5553298f-e8a3-13f1-3f1b-f3505e82eb5c.htm)

Tham khảo các phương thức trạng thái/ownership và khả năng chỉ checkout được một phần danh sách. Trạng thái local cache không bảo đảm sửa được; cần kiểm tra kết quả và failure handling thực tế.

## S09 — Failure handling

[Autodesk — Handling Failures](https://help.autodesk.com/cloudhelp/2024/ENU/Revit-API/files/Revit_API_Developers_Guide/Advanced_Topics/Failure_Posting_and_Handling/Revit_API_Revit_API_Developers_Guide_Advanced_Topics_Failure_Posting_and_Handling_Handling_Failures_html.html)

Cơ sở cho việc đánh giá trạng thái cuối giao dịch và xử lý lỗi ở đúng giai đoạn. Không được xóa mọi warning hoặc báo success chỉ vì gọi Commit.

## S10 — MCP architecture và tools

[Model Context Protocol — Architecture overview](https://modelcontextprotocol.io/docs/learn/architecture)

[Đặc tả tools trong kho chính thức, revision 2026-07-28](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/server/tools.mdx)

Tham khảo host/client/server, tools/resources/prompts, schemas và structuredContent. T-030 phải pin phiên bản giao thức và SDK mà host thực tế hỗ trợ; không dùng “latest” làm cam kết tương thích không kiểm thử.

## S11 — Xác thực MCP

[MCP Apps — Authorization](https://apps.extensions.modelcontextprotocol.io/api/documents/authorization.html)

Nguồn minh họa cơ chế authorization tại boundary HTTP và công cụ trong hệ sinh thái MCP Apps. Phạm vi nguồn là MCP Apps; triển khai facade của sản phẩm phải kiểm tra đặc tả authorization/SDK đúng revision và transport đã chọn trước G3/G6.

## S12 — MEP Connectors

[Autodesk — Connectors](https://help.autodesk.com/cloudhelp/2026/ENU/Revit-API/files/Revit_API_Developers_Guide/Discipline_Specific_Functionality/MEP_Engineering/Revit_API_Revit_API_Developers_Guide_Discipline_Specific_Functionality_MEP_Engineering_Connectors_html.html)

Cơ sở phân biệt connector domain và quan hệ vật lý/logical trong family/system. Graph và rule kiểm tra của sản phẩm vẫn cần đáp án chuẩn và kiểm thử riêng.

## Những nội dung chưa thể xác nhận từ yêu cầu hiện tại

- Không có bộ QCVN/TCVN hay tiêu chuẩn nước ngoài cụ thể nào được mặc định là căn cứ của dự án.
- Chưa kiểm tra nội dung video, bản vẽ, RFA/RVT hoặc bảng tính kỹ thuật thực của người dùng trong lần viết spec này.
- Chưa xác nhận quyền phân phối parser CAD, tài liệu và family dùng trong sản phẩm thương mại.
- Chưa đo hiệu năng, độ chính xác AI/CAD hoặc mức tiết kiệm thời gian trên dự án thật.

Những điểm này đã được chuyển thành DEC/task/gate cụ thể ở file 11–14, để đội dự án thu thập và xác nhận khi triển khai.
