import { describe, expect, it, vi } from "vitest";

import { resolveListCoinPrices } from "../../../src/services/coin/unlock.service";
import { assignCategoryToSurveys } from "../../../src/services/survey-category.service";
import { countPublishedChapters, listChaptersForSeries } from "../../../src/db/repositories/series.repository";
import { handleAdminSurveysWrite } from "../../../src/http/admin/surveys";
import { createSqliteD1, sqliteD1Available } from "../../helpers/sqlite-d1";
import type { Env } from "../../../src/index";

/**
 * D1 单条语句最多 100 个绑定参数。
 *
 * 2026-12-19 线上已发布问卷过 100 份后，公开列表把全部问卷 id 拼进一条
 * `survey_id IN (?,?,…)`，`/api/surveys` 整个 500，问卷首页显示「服务暂时
 * 不可用」。仓储层早就按 90 一批拆 IN 列表，但几处服务层/路由层的批量 SQL
 * 漏了。这里用一个真正强制上限的 D1 桩（better-sqlite3 桩不会报这个错）把
 * 「id 数量过百」钉成回归用例。
 */
const D1_MAX_BOUND_PARAMETERS = 100;
const TOO_MANY_SQL_VARIABLES = "D1_ERROR: too many SQL variables at offset 330: SQLITE_ERROR";

interface RecordedStatement {
  sql: string;
  binds: unknown[];
}

type Responder = (sql: string, binds: unknown[]) => unknown;

/**
 * 记录每条语句及其绑定数；绑定数超过 D1 上限时在 `bind()` 处直接抛错，
 * 与线上报错逐字一致。`all()` / `run()` 的返回值由调用方的 responder 决定：
 * 返回数组即结果行，返回数字即 `meta.changes`。
 */
function makeCappedDb(respond: Responder = () => []) {
  const statements: RecordedStatement[] = [];
  const db = {
    prepare: vi.fn((sql: string) => {
      const record: RecordedStatement = { sql, binds: [] };
      const statement = {
        bind: (...values: unknown[]) => {
          if (values.length > D1_MAX_BOUND_PARAMETERS) throw new Error(TOO_MANY_SQL_VARIABLES);
          record.binds = values;
          return statement;
        },
        first: async () => {
          statements.push(record);
          const rows = respond(record.sql, record.binds);
          return Array.isArray(rows) ? (rows[0] ?? null) : null;
        },
        all: async () => {
          statements.push(record);
          const rows = respond(record.sql, record.binds);
          return { results: Array.isArray(rows) ? rows : [], success: true, meta: {} };
        },
        run: async () => {
          statements.push(record);
          const changes = respond(record.sql, record.binds);
          return { success: true, meta: { changes: typeof changes === "number" ? changes : 0 } };
        },
      };
      return statement;
    }),
    batch: vi.fn(async (items: Array<{ run: () => Promise<unknown> }>) => Promise.all(items.map((item) => item.run()))),
  };
  return { db: db as unknown as D1Database, statements, batch: db.batch };
}

const ids200 = Array.from({ length: 200 }, (_, index) => index + 1);

describe("D1 绑定上限 · 桩本身", () => {
  it("超过 100 个绑定参数时抛出与线上一致的错误", () => {
    const { db } = makeCappedDb();
    const placeholders = ids200.map(() => "?").join(",");
    expect(() => db.prepare(`SELECT 1 WHERE 1 IN (${placeholders})`).bind(...ids200)).toThrow(/too many SQL variables/);
  });
});

describe("D1 绑定上限 · 公开问卷列表定价", () => {
  it("200 份问卷按 90 一批查询，结果合并后不丢", async () => {
    const { db, statements } = makeCappedDb((sql, binds) => {
      const ids = binds.map(Number);
      if (sql.includes("FROM survey_coin_access")) {
        return ids
          .filter((id) => id % 7 === 0)
          .map((id) => ({
            survey_id: id,
            enabled: 1,
            base_price: 10,
            auto_price: id % 14 === 0 ? 1 : 0,
            fixed_price: id % 14 === 0 ? null : 20,
          }));
      }
      if (sql.includes("FROM coin_config")) return [];
      if (sql.includes("FROM survey_responses")) return ids.map((id) => ({ survey_id: id, n: id % 5 }));
      return [];
    });

    const prices = await resolveListCoinPrices(db, ids200);

    expect(prices.size).toBe(28);
    expect(prices.get(7)).toBe(20);
    expect(prices.get(14)).toEqual(expect.any(Number));
    const accessStatements = statements.filter((statement) => statement.sql.includes("FROM survey_coin_access"));
    expect(accessStatements.map((statement) => statement.binds.length)).toEqual([90, 90, 20]);
    const completionStatements = statements.filter((statement) => statement.sql.includes("FROM survey_responses"));
    // 自动定价的是 14 的倍数（14、28、…、196），共 14 份，一批装得下。
    expect(completionStatements.map((statement) => statement.binds.length)).toEqual([14]);
    expect(statements.every((statement) => statement.binds.length <= D1_MAX_BOUND_PARAMETERS)).toBe(true);
  });

  it("没有问卷启用金币解锁时仍然零热度查询", async () => {
    const { db, statements } = makeCappedDb(() => []);
    const prices = await resolveListCoinPrices(db, ids200);
    expect(prices.size).toBe(0);
    expect(statements.map((statement) => statement.binds.length)).toEqual([90, 90, 20]);
  });
});

