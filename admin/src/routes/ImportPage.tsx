import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { ApiError, api, apiSend, type ImportIssue, type ImportSummary, type ReportTemplateOption } from "../api";
import { parseImportLines, summarizeBatch, type ImportBatchItem } from "../lib/import-lines";
import {
  AlertTriangle,
  CheckCircle2,
  FilePlus2,
  FileSearch,
  FolderOpen,
  Link2,
  ListChecks,
  Loader2,
  Square,
  XCircle,
} from "lucide-react";

const TYPE_LABELS: Record<string, string> = {
  single: "单选",
  multiple: "多选",
  text: "单行文本",
  long_text: "多行文本",
  number: "数字",
  yes_no: "是否",
  rating: "评分",
  matrix: "矩阵",
  date: "日期",
  time: "时间",
  image: "图片",
  video: "视频",
  audio: "音频",
  file: "文件",
};

function formatConfidence(value: number | undefined): string {
  return value === undefined ? "—" : `${Math.round(value * 100)}%`;
}

export function ImportPage() {
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [content, setContent] = useState("");
  const [urlText, setUrlText] = useState("");
  const [batchItems, setBatchItems] = useState<ImportBatchItem[]>([]);
  const [batchRunning, setBatchRunning] = useState(false);
  const batchCancelRef = useRef(false);
  const [validating, setValidating] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<ImportIssue[]>([]);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [templates, setTemplates] = useState<ReportTemplateOption[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [duplicates, setDuplicates] = useState<Array<{ id: number; title: string; status: string }>>([]);

  useEffect(() => {
    api<{ templates: ReportTemplateOption[] }>("/api/admin/report-templates")
      .then((data) => setTemplates(data.templates ?? []))
      .catch(() => setTemplates([]));
  }, []);

  const validate = async (overrideContent?: string) => {
    const source = overrideContent ?? content;
    if (validating || !source.trim()) return;
    setValidating(true);
    setError(null);
    setIssues([]);
    setSummary(null);
    try {
      const result = await apiSend<ImportSummary>("POST", "/api/admin/imports/validate", {
        content: source,
        ...(templateId ? { reportTemplateId: templateId } : {}),
      });
      setSummary(result);
      if (result.title?.trim()) {
        try {
          const matches = await api<{ items: Array<{ id: number; title: string; status: string }> }>(
            `/api/admin/surveys?search=${encodeURIComponent(result.title.trim())}&page=1&pageSize=5`,
          );
          setDuplicates((matches.items ?? []).filter((item) => item.title.trim() === result.title.trim()));
        } catch {
          setDuplicates([]);
        }
      } else {
        setDuplicates([]);
      }
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "校验失败");
      if (requestError instanceof ApiError && Array.isArray(requestError.data?.issues)) {
        setIssues(requestError.data.issues as ImportIssue[]);
      }
    } finally {
      setValidating(false);
    }
  };

  const parsedUrls = useMemo(() => parseImportLines(urlText), [urlText]);
  const batchSummary = useMemo(() => summarizeBatch(batchItems), [batchItems]);

  /** 把某一条已经抓回来的 JSON 放进下方编辑器，复用单卷校验/预览流程。 */
  const openInEditor = async (item: ImportBatchItem) => {
    if (!item.content) return;
    setContent(item.content);
    setError(null);
    setIssues([]);
    setSummary(null);
    setDuplicates([]);
    await validate(item.content);
  };

  /**
   * 批量导入：逐条串行打 `/api/admin/imports/from-url`。
   *
   * 串行而不是并发，是因为每一行背后都是一次真实的外部抓取（Microsoft /
   * Zoho / 问卷工坊页面），并发发出去只会让目标站更容易限流，而我们本来就
   * 没有重试预算。串行的代价是 N 个链接要等 N 倍时间，用逐条状态把进度显性化即可。
   *
   * `mode="create"` 会紧接着调用创建草稿接口；任一条失败只标记该条，不中断
   * 整批——批量场景里停下来意味着用户还得从头再来一遍。
   */
  const runBatch = async (mode: "preview" | "create") => {
    if (batchRunning) return;
    if (parsedUrls.empty) {
      setError("请先粘贴至少一个问卷链接，每行一个");
      return;
    }
    if (parsedUrls.lines.length === 0) {
      setError("没有可导入的有效链接，请检查是否写成了完整的 http/https 地址");
      return;
    }
    batchCancelRef.current = false;
    setBatchRunning(true);
    setError(null);
    setIssues([]);
    setSummary(null);
    setDuplicates([]);
    const queue = parsedUrls.lines;
    setBatchItems(
      queue.map((line) => ({
        url: line.url,
        raw: line.raw,
        lineNumber: line.lineNumber,
        status: "pending" as const,
      })),
    );

    for (let index = 0; index < queue.length; index += 1) {
      if (batchCancelRef.current) {
        setBatchItems((prev) =>
          prev.map((item, itemIndex) =>
            itemIndex >= index && item.status === "pending"
              ? { ...item, status: "failed" as const, error: "已手动停止" }
              : item,
          ),
        );
        break;
      }
      const line = queue[index]!;
      setBatchItems((prev) =>
        prev.map((item, itemIndex) =>
          itemIndex === index ? { ...item, status: "importing" as const, error: undefined } : item,
        ),
      );
      try {
        const result = await apiSend<{ content: string; title?: string; questionCount?: number }>(
          "POST",
          "/api/admin/imports/from-url",
          { url: line.url },
        );
        setBatchItems((prev) =>
          prev.map((item, itemIndex) =>
            itemIndex === index
              ? { ...item, title: result.title, questionCount: result.questionCount, content: result.content }
              : item,
          ),
        );
        if (mode === "create") {
          setBatchItems((prev) =>
            prev.map((item, itemIndex) => (itemIndex === index ? { ...item, status: "creating" as const } : item)),
          );
          const created = await apiSend<{ id: number }>("POST", "/api/admin/imports", {
            content: result.content,
            ...(templateId ? { reportTemplateId: templateId } : {}),
          });
          setBatchItems((prev) =>
            prev.map((item, itemIndex) =>
              itemIndex === index ? { ...item, status: "created" as const, surveyId: created.id } : item,
            ),
          );
        } else {
          setBatchItems((prev) =>
            prev.map((item, itemIndex) => (itemIndex === index ? { ...item, status: "imported" as const } : item)),
          );
        }
      } catch (requestError) {
        const message = requestError instanceof Error ? requestError.message : "导入失败";
        setBatchItems((prev) =>
          prev.map((item, itemIndex) =>
            itemIndex === index ? { ...item, status: "failed" as const, error: message } : item,
          ),
        );
      }
    }
    setBatchRunning(false);
  };

  const createDraft = async () => {
    if (creating || !summary) return;
    setCreating(true);
    setError(null);
    setIssues([]);
    try {
      const result = await apiSend<{ id: number }>("POST", "/api/admin/imports", {
        content,
        ...(templateId ? { reportTemplateId: templateId } : {}),
      });
      navigate(`/surveys/${result.id}/editor`);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "创建草稿失败");
      setCreating(false);
    }
  };

  const pickFile = async (file: File | undefined) => {
    if (!file) return;
    // The file is rendered into a controlled <textarea>, so a multi-megabyte
    // document is a multi-megabyte text node the browser has to lay out and
    // select — enough to lock up a phone. The server accepts more through the
    // API; this path is for editing by hand.
    if (file.size > 4 * 1024 * 1024) {
      setError("本地编辑的导入文件不能超过 4MB，请先用脚本压缩或改用服务端导入接口");
      return;
    }
    setError(null);
    setIssues([]);
    try {
      setContent(await file.text());
      setSummary(null);
      setDuplicates([]);
    } catch {
      setError("读取文件失败，请确认是 UTF-8 编码的 JSON 文件");
    }
  };

  return (
    <div className="space-y-4">
      <section className="card">
        <h2 className="text-lg font-semibold">从链接批量导入（Microsoft Forms / Zoho Forms / 问卷工坊）</h2>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          每行一个链接，可一次导入多份问卷；空行与{" "}
          <code className="rounded bg-[var(--surface-muted)] px-1 py-0.5 font-mono text-xs">#</code>{" "}
          开头的行会被忽略。PDF 与 Office 文档请在本地运行
          <code className="mx-1 rounded bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-xs">
            uv run python scripts/import_survey_from_url.py
          </code>
          后把生成的 survey.json 粘贴到下方。
        </p>
        <textarea
          className="mt-4 min-h-32 w-full rounded-lg border border-[var(--control-border)] bg-[var(--surface)] p-3 font-mono text-sm leading-relaxed"
          placeholder={
            "https://forms.office.com/r/xxxxxxxxxx\nhttps://forms.zohopublic.com/xxx/form/yyyyyyyy\nhttps://wj.jiuzhichat.cn/f/xxxxxxxxxx\n# 这一行是备注，不会导入"
          }
          value={urlText}
          disabled={batchRunning}
          onChange={(event) => {
            setUrlText(event.target.value);
            setIssues([]);
            setError(null);
          }}
        />
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-[var(--color-muted)]">
          <span className="inline-flex items-center gap-1">
            <ListChecks className="h-4 w-4" />
            识别到 <span className="font-semibold text-[var(--text-soft)]">{parsedUrls.lines.length}</span> 个链接
          </span>
          {parsedUrls.rejected.length ? (
            <span className="text-[var(--app-danger)]">{parsedUrls.rejected.length} 行格式不合法</span>
          ) : null}
          {parsedUrls.duplicates.length ? <span>{parsedUrls.duplicates.length} 行重复已合并</span> : null}
          {parsedUrls.overflow ? (
            <span className="text-[var(--app-warning)]">{parsedUrls.overflow} 行超出单批上限，请分批导入</span>
          ) : null}
        </div>
        {parsedUrls.rejected.length ? (
          <ul className="mt-2 max-h-40 space-y-1 overflow-auto text-sm text-[var(--app-danger)]">
            {parsedUrls.rejected.map((item) => (
              <li key={`${item.lineNumber}-${item.raw}`}>
                第 {item.lineNumber} 行：{item.raw} — {item.reason}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            className="btn"
            disabled={batchRunning || parsedUrls.lines.length === 0}
            onClick={() => void runBatch("preview")}
          >
            {batchRunning ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
            批量导入并预览
          </button>
          <button
            className="btn"
            disabled={batchRunning || parsedUrls.lines.length === 0}
            onClick={() => void runBatch("create")}
          >
            {batchRunning ? <Loader2 className="h-4 w-4 animate-spin" /> : <FilePlus2 className="h-4 w-4" />}
            批量导入并创建草稿
          </button>
          {batchRunning ? (
            <button
              className="btn"
              onClick={() => {
                batchCancelRef.current = true;
              }}
            >
              <Square className="h-4 w-4" />
              停止
            </button>
          ) : null}
          {batchItems.length && !batchRunning ? (
            <span className="text-sm text-[var(--color-muted)]">
              共 {batchSummary.total} 条：成功 {batchSummary.imported + batchSummary.created} · 失败{" "}
              {batchSummary.failed}
              {batchSummary.created ? ` · 已建草稿 ${batchSummary.created}` : ""}
            </span>
          ) : null}
        </div>

        {batchItems.length ? (
          <ul className="mt-4 divide-y divide-[var(--color-edge)] rounded-lg border border-[var(--color-edge)]">
            {batchItems.map((item, index) => (
              <li key={`${item.url}-${index}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3 text-sm">
                <span className="font-mono text-xs text-[var(--color-muted)]">
                  {String(index + 1).padStart(2, "0")}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={item.url}>
                  {item.raw}
                </span>
                {item.status === "pending" ? <span className="text-[var(--color-muted)]">等待</span> : null}
                {item.status === "importing" ? (
                  <span className="inline-flex items-center gap-1 text-[var(--color-primary)]">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    抓取中
                  </span>
                ) : null}
                {item.status === "creating" ? (
                  <span className="inline-flex items-center gap-1 text-[var(--color-primary)]">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    建草稿中
                  </span>
                ) : null}
                {item.status === "imported" ? (
                  <span className="inline-flex items-center gap-1 text-[var(--app-success)]">
                    <CheckCircle2 className="h-4 w-4" />
                    已解析
                  </span>
                ) : null}
                {item.status === "created" ? (
                  <span className="inline-flex items-center gap-1 text-[var(--app-success)]">
                    <CheckCircle2 className="h-4 w-4" />
                    已建草稿
                  </span>
                ) : null}
                {item.status === "failed" ? (
                  <span className="inline-flex items-center gap-1 text-[var(--app-danger)]">
                    <XCircle className="h-4 w-4" />
                    失败
                  </span>
                ) : null}
                {item.title ? (
                  <span className="w-full truncate text-[var(--text-soft)] sm:w-auto">
                    {item.title}
                    {item.questionCount !== undefined ? `（${item.questionCount} 题）` : ""}
                  </span>
                ) : null}
                {item.error ? <span className="w-full text-[var(--app-danger)]">{item.error}</span> : null}
                {item.content ? (
                  <button className="btn btn-sm" disabled={batchRunning} onClick={() => void openInEditor(item)}>
                    在编辑器预览
                  </button>
                ) : null}
                {item.surveyId ? (
                  <button className="btn btn-sm" onClick={() => navigate(`/surveys/${item.surveyId}/editor`)}>
                    打开问卷 #{item.surveyId}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="card">
        <h2 className="text-lg font-semibold">导入问卷 JSON</h2>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          支持 PDF 转换器（scripts/forms_pdf_to_survey.py）输出的 survey.json，或任意符合统一结构的 JSON。
        </p>
        <textarea
          className="mt-4 min-h-64 w-full rounded-lg border border-[var(--control-border)] bg-[var(--surface)] p-3 font-mono text-sm leading-relaxed"
          placeholder='{"schema_version":1,"survey":{"title":"问卷标题","questions":[...]}}'
          value={content}
          onChange={(event) => {
            setContent(event.target.value);
            setIssues([]);
            setSummary(null);
          }}
        />
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <button
            className="btn"
            disabled={!content.trim()}
            onClick={() => {
              try {
                setContent(JSON.stringify(JSON.parse(content), null, 2));
                setError(null);
              } catch {
                setError("当前内容不是有效 JSON，无法格式化");
              }
            }}
          >
            格式化 JSON
          </button>
          <button
            className="btn"
            disabled={!content.trim()}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(content);
              } catch {
                setError("复制失败，请检查浏览器剪贴板权限");
              }
            }}
          >
            复制 JSON
          </button>
          <button className="btn" disabled={validating || !content.trim()} onClick={() => void validate()}>
            {validating ? (
              "校验中…"
            ) : (
              <>
                <FileSearch className="h-4 w-4" />
                校验并预览
              </>
            )}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={(event) => void pickFile(event.target.files?.[0])}
          />
          <button className="btn" onClick={() => fileInputRef.current?.click()}>
            <FolderOpen className="h-4 w-4" />
            选择 JSON 文件
          </button>
          <select
            className="rounded-lg border border-[var(--control-border)] bg-[var(--surface)] px-3 py-2.5 text-sm sm:flex-none"
            aria-label="报告模板"
            value={templateId}
            onChange={(event) => setTemplateId(event.target.value)}
          >
            <option value="">报告模板：平台默认</option>
            {templates.map((template) => (
              <option key={template.id} value={template.id}>
                {template.name}
              </option>
            ))}
          </select>
        </div>
        {error ? <div className="mt-3 whitespace-pre-wrap text-sm text-[var(--app-danger)]">{error}</div> : null}
        {issues.length ? (
          <div className="mt-3 rounded-lg bg-[color-mix(in_srgb,var(--app-danger)_10%,var(--surface))] p-3 text-sm text-[var(--app-danger)]">
            <div className="font-medium">导入校验失败（{issues.length} 处）</div>
            <ul className="mt-1 max-h-72 list-inside list-disc space-y-1 overflow-auto">
              {issues.map((issue, index) => (
                <li key={index}>
                  {issue.questionNumber ? (
                    <>
                      第 {issue.questionNumber} 题{issue.questionTitle ? `「${issue.questionTitle}」` : ""}
                      {issue.field && issue.field !== "question" ? ` · ${issue.field}` : ""}：
                    </>
                  ) : null}
                  {issue.message}
                  <span className="ml-1 font-mono text-xs text-[var(--app-danger)]">{issue.path}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      {summary ? (
        <section className="card">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-lg font-semibold">{summary.title || "未命名问卷"}</h3>
              {summary.description ? (
                <p className="mt-1 text-sm text-[var(--color-muted)]">{summary.description}</p>
              ) : null}
              {summary.cover ? (
                <img
                  src={summary.cover.url}
                  alt="问卷封面"
                  className="mt-3 aspect-[16/7] w-full max-w-md rounded-xl object-cover"
                />
              ) : null}
              {duplicates.length ? (
                <div className="mt-4 rounded-lg border border-[var(--app-warning)]/30 bg-[color-mix(in_srgb,var(--app-warning)_8%,var(--surface))] p-3 text-sm">
                  <div className="font-medium text-[var(--app-warning)]">发现同名问卷</div>
                  <p className="mt-1 text-[var(--color-muted)]">创建前建议确认是否为重复导入，避免产生两份相同问卷。</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {duplicates.map((item) => (
                      <button key={item.id} className="btn btn-sm" onClick={() => navigate(`/surveys/${item.id}`)}>
                        #{item.id} · {item.title}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {summary.reportTemplateId ? (
                <p className="mt-1 text-sm text-[var(--color-primary)]">
                  报告模板：{summary.reportTemplateName ?? summary.reportTemplateId}
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2 text-sm">
              <span className="rounded-full bg-[color-mix(in_srgb,var(--color-primary)_10%,var(--surface))] px-3 py-1 font-medium text-[var(--color-primary)]">
                {summary.questionCount} 题
              </span>
              <span className="rounded-full bg-[var(--surface-muted)] px-3 py-1 text-[var(--text-soft)]">
                {summary.optionCount} 选项
              </span>
              <span className="rounded-full bg-[var(--surface-muted)] px-3 py-1 text-[var(--text-soft)]">
                {summary.pageCount} 页
              </span>
              <span className="rounded-full bg-[var(--surface-muted)] px-3 py-1 text-[var(--text-soft)]">
                {summary.media.total} 媒体
              </span>
            </div>
          </div>

          {Object.keys(summary.typeCounts).length ? (
            <div className="mt-4">
              <div className="text-sm font-medium text-[var(--color-muted)]">题型分布</div>
              <div className="mt-2 flex flex-wrap gap-2 text-sm">
                {Object.entries(summary.typeCounts).map(([type, count]) => (
                  <span key={type} className="rounded-lg border border-[var(--color-edge)] px-2.5 py-1">
                    {TYPE_LABELS[type] ?? type} <span className="font-semibold">×{count}</span>
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {summary.media.total > 0 ? (
            <div className="mt-4 text-sm text-[var(--color-muted)]">
              问题媒体 {summary.media.question} · 选项媒体 {summary.media.option}
            </div>
          ) : null}

          {summary.warnings.length ? (
            <div className="mt-4 rounded-lg bg-[color-mix(in_srgb,var(--app-warning)_12%,var(--surface))] p-3 text-sm text-[var(--app-warning)]">
              <div className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="h-4 w-4" />
                自动修复警告
              </div>
              <ul className="mt-1 list-inside list-disc space-y-0.5">
                {summary.warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {summary.lowConfidence.length ? (
            <div className="mt-4 rounded-lg bg-[color-mix(in_srgb,var(--app-danger)_10%,var(--surface))] p-3 text-sm text-[var(--app-danger)]">
              <div className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="h-4 w-4" />
                建议重点检查 {summary.lowConfidence.length}+ 道题（低置信度或警告）
              </div>
              <ul className="mt-1 max-h-56 list-inside list-disc space-y-1 overflow-auto">
                {summary.lowConfidence.map((question) => (
                  <li key={question.order}>
                    第 {question.order} 题 · {question.title || "（无标题）"}
                    <span className="ml-1 text-[var(--app-danger)]">
                      （题型 {formatConfidence(question.confidence?.type)} · 必答{" "}
                      {formatConfidence(question.confidence?.required)}）
                    </span>
                    {question.warnings.length ? (
                      <ul className="ml-4 list-disc">
                        {question.warnings.map((warning, index) => (
                          <li key={index} className="text-[var(--app-danger)]">
                            {warning}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="mt-5 flex flex-wrap gap-3">
            <button className="btn" disabled={creating} onClick={() => void createDraft()}>
              {creating ? (
                "创建中…"
              ) : (
                <>
                  <FilePlus2 className="h-4 w-4" />
                  创建草稿并进入编辑器
                </>
              )}
            </button>
            <button className="btn" disabled={creating} onClick={() => setSummary(null)}>
              返回修改
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
