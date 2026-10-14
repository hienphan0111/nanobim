# Mạch — Bộ UI/UX cho AI Assistant MEP/BIM

**Phiên bản:** 1.0 · 12/10/2026 (Việt Nam)  
**Trạng thái:** Thiết kế đề xuất và prototype tương tác để review.  
**Thương hiệu làm việc:** Mạch. Có thể đổi tên, logo và màu khi chốt nhận diện thương mại.

## 1. Mở bản mẫu

[Mở prototype tương tác](https://mach-bim-uiux.buzzymyna16.chatgpt.site)

Bản mẫu có 10 màn hình điều hướng, các dialog nghiệp vụ và chế độ bố trí pane Add-in. Dữ liệu, người dùng, tài liệu và mô hình minh họa đều được dựng cho đánh giá UI/UX. Không kết nối Revit, không xử lý CAD/RFA thật, không gọi AI hoặc gửi thông tin cho người khác. Trạng thái thao tác nằm trong phiên trình duyệt và được đặt lại khi tải lại trang.

Đây là bộ UI/UX tiếp nối spec ứng dụng gồm 73 yêu cầu đã lập. Bộ này cụ thể hóa cách người dùng nhìn thấy và thao tác với các yêu cầu đó; không thay thế hợp đồng API, quyền hoặc kiểm tra tại adapter.

## 2. Bộ bàn giao

| Tài liệu | Nội dung |
|---|---|
| [01 — Chiến lược và luồng](UIUX_01_Chien_luoc_va_Luong.md) | Vai trò, hai bề mặt UI, cấu trúc thông tin, 8 luồng nghiệp vụ |
| [02 — Design system](UIUX_02_Design_System.md) | Màu, chữ, spacing, component, bảng, số liệu, accessibility |
| [03 — Đặc tả màn hình](UIUX_03_Dac_ta_Man_hinh.md) | 24 nhóm màn hình/dialog, trường, hành động, quyền, kết quả |
| [04 — Trạng thái và microcopy](UIUX_04_Trang_thai_va_Microcopy.md) | State machine, thông báo lỗi, hủy, stale, đối chiếu, văn phong |
| [05 — Bàn giao WPF và Web](UIUX_05_Ban_giao_WPF_va_Web.md) | Chuyển thiết kế sang native Revit, responsive, bàn phím, hợp đồng hiển thị |
| [06 — Đánh giá và nghiệm thu](UIUX_06_Ke_hoach_Danh_gia.md) | Kịch bản đánh giá, mục tiêu, bằng chứng, thứ tự triển khai |
| [07 — Độ phủ prototype](UIUX_07_Do_phu_Prototype.md) | Màn hình nào tương tác được, phần nào chỉ mô tả, kết quả kiểm tra hiện có |

Mã nguồn prototype được quản lý cùng Site. Gói tài liệu này không phải project WPF hay bộ file Figma. Các sơ đồ trong Markdown dùng Mermaid.

## 3. Trải nghiệm trong 10–15 phút

1. **Kiểm tra mô hình:** chọn một FCU trong bảng → định vị trên sơ đồ → “Xem trước sửa 3 phần tử” → đọc before/after → xác nhận → áp dụng bản mẫu → xem biên nhận.
2. **Thử phạm vi trống:** mở phạm vi → chọn “Thử lựa chọn trống”. Quan sát công cụ bị chặn. Chọn lại tầng 03 để tiếp tục.
3. **CAD → BIM:** xem 4 ứng viên thiếu cao độ → nhập `2700` mm → chọn mặt cắt mẫu → xác nhận → xem trước đặt 28 thiết bị. Không bổ sung thì chỉ có 24 thiết bị được đề xuất và 4 mục loại trừ hiện rõ.
4. **Kho kiến thức:** tìm “mã hệ thống” → mở nguồn → xem revision, trang và mục. Chọn bảng tính để thấy trạng thái chưa review.
5. **Tính toán:** thay số người hoặc lưu lượng → kiểm tra kết quả và đơn vị. Các số là ví dụ UI, không là căn cứ thiết kế.
6. **Khối lượng:** mở profile, xem dòng nguồn và tải CSV mẫu có nhãn DRAFT.
7. **Cấu hình:** đổi vai trò sang Modeler hoặc Admin → kiểm tra nút duyệt; thử AI offline, Worker mất kết nối, preview hết hiệu lực và kết quả ghi chưa rõ.
8. **Chế độ Add-in:** mở từ góc trên phải khi ở QA. Quan sát pane công việc nằm cạnh mô hình.

## 4. Cách đọc theo vai trò

- **BIM Manager / chủ sản phẩm:** 00 → 01 → 03 → 06 → 07.
- **Designer:** 01 → 02 → 03 → 04 → 05.
- **Lập trình Revit/WPF:** 03 → 04 → 05 → 06, đối chiếu spec 04/05 của bộ đặc tả.
- **QA:** 04 → 06 → 07; tách kiểm tra prototype, UI native và nghiệp vụ thật.

## 5. Điều đã kiểm tra và giới hạn

Đã kiểm tra cú pháp JavaScript, sinh template của 10 màn hình và 30 kiểm tra mức logic/template: nhập số, phạm vi trống, quyền, preview chưa duyệt, preview stale, hoàn tất mô phỏng và tổng số phần tử QTO. Liên kết tài liệu được kiểm tra trước đóng gói.

Chưa kiểm tra trực quan bằng trình duyệt, chưa kiểm thử với người dùng, screen reader, bàn phím trong Revit hoặc Windows scaling. Môi trường hiện tại không có công cụ browser QA phù hợp cho quy trình Sites; không dùng kết quả kiểm tra logic để kết luận bố cục hoặc WCAG đã đạt.

## 6. Các quyết định cần chốt trước phát triển native

| Quyết định | Đề xuất để review | Ai chốt |
|---|---|---|
| Tên và nhận diện | Mạch / xanh cobalt / nền sáng | Chủ sản phẩm |
| Revit target và màn hình chính | Revit target theo G0; ưu tiên desktop 1440 × 900 trở lên | BIM Manager + TL |
| WPF hay embedded web | WPF cho pane G1 theo ADR hiện tại; Workspace mở rộng tách khỏi model | TL |
| Độ rộng pane | Mặc định 360 DIP; kiểm tra 320–480 DIP | UX + REV |
| Quyền kỹ sư duyệt | Theo policy dự án, không mặc định mọi kỹ sư đều được duyệt | BIM Manager |
| UI tiếng Anh | Việt hóa trước; tách resource để bổ sung sau | PO |
| Bộ môn pilot | Thông tin HVAC tầng điển hình, chưa cam kết mọi bộ môn | SME + PO |
| Dữ liệu để usability test | Bản sao CAD/RVT, rule và phương pháp thật do bạn cung cấp | BIM Manager |

Chưa chốt các mục trên vẫn có thể review prototype. Trước bàn giao release thực tế phải cập nhật baseline và bằng chứng nghiệm thu.
