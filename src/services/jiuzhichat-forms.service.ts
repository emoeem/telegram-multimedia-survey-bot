import type { QuestionType } from "../db/schema";
import type {
  SurveyCondition,
  SurveyMedia,
  SurveyOption,
  SurveyPage,
  SurveyQuestion,
  UnifiedSurveyImport,
} from "../survey/schema";
import { cleanImportText, dedupeStrings } from "./text-cleaner";

/**
 * 问卷工坊（jiuzhichat）import for the admin web app.
 *
 * A public fill link (https://wj.jiuzhichat.cn/f/<id>) is a server-rendered
 * page that inlines the whole form definition as JSON in <head>:
 *
 *   window.__FORM_SCHEMA__ = { questions: [...], theme_color, cover, ... };
 *   window.__FORM_META__   = { title, description };
 *
 * so the Worker fetches the page once and reads the definition straight out of
 * the HTML — no login and no private API involved. Every item is
 * `{ id, type, title, description, required, options: string[], logic? }`:
 * `section` items are group headings (imported as pages) and `logic.jump` is
 * "选这个选项就跳到某题 / 某分组" (imported as option jump rules).
 *
 * Same contract as the Zoho / Microsoft Forms importers: `fetch…SurveyJson(url)`
 * returns standard survey.json text and the shared /api/admin/imports/from-url
 * pipeline validates and saves it.
 */

export const JIUZHICHAT_HOSTS = new Set(["wj.jiuzhichat.cn"]);

const MAX_HTML_BYTES = 8 * 1024 * 1024;
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36";
const SCHEMA_MARKER = "window.__FORM_SCHEMA__";
const META_MARKER = "window.__FORM_META__";
const CHOICE_TYPES = new Set<QuestionType>(["single", "multiple", "yes_no", "rating"]);
const YES_NO_OPTIONS = ["是", "否"];
const RATING_DEFAULT = 5;
const RATING_MIN = 2;
const RATING_MAX = 10;
/** The rating scale is a plain number on the question; its key name varies by form, so try the usual suspects. */
const RATING_SCALE_KEYS = ["max", "scale", "count", "stars", "star_count", "scale_count", "max_count", "max_value"];
/** Jump targets that mean "end the survey" — this platform has no equivalent jump. */
const END_TARGETS = new Set(["end", "submit", "finish", "formend", "endofform"]);

/** Question types the fill page actually renders; anything else imports as text with a warning. */
const QUESTION_TYPE_MAP: Record<string, QuestionType> = {
  single_choice: "single",
  multi_choice: "multiple",
  short_text: "text",
  long_text: "long_text",
  number: "number",
  rating: "rating",
  date: "date",
  image_upload: "image",
};

export class JiuzhichatImportError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "JiuzhichatImportError";
    this.code = code;
  }
}

