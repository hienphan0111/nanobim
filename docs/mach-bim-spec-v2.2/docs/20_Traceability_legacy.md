# 20 — Traceability và legacy mapping v2.2

Giữ 99 R2 v2.1 và 75 REQ v1.1; bổ sung 11 R2 mới. Task/test status chưa nghiệm thu. W1 deferred, E1 optional; effort hai nhóm không thuộc desktop release mặc định.

| Phase | R2 | Tasks | Tests | ROM ngày công | SME riêng | Scope |
|---|---:|---:|---:|---:|---:|---|
| P0 | 3 | 21 | 10 | 38–74 | 0–0 | DESKTOP_BACKEND_REVIT |
| P1 | 16 | 56 | 38 | 96–197 | 0–0 | DESKTOP_BACKEND_REVIT |
| P2 | 23 | 70 | 49 | 93–190 | 0–0 | DESKTOP_BACKEND_REVIT |
| P3 | 20 | 62 | 43 | 101–212 | 2–4 | DESKTOP_BACKEND_REVIT |
| P4 | 13 | 44 | 29 | 77–159 | 10–18 | DESKTOP_BACKEND_REVIT |
| P5 | 15 | 64 | 34 | 134–264 | 14–25 | DESKTOP_BACKEND_REVIT |
| P6 | 10 | 51 | 22 | 108–207 | 7–13 | DESKTOP_BACKEND_REVIT |
| P7 | 5 | 16 | 12 | 21–44 | 0–0 | DESKTOP_BACKEND_REVIT |
| W1 | 2 | 7 | 4 | 9–22 | 0–0 | DEFERRED_WEB |
| E1 | 3 | 13 | 6 | 27–55 | 8–14 | OPTIONAL_EXTENSION |

SME riêng đã nằm trong tổng, không cộng thêm. ROM không phải lịch; mọi task high≤5 ngày, phải tách khi forecast vượt giới hạn. Gate W1 chỉ sau desktop ReleaseScope đạt P7; không cần E1.

