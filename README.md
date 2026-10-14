# NanoBIM — AI Assistant cho MEP/BIM trên Revit

> **Tên thương hiệu làm việc:** NanoBIM  
> **Phiên bản tài liệu:** 1.1 · 10/2026  
> **Trạng thái:** Hoàn thiện đặc tả kiến trúc (Spec), UI/UX Prototype và chuẩn bị triển khai theo chặng G0–G7.

---

## 1. Giới thiệu tổng quan

**NanoBIM** là giải pháp trợ lý thông minh (AI Assistant) dành riêng cho kỹ sư cơ điện (MEP) và đội ngũ BIM trên nền tảng **Autodesk Revit**.

Hệ thống kết hợp sức mạnh của:

- **Revit Native Add-in (C# / .NET / WPF)**: Thao tác trực tiếp với Revit API, quản lý Transaction, preview/apply thay đổi trước khi ghi, bảo đảm tính toàn vẹn của mô hình.
- **AI Agent & MCP (Model Context Protocol)**: Điều phối công cụ, thực thi workflow có kiểm soát, hỗ trợ ngôn ngữ tự nhiên.
- **RAG & Kho tri thức chuyên ngành**: Tra cứu tiêu chuẩn, quy chuẩn (TCVN, QCVN, ASHRAE...), catalog thiết bị và tài liệu hướng dẫn kỹ thuật có trích dẫn nguồn (citations) rõ ràng.
- **CAD-to-BIM & Tự động hóa**: Trích xuất dữ liệu bản vẽ CAD (DWG), ánh xạ khối/ký hiệu sang Family Revit, tự động đặt thiết bị và kiểm tra sai lệch (diff).
- **Kiểm tra mô hình & QTO**: Tự động rà soát va chạm/lỗi kết nối, kiểm tra thông số và bóc tách khối lượng (Quantity Takeoff) chuẩn xác.

---

## 2. Kiến trúc & Công nghệ chủ đạo

```mermaid
flowchart TD
    subgraph Client ["Client / User Interface"]
        Revit[Autodesk Revit] --> Addin[Revit Add-in Native Pane\nWPF / C#]
        WebUI[Workspace Dashboard\nWeb / React / Vite]
    end

    subgraph Core ["Logic & Agent Core"]
        MCPHost[MCP Host / Agent Controller\nPython / TypeScript]
        Addin <-->|IPC / Local Socket| MCPHost
        WebUI <-->|API / WebSocket| MCPHost
    end

    subgraph Services ["Dịch vụ & Dữ liệu"]
        RAG[RAG Service\nVector Store / Standards / Catalogs]
        CADParser[CAD Parser & Transformation\nDWG / DXF Processor]
        QTOEngine[QTO & Rule Engine\nKiểm tra mô hình & Bóc khối lượng]

        MCPHost --> RAG
        MCPHost --> CADParser
        MCPHost --> QTOEngine
    end
```

- **Revit Add-in**: C# (.NET Framework 4.8 / .NET 8 tùy phiên bản Revit), WPF MVVM.
- **Agent & MCP Server**: Python / TypeScript với giao thức Model Context Protocol (MCP).
- **Frontend / Management UI**: React / Vite / Tailwind CSS hoặc Web Prototype tương tác.
- **Dữ liệu & RAG**: Vector DB (Chroma / FAISS / Qdrant), PDF/XLSX/CAD Ingestion pipeline.

---

## 3. Lộ trình triển khai (Milestone Gates G0–G7)

| Chặng  | Mục tiêu giao hàng chính                                                            | Trọng tâm             |
| :----: | ----------------------------------------------------------------------------------- | --------------------- |
| **G0** | Quyết định kỹ thuật (ADR), schema dữ liệu và PoC khả thi                            | Kiến trúc & chuẩn hóa |
| **G1** | Revit Add-in độc lập (chưa cần AI): Đọc mô hình, preview/apply, QTO, xuất CSV/HTML  | Nền tảng Revit Core   |
| **G2** | Kho kiến thức kỹ thuật & RAG: Tra cứu tiêu chuẩn, tài liệu có trích dẫn nguồn       | RAG & Verification    |
| **G3** | AI Agent & MCP Host: Điều phối công cụ theo workflow có kiểm soát                   | Agentic Workflow      |
| **G4** | Lát cắt thiết kế MEP thực nghiệm: Tính toán phụ tải, chọn thiết bị, tạo thuyết minh | Kỹ thuật MEP          |
| **G5** | Lát cắt CAD-to-BIM: Nhận diện khối CAD, ánh xạ Family và đặt thiết bị hàng loạt     | Tự động hóa dựng hình |
| **G6** | Nền tảng đa khách hàng (Multi-tenant), phân quyền, bảo mật và pilot thương mại      | Vận hành & Bảo mật    |
| **G7** | Nghiên cứu tự động dựng tuyến (Routing) và sinh Family theo mẫu có giới hạn         | Mở rộng nâng cao      |

---

## 4. Cấu trúc thư mục dự án

```text
NanoBIM/
├── docs/                       # Toàn bộ tài liệu đặc tả, UI/UX và quy trình
│   ├── 00_README.md            # Mục lục & hướng dẫn đọc bộ đặc tả v1.0
│   ├── UIUX_00_README.md       # Tổng quan thiết kế UI/UX thương hiệu Mạch
│   ├── mep-bim-ai-spec-v1/     # Chi tiết 16 tài liệu đặc tả kỹ thuật v1.0
│   ├── mep-bim-ai-spec-v1.1/   # Bản cập nhật đặc tả v1.1 và các bản vá
│   └── *.html / *.zip          # Bản mẫu prototype UI/UX và tài liệu tham khảo
├── resources/                  # Tài nguyên dùng chung (Family RFA, mẫu RVT, bản vẽ CAD mẫu)
├── src/                        # [Dự kiến] Mã nguồn chính của dự án
│   ├── addin/                  # C# Revit Add-in & giao diện WPF
│   ├── agent/                  # MCP Server, Agent & Tools logic (Python / TS)
│   ├── rag/                    # Pipeline xử lý dữ liệu và tra cứu tri thức
│   └── web/                    # Giao diện Web Dashboard / Management UI
├── .gitignore                  # Cấu hình bỏ qua tệp tạm (.NET, Revit, Python, Node, OS)
└── README.md                   # Tài liệu tổng quan dự án (file này)
```

---

## 5. Hướng dẫn đọc tài liệu theo vai trò

Để nắm bắt nhanh dự án, bạn nên tham khảo tài liệu trong thư mục `docs/` theo lộ trình tương ứng với vai trò của mình:

- **BIM Manager / Product Owner (PO):**
  1. [`docs/mep-bim-ai-spec-v1/01_PRD_Pham_vi_va_yeu_cau.md`](docs/mep-bim-ai-spec-v1/01_PRD_Pham_vi_va_yeu_cau.md): 73 yêu cầu nghiệp vụ và tiêu chí thành công.
  2. [`docs/mep-bim-ai-spec-v1/11_Backlog_va_ke_hoach.md`](docs/mep-bim-ai-spec-v1/11_Backlog_va_ke_hoach.md): 54 nhiệm vụ triển khai và điều kiện chuyển chặng (G0–G7).
  3. [`docs/UIUX_00_README.md`](docs/UIUX_00_README.md): Bản mẫu prototype và luồng trải nghiệm người dùng.

- **Kỹ sư MEP / Chuyên gia bộ môn (SME):**
  1. [`docs/mep-bim-ai-spec-v1/07_Workflow_thiet_ke_MEP.md`](docs/mep-bim-ai-spec-v1/07_Workflow_thiet_ke_MEP.md): Quy trình tính toán kỹ thuật và chọn thiết bị.
  2. [`docs/mep-bim-ai-spec-v1/08_CAD_to_BIM_Family.md`](docs/mep-bim-ai-spec-v1/08_CAD_to_BIM_Family.md): Ánh xạ CAD block sang Family Revit.
  3. [`docs/mep-bim-ai-spec-v1/06_Kho_kien_thuc_RAG.md`](docs/mep-bim-ai-spec-v1/06_Kho_kien_thuc_RAG.md): Cấu trúc kho tiêu chuẩn và quy chuẩn kỹ thuật.

- **Lập trình viên Revit Add-in (.NET / C#):**
  1. [`docs/mep-bim-ai-spec-v1/02_Kien_truc_va_quyet_dinh.md`](docs/mep-bim-ai-spec-v1/02_Kien_truc_va_quyet_dinh.md): Kiến trúc IPC, an toàn Transaction và cơ chế Rollback.
  2. [`docs/mep-bim-ai-spec-v1/04_Revit_Addin_va_UI.md`](docs/mep-bim-ai-spec-v1/04_Revit_Addin_va_UI.md): Bố cục Dockable Pane WPF, Parameter binding và Preview.
  3. [`docs/mep-bim-ai-spec-v1/05_Tool_API_MCP.md`](docs/mep-bim-ai-spec-v1/05_Tool_API_MCP.md): Hợp đồng API / Tool schema tương tác với Revit.

- **Kỹ sư AI / Backend / Agent:**
  1. [`docs/mep-bim-ai-spec-v1/05_Tool_API_MCP.md`](docs/mep-bim-ai-spec-v1/05_Tool_API_MCP.md): Định nghĩa danh mục MCP Tool và API contracts.
  2. [`docs/mep-bim-ai-spec-v1/06_Kho_kien_thuc_RAG.md`](docs/mep-bim-ai-spec-v1/06_Kho_kien_thuc_RAG.md): Ingestion pipeline và đánh giá RAG retrieval.
  3. [`docs/mep-bim-ai-spec-v1/10_Agent_Phan_quyen_Van_hanh.md`](docs/mep-bim-ai-spec-v1/10_Agent_Phan_quyen_Van_hanh.md): Quản lý phiên, ngân sách token và an toàn thực thi.

- **QA & Kiểm thử:**
  1. [`docs/mep-bim-ai-spec-v1/12_Kiem_thu_Nghiem_thu.md`](docs/mep-bim-ai-spec-v1/12_Kiem_thu_Nghiem_thu.md): 73 nhóm ca kiểm thử (Acceptance Tests) và bộ fixture mẫu.
  2. [`docs/mep-bim-ai-spec-v1/13_Ma_tran_truy_vet.md`](docs/mep-bim-ai-spec-v1/13_Ma_tran_truy_vet.md): Ma trận truy vết từ Yêu cầu (REQ) → Task → Test Case.

---

## 6. Bắt đầu nhanh (Quick Start)

1. **Khởi tạo môi trường Git:**

   ```bash
   git status
   git add README.md .gitignore docs/
   git commit -m "docs: khoi tao du an NanoBIM voi bo dac ta va cau hinh git"
   ```

2. **Xem trước bản mẫu UI/UX:**
   - Mở file [`docs/mach-bim-project-manager.html`](docs/mach-bim-project-manager.html) trực tiếp trên trình duyệt để trải nghiệm luồng giao diện Mạch.
   - Hoặc truy cập prototype trực tuyến tại [Mạch UI/UX Site](https://mach-bim-uiux.buzzymyna16.chatgpt.site).

---

## 7. Giấy phép & Bản quyền

Dự án thuộc bản quyền nghiên cứu và phát triển của công ty **Nhat Nam Infotech**. Mọi quyền được bảo lưu.