export function isJiuzhichatUrl(url: string): boolean {
  try {
    return JIUZHICHAT_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

type RawRecord = Record<string, unknown>;

export interface JiuzhichatPage {
  schema: RawRecord;
  meta: RawRecord;
}

type ConvertedQuestion = SurveyQuestion & { warnings?: string[] };

function isRecord(value: unknown): value is RawRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value: unknown): string {
  return cleanImportText(value);
}

function httpUrlOf(value: unknown): string | undefined {
  const candidate = isRecord(value) ? value["url"] : value;
  return typeof candidate === "string" && /^https?:\/\//i.test(candidate) ? candidate.trim() : undefined;
}

/** Case/whitespace-insensitive key so a jump value still matches its option after minor editing on the source side. */
function matchKey(value: unknown): string {
  return String(value ?? "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * End index (inclusive) of the JSON value opening at `start`, or -1 when the
 * page ends before the value is closed. Strings and escapes are skipped so a
 * brace inside a question title never ends the value early.
 */
function scanJsonEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * Reads the object assigned to `window.<marker>` in an inline script. The page
 * also *reads* `window.__FORM_SCHEMA__` later in its own code, so only a real
 * assignment (`marker = {`) counts. The value is parsed with JSON.parse — never
 * evaluated — and script-embedded JSON is not HTML-unescaped.
 */
function extractAssignedJson(html: string, marker: string, label: string): RawRecord | undefined {
  let from = 0;
  while (from <= html.length) {
    const markerIndex = html.indexOf(marker, from);
    if (markerIndex < 0) return undefined;
    from = markerIndex + marker.length;
    const equals = html.indexOf("=", markerIndex + marker.length);
    if (equals < 0 || html.slice(markerIndex + marker.length, equals).trim() !== "") continue;
    let start = equals + 1;
    while (start < html.length && /\s/.test(html[start]!)) start += 1;
    const opener = html[start];
    if (opener !== "{" && opener !== "[") continue;
    const end = scanJsonEnd(html, start);
    if (end < 0) throw new JiuzhichatImportError("JIUZHICHAT_PARSE_FAILED", `${label}不完整。`);
    try {
      const parsed = JSON.parse(html.slice(start, end + 1)) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      // Fall through: an unparsable definition is reported below.
    }
    throw new JiuzhichatImportError("JIUZHICHAT_PARSE_FAILED", `${label}不是有效 JSON。`);
  }
  return undefined;
}

export function extractJiuzhichatPage(html: string): JiuzhichatPage {
  const schema = extractAssignedJson(html, SCHEMA_MARKER, "问卷工坊页面中的问卷定义");
  if (!schema || !Array.isArray(schema["questions"])) {
    throw new JiuzhichatImportError(
      "JIUZHICHAT_PARSE_FAILED",
      "未在问卷工坊页面中找到问卷定义：链接可能不是公开填写链接（/f/…），或问卷已关闭、需要登录后填写。",
    );
  }
  return { schema, meta: extractAssignedJson(html, META_MARKER, "问卷工坊页面中的问卷信息") ?? {} };
}

function optionLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return dedupeStrings(
    raw.flatMap((option) => {
      const label = cleanText(isRecord(option) ? (option["label"] ?? option["text"] ?? option["value"]) : option);
      return label ? [label] : [];
    }),
  );
}

function ratingScale(raw: RawRecord): number {
  for (const key of RATING_SCALE_KEYS) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
      return Math.min(RATING_MAX, Math.max(RATING_MIN, Math.floor(value)));
    }
  }
  return RATING_DEFAULT;
}

function questionMedia(raw: RawRecord, id: string): SurveyMedia[] {
  const media: SurveyMedia[] = [];
  const collect = (value: unknown, type: "photo" | "video"): void => {
    for (const item of Array.isArray(value) ? value : value ? [value] : []) {
      const url = httpUrlOf(item);
      if (!url) continue;
      const caption = cleanText(isRecord(item) ? item["caption"] : undefined);
      media.push({
        id: `${id}_media_${media.length + 1}`,
        type,
        source: "url",
        url,
        ...(caption ? { caption } : {}),
      });
    }
  };
  collect(raw["images"] ?? raw["image"], "photo");
  collect(raw["videos"] ?? raw["video"], "video");
  return media;
}

function uniqueId(candidate: unknown, fallback: string, used: Set<string>): string {
  const base = (typeof candidate === "string" && candidate.trim()) || fallback;
  let id = base;
  for (let suffix = 2; used.has(id); suffix += 1) id = `${base}_${suffix}`;
  used.add(id);
  return id;
}

interface ConvertedEntry {
  question: ConvertedQuestion;
  raw: RawRecord;
  /** Source option label -> imported option id; jump values are matched against it. */
  optionIdByLabel: Map<string, string>;
}

