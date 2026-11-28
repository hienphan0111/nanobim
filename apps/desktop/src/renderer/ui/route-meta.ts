import type { RouteId } from "@mach-bim/app-routes";
import type { IconName } from "./icons.js";

// Sidebar groups, labels and icons as in docs/prd/reference/baseline-ui.html.
export const NAV_GROUPS: readonly { label: string; routes: readonly RouteId[] }[] = [
  { label: "Không gian dự án", routes: ["project", "overview", "model-check", "design-review", "issues", "cad-bim", "design", "qto"] },
  { label: "Tài nguyên", routes: ["knowledge", "tools-skills", "families", "history"] },
  { label: "Quản trị", routes: ["project-management", "project-settings", "app-settings"] },
];

export const ROUTE_META: Readonly<Record<RouteId, { label: string; icon: IconName }>> = {
  project: { label: "Dự án", icon: "cube" },
  overview: { label: "Tổng quan", icon: "grid" },
  "model-check": { label: "Kiểm tra mô hình", icon: "check-square" },
  "design-review": { label: "Review hồ sơ", icon: "file" },
  issues: { label: "Quản lý Issues", icon: "issue" },
  "cad-bim": { label: "CAD → BIM", icon: "layers" },
  design: { label: "Thiết kế & tính toán", icon: "cube" },
  qto: { label: "Khối lượng & hồ sơ", icon: "chart" },
  knowledge: { label: "Kho kiến thức", icon: "book" },
  "tools-skills": { label: "Tools & Skills", icon: "tools" },
  families: { label: "Family Catalog", icon: "cube" },
  history: { label: "Lịch sử hoạt động", icon: "clock" },
  "project-management": { label: "Quản lý dự án", icon: "cube" },
  "project-settings": { label: "Cấu hình dự án", icon: "settings" },
  "app-settings": { label: "Cài đặt ứng dụng", icon: "settings" },
};
