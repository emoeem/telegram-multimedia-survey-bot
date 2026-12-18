import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JiuzhichatImportError,
  extractJiuzhichatPage,
  fetchJiuzhichatSurveyJson,
  isJiuzhichatUrl,
  jiuzhichatToSurvey,
} from "../../../src/services/jiuzhichat-forms.service";
import { parseImportedSurvey } from "../../../src/services/import.service";
import type { SurveyQuestion, UnifiedSurveyImport } from "../../../src/survey/schema";

const SAMPLE_URL = "https://wj.jiuzhichat.cn/f/6CIvXQoP";

/** Same shape as the real fill page: both globals are inlined in one <head> script. */
function buildPage(schema: unknown, meta: unknown = { title: "测试问卷", description: "问卷简介" }, tail = ""): string {
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8" /><title>填写问卷</title>',
    `<script>window.__FORM_SCHEMA__=${JSON.stringify(schema)};window.__FORM_META__=${JSON.stringify(meta)};</script></head>`,
    '<body><div id="fillRoot"></div>',
    "<script>(function () { var schema = window.__FORM_SCHEMA__; if (!schema) return; })();</script>",
    tail,
    "</body></html>",
  ].join("");
}

function surveyOf(
  questions: unknown[],
  extra: Record<string, unknown> = {},
  meta: unknown = undefined,
): UnifiedSurveyImport {
  return jiuzhichatToSurvey(extractJiuzhichatPage(buildPage({ questions, ...extra }, meta)));
}

/** Parser notes ride on the question outside the unified schema; the import pipeline reads them back. */
function warningsOf(question: SurveyQuestion): string[] | undefined {
  return (question as { warnings?: string[] }).warnings;
}