function convertQuestion(raw: RawRecord, index: number, pageId: string, usedIds: Set<string>): ConvertedEntry {
  const id = uniqueId(raw["id"], `q_${index + 1}`, usedIds);
  const title = cleanText(raw["title"]) || `问题${index + 1}`;
  const sourceType = typeof raw["type"] === "string" ? raw["type"].trim().toLowerCase() : "";
  const mappedType = sourceType ? QUESTION_TYPE_MAP[sourceType] : undefined;
  const warnings: string[] = [];
  let type: QuestionType = mappedType ?? "long_text";
  if (!mappedType) warnings.push(`未识别的题型 ${sourceType || "（空）"}，已按文本题导入`);

  // A rating without explicit labels is a 1..N scale (the source always emits `options: []` for it).
  const explicitLabels = optionLabels(raw["options"]);
  const labels =
    type === "rating" && explicitLabels.length === 0
      ? Array.from({ length: ratingScale(raw) }, (_, item) => String(item + 1))
      : explicitLabels;
  let options: SurveyOption[] = labels.map((label, item) => ({
    id: `${id}_o${item + 1}`,
    label,
    value: label,
    order: item + 1,
  }));
  const optionIdByLabel = new Map(labels.map((label, item) => [matchKey(label), `${id}_o${item + 1}`]));
  let description = cleanText(raw["description"]);

  if (CHOICE_TYPES.has(type) && options.length < 2) {
    if (options.length === 1) {
      // The source uses a lone checkbox/radio as an acknowledgement item. A
      // yes/no question keeps it one tap; the original wording stays visible.
      const original = options[0]!.label;
      type = "yes_no";
      options = YES_NO_OPTIONS.map((label, item) => ({
        id: `${id}_o${item + 1}`,
        label,
        value: label,
        order: item + 1,
      }));
      optionIdByLabel.set(matchKey(original), options[0]!.id);
      description = description ? `${description}\n\n原选项：${original}` : `原选项：${original}`;
      warnings.push("只有一个选项，已转换为是否题（是 / 否），原选项已写入题干说明");
    } else {
      type = "text";
      options = [];
      warnings.push("未解析到选项，已按文本题导入");
    }
  }

  const question: ConvertedQuestion = {
    id,
    type,
    title,
    ...(description ? { description } : {}),
    required: raw["required"] === true,
    order: index + 1,
    page_id: pageId,
    options,
    media: questionMedia(raw, id),
  };
  if (warnings.length) question.warnings = warnings;
  return { question, raw, optionIdByLabel };
}

/**
 * `logic.jump: [{ value, to }]` → option jump rules on the question. Only
 * mappings that reference an option of THIS question and a later question are
 * converted; end-of-form targets, backward targets (the engine only jumps
 * forward) and unknown shapes are reported as import warnings instead of being
 * dropped silently.
 */
function convertLogic(
  entry: ConvertedEntry,
  questions: ConvertedQuestion[],
  firstQuestionAfter: Map<string, number>,
): void {
  const { question, raw, optionIdByLabel } = entry;
  const logic = raw["logic"];
  if (!isRecord(logic)) return;
  const orderOf = new Map(questions.map((candidate) => [candidate.id, candidate.order - 1]));
  const warnings = new Set<string>(question.warnings ?? []);
  const rules: NonNullable<SurveyCondition["rules"]> = [];
  let unmappable = 0;
  let backward = 0;
  let unknownChoices = 0;

  for (const item of Array.isArray(logic["jump"]) ? logic["jump"] : []) {
    const [value, target] = Array.isArray(item) ? item : isRecord(item) ? [item["value"], item["to"]] : [];
    const optionId =
      typeof value === "number" ? question.options[Math.floor(value) - 1]?.id : optionIdByLabel.get(matchKey(value));
    if (!optionId) {
      unknownChoices += 1;
      continue;
    }
    const targetKey = typeof target === "string" ? target.trim() : "";
    // A section id means "continue at the first question of that group"; a
    // trailing group therefore has nowhere to land.
    const targetOrder = END_TARGETS.has(targetKey.toLowerCase())
      ? undefined
      : (orderOf.get(targetKey) ?? firstQuestionAfter.get(targetKey));
    if (targetOrder === undefined || targetOrder >= questions.length) {
      unmappable += 1;
      continue;
    }
    if (targetOrder <= question.order - 1) {
      backward += 1;
      continue;
    }
    rules.push({ optionId, targetQuestionId: questions[targetOrder]!.id });
  }

  if (rules.length) question.condition = { kind: "option_equals", rules };
  const ends = Array.isArray(logic["end"]) ? logic["end"].length : 0;
  const others = Object.keys(logic).filter((key) => key !== "jump" && key !== "end" && Boolean(logic[key])).length;
  if (ends) warnings.add(`有 ${ends} 处「选中即结束」逻辑，本系统不支持，已忽略，请在编辑器中手动检查`);
  if (others) warnings.add(`有 ${others} 处高级逻辑（如按答案显示题目），本系统不支持，已忽略`);
  if (unmappable) warnings.add(`跳转逻辑中有 ${unmappable} 处目标无法自动映射（如跳到结尾或不存在的题目），已忽略`);
  if (backward) warnings.add(`跳转逻辑中有 ${backward} 处跳回之前题目的设置，本系统仅支持向后跳转，已忽略`);
  if (unknownChoices) warnings.add(`跳转逻辑中有 ${unknownChoices} 处引用了无法对应的选项，已忽略`);
  if (warnings.size) question.warnings = [...warnings];
}

