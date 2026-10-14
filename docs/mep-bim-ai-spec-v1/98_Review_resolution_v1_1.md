# 98 — Đối chiếu xử lý review trong spec v1.1

> Ngày: 12/10/2026 · [Mục lục](00_README.md) · [Review gốc v1.0](99_Review_v1.md)

Đây là bản sửa đặc tả để rà soát và giao việc, không phải bằng chứng phần mềm đã triển khai hay PO đã ký ScopeBaseline. File review gốc được giữ nguyên. Các yêu cầu REQ-001–073 giữ nguyên từng dòng; bổ sung REQ-074/075, AT-074/075 và T-055–058 thay vì dùng lại ID cũ cho tính năng mới.

## 1. Các mục P1

| Review | Xử lý trong v1.1 | Vị trí | Việc còn cần quyết định/đo |
|---|---|---|---|
| P1-01 | Bổ sung Skill Studio G2: hội thoại/hỏi lại, workflow editor, SkillVersion, ProcedureCard, draft Rule/Method, version/review/regression/publish, test log và ToolProposal | File 16; UI-13 ở 04; REQ/AT-074; T-055; 03/05/06/10/13 | PO ký DEC-20; tool mới cần triển khai/đăng ký qua gate, AI không tự chạy mã |
| P1-02 | Chọn phương án (a): D08 G4 gán parameter lên model có sẵn bằng TOOL-06/07; không dựng hình học/hệ MEP. D09 chỉ report draft; CAD parser G5 và hồ sơ G5-EXT không là phụ thuộc ngầm | 01/05/07/11; REQ/AT-075; T-056 | PO ký ranh giới scope DEC-21; tạo model mới vẫn là capability G5/G7 |
| P1-03 | Limit theo loại ChangeSet; giữ 2.000 cells cho patch và placement. AT-050 có 200×15=3.000 cells chia 2×100×15=1.500 cells; hash/approval/epoch/receipt/Undo riêng, ca lỗi lô 2 và partial rõ | 02 mục 6; 04/05; 08 mục 7.1/10; 12 AT-017/020/050 | Benchmark để chốt limit effective; profile setup/docs/routing phải có ngưỡng riêng trước bật |
| P1-04 | Thêm dòng QTO, geometry, connectivity, CAD, placement, PDF text/OCR, video, XLSX ingestion; workloads, phương pháp đo, owner và gate; TBD chặn gate liên quan | 12 mục 4/5; T-057/D-57; DEC-13; AT-068 | Chưa có benchmark; phải khóa target và kết quả trước gate sử dụng |
| P1-05 | Tách target đầu tiên khỏi support list G1/G6. G1 một major Revit; G6 chỉ công bố lane đã có build/installer/core/feature regression riêng | 00/01/02/10/11/12/14; T-058/T-007/T-048; AT-011 | DEC-01/19 vẫn cần exact major/build/runtime/OS và danh sách phát hành; 2025/.NET 8 chỉ là tham chiếu |
| P1-06 | Sửa quyền sở hữu export về T-018; CSV/HTML/manifest là G1, XLSX export chưa cam kết và không thuộc G1. T-042 chỉ là hồ sơ Revit | 05 mục 5.5; 09 mục 6.3; 01 | Nếu bổ sung XLSX export cần scope/task/AT mới; không thêm task xuất XLSX khi chưa cam kết |

## 2. Các mục P2

| Review | Xử lý trong v1.1 | Vị trí |
|---|---|---|
| P2-01 | Bổ sung trích S12 cho Family connectors và connectivity QA; đối chiếu nguồn Autodesk cho phần bổ sung | 08 mục 6.1; 09 mục 5; 15 |
| P2-02 | Ghi rõ sáu task fixture/gate cố ý không có REQ riêng và đường truy qua dependency/evidence | Đầu ma trận 13 |
| P2-03 | Xếp T-029 trước T-022, T-053 trước placement, authoring/G4 binding trước task gate. Giữ ID T/D ổn định và giải thích ID không phải thứ tự gate, tránh làm hỏng tham chiếu lịch sử | 11 mục 2/4 |
| P2-04 | Một ChangeSet/một mục Undo gồm receipt; nhiều lô có nhiều Undo; UI báo trước; Undo không xóa audit hoặc hoàn tác file export/DB | 02 mục 6; 04 mục 9; AT-020/050 |
| P2-05 | Báo median/IQR/CI95%; khóa protocol trước pilot; median≥25% nhưng cận dưới CI<25% chưa đủ kết luận đạt mục tiêu | 01 mục 7; 11 mục 8; AT-067; DEC-22 |
| P2-06 | Xác định thư mục mep-bim-ai-spec-v1/ là nguồn chính; ba bản sao ở docs/ và ZIP v1.0 chỉ là ảnh chụp cũ, không sửa song song. Giữ tên thư mục và không xóa file ngoài phạm vi yêu cầu | 00 mục 7 |
| P2-07 | Thêm cột AT bắt buộc theo ma trận vào bảng gate; ghi regression upstream, từng Revit lane và EXT riêng | 11 mục 3 |
| P2-08 | Thêm subcase INFERRED → review APPROVED vẫn giữ origin INFERRED trong store/DTO/UI/export; không tạo citation trích xuất giả | AT-005 trong 12 |

## 3. Kiểm chứng tài liệu và giới hạn

- Danh mục mới: 75 REQ, 58 task, 75 nhóm AT; REQ và AT ánh xạ 1–1 trong ma trận.
- Giữ nguyên 73 dòng REQ của v1.0; các AT cũ được bổ sung/chi tiết hóa subcase theo review.
- Kiểm tra các ID tham chiếu, dependency tồn tại/không chu trình, liên kết Markdown nội bộ, số cột bảng và code fences.
- Giữ nguyên byte của 99_Review_v1.md; các số đếm v1.0 trong review là dữ liệu lịch sử.
- Đây chỉ là kiểm chứng tài liệu. Chưa chạy Revit, chưa dựng ứng dụng, chưa đo performance hay hiệu quả pilot.

Kết quả kiểm tra cấu trúc nằm trong validation.json kèm gói bàn giao. Các DEC còn mở không được coi là đã ký chỉ vì đã có đề xuất trong spec.
