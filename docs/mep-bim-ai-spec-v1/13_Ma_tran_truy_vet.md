# 13 — Ma trận truy vết yêu cầu → đặc tả → công việc → nghiệm thu

> Phiên bản 1.1 · 12/10/2026 · Đề xuất sau review; chưa phải sign-off sản phẩm.

> [Mục lục](00_README.md) · [PRD](01_PRD_Pham_vi_va_yeu_cau.md) · [Backlog](11_Backlog_va_ke_hoach.md) · [Kiểm thử](12_Kiem_thu_Nghiem_thu.md)

Mọi hàng dưới đây là yêu cầu **chưa nghiệm thu**. Gate chỉ được thông qua khi evidence của các AT liên quan tồn tại và được người có trách nhiệm ký. Đường dẫn chỉ tới tài liệu chứa chi tiết chính; một yêu cầu có thể còn liên quan module khác.

T-004/T-005/T-006 là task tạo fixture/golden data; T-027/T-037/T-044 là task nghiệm thu gate, cố ý không có REQ riêng trong ma trận. Chúng được truy qua dependency, fixture/evidence và bảng gate file 11; không được hiểu là task thừa hoặc miễn nghiệm thu. T-xxx/D-xx giữ ổn định dù bảng backlog xếp theo thứ tự phụ thuộc.

