"""Message catalog: stable error code -> Vietnamese default display text (API-7)."""

from __future__ import annotations

from types import MappingProxyType

VALIDATION_FAILED = "VALIDATION_FAILED"
FILTER_UNSUPPORTED = "FILTER_UNSUPPORTED"
INTERNAL_ERROR = "INTERNAL_ERROR"
NOT_FOUND = "NOT_FOUND"
METHOD_NOT_ALLOWED = "METHOD_NOT_ALLOWED"
HTTP_ERROR = "HTTP_ERROR"
IDEMPOTENCY_CONFLICT = "IDEMPOTENCY_CONFLICT"
IDEMPOTENCY_IN_PROGRESS = "IDEMPOTENCY_IN_PROGRESS"
PRECONDITION_REQUIRED = "PRECONDITION_REQUIRED"
PRECONDITION_FAILED_STALE = "PRECONDITION_FAILED_STALE"
JOB_AUTHORIZATION_REVOKED = "JOB_AUTHORIZATION_REVOKED"
JOB_RETRY_EXHAUSTED = "JOB_RETRY_EXHAUSTED"
JOB_LEASE_EXPIRED_RECONCILE = "JOB_LEASE_EXPIRED_RECONCILE"
JOB_ALREADY_TERMINAL = "JOB_ALREADY_TERMINAL"
CURSOR_INVALID = "CURSOR_INVALID"
EVENT_CURSOR_EXPIRED = "EVENT_CURSOR_EXPIRED"
UNAUTHENTICATED = "UNAUTHENTICATED"
FORBIDDEN = "FORBIDDEN"
PROJECT_ARCHIVED = "PROJECT_ARCHIVED"
DEPENDENCY_UNAVAILABLE = "DEPENDENCY_UNAVAILABLE"
MEMBER_ALREADY_ACTIVE = "MEMBER_ALREADY_ACTIVE"
MEMBER_NOT_FOUND = "MEMBER_NOT_FOUND"
MEMBER_HAS_OPEN_WORK = "MEMBER_HAS_OPEN_WORK"
LAST_PROJECT_MANAGER = "LAST_PROJECT_MANAGER"
PROJECT_CODE_CONFLICT = "PROJECT_CODE_CONFLICT"
ISSUE_SOURCE_UNAVAILABLE = "ISSUE_SOURCE_UNAVAILABLE"
VIEWPOINT_IMAGE_INVALID = "VIEWPOINT_IMAGE_INVALID"
VIEWPOINT_BINDING_INVALID = "VIEWPOINT_BINDING_INVALID"
# Field message (the code stays VALIDATION_FAILED) shared by every unusable issue image.
ISSUE_EVIDENCE_NOT_USABLE = "image is not usable as issue evidence"
UPLOAD_PURPOSE_UNSUPPORTED = "UPLOAD_PURPOSE_UNSUPPORTED"
UPLOAD_TOO_LARGE = "UPLOAD_TOO_LARGE"
UPLOAD_TYPE_NOT_ALLOWED = "UPLOAD_TYPE_NOT_ALLOWED"
ISSUE_TRANSITION_INVALID = "ISSUE_TRANSITION_INVALID"
ISSUE_CLOSED = "ISSUE_CLOSED"
FINDING_ALREADY_LINKED = "FINDING_ALREADY_LINKED"
EXPORT_TOO_LARGE = "EXPORT_TOO_LARGE"
SOURCE_NOT_READY = "SOURCE_NOT_READY"
UPLOAD_EXPIRED = "UPLOAD_EXPIRED"
UPLOAD_ALREADY_FINALIZED = "UPLOAD_ALREADY_FINALIZED"
UPLOAD_FAILED = "UPLOAD_FAILED"
PDF_UNREADABLE = "PDF_UNREADABLE"
PDF_ENCRYPTED = "PDF_ENCRYPTED"
PDF_TOO_MANY_PAGES = "PDF_TOO_MANY_PAGES"
PDF_PARSE_TIMEOUT = "PDF_PARSE_TIMEOUT"
UPLOAD_OBJECT_MISSING = "UPLOAD_OBJECT_MISSING"
UPLOAD_CHECKSUM_MISMATCH = "UPLOAD_CHECKSUM_MISMATCH"
SOURCE_NOT_FOUND = "SOURCE_NOT_FOUND"
OWNER_NOT_ELIGIBLE = "OWNER_NOT_ELIGIBLE"
CALC_RUN_NOT_FOUND = "CALC_RUN_NOT_FOUND"
KIND_SOURCE_MISMATCH = "KIND_SOURCE_MISMATCH"
DOCUMENT_CODE_CONFLICT = "DOCUMENT_CODE_CONFLICT"
DOCUMENT_REVISION_LABEL_CONFLICT = "DOCUMENT_REVISION_LABEL_CONFLICT"
REFERENCE_CODE_CONFLICT = "REFERENCE_CODE_CONFLICT"
REFERENCE_STATE_INVALID = "REFERENCE_STATE_INVALID"
REFERENCE_REVISION_MISMATCH = "REFERENCE_REVISION_MISMATCH"
DEVICE_REVOKED = "DEVICE_REVOKED"
DEVICE_ID_CONFLICT = "DEVICE_ID_CONFLICT"
DEVICE_EXPIRED = "DEVICE_EXPIRED"
CREDENTIAL_REF_INVALID = "CREDENTIAL_REF_INVALID"
SESSION_ONLY_NOT_SHARED = "SESSION_ONLY_NOT_SHARED"
LINEAGE_REVIEW_UNAVAILABLE = "LINEAGE_REVIEW_UNAVAILABLE"
DEVICE_SESSION_INVALID = "DEVICE_SESSION_INVALID"
MODEL_ALREADY_BOUND = "MODEL_ALREADY_BOUND"
MODEL_BOUND_ELSEWHERE = "MODEL_BOUND_ELSEWHERE"
CONFIG_HASH_MISMATCH = "CONFIG_HASH_MISMATCH"
PROFILE_NOT_FOUND = "PROFILE_NOT_FOUND"
CONFIG_BASE_MISMATCH = "CONFIG_BASE_MISMATCH"
CONFIG_UNCHANGED = "CONFIG_UNCHANGED"
BASIS_STATE_INVALID = "BASIS_STATE_INVALID"
BASIS_REVISION_MISMATCH = "BASIS_REVISION_MISMATCH"
BASIS_SOURCE_NOT_ACTIVE = "BASIS_SOURCE_NOT_ACTIVE"
SNAPSHOT_STALE = "SNAPSHOT_STALE"
CHECK_SNAPSHOT_STALE = "CHECK_SNAPSHOT_STALE"