export function jiuzhichatToSurvey(page: JiuzhichatPage): UnifiedSurveyImport {
  const items = Array.isArray(page.schema["questions"]) ? (page.schema["questions"] as unknown[]) : [];
  const surveyWarnings = new Set<string>();
  const pages: SurveyPage[] = [];
  const entries: ConvertedEntry[] = [];
  const firstQuestionAfter = new Map<string, number>();
  const questionCountByPage = new Map<string, number>();
  const usedQuestionIds = new Set<string>();
  const usedPageIds = new Set<string>();
  let currentPageId: string | null = null;

  for (const item of items) {
    const raw = isRecord(item) ? item : {};
    if (typeof raw["type"] === "string" && raw["type"].trim().toLowerCase() === "section") {
      const pageId = uniqueId(raw["id"], `section_${pages.length + 1}`, usedPageIds);
      const pageTitle = cleanText(raw["title"]);
      const pageDescription = cleanText(raw["description"]);
      pages.push({
        id: pageId,
        order: pages.length + 1,
        ...(pageTitle ? { title: pageTitle } : {}),
        ...(pageDescription ? { description: pageDescription } : {}),
      });
      firstQuestionAfter.set(pageId, entries.length);
      currentPageId = pageId;
      continue;
    }
    // Questions ahead of the first section land on an untitled leading page.
    if (!currentPageId) {
      currentPageId = uniqueId("page_1", "page_1", usedPageIds);
      pages.push({ id: currentPageId, order: pages.length + 1 });
    }
    const entry = convertQuestion(raw, entries.length, currentPageId, usedQuestionIds);
    entries.push(entry);
    questionCountByPage.set(currentPageId, (questionCountByPage.get(currentPageId) ?? 0) + 1);
  }
  if (!entries.length) {
    throw new JiuzhichatImportError("JIUZHICHAT_PARSE_FAILED", "问卷工坊问卷中没有可导入的题目。");
  }
  const questions = entries.map((entry) => entry.question);

  // Sections with no questions (back-to-back or trailing groups) never render, so they do not become empty pages.
  const keptPages = pages
    .filter((page) => (questionCountByPage.get(page.id) ?? 0) > 0)
    .map((page, index) => ({ ...page, order: index + 1 }));

  for (const entry of entries) convertLogic(entry, questions, firstQuestionAfter);

  const title = cleanText(page.meta["title"]) || cleanText(page.schema["title"]) || "导入的问卷";
  const description = cleanText(page.meta["description"]);
  const coverUrl = httpUrlOf(page.schema["cover_image"]) ?? httpUrlOf(page.schema["background_image"]);
  const cover: SurveyMedia | null = coverUrl ? { id: "cover", type: "photo", source: "url", url: coverUrl } : null;

  const closedReason = cleanText(page.meta["closed_reason"]) || cleanText(page.schema["closed_reason"]);
  if (closedReason) surveyWarnings.add(`原问卷已关闭填写（${closedReason}），仅导入题目结构`);
  if (typeof page.schema["response_limit"] === "number") {
    surveyWarnings.add(
      `原问卷限制了总填写份数（${page.schema["response_limit"]} 份），本系统按每人填写次数限制，未导入`,
    );
  }
  if (page.schema["score_bands"] || page.schema["score_feedback"]) {
    surveyWarnings.add("原问卷带评分结果页（按分数区间给出反馈），本系统不支持，已忽略");
  }
  const allWarnings = questions.flatMap((question) => question.warnings ?? []);
  // Survey-level notes have no other place to surface in the import preview, so they ride on the first question.
  if (surveyWarnings.size) {
    const first = questions[0]!;
    first.warnings = [...surveyWarnings, ...(first.warnings ?? [])];
  }

  return {
    schema_version: 1,
    survey: {
      title,
      ...(description ? { description } : {}),
      ...(cover ? { cover } : {}),
      pages: keptPages,
      questions,
      settings: {
        anonymous: false,
        allow_multiple: false,
        max_responses: 1,
        shuffle_questions: false,
        shuffle_options: false,
        show_progress: true,
        allow_back: true,
        allow_resume: true,
      },
      metadata: { source: "jiuzhichat_forms", warnings: [...surveyWarnings, ...allWarnings] },
    },
  };
}