/** A Response that reports a final URL, like the one fetch() returns after redirects. */
function responseWithUrl(body: string, status = 200, url = SAMPLE_URL): Response {
  const response = new Response(body, { status });
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function mockFetch(result: { url?: string; status?: number; body?: string; error?: Error }) {
  const fetchMock = vi.fn();
  if (result.error) fetchMock.mockRejectedValue(result.error);
  else {
    fetchMock.mockImplementation(async () =>
      responseWithUrl(result.body ?? "", result.status ?? 200, result.url ?? SAMPLE_URL),
    );
  }
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("jiuzhichat importer · URL recognition", () => {
  it("accepts only the public form host", () => {
    expect(isJiuzhichatUrl(SAMPLE_URL)).toBe(true);
    expect(isJiuzhichatUrl("http://WJ.JIUZHICHAT.CN/f/abc/")).toBe(true);
    expect(isJiuzhichatUrl("https://jiuzhichat.cn/f/abc")).toBe(false);
    expect(isJiuzhichatUrl("https://wj.jiuzhichat.cn.example.com/f/abc")).toBe(false);
    expect(isJiuzhichatUrl("https://forms.zohopublic.com/x/form/y")).toBe(false);
    expect(isJiuzhichatUrl("not a url")).toBe(false);
  });
});

describe("jiuzhichat importer · page extraction", () => {
  it("reads the inlined schema and meta without evaluating the script", () => {
    const page = extractJiuzhichatPage(
      buildPage({
        questions: [{ id: "q_1", type: "short_text", title: 'he said "a { b }" \\ ok', required: true, options: [] }],
      }),
    );
    expect(page.schema.questions).toHaveLength(1);
    expect(page.meta).toEqual({ title: "测试问卷", description: "问卷简介" });
  });

  it("ignores pages that only read the global without a definition", () => {
    expect(() =>
      extractJiuzhichatPage("<html><body><script>var schema = window.__FORM_SCHEMA__;</script></body></html>"),
    ).toThrowError(expect.objectContaining({ code: "JIUZHICHAT_PARSE_FAILED" }));
    expect(() => extractJiuzhichatPage("<html></html>")).toThrowError(JiuzhichatImportError);
  });

  it("rejects a definition that is not valid JSON", () => {
    const html = '<html><head><script>window.__FORM_SCHEMA__={"questions":[{];};</script></head></html>';
    expect(() => extractJiuzhichatPage(html)).toThrowError(
      expect.objectContaining({ code: "JIUZHICHAT_PARSE_FAILED" }),
    );
  });

  it("rejects a schema without questions", () => {
    const html = buildPage({ theme_color: "#514ac9" });
    expect(() => extractJiuzhichatPage(html)).toThrowError(/未在问卷工坊页面中找到问卷定义/);
  });
});

describe("jiuzhichat importer · conversion", () => {
  it("turns sections into pages and keeps leading questions on an untitled page", () => {
    const survey = surveyOf([
      { id: "q_1", type: "short_text", title: "开头题", required: true, options: [] },
      { id: "sec_a", type: "section", title: "分组甲", description: "甲的说明", required: false, options: [] },
      { id: "q_2", type: "short_text", title: "第二题", required: false, options: [] },
      { id: "sec_b", type: "section", title: "空分组", description: "", required: false, options: [] },
      { id: "sec_c", type: "section", title: "分组丙", description: "", required: false, options: [] },
      { id: "q_3", type: "long_text", title: "第三题", required: true, options: [] },
      { id: "sec_d", type: "section", title: "末尾空分组", description: "", required: false, options: [] },
    ]);

    expect(survey.survey.pages).toEqual([
      { id: "page_1", order: 1 },
      { id: "sec_a", order: 2, title: "分组甲", description: "甲的说明" },
      { id: "sec_c", order: 3, title: "分组丙" },
    ]);
    expect(survey.survey.questions.map((question) => [question.id, question.page_id])).toEqual([
      ["q_1", "page_1"],
      ["q_2", "sec_a"],
      ["q_3", "sec_c"],
    ]);
    expect(survey.survey.questions[0]).toMatchObject({ title: "开头题", required: true });
  });

  it("maps every question type the fill page renders and degrades unknown ones to text", () => {
    const survey = surveyOf(
      [
        ["single_choice", "单选"],
        ["multi_choice", "多选"],
        ["short_text", "短文本"],
        ["long_text", "长文本"],
        ["number", "数字"],
        ["rating", "评分"],
        ["date", "日期"],
        ["image_upload", "图片上传"],
        ["signature", "手写签名"],
      ].map(([type, title], index) => ({
        id: `q_${index + 1}`,
        type,
        title,
        required: index % 2 === 0,
        options: ["single_choice", "multi_choice"].includes(String(type)) ? ["甲", "乙"] : [],
      })),
    );

    expect(survey.survey.questions.map((question) => question.type)).toEqual([
      "single",
      "multiple",
      "text",
      "long_text",
      "number",
      "rating",
      "date",
      "image",
      "long_text",
    ]);
    expect(survey.survey.questions[0]?.options.map((option) => [option.id, option.label, option.order])).toEqual([
      ["q_1_o1", "甲", 1],
      ["q_1_o2", "乙", 2],
    ]);
    expect(warningsOf(survey.survey.questions[8]!)).toContain("未识别的题型 signature，已按文本题导入");
    expect(survey.survey.metadata?.warnings).toContain("未识别的题型 signature，已按文本题导入");
  });

  it("builds rating scales from the question and clamps them", () => {
    const survey = surveyOf([
      { id: "a", type: "rating", title: "七分", required: false, options: [], max: 7 },
      { id: "b", type: "rating", title: "缺省", required: false, options: [] },
      { id: "c", type: "rating", title: "过大", required: false, options: [], star_count: 99 },
    ]);
    expect(survey.survey.questions.map((question) => question.options.length)).toEqual([7, 5, 10]);
    expect(survey.survey.questions[0]?.options[6]?.label).toBe("7");
  });

  it("keeps a lone acknowledgement option answerable as a yes/no question", () => {
    const survey = surveyOf([
      {
        id: "q_1",
        type: "multi_choice",
        title: "我已阅读上述规则",
        description: "请确认",
        required: true,
        options: ["我已阅读并同意"],
      },
      { id: "q_2", type: "single_choice", title: "没有选项", required: false, options: [] },
    ]);

    expect(survey.survey.questions[0]).toMatchObject({ type: "yes_no", required: true });
    expect(survey.survey.questions[0]?.options.map((option) => option.label)).toEqual(["是", "否"]);
    expect(survey.survey.questions[0]?.description).toBe("请确认\n\n原选项：我已阅读并同意");
    expect(warningsOf(survey.survey.questions[0]!)).toContain(
      "只有一个选项，已转换为是否题（是 / 否），原选项已写入题干说明",
    );
    expect(survey.survey.questions[1]).toMatchObject({ type: "text", options: [] });
    expect(warningsOf(survey.survey.questions[1]!)).toContain("未解析到选项，已按文本题导入");
  });

  it("converts jump logic into forward-only option rules and reports the rest", () => {
    const survey = surveyOf([
      {
        id: "q_a",
        type: "single_choice",
        title: "带跳转的题",
        required: true,
        options: ["甲", "乙", "丙", "丁"],
        logic: {
          jump: [
            { value: "甲", to: "q_c" },
            { value: "乙", to: "sec_2" },
            { value: "丙", to: "q_a" },
            { value: "丁", to: "end" },
          ],
          end: ["丙"],
        },
      },
      { id: "q_b", type: "short_text", title: "中间题", required: false, options: [] },
      { id: "q_c", type: "short_text", title: "目标题", required: false, options: [] },
      { id: "sec_2", type: "section", title: "第二组", required: false, options: [] },
      { id: "q_d", type: "short_text", title: "组内首题", required: false, options: [] },
    ]);

    expect(survey.survey.questions[0]?.condition).toEqual({
      kind: "option_equals",
      rules: [
        { optionId: "q_a_o1", targetQuestionId: "q_c" },
        { optionId: "q_a_o2", targetQuestionId: "q_d" },
      ],
    });
    expect(warningsOf(survey.survey.questions[0]!)).toEqual([
      "有 1 处「选中即结束」逻辑，本系统不支持，已忽略，请在编辑器中手动检查",
      "跳转逻辑中有 1 处目标无法自动映射（如跳到结尾或不存在的题目），已忽略",
      "跳转逻辑中有 1 处跳回之前题目的设置，本系统仅支持向后跳转，已忽略",
    ]);
    expect(survey.survey.questions[1]?.condition).toBeUndefined();
  });

  it("drops jumps that cannot be matched to an option or a landing question", () => {
    const survey = surveyOf([
      {
        id: "q_a",
        type: "single_choice",
        title: "来源",
        required: false,
        options: ["甲"],
        logic: { jump: [{ value: "不存在", to: "q_b" }], show: [{ to: "q_b" }] },
      },
      {
        id: "q_b",
        type: "long_text",
        title: "文本跳转",
        required: false,
        options: [],
        logic: { jump: [{ value: "任意", to: "sec_tail" }] },
      },
      { id: "sec_tail", type: "section", title: "结尾分组", required: false, options: [] },
    ]);

    expect(survey.survey.questions[0]?.condition).toBeUndefined();
    expect(warningsOf(survey.survey.questions[0]!)).toContain("跳转逻辑中有 1 处引用了无法对应的选项，已忽略");
    expect(warningsOf(survey.survey.questions[0]!)).toContain(
      "有 1 处高级逻辑（如按答案显示题目），本系统不支持，已忽略",
    );
    expect(warningsOf(survey.survey.questions[1]!)).toContain("跳转逻辑中有 1 处引用了无法对应的选项，已忽略");
  });

  it("carries the title, cover and survey-level notes", () => {
    const survey = surveyOf(
      [
        {
          id: "q_1",
          type: "short_text",
          title: "唯一题",
          required: true,
          options: [],
          images: ["https://img.example.com/a.png", "javascript:alert(1)"],
        },
      ],
      {
        closed_reason: "已满员",
        response_limit: 100,
        score_bands: [{ min: 0 }],
        cover_image: "https://img.example.com/cover.jpg",
      },
      { title: "问卷工坊标题", description: "" },
    );

    expect(survey.survey.title).toBe("问卷工坊标题");
    expect(survey.survey.description).toBeUndefined();
    expect(survey.survey.cover).toEqual({
      id: "cover",
      type: "photo",
      source: "url",
      url: "https://img.example.com/cover.jpg",
    });
    expect(survey.survey.questions[0]?.media).toEqual([
      { id: "q_1_media_1", type: "photo", source: "url", url: "https://img.example.com/a.png" },
    ]);
    expect(warningsOf(survey.survey.questions[0]!)).toEqual([
      "原问卷已关闭填写（已满员），仅导入题目结构",
      "原问卷限制了总填写份数（100 份），本系统按每人填写次数限制，未导入",
      "原问卷带评分结果页（按分数区间给出反馈），本系统不支持，已忽略",
    ]);
  });

  it("falls back to a generic title and rejects a form without questions", () => {
    const survey = surveyOf(
      [{ id: "q_1", type: "short_text", title: "题", required: false, options: [] }],
      {},
      {
        title: "",
        description: "",
      },
    );
    expect(survey.survey.title).toBe("导入的问卷");
    expect(() =>
      surveyOf([{ id: "sec", type: "section", title: "只有分组", required: false, options: [] }]),
    ).toThrowError(/没有可导入的题目/);
  });

  it("mirrors the layout of a real 112-item form and passes the shared import pipeline", () => {
    const singleChoice = new Set([1, 6, 42, 64, 75, 79, 80, 85]);
    const shortText = new Set([2, 3, 4, 5, 16, 17, 22, 23, 28, 34, 35, 36, 37, 50, 51, 53, 72, 101, 102, 103]);
    const longText = new Set([
      11, 21, 24, 25, 26, 27, 30, 32, 33, 38, 40, 43, 44, 45, 46, 47, 48, 49, 52, 59, 69, 70, 77, 81, 87, 94, 95, 104,
    ]);
    const loneOption = new Set([64, 73, 74, 79, 80, 85, 100]);
    const sectionStarts: Record<number, string> = {
      1: "sec_intro",
      2: "sec_1",
      22: "sec_2",
      52: "sec_3",
      53: "sec_4",
      75: "sec_5",
      87: "sec_6",
      96: "sec_7",
    };
    const items: Array<Record<string, unknown>> = [];
    for (let number = 1; number <= 104; number += 1) {
      const section = sectionStarts[number];
      if (section)
        items.push({
          id: section,
          type: "section",
          title: `分组 ${section}`,
          description: "说明",
          required: false,
          options: [],
        });
      const type = singleChoice.has(number)
        ? "single_choice"
        : shortText.has(number)
          ? "short_text"
          : longText.has(number)
            ? "long_text"
            : "multi_choice";
      const options = Array.from(
        { length: loneOption.has(number) ? 1 : (number % 4) + 2 },
        (_, option) => `选项 ${number}-${option + 1}`,
      );
      items.push({
        id: `q_${number}`,
        type,
        title: `${number}. 第 ${number} 题`,
        description: "",
        required: number !== 11,
        options: ["single_choice", "multi_choice"].includes(type) ? options : [],
        ...(number === 75
          ? {
              logic: {
                jump: [
                  { value: options[0], to: "q_76" },
                  { value: options[1], to: "sec_7" },
                ],
              },
            }
          : {}),
      });
    }

    const survey = surveyOf(items, { theme_color: "#514ac9", cover: true });
    expect(items).toHaveLength(112);
    expect(survey.survey.pages.map((page) => page.id)).toEqual([
      "sec_intro",
      "sec_1",
      "sec_2",
      "sec_3",
      "sec_4",
      "sec_5",
      "sec_6",
      "sec_7",
    ]);
    const typeCounts = survey.survey.questions.reduce<Record<string, number>>((counts, question) => {
      counts[question.type] = (counts[question.type] ?? 0) + 1;
      return counts;
    }, {});
    expect(typeCounts).toEqual({ single: 4, yes_no: 7, text: 20, long_text: 28, multiple: 45 });
    const branching = survey.survey.questions.filter((question) => question.condition);
    expect(branching).toHaveLength(1);
    expect(branching[0]?.condition).toEqual({
      kind: "option_equals",
      rules: [
        { optionId: "q_75_o1", targetQuestionId: "q_76" },
        { optionId: "q_75_o2", targetQuestionId: "q_96" },
      ],
    });

    const imported = parseImportedSurvey(JSON.stringify(survey));
    expect(imported.title).toBe("测试问卷");
    expect(imported.pages).toHaveLength(8);
    expect(imported.questions).toHaveLength(104);
    expect(imported.questions[74]?.condition).toEqual({
      kind: "option_equals",
      rules: [
        { optionId: "q_75_o1", targetQuestionId: "q_76" },
        { optionId: "q_75_o2", targetQuestionId: "q_96" },
      ],
    });
  });
});

describe("jiuzhichat importer · fetching", () => {
  const pageHtml = buildPage({
    questions: [
      { id: "sec_1", type: "section", title: "第一组", description: "", required: false, options: [] },
      {
        id: "q_1",
        type: "single_choice",
        title: "单选",
        required: true,
        options: ["甲", "乙"],
        logic: { jump: [{ value: "乙", to: "q_2" }] },
      },
      { id: "q_2", type: "short_text", title: "文本", required: false, options: [] },
    ],
  });

  it("returns standard survey.json that the import pipeline accepts", async () => {
    const fetchMock = mockFetch({ body: pageHtml });
    const content = await fetchJiuzhichatSurveyJson(SAMPLE_URL);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe(SAMPLE_URL);
    expect((init.headers as Record<string, string>)["User-Agent"]).toContain("Mozilla/5.0");

    const imported = parseImportedSurvey(content);
    expect(imported.title).toBe("测试问卷");
    expect(imported.pages).toEqual([{ id: "sec_1", title: "第一组" }]);
    expect(imported.questions.map((question) => [question.type, question.title, question.pageId])).toEqual([
      ["single", "单选", "sec_1"],
      ["text", "文本", "sec_1"],
    ]);
    expect(imported.questions[0]?.condition).toEqual({
      kind: "option_equals",
      rules: [{ optionId: "q_1_o2", targetQuestionId: "q_2" }],
    });
  });

  it("refuses other hosts before touching the network", async () => {
    const fetchMock = mockFetch({ body: pageHtml });
    await expect(fetchJiuzhichatSurveyJson("https://example.com/f/6CIvXQoP")).rejects.toMatchObject({
      code: "INVALID_URL",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [404, "HTTP_404"],
    [403, "DOCUMENT_REQUIRES_AUTH"],
    [410, "DOWNLOAD_FAILED"],
  ])("maps HTTP %i to a stable error code without retrying", async (status, code) => {
    const fetchMock = mockFetch({ status, body: "" });
    await expect(fetchJiuzhichatSurveyJson(SAMPLE_URL)).rejects.toMatchObject({ code });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a transient server error before giving up", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => responseWithUrl("error code: 530", 530))
      .mockImplementationOnce(async () => responseWithUrl("error code: 530", 530))
      .mockImplementationOnce(async () => responseWithUrl(pageHtml));
    vi.stubGlobal("fetch", fetchMock);

    const pending = fetchJiuzhichatSurveyJson(SAMPLE_URL);
    const settled = expect(pending).resolves.toContain('"questions"');
    await vi.runAllTimersAsync();
    await settled;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("gives up after three attempts of a persistent server error", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch({ status: 530, body: "" });

    const pending = fetchJiuzhichatSurveyJson(SAMPLE_URL);
    const settled = expect(pending).rejects.toMatchObject({ code: "DOWNLOAD_FAILED" });
    await vi.runAllTimersAsync();
    await settled;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("refuses a redirect that leaves the form host", async () => {
    mockFetch({ url: "https://example.com/f/6CIvXQoP", body: pageHtml });
    await expect(fetchJiuzhichatSurveyJson(SAMPLE_URL)).rejects.toMatchObject({ code: "INVALID_REDIRECT" });
  });

  it("retries dropped connections, then surfaces NETWORK_ERROR", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch({ error: new TypeError("connection reset") });

    const pending = fetchJiuzhichatSurveyJson(SAMPLE_URL);
    const settled = expect(pending).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    await vi.runAllTimersAsync();
    await settled;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("stops retrying once the overall deadline passes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      ),
    );
    await expect(fetchJiuzhichatSurveyJson(SAMPLE_URL, 10)).rejects.toMatchObject({ code: "NETWORK_ERROR" });
  });

  it("reports a page without an inlined definition", async () => {
    mockFetch({ body: "<html><body>问卷已关闭</body></html>" });
    await expect(fetchJiuzhichatSurveyJson(SAMPLE_URL)).rejects.toMatchObject({ code: "JIUZHICHAT_PARSE_FAILED" });
  });
});
