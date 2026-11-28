# NanoBIM Revit add-in (one lane per Revit year)

Thin Revit shell over a Revit-free core (`src/NanoBIM.RevitAddin.Core`). The shell cannot run without Revit,
so verify it manually as below.

## Layout

- `src/lanes/R<year>` — one lane project per supported Revit year (own package pin and target framework).
- `src/NanoBIM.RevitAddin.Shared` — `App.cs`, `DocumentEvents.cs` and the `.addin` manifest shared by every lane.
- `src/NanoBIM.RevitAddin.Core` — Revit-free core (net48 + net8.0).
- `scripts/install-dev.ps1` — dev install/uninstall of one lane.

## Lanes

| Revit | Runtime | Package pin | Lane TFM |
|---|---|---|---|
| 2022 | .NET Framework 4.8 | `2022.1.80` | net48 |
| 2024 | .NET Framework 4.8 | `2024.3.60` | net48 |
| 2025 | .NET 8 | `2025.4.60` | net8.0-windows |
| 2026 | net10.0 | `2026.4.10` | net8.0-windows |
| 2027 | net10.0 | `2027.3.0` | net10.0-windows |

Install exactly **one lane per Revit year**. Revit 2023 and Revit 2028+ are unsupported (`UNSUPPORTED_VERSION`).
Revit API packages are compile-time only; no `RevitAPI*.dll` / `AdWindows.dll` is ever copied.

## Install (dev)

Close Revit for that year first; the script refuses while `C:\Program Files\Autodesk\Revit <Year>\Revit.exe` is running.

```powershell
./revit-addin/scripts/install-dev.ps1 -Year 2024              # builds Release, installs, prints the DLL sha256
./revit-addin/scripts/install-dev.ps1 -Year 2024 -Configuration Debug
./revit-addin/scripts/install-dev.ps1 -Year 2024 -Uninstall
```