| REQ cũ | Nội dung | R2 mới | Phase |
|---|---|---|---|
| REQ-001 | Chế độ dự án | R2-PROJECT-02 | P2 |
| REQ-002 | Phạm vi xác định | R2-REVIT-04;R2-WRITE-01 | P1;P5 |
| REQ-003 | Phân quyền vai trò | R2-PROJECT-01 | P2 |
| REQ-004 | Cấu hình có phiên bản | R2-PROJECT-05 | P2 |
| REQ-005 | Nguồn gốc dữ liệu | R2-DESIGN-02;R2-KB-02 | P4;P5 |
| REQ-006 | Định danh model/phiên | R2-REVIT-03;R2-WRITE-01 | P1;P5 |
| REQ-007 | Đơn vị và locale | R2-DESIGN-02 | P5 |
| REQ-008 | Đồ thị kết nối | R2-MODEL-05 | P6 |
| REQ-009 | Phiên bản nguồn | R2-DOC-03 | P2 |
| REQ-010 | Cấu hình đa khách hàng | R2-PROJECT-01;R2-SETTINGS-07 | P2;P7 |
| REQ-011 | Cài đặt tương thích | R2-CORE-08 | P1 |
| REQ-012 | Ngữ cảnh Revit API | R2-REVIT-02 | P1 |
| REQ-013 | Snapshot nhất quán | R2-REVIT-04 | P1 |
| REQ-014 | Định danh parameter | R2-DESIGN-07 | P5 |
| REQ-015 | Preview bất biến | R2-WRITE-01 | P5 |
| REQ-016 | Approval đúng phạm vi | R2-WRITE-02 | P5 |
| REQ-017 | Ghi atomic | R2-WRITE-03 | P5 |
| REQ-018 | Worksharing và link | R2-WRITE-03;R2-DESIGN-07 | P5 |
| REQ-019 | Chống ghi trùng/phục hồi | R2-WRITE-04 | P5 |
| REQ-020 | Undo và stale | R2-WRITE-05 | P5 |
| REQ-021 | Hủy và tiến độ | R2-WRITE-05;R2-MODEL-03 | P3;P5 |
| REQ-022 | Lỗi chuẩn | R2-CORE-05;R2-WRITE-04 | P1;P5 |
| REQ-023 | Rule kiểm tra thông tin | R2-MODEL-02 | P3 |
| REQ-024 | Vòng đời issue | R2-ISSUE-02;R2-ISSUE-08 | P2;P3 |
| REQ-025 | QTO có thể đối chiếu | R2-QTO-01 | P3 |
| REQ-026 | Xuất dữ liệu nhất quán | R2-QTO-02 | P3 |
| REQ-027 | Nhập PDF và OCR | R2-KB-02 | P4 |
| REQ-028 | Video thành procedure | R2-KB-03 | P4 |
| REQ-029 | Bảng tính thành method draft | R2-KB-04 | P4 |
| REQ-030 | Duyệt tri thức | R2-KB-01;R2-TOOL-04 | P4 |
| REQ-031 | Truy hồi theo quyền | R2-KB-05 | P4 |
| REQ-032 | Dẫn nguồn chính xác | R2-KB-05 | P4 |
| REQ-033 | Căn cứ đúng dự án | R2-KB-05;R2-PROJECT-05 | P2;P4 |
| REQ-034 | Phản hồi có kiểm soát | R2-KB-07;R2-TOOL-03;R2-TOOL-04 | P4 |
| REQ-035 | Agent có giới hạn | R2-KB-07 | P4 |
| REQ-036 | Không bịa đầu vào | R2-DESIGN-02;R2-KB-07 | P4;P5 |
| REQ-037 | Đăng ký công cụ | R2-TOOL-01 | P4 |
| REQ-038 | Hợp đồng đầu vào/ra | R2-CORE-05;R2-REVIT-04 | P1 |
| REQ-039 | MCP không vượt policy | R2-REVIT-09;R2-TOOL-05 | P1;P4 |
| REQ-040 | Hạn mức và provider | R2-KB-06 | P4 |
| REQ-041 | Công năng từ kiến trúc | R2-DESIGN-02;R2-REVIT-04 | P1;P5 |
| REQ-042 | Cơ sở thiết kế | R2-PROJECT-05;R2-DESIGN-03 | P2;P5 |
| REQ-043 | Phép tính xác định | R2-DESIGN-03 | P5 |
| REQ-044 | Lựa chọn thiết bị | R2-DESIGN-06 | P5 |
| REQ-045 | Thuyết minh có nguồn | R2-REVIEW-04;R2-DESIGN-08 | P5 |
| REQ-046 | Đọc CAD có coverage | R2-CAD-01 | P6 |
| REQ-047 | Transform có kiểm chứng | R2-CAD-02 | P6 |
| REQ-048 | Mapping có bằng chứng | R2-CAD-03 | P6 |
| REQ-049 | Family được kiểm định | R2-FAMILY-02 | P6 |
| REQ-050 | Placement đúng và không trùng | R2-CAD-04;R2-WRITE-04 | P5;P6 |
| REQ-051 | Diff revision CAD | R2-CAD-05 | P6 |
| REQ-052 | Tuyến tự động có ràng buộc | R2-EXT-02 | E1 |
| REQ-053 | Clash phân biệt candidate/confirmed | R2-MODEL-05 | P6 |
| REQ-054 | Kiểm tra kết nối đúng semantics | R2-MODEL-05 | P6 |
| REQ-055 | UI bám bối cảnh | R2-CORE-03;R2-REVIT-05;R2-MODEL-04 | P1;P3 |
| REQ-056 | Lọc và phạm vi tách biệt | R2-QTO-02;R2-WRITE-01 | P3;P5 |
| REQ-057 | Tiếng Việt và khả năng sử dụng | R2-CORE-04 | P1 |
| REQ-058 | Offline và suy giảm | R2-CORE-07;R2-REVIEW-06 | P1;P3 |
| REQ-059 | Audit có đối chiếu | R2-SETTINGS-02 | P2 |
| REQ-060 | Cách ly tenant mọi đường | R2-SETTINGS-07;R2-PROJECT-01 | P2;P7 |
| REQ-061 | Secrets và egress | R2-KB-06;R2-SETTINGS-01 | P2;P4 |
| REQ-062 | Chống chỉ dẫn từ tài liệu | R2-KB-07 | P4 |
| REQ-063 | Khôi phục dữ liệu | R2-SETTINGS-05 | P7 |
| REQ-064 | Phát hành có kiểm soát | R2-SETTINGS-05 | P7 |
| REQ-065 | Quan sát vận hành | R2-SETTINGS-04 | P7 |
| REQ-066 | Entitlement không gây mất dữ liệu | R2-SETTINGS-07 | P7 |
| REQ-067 | Đo giá trị thực tế | R2-SETTINGS-06 | P7 |
| REQ-068 | Gate nghiệm thu | R2-CORE-02;R2-SETTINGS-06 | P0;P7 |
| REQ-069 | Hỗ trợ và sự cố | R2-SETTINGS-04 | P7 |
| REQ-070 | Invalidation theo phụ thuộc | R2-DESIGN-08;R2-FAMILY-03 | P5;P6 |
| REQ-071 | Hồ sơ Revit theo profile | R2-EXT-01 | E1 |
| REQ-072 | Tạo Family theo mẫu | R2-EXT-03 | E1 |
| REQ-073 | Thiết lập dự án | R2-CAD-06 | P6 |
| REQ-074 | Soạn thảo và publish kỹ năng | R2-TOOL-03;R2-TOOL-04 | P4 |
| REQ-075 | Gán thông tin thiết kế G4 | R2-DESIGN-07;R2-WRITE-01 | P5 |