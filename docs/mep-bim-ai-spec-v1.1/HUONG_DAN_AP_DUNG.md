# Bản sửa MEP-BIM-AI spec v1.1

Đã sửa theo 99_Review_v1.md: Skill Studio G2, ranh giới G4, batch placement/Undo, Revit support matrix, performance workloads và các mục P2. Nguồn chính vẫn mang tên thư mục mep-bim-ai-spec-v1.

Gói này chưa được áp dụng vào ổ D: vì phiên làm việc không được cấp quyền ghi thư mục đó. Nội dung trong thư mục mep-bim-ai-spec-v1/ là bản sửa đầy đủ; review gốc giữ nguyên.

## Xem trước

- Đọc [mục lục](mep-bim-ai-spec-v1/00_README.md) và [bảng xử lý review](mep-bim-ai-spec-v1/98_Review_resolution_v1_1.md).
- Xem [patch](spec-v1-to-v1.1.patch) để đối chiếu; [validation.json](validation.json) ghi kiểm tra tài liệu đạt 75 REQ / 58 task / 75 AT.
- Các đề xuất scope và ngưỡng chưa đo vẫn chờ ký/benchmark theo DEC; chưa có kết quả chạy ứng dụng Revit.

## Áp dụng vào thư mục đã yêu cầu

Giải nén gói, mở PowerShell tại thư mục có Apply-SpecUpdate.ps1.

```powershell
.\Apply-SpecUpdate.ps1
.\Apply-SpecUpdate.ps1 -Apply
```

Lệnh đầu chỉ kiểm tra SHA-256 của bản gốc và gói sửa. Lệnh sau tạo thư mục backup cạnh thư mục đích rồi cập nhật 18 file (16 file sửa, 2 file mới). File review và các file khác được giữ nguyên. Nếu bản gốc đã được sửa từ lúc tạo gói, script dừng trước ghi để tránh mất chỉnh sửa. Chạy lại trên bản đã áp dụng sẽ không ghi thêm.

Đích mặc định: D:\AI agents\NanoBIM\docs\mep-bim-ai-spec-v1. Muốn áp dụng lên một bản sao, truyền -TargetDirectory với đường dẫn bản sao đó. Nếu chính sách PowerShell của máy chặn script, làm theo chính sách quản trị của máy; không cần tắt hoặc vượt chính sách. Có thể đối chiếu patch và chép các file đã sửa bằng trình quản lý file sau khi sao lưu.

## Kiểm chứng

Đã kiểm tra ID/traceability, bảo toàn 73 dòng REQ gốc, dependency không chu trình, liên kết nội bộ, cấu trúc bảng/code fence và Unicode. Script áp dụng được kiểm tra trên bản sao riêng trong workspace; kết quả bổ sung tại package-validation.json. Chưa thực thi script trên thư mục D:.