Install builds the lane, copies the DLLs (plus polyfill DLLs on net48 lanes) to
`%APPDATA%\Autodesk\Revit\Addins\<Year>\NanoBIM\` and writes `Addins\<Year>\NanoBIM.RevitAddin.addin`.
Uninstall removes only the files the install copied and the `.addin`, then removes `NanoBIM\` if it is empty
(foreign files are kept and reported). Restart Revit afterwards.

## Log

`%LOCALAPPDATA%\MachBIM\logs\revit-addin.log` (size-capped, never contains the nonce).
If startup fails the add-in logs `startup.failed`, stays loaded but idle, and never throws into Revit.

## Verify READY

1. Run `install-dev.ps1` for the year and copy the 64-hex hash after `sha256:` that it printed (without the
   `sha256:` prefix), or recompute it:

   ```powershell
   (Get-FileHash -Algorithm SHA256 "$env:APPDATA\Autodesk\Revit\Addins\<Year>\NanoBIM\NanoBIM.RevitAddin.dll").Hash.ToLower()
   ```

2. Open the desktop app and sign in.
3. Select a project (Quản lý dự án) and open the Project page.
4. With Revit `<Year>` open, paste the hash into "Hash add-in mong đợi (dev)". The panel should show
   `READY` ("Revit đã kết nối (PID …)").
5. Enter any other valid 64-hex hash: the panel shows `RESTART_REVIT_REQUIRED`
   ("Add-in đang chạy khác bản mong đợi. …"). Click
   "Dùng hash add-in đang kết nối (dev)" to restore the connected hash.
6. Repeat for each installed year (2022, 2024, 2026 and 2027 on the owner's machine).

The dev hash field is a shortcut until the signed release manifest (P7).

## See open documents on the Models page

1. Install a lane (above) and open a **saved** RVT in a supported Revit year.
2. Sign in to the desktop app and open a project's Models page.
3. The document appears under "Đang mở trong Revit". The active document is marked, and the list follows
   documents being opened, closed, switched and changed.
4. An unsaved document is listed with "Lưu file trước khi gắn" — save it before binding.

`local.localContext` returns one context per open document that matches a project binding pushed by desktop main
(`agent.setProjectBindings`). Unsaved (SESSION_ONLY) documents never match. The end-to-end test is `AgentEndToEndTests`.

Document keys and titles are never written to the add-in or agent logs. Family and linked documents are not listed.

## Run a snapshot from a dev call

A snapshot is driven only through requests on the desktop pipe (`channel.hello` first). With Revit open on a
saved, active document and the add-in connected:

1. `local.localHandshake` with the agent hash, the expected add-in hash, the contract version, a nonce and the
   project id; the device credential must already be stored.
2. `agent.setProjectBindings` with a binding for the document (its `identityKind` and `documentKey` come from
   `local.listOpenDocuments`).
3. `local.localContext` returns the context (`bindingId`, `sessionId`, `documentKey`, `epoch`, `revitBuild`) and `state: READY`.
4. `local.startSnapshot` with that context as `expectedContext`, a `scope` (for example `ACTIVE_VIEW` with a matching
   `scopeHash`), `fields`, and an `Idempotency-Key` header. It returns the first page at once; `localContext` shows
   `BUSY` while Revit reads.
5. Repeat `local.getSnapshotPage` with `path.snapshotId` and `query.cursor` until `nextCursor` is null. `state` is
   `COMPLETE` only with full coverage and `epochStart == epochEnd`.

If the document changes between pages the next call fails with `SNAPSHOT_STALE` and returns no elements; start a new
snapshot. The end-to-end test is `Integration/SnapshotEndToEndTests.cs`.

## Kiểm tra snapshot trên Revit thật

Quy trình để chủ dự án kiểm tra đường snapshot (f74) bằng giao diện desktop trên một model Revit thật. Giao diện
gọi `local.startSnapshot` / `local.getSnapshotPage` với catalog `SCHEMA_BASELINE`; bạn không cần gửi request tay.

1. **Điều kiện trước:** đã cài một lane (xem "Install (dev)"), add-in ở trạng thái READY (xem
   [Verify READY](#verify-ready)), và đã đăng nhập, đã chọn một dự án.
2. **Gắn model:** mở một RVT **đã lưu** và đã gắn với dự án, theo phần
   [See open documents on the Models page](#see-open-documents-on-the-models-page).
3. **Chọn model:** mở **Model check** (liên kết `model-check` trên thanh điều hướng, tiêu đề trang
   "Kiểm tra mô hình"). Bảng kết nối hiện `READY`. Chọn model trong danh sách "Model"; model đang hoạt động trong
   Revit có đánh dấu "(đang mở)".
4. **Chạy:** trong Revit chọn vài phần tử, trở lại trang, chọn "Phần tử đang chọn" trong "Phạm vi đọc", giữ nguyên
   danh sách field mặc định rồi bấm "Chạy snapshot".
5. **Kết quả mong đợi:** thanh tiến trình ("Đang đọc {read}/{expected} phần tử…"), sau đó "Đã đọc đủ {n} phần tử."
   (`COMPLETE`) và một bảng "Kết quả snapshot" có một dòng cho mỗi phần tử.
6. **Snapshot bị cũ (stale):** chọn "View đang mở" trên một view lớn, bấm "Chạy snapshot" rồi sửa model (ví dụ di
   chuyển một phần tử) trong khi đang đọc. Mong đợi "Model đã thay đổi trong lúc đọc. Chạy lại snapshot." và
   không có bảng (`STALE` / `SNAPSHOT_STALE`; dữ liệu không bao giờ được gộp). Bấm "Chạy snapshot" lại để đọc mới.
7. **Các trường hợp khác:**
   - Chọn một model không phải model đang mở với "Phần tử đang chọn": hiện gợi ý
     "Model này cần là cửa sổ đang hoạt động trong Revit."; khi chạy sẽ nhận thông báo `CONTEXT_MISMATCH`:
     "Model đã đóng hoặc không còn là cửa sổ đang hoạt động trong Revit."
   - Không thể chạy lần thứ hai khi một lần đang đọc: nút hiện "Đang đọc…".
8. **Không bao gồm:** không xuất file và không lưu kết quả. Bảng biến mất khi bạn rời trang.

### Kiểm tra theo quy tắc

Sau khi snapshot xong, dưới bảng "Kết quả snapshot" có phần "Kiểm tra theo quy tắc" với bộ quy tắc
"Bộ quy tắc cơ bản v1 · 3 quy tắc" (xem "Danh sách quy tắc"). Quy trình thử trên Revit thật:

1. **Chuẩn bị:** trong Revit, đặt tham số Mark của bốn phần tử lần lượt là `A-1`, `A-1`, `abc` và để trống.
2. **Chạy:** snapshot bốn phần tử này (ví dụ chọn chúng rồi dùng "Phần tử đang chọn") với danh sách field mặc định,
   trong đó có `builtin:ALL_MODEL_MARK`. Khi snapshot xong, bấm **"Kiểm tra"**.
3. **Kết quả mong đợi** (bảng "Kết quả theo quy tắc" và bảng "Các phần tử lỗi"; lọc bằng "Lọc theo quy tắc"):
   - `mark-khong-trung` ("Mark không được trùng"): 2 dòng "Lỗi" cho hai phần tử `A-1`, mỗi dòng trỏ tới phần tử
     kia trong cột "UniqueId liên quan";
   - `mark-dinh-dang` ("Mark theo dạng ABC-123"): 1 dòng "Lỗi" cho phần tử `abc`; phần tử để trống là
     "Không áp dụng";
   - `mark-bat-buoc` ("Mark không được để trống"): 1 dòng "Lỗi" cho phần tử để trống.
4. **Lưu ý:**
   - Phía trên kết quả có thông báo "Kết quả kiểm tra cục bộ trên snapshot lúc {hh:mm}, chưa được lưu."; việc
     kiểm tra chạy cục bộ và không lưu gì.
   - Với snapshot `PARTIAL`, thông báo "Kết quả chưa đầy đủ: snapshot chưa đọc đủ phần tử." xuất hiện và các
     phần tử có Mark không trống và không trùng của `mark-khong-trung` chuyển thành "Chưa đánh giá"
     ("Snapshot chưa đầy đủ nên chưa kết luận được."); các cặp trùng vẫn là "Lỗi", Mark trống vẫn là "Không áp dụng".
   - Bỏ `builtin:ALL_MODEL_MARK` khỏi danh sách field rồi chạy lại snapshot và "Kiểm tra": hiện
     "Chưa đánh giá được quy tắc nào. Kiểm tra các field đã đọc."
   - Kết quả bị xóa khi một snapshot mới được chạy; bấm "Kiểm tra" lại để có kết quả mới.

Ví dụ này được mã hóa trong `apps/desktop/src/renderer/pages/model-rules-baseline.test.ts`.

### Lưu snapshot lên server

Sau khi snapshot (và kiểm tra theo quy tắc nếu cần) xong, bạn có thể lưu snapshot lên server:

1. **Nút:** nút **"Lưu snapshot lên server"** chỉ xuất hiện sau một snapshot `COMPLETE` hoặc `PARTIAL`, khi đã
   đăng nhập và agent đang kết nối. Khi đang lưu nút hiện "Đang lưu…".
2. **Kết quả mong đợi:** "Đã lưu snapshot lên server (N phần tử)". Với snapshot `PARTIAL`, thêm dòng
   "Snapshot chưa đủ (PARTIAL)".
3. **Giới hạn:**
   - tối đa 10 000 phần tử mỗi snapshot;
   - agent chỉ giữ snapshot 15 phút sau khi đọc xong; quá hạn sẽ hiện "Snapshot đã hết hạn trên máy, hãy đọc lại."
     (hãy chạy snapshot lại);
   - bấm hai lần chỉ tạo một snapshot trên server.
4. **Lưu ý:** snapshot trên server là bất biến (không sửa được). Để chạy kiểm tra trên server, xem phần
   "Kiểm tra trên server" ngay dưới đây.

### Kiểm tra trên server

Sau khi lưu snapshot lên server, trang "Kiểm tra model" có phần **"Kiểm tra trên server"** (tách biệt với
"Kiểm tra cục bộ (trên máy này)"). Các bước:

1. **Lưu snapshot:** bấm "Lưu snapshot lên server". Nếu chưa lưu, phần này hiện
   "Lưu snapshot lên server trước khi kiểm tra trên server."
2. **Bắt đầu:** bấm **"Kiểm tra trên server"**; nút hiện "Đang bắt đầu…" trong lúc gửi. Phần này hiện
   "Bộ quy tắc: {tên} (phiên bản {n})". Snapshot quá cũ sẽ báo "Snapshot đã cũ. Đọc lại model rồi kiểm tra lại."
3. **Theo dõi tiến độ:** trạng thái đổi theo "Đang chờ kiểm tra" → "Đang kiểm tra" → "Đã kiểm tra xong", cùng
   "Tiến độ: {n}%". Kết quả gồm bảng "Tóm tắt theo quy tắc" và "Kết quả chi tiết" (lọc bằng "Lọc trạng thái",
   "Tải thêm" để xem tiếp). Chọn các lần chạy trước ở "Lần kiểm tra".
4. **Hủy:** bấm **"Hủy"** khi đang chờ hoặc đang kiểm tra; trạng thái chuyển "Đang hủy" rồi "Đã hủy".

Lưu ý:

- **PARTIAL:** "Kết quả chưa đầy đủ — đây không phải lần quét hoàn chỉnh". Lần kiểm tra không quét hết model;
  phần tử chưa được đọc không được coi là "đã giải quyết" (không phải là đạt). Dòng không kết luận được vì
  snapshot chưa đầy đủ hiện "Chưa đánh giá" ("Snapshot chưa đầy đủ nên chưa kết luận được.").
  Lần "Đã hủy" và "Kiểm tra thất bại" cũng không phải lần quét hoàn chỉnh.
- **Lưu trên server:** kết quả được lưu trên server và còn nguyên khi khởi động lại ứng dụng. Lần kiểm tra đang
  chạy sẽ được tiếp tục sau khi mở lại và không bao giờ bắt đầu hai lần.
- **Quyền:** người xem (`model.read`) có thể bắt đầu kiểm tra nhưng không thể hủy; hủy cần quyền `member.write`
  (báo "Bạn không có quyền hủy").
- **Kết quả cục bộ:** kết quả "Kiểm tra theo quy tắc" chạy trên máy vẫn tách biệt và không được lưu.

#### Danh sách kiểm tra thủ công trên Revit thật (chủ trì: REV)

- [ ] Chạy snapshot, bấm "Lưu snapshot lên server" và thấy "Đã lưu snapshot lên server".
- [ ] Bấm "Kiểm tra trên server"; tiến độ và kết quả hiện đúng.
- [ ] Giữa lúc đang chạy, đóng và mở lại ứng dụng: lần chạy được tiếp tục, tiến độ không bị mất.
- [ ] Xác nhận chỉ có một lần chạy (không có lần thứ hai trong "Lần kiểm tra").
- [ ] Với tài khoản người xem: bắt đầu được, "Hủy" báo "Bạn không có quyền hủy".
- [ ] Với snapshot đọc chưa đủ phần tử (lần kiểm tra `PARTIAL`): thấy "Kết quả chưa đầy đủ — đây không phải lần quét hoàn chỉnh".

## Chụp view trên Revit thật

Quy trình để REV kiểm tra đường chụp view bằng giao diện desktop trên một model Revit thật. Giao diện gọi
`captureViewpoint` / `getViewpointImage` với catalog `SCHEMA_BASELINE`; bạn không cần gửi request tay. Điều kiện
trước giống phần "Kiểm tra snapshot trên Revit thật" (lane đã cài, add-in READY, đã đăng nhập và chọn dự án).

1. **Chụp thành công:** mở một model đã gắn với dự án và một view 3D, chọn hai phần tử, mở **Model check**
   ("Kiểm tra mô hình"), chọn model trong danh sách "Model" rồi bấm "Chụp view" (tích "Kèm phần tử đang chọn").
   Mong đợi:
   - ảnh của view (nút chuyển thành "Đang chụp…" trong lúc chờ, sau đó "Đã chụp view {tên}.");
   - "Số phần tử" bằng 2;
   - camera của view trong log của agent hoặc trong kết quả;
   - mã băm SHA-256 hiển thị 12 ký tự;
   - "Chưa lưu lên máy chủ.".
2. **Danh sách đã cũ:** sau khi chọn model trong trang, đổi sang view khác (hoặc model khác) trong Revit rồi mới
   bấm "Chụp view" với danh sách cũ. Mong đợi "View hoặc model đang mở đã đổi. Chọn lại rồi chụp." (`CONTEXT_MISMATCH`).
3. **Model đổi trong lúc chụp:** khởi động lại agent để xóa các ảnh chụp trước đó, xác nhận thư mục `captures\`
   không còn file, rồi chờ kết nối READY. Mở một sheet lớn trong Revit, tải lại trang **Model check** và chọn
   lại model để lấy view và context mới. Bấm "Chụp view" và sửa model (ví dụ di chuyển một phần tử) trong khi
   đang chụp. Mong đợi "Model đã thay đổi trong lúc chụp. Chụp lại." (`SNAPSHOT_STALE`), không có ảnh, và không
   còn file nào dưới thư mục `captures\` của agent.
4. **View không chụp được:** mở một schedule view, tải lại trang **Model check** và chọn lại model để cập nhật
   view đang mở. Mong đợi gợi ý "Mở model này và một view trong Revit để chụp." hoặc, khi vẫn chụp,
   "Không chụp được view này. Thử một view khác." (`CAPTURE_FAILED`).

**File chụp:** nằm ở `<agent data dir>\captures\<workId>` (mặc định `%LOCALAPPDATA%\NanoBIM\Agent\captures`).
Thư mục này được xóa sạch mỗi khi agent khởi động; ảnh chụp không tồn tại qua lần khởi động lại.

## Mở lại view đã chụp trên Revit thật

Quy trình để REV kiểm tra nút "Mở lại trong Revit" bằng giao diện desktop trên một model Revit thật. Giao diện gọi
`focusViewpoint` với catalog `SCHEMA_BASELINE`; bạn không cần gửi request tay. Điều kiện trước giống phần
"Chụp view trên Revit thật". Mỗi kịch bản dưới đây độc lập, có phần chuẩn bị riêng: bắt đầu từ một lần chụp mới.

1. **Mở lại thành công:** mở một view 3D, chọn hai phần tử, trong **Model check** chọn model rồi bấm "Chụp view"
   (tích "Kèm phần tử đang chọn"). Trong Revit đổi sang view khác và bỏ chọn phần tử, rồi bấm "Mở lại trong Revit".
   Mong đợi: view 3D được mở lại, hai phần tử được chọn và phóng tới, và hiện dòng
   "Chưa khôi phục được góc nhìn 3D; đã mở đúng view." (camera 3D chưa được khôi phục, nhưng đúng view đã được mở).
2. **Một phần tử đã bị xóa:** chụp view với hai phần tử được chọn, xóa một trong hai phần tử trong Revit. Việc xóa
   làm tăng epoch của model, nên chờ trang làm mới context của model (trang tự hỏi lại Revit mỗi 15 giây; chọn lại
   cùng model trong danh sách không làm mới), rồi bấm "Mở lại trong Revit". Bấm sớm hơn sẽ nhận
   "Model vừa thay đổi. Thử lại." (`SNAPSHOT_STALE`). Mong đợi: mở thành công kèm
   "Một số phần tử đã chụp không còn trong model." và "Model đã thay đổi từ lúc chụp; kiểm tra lại vị trí.".
3. **Model khác đang hoạt động:** chụp view, rồi trong Revit chuyển sang một model đang mở khác làm cửa sổ hoạt động,
   rồi bấm "Mở lại trong Revit". Mong đợi "Chuyển sang model này trong Revit rồi thử lại." và Revit không tự
   chuyển tài liệu.
4. **View đã bị xóa:** chụp một view, xóa view đó trong Revit. Việc xóa cũng làm tăng epoch, nên chờ trang làm mới
   context như ở kịch bản 2, rồi bấm "Mở lại trong Revit". Mong đợi
   "View đã chụp không còn trong model hoặc không mở được." (`FOCUS_FAILED`).

**Không hỗ trợ:** khôi phục camera; sheet và viewport; model đã đóng hoặc model liên kết (link); bấm vào ảnh chụp
(chỉ nút "Mở lại trong Revit" mới mở lại view).

## Mở vị trí issue trên máy khác

Quy trình để REV kiểm tra đường đi giữa hai máy: người dùng A chụp view và tạo issue, người dùng B mở vị trí đó từ
chi tiết issue bằng nút "Mở trong Revit". Giao diện gọi `desktop.focusServerViewpoint`; bạn không cần gửi request
tay. Đường mở lại ảnh chụp cục bộ nằm ở phần "[Mở lại view đã chụp trên Revit thật](#mở-lại-view-đã-chụp-trên-revit-thật)".

1. **Chuẩn bị:** hai máy Windows, người dùng A và B cùng đăng nhập vào cùng một dự án. Cùng một model được gắn
   với dự án và đang mở trong Revit trên cả hai máy, add-in READY.
2. **Trên máy A:** trong phần "Chụp view", chụp một view với hai phần tử được chọn, rồi bấm "Tạo issue từ ảnh này"
   và giao issue cho B.
3. **Trên máy B:** mở issue và bấm "Mở trong Revit". Mong đợi:
   - view đã chụp trở thành view đang hoạt động;
   - hai phần tử được chọn và phóng tới;
   - giao diện chỉ báo thành công sau khi nhận applied ACK, và hiện
     "Model có thể đã thay đổi từ lúc chụp; kiểm tra lại vị trí.".
4. **Trên máy B, model đã đóng:** đóng model rồi bấm nút. Mong đợi "Mở model của issue này trong Revit rồi thử lại.".
   Revit không bao giờ tự mở file (không mở đường dẫn do issue cung cấp).
5. **View đã bị xóa:** xóa view trên máy B rồi thử lại. Mong đợi một lỗi, không bao giờ báo thành công.

**Không hỗ trợ:** sheet/viewport và khôi phục camera chưa được hỗ trợ.

Bằng chứng trên máy thật do REV ghi lại.

## Out of scope

Installer/MSI, signed manifest, updater, ribbon UI, binding an open document to a model, and ExternalEvent.