| Yêu cầu | Đặc tả chính | Công việc | Kiểm thử | Chặng | Trạng thái |
|---|---|---|---|---|---|
| REQ-001 — Chế độ dự án | [01](01_PRD_Pham_vi_va_yeu_cau.md) | T-001, T-008 | AT-001 | G1 | Chưa triển khai/kiểm chứng |
| REQ-002 — Phạm vi xác định | [04](04_Revit_Addin_va_UI.md) | T-009 | AT-002 | G1 | Chưa triển khai/kiểm chứng |
| REQ-003 — Phân quyền vai trò | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-045 | AT-003 | G6 | Chưa triển khai/kiểm chứng |
| REQ-004 — Cấu hình có phiên bản | [03](03_Mo_hinh_du_lieu.md) | T-003 | AT-004 | G1 | Chưa triển khai/kiểm chứng |
| REQ-005 — Nguồn gốc dữ liệu | [03](03_Mo_hinh_du_lieu.md) | T-022 | AT-005 | G2 | Chưa triển khai/kiểm chứng |
| REQ-006 — Định danh model/phiên | [03](03_Mo_hinh_du_lieu.md) | T-008, T-015 | AT-006 | G1 | Chưa triển khai/kiểm chứng |
| REQ-007 — Đơn vị và locale | [03](03_Mo_hinh_du_lieu.md) | T-003, T-010 | AT-007 | G1 | Chưa triển khai/kiểm chứng |
| REQ-008 — Đồ thị kết nối | [03](03_Mo_hinh_du_lieu.md) | T-043 | AT-008 | G5 | Chưa triển khai/kiểm chứng |
| REQ-009 — Phiên bản nguồn | [03](03_Mo_hinh_du_lieu.md) | T-022 | AT-009 | G2 | Chưa triển khai/kiểm chứng |
| REQ-010 — Cấu hình đa khách hàng | [03](03_Mo_hinh_du_lieu.md) | T-045 | AT-010 | G6 | Chưa triển khai/kiểm chứng |
| REQ-011 — Cài đặt tương thích | [04](04_Revit_Addin_va_UI.md) | T-007, T-058 | AT-011 | G1 | Chưa triển khai/kiểm chứng |
| REQ-012 — Ngữ cảnh Revit API | [04](04_Revit_Addin_va_UI.md) | T-002, T-009, T-014 | AT-012 | G1 | Chưa triển khai/kiểm chứng |
| REQ-013 — Snapshot nhất quán | [03](03_Mo_hinh_du_lieu.md) | T-009 | AT-013 | G1 | Chưa triển khai/kiểm chứng |
| REQ-014 — Định danh parameter | [04](04_Revit_Addin_va_UI.md) | T-010 | AT-014 | G1 | Chưa triển khai/kiểm chứng |
| REQ-015 — Preview bất biến | [04](04_Revit_Addin_va_UI.md) | T-013 | AT-015 | G1 | Chưa triển khai/kiểm chứng |
| REQ-016 — Approval đúng phạm vi | [05](05_Tool_API_MCP.md) | T-014 | AT-016 | G1 | Chưa triển khai/kiểm chứng |
| REQ-017 — Ghi atomic | [04](04_Revit_Addin_va_UI.md) | T-014 | AT-017 | G1 | Chưa triển khai/kiểm chứng |
| REQ-018 — Worksharing và link | [04](04_Revit_Addin_va_UI.md) | T-014 | AT-018 | G1 | Chưa triển khai/kiểm chứng |
| REQ-019 — Chống ghi trùng/phục hồi | [02](02_Kien_truc_va_quyet_dinh.md) | T-015 | AT-019 | G1 | Chưa triển khai/kiểm chứng |
| REQ-020 — Undo và stale | [04](04_Revit_Addin_va_UI.md) | T-016 | AT-020 | G1 | Chưa triển khai/kiểm chứng |
| REQ-021 — Hủy và tiến độ | [04](04_Revit_Addin_va_UI.md) | T-016 | AT-021 | G1 | Chưa triển khai/kiểm chứng |
| REQ-022 — Lỗi chuẩn | [05](05_Tool_API_MCP.md) | T-019 | AT-022 | G1 | Chưa triển khai/kiểm chứng |
| REQ-023 — Rule kiểm tra thông tin | [09](09_QA_QTO_Ho_so.md) | T-012 | AT-023 | G1 | Chưa triển khai/kiểm chứng |
| REQ-024 — Vòng đời issue | [09](09_QA_QTO_Ho_so.md) | T-012, T-019 | AT-024 | G1 | Chưa triển khai/kiểm chứng |
| REQ-025 — QTO có thể đối chiếu | [09](09_QA_QTO_Ho_so.md) | T-017 | AT-025 | G1 | Chưa triển khai/kiểm chứng |
| REQ-026 — Xuất dữ liệu nhất quán | [09](09_QA_QTO_Ho_so.md) | T-018 | AT-026 | G1 | Chưa triển khai/kiểm chứng |
| REQ-027 — Nhập PDF và OCR | [06](06_Kho_kien_thuc_RAG.md) | T-022 | AT-027 | G2 | Chưa triển khai/kiểm chứng |
| REQ-028 — Video thành procedure | [06](06_Kho_kien_thuc_RAG.md) | T-023 | AT-028 | G2 | Chưa triển khai/kiểm chứng |
| REQ-029 — Bảng tính thành method draft | [06](06_Kho_kien_thuc_RAG.md) | T-024 | AT-029 | G2 | Chưa triển khai/kiểm chứng |
| REQ-030 — Duyệt tri thức | [06](06_Kho_kien_thuc_RAG.md) | T-022, T-026 | AT-030 | G2 | Chưa triển khai/kiểm chứng |
| REQ-031 — Truy hồi theo quyền | [06](06_Kho_kien_thuc_RAG.md) | T-025 | AT-031 | G2 | Chưa triển khai/kiểm chứng |
| REQ-032 — Dẫn nguồn chính xác | [06](06_Kho_kien_thuc_RAG.md) | T-025 | AT-032 | G2 | Chưa triển khai/kiểm chứng |
| REQ-033 — Căn cứ đúng dự án | [06](06_Kho_kien_thuc_RAG.md) | T-025 | AT-033 | G2 | Chưa triển khai/kiểm chứng |
| REQ-034 — Phản hồi có kiểm soát | [06](06_Kho_kien_thuc_RAG.md) | T-026 | AT-034 | G2 | Chưa triển khai/kiểm chứng |
| REQ-035 — Agent có giới hạn | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-028 | AT-035 | G3 | Chưa triển khai/kiểm chứng |
| REQ-036 — Không bịa đầu vào | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-028, T-031 | AT-036 | G3 | Chưa triển khai/kiểm chứng |
| REQ-037 — Đăng ký công cụ | [05](05_Tool_API_MCP.md) | T-011 | AT-037 | G1 | Chưa triển khai/kiểm chứng |
| REQ-038 — Hợp đồng đầu vào/ra | [05](05_Tool_API_MCP.md) | T-011, T-019 | AT-038 | G1 | Chưa triển khai/kiểm chứng |
| REQ-039 — MCP không vượt policy | [05](05_Tool_API_MCP.md) | T-030 | AT-039 | G3 | Chưa triển khai/kiểm chứng |
| REQ-040 — Hạn mức và provider | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-029 | AT-040 | G2 | Chưa triển khai/kiểm chứng |
| REQ-041 — Công năng từ kiến trúc | [07](07_Workflow_thiet_ke_MEP.md) | T-032 | AT-041 | G4 | Chưa triển khai/kiểm chứng |
| REQ-042 — Cơ sở thiết kế | [07](07_Workflow_thiet_ke_MEP.md) | T-032 | AT-042 | G4 | Chưa triển khai/kiểm chứng |
| REQ-043 — Phép tính xác định | [07](07_Workflow_thiet_ke_MEP.md) | T-033, T-034 | AT-043 | G4 | Chưa triển khai/kiểm chứng |
| REQ-044 — Lựa chọn thiết bị | [07](07_Workflow_thiet_ke_MEP.md) | T-035 | AT-044 | G4 | Chưa triển khai/kiểm chứng |
| REQ-045 — Thuyết minh có nguồn | [09](09_QA_QTO_Ho_so.md) | T-036 | AT-045 | G4 | Chưa triển khai/kiểm chứng |
| REQ-046 — Đọc CAD có coverage | [08](08_CAD_to_BIM_Family.md) | T-038 | AT-046 | G5 | Chưa triển khai/kiểm chứng |
| REQ-047 — Transform có kiểm chứng | [08](08_CAD_to_BIM_Family.md) | T-038 | AT-047 | G5 | Chưa triển khai/kiểm chứng |
| REQ-048 — Mapping có bằng chứng | [08](08_CAD_to_BIM_Family.md) | T-039 | AT-048 | G5 | Chưa triển khai/kiểm chứng |
| REQ-049 — Family được kiểm định | [08](08_CAD_to_BIM_Family.md) | T-040 | AT-049 | G5 | Chưa triển khai/kiểm chứng |
| REQ-050 — Placement đúng và không trùng | [08](08_CAD_to_BIM_Family.md) | T-041 | AT-050 | G5 | Chưa triển khai/kiểm chứng |
| REQ-051 — Diff revision CAD | [08](08_CAD_to_BIM_Family.md) | T-041 | AT-051 | G5 | Chưa triển khai/kiểm chứng |
| REQ-052 — Tuyến tự động có ràng buộc | [08](08_CAD_to_BIM_Family.md) | T-051, T-052 | AT-052 | G7 | Chưa triển khai/kiểm chứng |
| REQ-053 — Clash phân biệt candidate/confirmed | [09](09_QA_QTO_Ho_so.md) | T-043 | AT-053 | G5 | Chưa triển khai/kiểm chứng |
| REQ-054 — Kiểm tra kết nối đúng semantics | [09](09_QA_QTO_Ho_so.md) | T-043 | AT-054 | G5 | Chưa triển khai/kiểm chứng |
| REQ-055 — UI bám bối cảnh | [04](04_Revit_Addin_va_UI.md) | T-008, T-020 | AT-055 | G1 | Chưa triển khai/kiểm chứng |
| REQ-056 — Lọc và phạm vi tách biệt | [04](04_Revit_Addin_va_UI.md) | T-020 | AT-056 | G1 | Chưa triển khai/kiểm chứng |
| REQ-057 — Tiếng Việt và khả năng sử dụng | [04](04_Revit_Addin_va_UI.md) | T-020 | AT-057 | G1 | Chưa triển khai/kiểm chứng |
| REQ-058 — Offline và suy giảm | [02](02_Kien_truc_va_quyet_dinh.md) | T-020 | AT-058 | G1 | Chưa triển khai/kiểm chứng |
| REQ-059 — Audit có đối chiếu | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-019 | AT-059 | G1 | Chưa triển khai/kiểm chứng |
| REQ-060 — Cách ly tenant mọi đường | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-045, T-046 | AT-060 | G6 | Chưa triển khai/kiểm chứng |
| REQ-061 — Secrets và egress | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-029 | AT-061 | G2 | Chưa triển khai/kiểm chứng |
| REQ-062 — Chống chỉ dẫn từ tài liệu | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-028, T-031 | AT-062 | G3 | Chưa triển khai/kiểm chứng |
| REQ-063 — Khôi phục dữ liệu | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-047 | AT-063 | G6 | Chưa triển khai/kiểm chứng |
| REQ-064 — Phát hành có kiểm soát | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-048, T-058 | AT-064 | G6 | Chưa triển khai/kiểm chứng |
| REQ-065 — Quan sát vận hành | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-048, T-057 | AT-065 | G6 | Chưa triển khai/kiểm chứng |
| REQ-066 — Entitlement không gây mất dữ liệu | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-049 | AT-066 | G6 | Chưa triển khai/kiểm chứng |
| REQ-067 — Đo giá trị thực tế | [11](11_Backlog_va_ke_hoach.md) | T-021, T-050 | AT-067 | G6 | Chưa triển khai/kiểm chứng |
| REQ-068 — Gate nghiệm thu | [12](12_Kiem_thu_Nghiem_thu.md) | T-021, T-057 | AT-068 | G1 | Chưa triển khai/kiểm chứng |
| REQ-069 — Hỗ trợ và sự cố | [10](10_Agent_Phan_quyen_Van_hanh.md) | T-048 | AT-069 | G6 | Chưa triển khai/kiểm chứng |
| REQ-070 — Invalidation theo phụ thuộc | [03](03_Mo_hinh_du_lieu.md) | T-032, T-036, T-041 | AT-070 | G4 | Chưa triển khai/kiểm chứng |
| REQ-071 — Hồ sơ Revit theo profile | [09](09_QA_QTO_Ho_so.md) | T-042 | AT-071 | G5-EXT | Chưa triển khai/kiểm chứng |
| REQ-072 — Tạo Family theo mẫu | [08](08_CAD_to_BIM_Family.md) | T-054 | AT-072 | G7-EXT | Chưa triển khai/kiểm chứng |
| REQ-073 — Thiết lập dự án | [08](08_CAD_to_BIM_Family.md) | T-053 | AT-073 | G5 | Chưa triển khai/kiểm chứng |
| REQ-074 — Soạn thảo và publish kỹ năng | [16](16_Skill_va_Soan_thao.md) | T-055 | AT-074 | G2 | Chưa triển khai/kiểm chứng |
| REQ-075 — Gán thông tin thiết kế G4 | [07](07_Workflow_thiet_ke_MEP.md) | T-056 | AT-075 | G4 | Chưa triển khai/kiểm chứng |

## Cách sử dụng khi giao việc

1. Chọn task ở file 11, xem mọi REQ trỏ đến task đó.
2. Đọc đặc tả chính và test tương ứng trước khi viết implementation.
3. Gắn PR/build/evidence vào các REQ và AT liên quan.
4. Reviewer xác nhận output, QA xác nhận test, SME xác nhận các kết quả nghiệp vụ.
5. Nếu task hoàn tất nhưng AT chưa có bằng chứng, yêu cầu vẫn chưa đạt.

Một AT ID đại diện một nhóm kịch bản có subcase, không chỉ một lần nhấn nút. Negative/edge cases ở đặc tả module vẫn thuộc hợp đồng nghiệm thu dù không lặp lại tất cả trong bảng này.