describe("D1 绑定上限 · 后台批量写", () => {
  it("批量内容分级 200 份：一个 batch 三条 UPDATE，变更数累加", async () => {
    const { db, batch, statements } = makeCappedDb((sql, binds) =>
      sql.includes("UPDATE surveys SET content_rating") ? binds.length - 2 : 0,
    );
    const url = new URL("https://example.com/api/admin/surveys/bulk-rating");
    const response = await handleAdminSurveysWrite(
      new Request(url, { method: "POST" }),
      url,
      { DB: db } as unknown as Env,
      {
        user: { id: 1 },
        isAdmin: true,
        fail: (status: number, code: string, message: string) =>
          Response.json({ ok: false, code, message }, { status }),
        json: (body: unknown) => Response.json(body),
      } as never,
      { ids: ids200, rating: "r18" },
    );

    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({ ok: true, changed: 200 });
    expect(batch).toHaveBeenCalledTimes(1);
    const updates = statements.filter((statement) => statement.sql.includes("UPDATE surveys SET content_rating"));
    expect(updates.map((statement) => statement.binds.length)).toEqual([92, 92, 22]);
  });

  it("批量归类 200 份：一个 batch 三条 UPDATE，变更数累加", async () => {
    const { db, batch, statements } = makeCappedDb((sql, binds) =>
      sql.includes("UPDATE surveys SET category_id") ? binds.length - 2 : 0,
    );

    expect(await assignCategoryToSurveys(db, ids200, 3)).toBe(200);
    expect(batch).toHaveBeenCalledTimes(1);
    const updates = statements.filter((statement) => statement.sql.includes("UPDATE surveys SET category_id"));
    expect(updates.map((statement) => statement.binds.length)).toEqual([92, 92, 22]);
    expect(updates[0]?.binds.slice(0, 2)).toEqual([3, expect.any(String)]);
  });

  it("批量归类 90 份以内仍然只有一条语句", async () => {
    const { db, statements } = makeCappedDb(() => 90);
    expect(await assignCategoryToSurveys(db, ids200.slice(0, 90), null)).toBe(90);
    expect(statements).toHaveLength(1);
    expect(statements[0]?.binds).toHaveLength(92);
  });
});

describe("D1 绑定上限 · 系列章节", () => {
  const chapterRow = (seriesId: number) => ({
    surveyId: seriesId * 10,
    ownerSeriesId: seriesId,
    title: `第 ${seriesId} 章`,
    order: 1,
    status: "published",
    contentRating: null,
    accessCode: null,
    coverMediaId: null,
    publishedAt: null,
  });

  it("200 个系列的章节按批查询并按系列分组", async () => {
    const { db, statements } = makeCappedDb((sql, binds) =>
      sql.includes("FROM surveys s") ? binds.map((id) => chapterRow(Number(id))) : [],
    );

    const grouped = await listChaptersForSeries(db, ids200);

    expect(grouped.size).toBe(200);
    expect(grouped.get(200)?.[0]).toMatchObject({ surveyId: 2000, order: 1, status: "published" });
    expect(statements.map((statement) => statement.binds.length)).toEqual([90, 90, 20]);
  });

  it("200 个系列的章节数按批统计", async () => {
    const { db, statements } = makeCappedDb((sql, binds) =>
      sql.includes("COUNT(*) AS n") ? binds.map((id) => ({ seriesId: Number(id), n: 3 })) : [],
    );

    const counts = await countPublishedChapters(db, ids200);

    expect(counts.size).toBe(200);
    expect(counts.get(1)).toBe(3);
    expect(statements.map((statement) => statement.binds.length)).toEqual([90, 90, 20]);
  });
});

/** 给真 SQLite 桩套上 D1 的绑定上限：SQL 真正执行，但一条语句超过 100 个参数照样报错。 */
function capBinds(real: D1Database): D1Database {
  return {
    prepare: (sql: string) => {
      const statement = real.prepare(sql);
      const bind = statement.bind.bind(statement);
      statement.bind = (...values: unknown[]) => {
        if (values.length > D1_MAX_BOUND_PARAMETERS) throw new Error(TOO_MANY_SQL_VARIABLES);
        return bind(...values);
      };
      return statement;
    },
    batch: (statements: D1PreparedStatement[]) => real.batch(statements),
  } as unknown as D1Database;
}