async function readResponseText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return response.text();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > MAX_HTML_BYTES) {
        throw new JiuzhichatImportError("DOCUMENT_TOO_LARGE", "问卷工坊页面超过 8MB，无法导入。");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * The form host sits behind a cross-border CDN that intermittently answers 530
 * with an empty body (measured from the Workers edge: 2 of 11 requests), so
 * transient server errors and dropped connections get a couple of retries
 * inside the same overall deadline.
 */
const MAX_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [600, 1200];

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

async function fetchPage(url: string, signal: AbortSignal): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        redirect: "follow",
        headers: { Accept: "text/html", "User-Agent": USER_AGENT },
        signal,
      });
      if (response.status < 500 || attempt >= MAX_ATTEMPTS) return response;
      await response.body?.cancel();
    } catch (error) {
      if (signal.aborted || attempt >= MAX_ATTEMPTS) throw error;
    }
    await pause(RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)]!, signal);
  }
}

/** Fetch a public 问卷工坊 fill link and return the standard survey.json text. */
export async function fetchJiuzhichatSurveyJson(url: string, timeoutMs = 25_000): Promise<string> {
  if (!isJiuzhichatUrl(url)) {
    throw new JiuzhichatImportError("INVALID_URL", "请输入问卷工坊的公开填写链接（https://wj.jiuzhichat.cn/f/…）。");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchPage(url, controller.signal);
    if (!isJiuzhichatUrl(response.url)) {
      throw new JiuzhichatImportError("INVALID_REDIRECT", "问卷工坊链接重定向到了不受支持的域名。");
    }
    if (response.status === 401 || response.status === 403) {
      throw new JiuzhichatImportError("DOCUMENT_REQUIRES_AUTH", "该问卷工坊问卷需要登录或不是公开问卷。");
    }
    if (response.status === 404) throw new JiuzhichatImportError("HTTP_404", "问卷工坊链接返回 404，可能已失效。");
    if (!response.ok) {
      throw new JiuzhichatImportError("DOWNLOAD_FAILED", `问卷工坊页面请求失败（HTTP ${response.status}）。`);
    }
    const html = await readResponseText(response);
    return JSON.stringify(jiuzhichatToSurvey(extractJiuzhichatPage(html)));
  } catch (error) {
    if (error instanceof JiuzhichatImportError) throw error;
    if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
      throw new JiuzhichatImportError("NETWORK_ERROR", "获取问卷工坊问卷超时。");
    }
    throw new JiuzhichatImportError("NETWORK_ERROR", "获取问卷工坊问卷失败，请稍后重试。");
  } finally {
    clearTimeout(timer);
  }
}