# Stable field-error codes; every validation failure maps to exactly one of these.
FIELD_CODES = (
    "required",
    "type",
    "format",
    "enum",
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "additionalProperties",
    "pattern",
    "invalid",
)

MESSAGES = MappingProxyType(
    {
        VALIDATION_FAILED: "Dữ liệu yêu cầu không hợp lệ.",
        FILTER_UNSUPPORTED: "Bộ lọc này chưa được hỗ trợ.",
        INTERNAL_ERROR: "Đã xảy ra lỗi hệ thống. Vui lòng thử lại sau.",
        NOT_FOUND: "Không tìm thấy tài nguyên được yêu cầu.",
        METHOD_NOT_ALLOWED: "Phương thức không được hỗ trợ cho tài nguyên này.",
        HTTP_ERROR: "Không thể xử lý yêu cầu.",
        IDEMPOTENCY_CONFLICT: "Khóa Idempotency-Key đã được dùng cho một yêu cầu khác nội dung.",
        IDEMPOTENCY_IN_PROGRESS: "Yêu cầu trùng khóa đang được xử lý. Vui lòng thử lại sau.",
        PRECONDITION_REQUIRED: "Thiếu tiêu đề If-Match cho thao tác thay đổi.",
        PRECONDITION_FAILED_STALE: "Dữ liệu đã thay đổi. Vui lòng tải lại rồi thử lại.",
        JOB_AUTHORIZATION_REVOKED: "Quyền chạy tác vụ đã bị thu hồi.",
        JOB_RETRY_EXHAUSTED: "Tác vụ đã hết số lần thử lại cho phép.",
        JOB_LEASE_EXPIRED_RECONCILE: "Tác vụ mất quyền thực thi và cần đối soát trước khi xử lý.",
        JOB_ALREADY_TERMINAL: "Tác vụ đã kết thúc nên không thể hủy.",
        CURSOR_INVALID: "Con trỏ phân trang không hợp lệ hoặc không thuộc yêu cầu này.",
        EVENT_CURSOR_EXPIRED: "Con trỏ sự kiện đã hết hạn. Hãy tải lại dữ liệu rồi đăng ký lại.",
        UNAUTHENTICATED: "Chưa xác thực hoặc phiên đăng nhập không hợp lệ.",
        FORBIDDEN: "Bạn không có quyền thực hiện thao tác này.",
        PROJECT_ARCHIVED: "Dự án đã lưu trữ nên không thể thay đổi.",
        DEPENDENCY_UNAVAILABLE: "Dịch vụ xác thực tạm thời không khả dụng. Vui lòng thử lại sau.",
        MEMBER_ALREADY_ACTIVE: "Người dùng đã là thành viên đang hoạt động của dự án.",
        MEMBER_NOT_FOUND: "Người dùng không phải là thành viên đang hoạt động của dự án.",
        MEMBER_HAS_OPEN_WORK: (
            "Thành viên còn issue mở hoặc approval đang chờ. Hãy bàn giao trước khi gỡ."
        ),
        LAST_PROJECT_MANAGER: "Dự án phải còn ít nhất một quản lý dự án đang hoạt động.",
        PROJECT_CODE_CONFLICT: "Mã dự án đã tồn tại trong tổ chức.",
        EXPORT_TOO_LARGE: "Có quá nhiều issue để xuất (tối đa 5000). Hãy thu hẹp bộ lọc.",
        ISSUE_SOURCE_UNAVAILABLE: "Nguồn vấn đề này chưa được hỗ trợ. Hãy chọn nguồn chung.",
        VIEWPOINT_IMAGE_INVALID: "Ảnh chụp không hợp lệ cho điểm nhìn này.",
        VIEWPOINT_BINDING_INVALID: "Mô hình của điểm nhìn không thuộc dự án này.",
        UPLOAD_PURPOSE_UNSUPPORTED: "Mục đích tải lên này chưa được hỗ trợ.",
        UPLOAD_TOO_LARGE: "Tệp vượt quá dung lượng tối đa cho phép.",
        UPLOAD_TYPE_NOT_ALLOWED: "Loại tệp không được phép cho mục đích tải lên này.",
        ISSUE_TRANSITION_INVALID: (
            "Không thể thực hiện thao tác này ở trạng thái hiện tại của issue."
        ),
        ISSUE_CLOSED: "Issue đã đóng; mở lại trước khi sửa.",
        FINDING_ALREADY_LINKED: (
            "Phát hiện này đã có issue chưa đóng. Hãy nêu lý do nếu muốn tạo issue thứ hai."
        ),
        SOURCE_NOT_READY: "Tài liệu chưa sẵn sàng để tải xuống.",
        UPLOAD_EXPIRED: "Phiên tải lên đã hết hạn. Hãy tạo yêu cầu tải lên mới.",
        UPLOAD_ALREADY_FINALIZED: "Phiên tải lên này đã được hoàn tất.",
        PDF_UNREADABLE: "Không thể đọc tệp PDF. Tệp có thể bị hỏng.",
        PDF_ENCRYPTED: "Tệp PDF được mã hóa bằng mật khẩu nên không thể xử lý.",
        PDF_TOO_MANY_PAGES: "Tệp PDF có quá nhiều trang so với giới hạn cho phép.",
        PDF_PARSE_TIMEOUT: "Xử lý tệp PDF quá thời gian cho phép.",
        UPLOAD_FAILED: "Phiên tải lên đã thất bại. Hãy tạo yêu cầu tải lên mới.",
        UPLOAD_OBJECT_MISSING: "Chưa nhận được tệp. Hãy tải tệp lên rồi thử lại.",
        UPLOAD_CHECKSUM_MISMATCH: (
            "Dung lượng hoặc mã SHA-256 của tệp không khớp. Hãy tạo yêu cầu tải lên mới."
        ),
        SOURCE_NOT_FOUND: "Không tìm thấy bản nguồn trong dự án này.",
        OWNER_NOT_ELIGIBLE: "Người phụ trách phải là thành viên đang hoạt động có quyền ghi.",
        CALC_RUN_NOT_FOUND: "Không tìm thấy lượt tính toán.",
        KIND_SOURCE_MISMATCH: "Loại tài liệu không khớp với định dạng của bản nguồn.",
        DOCUMENT_CODE_CONFLICT: "Mã tài liệu đã tồn tại trong dự án.",
        DOCUMENT_REVISION_LABEL_CONFLICT: "Nhãn phiên bản đã tồn tại trong tài liệu.",
        REFERENCE_CODE_CONFLICT: "Mã tài liệu tham chiếu đã tồn tại trong dự án.",
        REFERENCE_STATE_INVALID: "Trạng thái tài liệu tham chiếu không cho phép thao tác này.",
        REFERENCE_REVISION_MISMATCH: "Tài liệu tham chiếu đã thay đổi; hãy tải lại và thử lại.",
        DEVICE_REVOKED: "Thiết bị đã bị thu hồi.",
        DEVICE_ID_CONFLICT: "Mã thiết bị đã được sử dụng.",
        DEVICE_EXPIRED: "Thông tin xác thực của thiết bị đã hết hạn. Hãy đăng ký lại thiết bị.",
        CREDENTIAL_REF_INVALID: "Tham chiếu thông tin xác thực không hợp lệ hoặc không tồn tại.",
        SESSION_ONLY_NOT_SHARED: "Mô hình chỉ dùng trong phiên không thể chia sẻ lên dự án.",
        LINEAGE_REVIEW_UNAVAILABLE: "Chưa hỗ trợ giải quyết dòng gốc của mô hình.",
        DEVICE_SESSION_INVALID: "Phiên thiết bị không hợp lệ.",
        MODEL_ALREADY_BOUND: "Mô hình đã được gắn với dự án này.",
        MODEL_BOUND_ELSEWHERE: "Mô hình đã được gắn với một dự án khác.",
        CONFIG_HASH_MISMATCH: "Cấu hình đã thay đổi. Hãy tải lại rồi kiểm tra lại.",
        PROFILE_NOT_FOUND: "Không tìm thấy hồ sơ cần kiểm tra.",
        CONFIG_BASE_MISMATCH: "Phiên bản cấu hình nền không phải phiên bản hiện hành. Hãy tải lại.",
        CONFIG_UNCHANGED: "Cấu hình không thay đổi so với phiên bản hiện hành.",
        BASIS_STATE_INVALID: "Trạng thái phiên bản cơ sở không cho phép thao tác này.",
        BASIS_REVISION_MISMATCH: "Phiên bản cơ sở đã thay đổi; hãy tải lại và thử lại.",
        BASIS_SOURCE_NOT_ACTIVE: "Có nguồn của phiên bản cơ sở không còn hiệu lực.",
        SNAPSHOT_STALE: "Bản chụp mô hình không còn nhận trang hoặc chưa đủ dữ liệu để hoàn tất.",
        CHECK_SNAPSHOT_STALE: "Bản chụp mô hình chưa nhận đủ dữ liệu nên chưa thể kiểm tra.",
        "required": "Trường này là bắt buộc.",
        "type": "Kiểu dữ liệu không đúng.",
        "format": "Định dạng không hợp lệ.",
        "enum": "Giá trị không nằm trong danh sách cho phép.",
        "minimum": "Giá trị nhỏ hơn mức tối thiểu cho phép.",
        "maximum": "Giá trị lớn hơn mức tối đa cho phép.",
        "minLength": "Giá trị quá ngắn.",
        "maxLength": "Giá trị quá dài.",
        "additionalProperties": "Trường không được phép khai báo.",
        "pattern": "Giá trị không khớp mẫu yêu cầu.",
        "invalid": "Giá trị không hợp lệ.",
    }
)


def message_for(code: str) -> str:
    """Catalog text for ``code``; an uncataloged code gets generic text, never caller free text."""
    return MESSAGES.get(code, MESSAGES[HTTP_ERROR])
