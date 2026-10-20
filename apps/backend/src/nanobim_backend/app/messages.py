"""Message catalog: stable error code -> Vietnamese default display text (API-7)."""

from __future__ import annotations

from types import MappingProxyType

VALIDATION_FAILED = "VALIDATION_FAILED"
INTERNAL_ERROR = "INTERNAL_ERROR"
NOT_FOUND = "NOT_FOUND"
METHOD_NOT_ALLOWED = "METHOD_NOT_ALLOWED"
HTTP_ERROR = "HTTP_ERROR"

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
        INTERNAL_ERROR: "Đã xảy ra lỗi hệ thống. Vui lòng thử lại sau.",
        NOT_FOUND: "Không tìm thấy tài nguyên được yêu cầu.",
        METHOD_NOT_ALLOWED: "Phương thức không được hỗ trợ cho tài nguyên này.",
        HTTP_ERROR: "Không thể xử lý yêu cầu.",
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


def message_for(code: str, fallback: str | None = None) -> str:
    """Catalog text for ``code``; ``fallback`` only for route-defined codes not yet cataloged."""
    text = MESSAGES.get(code)
    if text is not None:
        return text
    return fallback if fallback is not None else MESSAGES[HTTP_ERROR]
