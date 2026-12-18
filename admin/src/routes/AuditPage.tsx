import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { useApi } from "../hooks";
import { EmptyPanel, ErrorPanel, PageHeader, SkeletonPanel } from "../components/ui";
import { TablePagination } from "../components/Pagination";
import { formatDateTime } from "../format";

const ENTITY_TYPE_LABELS: Record<string, string> = {
  survey: "问卷",
  response: "答卷",
  report_template: "报告模板",
  report_delivery: "报告归档",
  settings: "系统设置",
  user: "用户",
  media: "媒体素材",
  game_room: "联机房间",
  plaza_post: "树洞帖子",
  plaza_comment: "树洞评论",
  showcase_person: "展示人物",
  showcase_item: "展示作品",
  task_pack: "小游戏包",
  web_app: "网页应用",
};

const ACTION_LABELS: Record<string, string> = {
  "survey.create": "创建问卷",
  "survey.update": "更新问卷",
  "survey.publish": "发布问卷",
  "survey.close": "关闭问卷",
  "survey.archive": "归档问卷",
  "survey.reopen": "重新发布",
  "survey.delete": "删除问卷",
  "survey.restore": "恢复问卷",
  "survey.duplicate": "复制问卷",
  "survey.import": "导入问卷",
  game_room_create: "创建联机房间",
  game_room_close: "关闭联机房间",
};

interface AuditItem {
  id: number;
  actorName: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  after: unknown;
  createdAt: string;
}

interface AuditListData {
  items: AuditItem[];
  page: number;
  total: number;
  totalPages: number;
}

function summarize(after: unknown): string {
  if (after === null || after === undefined) return "";
  if (typeof after === "string") return after;
  if (Array.isArray(after)) return after.join("、");
  if (typeof after === "object") {
    const record = after as Record<string, unknown>;
    const entries = Object.entries(record).filter(([, value]) => value !== null && value !== undefined);
    return entries
      .map(([key, value]) => `${key}: ${String(value)}`)
      .join(" · ")
      .slice(0, 80);
  }
  return String(after).slice(0, 80);
}

export function AuditPage() {
  const [page, setPage] = useState(1);
  const [entityType, setEntityType] = useState("");
  const query = new URLSearchParams({
    page: String(page),
    pageSize: "50",
    ...(entityType ? { entityType } : {}),
  });
  const { data, error, retry } = useApi<AuditListData>(`/api/admin/audit-logs?${query}`);

  if (error) return <ErrorPanel error={error} onRetry={retry} />;
  if (!data) return <SkeletonPanel lines={8} />;

  return (
    <div className="space-y-4">
      <PageHeader
        title="审计日志"
        actions={
          <button type="button" className="btn" onClick={retry}>
            <RefreshCw className="h-4 w-4" /> 刷新
          </button>
        }
      />
      <section className="card">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">操作记录</h2>
            <p className="mt-0.5 text-sm text-[var(--color-muted)]">共 {data.total} 条敏感操作审计记录</p>
          </div>
          <select
            aria-label="审计实体类型筛选"
            className="select"
            value={entityType}
            onChange={(event) => {
              setEntityType(event.target.value);
              setPage(1);
            }}
          >
            <option value="">全部对象</option>
            {["survey", "response", "report_template", "report_delivery", "settings", "user", "media", "game_room"].map(
              (type) => (
                <option key={type} value={type}>
                  {ENTITY_TYPE_LABELS[type] ?? type}
                </option>
              ),
            )}
          </select>
        </div>

        {data.items.length ? (
          <>
            <div className="mt-5 overflow-x-auto">
              <table className="tbl">
                <thead>
                  <tr>
                    <th className="text-sm text-[var(--color-muted)]">时间</th>
                    <th className="text-sm text-[var(--color-muted)]">执行者</th>
                    <th className="text-sm text-[var(--color-muted)]">操作</th>
                    <th className="text-sm text-[var(--color-muted)]">对象</th>
                    <th className="text-sm text-[var(--color-muted)]">变更摘要</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item) => (
                    <tr key={item.id} className="hover:bg-[var(--surface-hover)]">
                      <td data-label="时间" className="text-sm">
                        {formatDateTime(item.createdAt)}
                      </td>
                      <td data-label="执行者" className="text-sm">
                        {item.actorName ?? "系统"}
                      </td>
                      <td data-label="操作" className="text-sm font-medium" title={item.action}>
                        {ACTION_LABELS[item.action] ?? item.action}
                      </td>
                      <td data-label="对象" className="text-sm text-[var(--text-soft)]" title={item.entityType}>
                        {ENTITY_TYPE_LABELS[item.entityType] ?? item.entityType}
                        {item.entityId ? ` #${item.entityId}` : ""}
                      </td>
                      <td data-label="变更摘要" className="max-w-72 text-sm text-[var(--color-muted)]">
                        {summarize(item.after) || "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <TablePagination
              page={data.page}
              totalPages={data.totalPages}
              onChange={setPage}
              className="mt-5 text-[var(--color-muted)]"
            />
          </>
        ) : (
          <EmptyPanel text="没有审计记录" />
        )}
      </section>
    </div>
  );
}