describe.skipIf(!sqliteD1Available)("D1 绑定上限 · 真 SQL（线上出事时的规模）", () => {
  const schema = `
    CREATE TABLE surveys (
      id INTEGER PRIMARY KEY, title TEXT, status TEXT NOT NULL DEFAULT 'published', deleted_at TEXT,
      content_rating TEXT DEFAULT 'all', category_id INTEGER, series_id INTEGER, series_order INTEGER,
      access_code TEXT, cover_media_id INTEGER, published_at TEXT, updated_at TEXT
    );
    CREATE TABLE survey_coin_access (
      survey_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0,
      base_price INTEGER NOT NULL DEFAULT 0, auto_price INTEGER NOT NULL DEFAULT 0, fixed_price INTEGER
    );
    CREATE TABLE survey_responses (id INTEGER PRIMARY KEY, survey_id INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE coin_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE audit_logs (
      id INTEGER PRIMARY KEY, actor_user_id INTEGER, action TEXT, entity_type TEXT, entity_id TEXT,
      before_json TEXT, after_json TEXT, created_at TEXT
    );
  `;

  /** 5 的倍数免费；其余启用金币解锁，其中偶数走自动定价、奇数固定 20。 */
  async function seed(surveyCount: number): Promise<D1Database> {
    const db = capBinds(createSqliteD1(schema));
    for (let id = 1; id <= surveyCount; id += 1) {
      await db
        .prepare("INSERT INTO surveys (id, title, series_id) VALUES (?, ?, ?)")
        .bind(id, `问卷 ${id}`, (id % 3) + 1)
        .run();
      if (id % 5 !== 0) {
        const auto = id % 2 === 0;
        await db
          .prepare(
            "INSERT INTO survey_coin_access (survey_id, enabled, base_price, auto_price, fixed_price) VALUES (?, 1, 10, ?, ?)",
          )
          .bind(id, auto ? 1 : 0, auto ? null : 20)
          .run();
      }
      for (let round = 0; round < id % 4; round += 1) {
        await db
          .prepare(
            "INSERT INTO survey_responses (survey_id, status, created_at) VALUES (?, 'completed', datetime('now'))",
          )
          .bind(id)
          .run();
      }
    }
    return db;
  }

  it("102 份问卷的列表定价逐批查完，价格与单份语义一致", async () => {
    const db = await seed(102);
    const ids = Array.from({ length: 102 }, (_, index) => index + 1);

    const prices = await resolveListCoinPrices(db, ids);

    expect(prices.size).toBe(82);
    expect(prices.get(1)).toBe(20);
    expect(prices.get(7)).toBe(20);
    expect(prices.get(102)).toEqual(expect.any(Number));
    expect(prices.has(5)).toBe(false);
  });

  it("批量内容分级 102 份：两张批次都落库", async () => {
    const db = await seed(102);
    const ids = Array.from({ length: 102 }, (_, index) => index + 1);
    const url = new URL("https://example.com/api/admin/surveys/bulk-rating");
    const response = await handleAdminSurveysWrite(
      new Request(url, { method: "POST" }),
      url,
      { DB: db } as unknown as Env,
      {
        user: { id: 1 },
        isAdmin: true,
        fail: (status: number, code: string, message: string) =>
          Response.json({ ok: false, code, message }, { status }),
        json: (body: unknown) => Response.json(body),
      } as never,
      { ids, rating: "r18" },
    );

    expect(await response?.json()).toMatchObject({ ok: true, changed: 102 });
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM surveys WHERE content_rating = 'r18'")
      .first<{ n: number }>();
    expect(Number(row?.n)).toBe(102);
  });

  it("批量归类 102 份：两张批次都落库", async () => {
    const db = await seed(102);
    const ids = Array.from({ length: 102 }, (_, index) => index + 1);

    expect(await assignCategoryToSurveys(db, ids, 7)).toBe(102);

    const row = await db.prepare("SELECT COUNT(*) AS n FROM surveys WHERE category_id = 7").first<{ n: number }>();
    expect(Number(row?.n)).toBe(102);
  });

  it("102 个系列的章节与计数跨批次合并", async () => {
    const db = await seed(102);
    const seriesIds = Array.from({ length: 102 }, (_, index) => index + 1);

    const grouped = await listChaptersForSeries(db, seriesIds);
    const counts = await countPublishedChapters(db, seriesIds);

    expect(grouped.size).toBe(3);
    expect([...grouped.values()].reduce((total, chapters) => total + chapters.length, 0)).toBe(102);
    expect(counts.size).toBe(3);
    expect([...counts.values()].reduce((total, n) => total + n, 0)).toBe(102);
  });
});
