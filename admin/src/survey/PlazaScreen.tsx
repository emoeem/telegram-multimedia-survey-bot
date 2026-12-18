import type { SyntheticEvent } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  ChevronDown,
  EyeOff,
  Flag,
  ImagePlus,
  MessageCircle,
  Pencil,
  PencilLine,
  Send,
  Target,
  TreePine,
  UserRound,
  Users,
  X,
} from "lucide-react";
import { PageHeader } from "./PageHeader";
import { ScreenShell, ThemeAction, usePublicTheme } from "./ScreenShell";
import { EmptyState, EntryRow, ErrorState, LoadingState } from "./PublicPrimitives";
import { closeWebApp } from "./navigation";
import { REPORT_REASON_MAX, validateReportReason } from "./note-chat-actions";
import { useDialogs } from "../components/Dialogs";
import {
  createPlazaPost,
  createPlazaComment,
  fetchPlazaComments,
  fetchPlazaPosts,
  fetchPlazaProfiles,
  fetchPlazaProfile,
  fetchPlazaTopics,
  ownerDisplayName,
  reportPlazaComment,
  reportPlazaPost,
  uploadPlazaImage,
  type PlazaCommentItem,
  type PlazaPostItem,
  type PlazaProfileItem,
  type PlazaTopic,
} from "./plaza-api";
import { submissionTargetFromUrl } from "./submission-target";
import { plazaTabFromSearch, type PlazaTab } from "./plaza-tab";
import { prepareImageForPublish } from "../lib/image-publish";

type Tab = PlazaTab;

const PAGE_SIZE = 10;

/** 举报目标（0096）：帖子与评论共用一个理由弹层，excerpt 只作弹层里引用展示。 */
interface PlazaReportTarget {
  kind: "post" | "comment";
  id: number;
  excerpt: string;
}

function formatDay(iso: string): string {
  return iso.slice(0, 10);
}

const TRIAL_GRADE_CHIP: Record<string, string> = {
  S: "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
  A: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300",
  B: "bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300",
  C: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
};

function TreeHolePost({
  post,
  onSelectTopic,
  onReport,
}: {
  post: PlazaPostItem;
  onSelectTopic: (topic: string) => void;
  onReport: (target: PlazaReportTarget) => void;
}) {
  const [contentExpanded, setContentExpanded] = useState(false);
  const [open, setOpen] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [comments, setComments] = useState<PlazaCommentItem[] | null>(null);
  const [total, setTotal] = useState(post.commentCount);
  const [commentsError, setCommentsError] = useState<string | null>(null);
  const [commentsLoadingMore, setCommentsLoadingMore] = useState(false);
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // Anonymous by default: the API defaults to it too, and a reader who wants to
  // sign a comment can opt in explicitly.
  const [anonymous, setAnonymous] = useState(true);

  const toggleComments = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    setCommentsError(null);
    if (comments === null) {
      try {
        const response = await fetchPlazaComments(post.id);
        setComments(response.items);
        setTotal(response.total);
      } catch (error) {
        setCommentsError(error instanceof Error ? error.message : "评论加载失败");
      }
    }
  };

  const loadMoreComments = async () => {
    if (comments === null || commentsLoadingMore) return;
    setCommentsLoadingMore(true);
    setCommentsError(null);
    try {
      const response = await fetchPlazaComments(post.id, comments.length);
      setComments((current) => [...(current ?? []), ...response.items]);
      setTotal(response.total);
    } catch (error) {
      setCommentsError(error instanceof Error ? error.message : "评论加载失败");
    } finally {
      setCommentsLoadingMore(false);
    }
  };

  const submitComment = async () => {
    const trimmed = content.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setMessage(null);
    setCommentsError(null);
    try {
      const response = await createPlazaComment(post.id, trimmed, anonymous);
      setComments((current) => [...(current ?? []), response.comment]);
      setTotal((current) => current + 1);
      setContent("");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "评论失败");
    } finally {
      setBusy(false);
    }
  };

  const payload = post.kind === "trial" ? post.payload : null;
  const modeLabel = payload?.mode === "hell" ? "地狱" : "普通";
  const personaLabel = payload?.persona === "male" ? "公" : "母";

  return (
    <article className="survey-card p-4">
      {payload ? (
        <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--survey-primary-soft)] px-2.5 py-0.5 text-[11px] font-bold text-[var(--survey-primary)]">
            <Target className="h-3 w-3" aria-hidden="true" />
            挑战晒卡
          </span>
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-black ${TRIAL_GRADE_CHIP[payload.grade] ?? TRIAL_GRADE_CHIP.C}`}
          >
            {payload.grade} 级 · {payload.gradeTitle}
          </span>
          <span className="rounded-full bg-[var(--survey-bg)] px-2.5 py-0.5 text-[11px] text-[var(--survey-muted)]">
            {payload.packName} · {modeLabel} · {personaLabel} · 积分 {payload.score}
          </span>
        </div>
      ) : null}
      {(() => {
        const long = post.content.length > 160 || post.content.split("\n").length > 6;
        return (
          <>
            <p
              className={`whitespace-pre-wrap break-words text-[15px] leading-7 text-[var(--survey-body)] ${
                long && !contentExpanded ? "line-clamp-4" : ""
              }`}
            >
              {post.content}
            </p>
            {long ? (
              <button
                type="button"
                onClick={() => setContentExpanded((value) => !value)}
                className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-[var(--survey-primary)]"
              >
                {contentExpanded ? "收起" : "展开全文"}
                <ChevronDown
                  className={`h-3.5 w-3.5 transition-transform ${contentExpanded ? "rotate-180" : ""}`}
                  aria-hidden="true"
                />
              </button>
            ) : null}
          </>
        );
      })()}
      {post.imageUrl ? (
        <button
          type="button"
          onClick={() => setLightboxUrl(post.imageUrl)}
          className="mt-2.5 block w-full overflow-hidden rounded-[var(--survey-radius)] border border-[var(--survey-card-border)]"
        >
          <img
            src={post.imageUrl}
            alt="树洞配图"
            loading="lazy"
            onError={hideBrokenImage}
            className="max-h-80 w-full bg-[var(--survey-bg)] object-cover"
          />
        </button>
      ) : null}
      {post.topic ? (
        <button
          type="button"
          onClick={() => onSelectTopic(post.topic as string)}
          className="mt-2.5 rounded-full bg-[var(--survey-primary-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--survey-primary)]"
        >
          #{post.topic}#
        </button>
      ) : null}
      <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--survey-card-border)]/60 pt-2.5">
        <p className="min-w-0 truncate text-xs text-[var(--survey-muted)]">
          —— {post.anonymous ? "匿名" : ownerDisplayName(post.owner)} · {formatDay(post.createdAt)}
        </p>
        <div className="flex shrink-0 items-center gap-3">
          <button
            type="button"
            aria-label="举报此帖"
            title="举报"
            onClick={() =>
              onReport({
                kind: "post",
                id: post.id,
                excerpt: post.content.slice(0, 120),
              })
            }
            className="flex items-center gap-1 text-xs font-semibold text-[var(--survey-muted)]"
          >
            <Flag className="h-3.5 w-3.5" aria-hidden="true" />
            举报
          </button>
          <button
            type="button"
            onClick={() => void toggleComments()}
            aria-expanded={open}
            className="flex items-center gap-1 text-xs font-semibold text-[var(--survey-muted)]"
          >
            <MessageCircle className="h-3.5 w-3.5" aria-hidden="true" />
            {total}
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open ? "rotate-180" : ""}`} />
          </button>
        </div>
      </div>

      {open ? (
        <div className="mt-3 space-y-2.5 border-t border-[var(--survey-card-border)]/60 pt-3">
          {commentsError ? <p className="text-xs text-[var(--app-danger)]">{commentsError}</p> : null}
          {comments === null ? (
            <p className="text-xs text-[var(--survey-muted)]">加载评论…</p>
          ) : comments.length === 0 ? (
            <p className="text-xs text-[var(--survey-muted)]">还没有评论，来抢沙发</p>
          ) : (
            comments.map((comment) => (
              <div key={comment.id} className="rounded-xl bg-[var(--survey-bg)] px-3 py-2.5">
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 text-xs font-semibold text-[var(--survey-heading)]">
                    {ownerDisplayName(comment.owner)} · {formatDay(comment.createdAt)}
                  </p>
                  <button
                    type="button"
                    aria-label="举报此评论"
                    title="举报"
                    onClick={() =>
                      onReport({
                        kind: "comment",
                        id: comment.id,
                        excerpt: comment.content.slice(0, 120),
                      })
                    }
                    className="shrink-0 text-[var(--survey-muted)]"
                  >
                    <Flag className="h-3 w-3" aria-hidden="true" />
                  </button>
                </div>
                <p className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-6 text-[var(--survey-body)]">
                  {comment.content}
                </p>
              </div>
            ))
          )}
          {comments !== null && comments.length < total ? (
            <button
              type="button"
              disabled={commentsLoadingMore}
              onClick={() => void loadMoreComments()}
              className="w-full rounded-xl border border-[var(--survey-card-border)] py-2 text-xs font-semibold text-[var(--survey-muted)] disabled:opacity-50"
            >
              {commentsLoadingMore ? "加载中…" : `加载更多评论（${comments.length}/${total}）`}
            </button>
          ) : null}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setAnonymous((current) => !current)}
              aria-pressed={anonymous}
              className={`shrink-0 rounded-full border px-2.5 py-2 text-[11px] font-medium ${
                anonymous
                  ? "border-[var(--survey-primary)] bg-[var(--survey-primary-soft)] text-[var(--survey-primary)]"
                  : "border-[var(--survey-card-border)] text-[var(--survey-muted)]"
              }`}
            >
              <span className="inline-flex items-center gap-1">
                {anonymous ? (
                  <>
                    <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                    匿名
                  </>
                ) : (
                  <>
                    <UserRound className="h-3.5 w-3.5" aria-hidden="true" />
                    署名
                  </>
                )}
              </span>
            </button>
            <input
              value={content}
              maxLength={300}
              onChange={(event) => setContent(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void submitComment();
              }}
              placeholder="写下你的评论（默认匿名，需从 Telegram 打开）"
              className="min-w-0 flex-1 rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-bg)] px-3 py-2 text-[13px] text-[var(--survey-body)] outline-none focus:border-[var(--survey-primary)]"
            />
            <button
              type="button"
              disabled={busy || content.trim().length === 0}
              onClick={() => void submitComment()}
              className="shrink-0 rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] px-4 py-2 text-xs font-bold text-[var(--survey-primary-content)] disabled:opacity-50"
            >
              {busy ? "发送中…" : "发送"}
            </button>
          </div>
          {message ? <p className="text-xs text-[var(--app-danger)]">{message}</p> : null}
        </div>
      ) : null}
      {lightboxUrl ? <ImageLightbox url={lightboxUrl} onClose={() => setLightboxUrl(null)} /> : null}
    </article>
  );
}

function hideBrokenImage(event: SyntheticEvent<HTMLImageElement>): void {
  // 公开页的破图比没有图更糟：媒体过期（410）时直接隐藏占位。
  event.currentTarget.style.display = "none";
}

/** 0 依赖的全屏看图：点击/Esc 关闭，深色遮罩，图片按原比例适配视口。 */
function ImageLightbox({ url, onClose }: { url: string; onClose: () => void }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4" onClick={onClose}>
      <img src={url} alt="查看大图" className="max-h-full max-w-full rounded-lg object-contain" />
      <button
        type="button"
        aria-label="关闭大图"
        className="absolute right-4 top-4 grid h-11 w-11 place-items-center rounded-full bg-white/15 text-white"
        onClick={onClose}
      >
        <X className="h-5 w-5" />
      </button>
    </div>
  );
}

function ProfileCard({ profile }: { profile: PlazaProfileItem }) {
  const headingIndex = profile.fields.findIndex((field) => /姓名|名字|昵称|称呼|name/i.test(field.title));
  const headingField = headingIndex >= 0 ? profile.fields[headingIndex] : undefined;
  const detailFields = headingField ? profile.fields.filter((field, index) => index !== headingIndex) : profile.fields;
  const [expanded, setExpanded] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const visibleDetailFields = expanded ? detailFields : detailFields.slice(0, 4);
  const [cover, ...moreImages] = profile.images;

  return (
    <article className="overflow-hidden rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)]">
      {cover ? (
        <button type="button" aria-label="查看大图" onClick={() => setLightboxUrl(cover.url)} className="block w-full">
          <img
            src={cover.url}
            alt="答卷档案照片"
            loading="lazy"
            onError={hideBrokenImage}
            className="max-h-[460px] w-full object-cover"
          />
        </button>
      ) : (
        <div className="grid h-36 place-items-center bg-[var(--survey-card-border)]/40 text-xs text-[var(--survey-muted)]">
          暂无照片
        </div>
      )}
      {moreImages.length > 0 ? (
        <div className="grid grid-cols-2 gap-0.5 border-t border-[var(--survey-card-border)]/60">
          {moreImages.map((image) => (
            <button
              key={image.mediaAssetId}
              type="button"
              aria-label="查看大图"
              onClick={() => setLightboxUrl(image.url)}
              className="block"
            >
              <img
                src={image.url}
                alt="答卷档案照片"
                loading="lazy"
                onError={hideBrokenImage}
                className="h-36 w-full object-cover"
              />
            </button>
          ))}
        </div>
      ) : null}
      <div className="space-y-2.5 px-4 py-4">
        <p className="text-xs font-medium text-[var(--survey-muted)]">
          {ownerDisplayName(profile.owner)} · 发布于 {formatDay(profile.publishedAt ?? profile.createdAt)}
        </p>
        <h2 className="text-2xl font-bold tracking-tight text-[var(--survey-heading)]">
          {headingField?.value ?? ownerDisplayName(profile.owner)}
        </h2>
        {visibleDetailFields.map((field) => (
          <div key={field.questionId} className="flex items-baseline gap-x-3 text-[15px] leading-6">
            <span className="w-20 shrink-0 text-[13px] text-[var(--survey-muted)]">{field.title}</span>
            <span className="min-w-0 whitespace-pre-wrap break-words font-medium text-[var(--survey-body)]">
              {field.value}
            </span>
          </div>
        ))}
        {detailFields.length > 4 ? (
          <button
            type="button"
            className="flex w-full items-center justify-center gap-1 pt-1 text-sm font-medium text-[var(--color-primary)]"
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? "收起详细内容" : `展开全部内容（${detailFields.length} 项）`}
            <ChevronDown className={`h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`} />
          </button>
        ) : null}
        <a
          href={`/plaza/profile/${profile.id}`}
          className="flex w-full items-center justify-center gap-1 rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] py-2 text-[13px] font-semibold text-[var(--survey-primary)]"
        >
          查看答卷档案
          <ArrowRight className="h-4 w-4" />
        </a>
      </div>
      {lightboxUrl ? <ImageLightbox url={lightboxUrl} onClose={() => setLightboxUrl(null)} /> : null}
    </article>
  );
}

interface FeedState<T> {
  items: T[];
  total: number;
  loading: boolean;
  error: string | null;
}

function usePlazaFeed(
  reloadKey: number,
  active: boolean,
  topic: string | null,
): FeedState<PlazaPostItem> & { loadMore: () => void } {
  const [state, setState] = useState<FeedState<PlazaPostItem>>({ items: [], total: 0, loading: true, error: null });

  const load = useCallback(
    async (offset: number, append: boolean) => {
      setState((current) => ({ ...current, loading: true, error: null }));
      try {
        const response = await fetchPlazaPosts(offset, PAGE_SIZE, topic);
        setState((current) => ({
          items: append ? [...current.items, ...response.items] : response.items,
          total: response.total,
          loading: false,
          error: null,
        }));
      } catch (error) {
        setState((current) => ({
          ...current,
          loading: false,
          error: error instanceof Error ? error.message : "加载失败",
        }));
      }
    },
    [topic],
  );

  useEffect(() => {
    // 只拉取当前 tab 的信息流：切到该 tab 时才请求，避免挂载即双倍请求。
    // 话题变化时必须回到第 0 页，"全部" 与某个话题是两份不同的流。
    if (!active) return;
    void load(0, false);
  }, [load, reloadKey, active]);

  return {
    ...state,
    loadMore: () => {
      if (!state.loading && state.items.length < state.total) void load(state.items.length, true);
    },
  };
}

function useProfileFeed(reloadKey: number, active: boolean) {
  const [items, setItems] = useState<PlazaProfileItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [surveyId, setSurveyId] = useState<number | null>(null);
  const [communityGroupUrl, setCommunityGroupUrl] = useState<string | null>(null);
  const [submissionBotUrl, setSubmissionBotUrl] = useState<string | null>(null);

  const load = useCallback(async (offset: number, append: boolean) => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetchPlazaProfiles(offset, PAGE_SIZE);
      setItems((current) => (append ? [...current, ...response.items] : response.items));
      setTotal(response.total);
      setSurveyId(response.surveyId);
      setCommunityGroupUrl(response.communityGroupUrl);
      setSubmissionBotUrl(response.submissionBotUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load(0, false);
  }, [load, reloadKey, active]);

  return {
    items,
    total,
    loading,
    error,
    surveyId,
    communityGroupUrl,
    submissionBotUrl,
    loadMore: () => {
      if (!loading && items.length < total) void load(items.length, true);
    },
  };
}

/** 答卷档案详情页（/plaza/profile/:id）：完整内容 + 大图浏览，可分享直达。 */
function ProfileDetailScreen({ profileId }: { profileId: number }) {
  const [profile, setProfile] = useState<PlazaProfileItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const themeState = usePublicTheme();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchPlazaProfile(profileId)
      .then((response) => {
        if (!cancelled) setProfile(response.profile);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "答卷档案加载失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [profileId, reloadKey]);

  const headingIndex = profile
    ? profile.fields.findIndex((field) => /姓名|名字|昵称|称呼|name/i.test(field.title))
    : -1;
  const headingField = headingIndex >= 0 && profile ? profile.fields[headingIndex] : undefined;
  const restFields =
    profile && headingField ? profile.fields.filter((field, index) => index !== headingIndex) : (profile?.fields ?? []);

  return (
    <ScreenShell themeState={themeState}>
      <PageHeader
        title="答卷档案"
        subtitle={headingField?.value ?? undefined}
        titleIcon={<Users className="h-4 w-4" />}
        backHref="/plaza?tab=profiles"
        backLabel="广场"
        wide={false}
        actions={<ThemeAction themeState={themeState} />}
      />
      <main className="mx-auto max-w-xl px-5 py-5 lg:max-w-3xl">
        {loading ? (
          <LoadingState label="正在加载答卷档案" rows={3} />
        ) : error || !profile ? (
          <ErrorState message={error ?? "该答卷档案不存在或未公开"} onRetry={() => setReloadKey((key) => key + 1)} />
        ) : (
          <article className="overflow-hidden rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)]">
            {profile.images.length > 0 ? (
              <div className="grid gap-0.5 bg-[var(--survey-card-border)]/40">
                {profile.images.map((image, index) => (
                  <button
                    key={image.mediaAssetId}
                    type="button"
                    aria-label="查看大图"
                    onClick={() => setLightboxUrl(image.url)}
                    className="block"
                  >
                    <img
                      src={image.url}
                      alt="答卷档案照片"
                      loading={index === 0 ? "eager" : "lazy"}
                      onError={hideBrokenImage}
                      className={`w-full object-cover ${index === 0 ? "max-h-[520px]" : "h-48"}`}
                    />
                  </button>
                ))}
              </div>
            ) : null}
            <div className="space-y-3 px-5 py-5">
              <p className="text-xs font-medium text-[var(--survey-muted)]">
                {ownerDisplayName(profile.owner)} · 发布于 {formatDay(profile.publishedAt ?? profile.createdAt)}
              </p>
              <h1 className="text-3xl font-black tracking-tight text-[var(--survey-heading)]">
                {headingField?.value ?? ownerDisplayName(profile.owner)}
              </h1>
              {restFields.map((field) => (
                <div
                  key={field.questionId}
                  className="flex items-baseline gap-x-3 border-t border-[var(--survey-card-border)]/60 pt-3 text-[15px] leading-6"
                >
                  <span className="w-24 shrink-0 text-[13px] text-[var(--survey-muted)]">{field.title}</span>
                  <span className="min-w-0 whitespace-pre-wrap break-words font-medium text-[var(--survey-body)]">
                    {field.value}
                  </span>
                </div>
              ))}
              {profile.fields.length === 0 ? (
                <p className="pt-2 text-sm text-[var(--survey-muted)]">这位参与者还没有公开更多内容。</p>
              ) : null}
            </div>
          </article>
        )}
      </main>
      {lightboxUrl ? <ImageLightbox url={lightboxUrl} onClose={() => setLightboxUrl(null)} /> : null}
    </ScreenShell>
  );
}

export function PlazaScreen() {
  // 路由分发必须先于任何 hook：profile 详情页与主广场是两棵组件树，若
  // 在这个早退 return 之后再调用 hooks，「是详情页」与「是广场页」两次
  // 渲染的 hook 数量不同，React 直接抛 #310（rules-of-hooks 违规）。
  const profileRoute = window.location.pathname.match(/^\/plaza\/profile\/(\d+)$/);
  if (profileRoute) {
    return <ProfileDetailScreen profileId={Number(profileRoute[1])} />;
  }
  return <PlazaFeedScreen />;
}

function PlazaFeedScreen() {
  // 默认页签是「树洞」（B5）：广场的定位就是匿名树洞，直开 /plaza 首屏即树洞；
  // 带 tab 参数的直达链接（?tab=profiles / ?tab=treehole）行为不变。
  const [tab, setTab] = useState<Tab>(() => plazaTabFromSearch(window.location.search));
  const [reloadKey, setReloadKey] = useState(0);
  const themeState = usePublicTheme();
  const [composerOpen, setComposerOpen] = useState(false);

  const selectPlazaTab = useCallback((nextTab: Tab) => {
    setTab(nextTab);
    const url = new URL(window.location.href);
    if (nextTab === "treehole") url.searchParams.delete("tab");
    else url.searchParams.set("tab", nextTab);
    window.history.replaceState(null, "", url.toString());
  }, []);

  useEffect(() => {
    const onPop = () => setTab(plazaTabFromSearch(window.location.search));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const [content, setContent] = useState("");
  const [anonymous, setAnonymous] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [composerMessage, setComposerMessage] = useState<string | null>(null);
  // 配图先上传拿到 mediaAssetId，发布时再随帖子提交；预览用本地 object URL。
  const [imageAssetId, setImageAssetId] = useState<number | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [topicInput, setTopicInput] = useState("");
  const [topicFilter, setTopicFilter] = useState<string | null>(null);
  const [topics, setTopics] = useState<PlazaTopic[]>([]);

  // 举报（0096）：帖子与评论共用一个理由弹层；理由必填、≤200 字，与服务端截断同口径。
  const dialogs = useDialogs();
  const [reportTarget, setReportTarget] = useState<PlazaReportTarget | null>(null);
  const [reportReason, setReportReason] = useState("");
  const [reportBusy, setReportBusy] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);

  const posts = usePlazaFeed(reloadKey, tab === "treehole", topicFilter);
  const profiles = useProfileFeed(reloadKey, tab === "profiles");

  useEffect(() => {
    if (tab !== "treehole") return;
    let cancelled = false;
    fetchPlazaTopics()
      .then((response) => {
        if (!cancelled) setTopics(response.topics);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [tab, reloadKey]);

  useEffect(() => {
    if (!composerOpen && !reportTarget) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (reportTarget && !reportBusy) {
        setReportTarget(null);
      } else if (composerOpen && !submitting) {
        setComposerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [composerOpen, reportBusy, reportTarget, submitting]);

  const openComposer = () => {
    setComposerMessage(null);
    setComposerOpen(true);
  };

  const openReport = (target: PlazaReportTarget) => {
    setReportReason("");
    setReportError(null);
    setReportTarget(target);
  };

  const submitReport = async () => {
    if (!reportTarget || reportBusy) return;
    const problem = validateReportReason(reportReason);
    if (problem === "empty") {
      setReportError("请填写举报理由");
      return;
    }
    if (problem === "too_long") {
      setReportError(`理由不超过 ${REPORT_REASON_MAX} 字`);
      return;
    }
    setReportBusy(true);
    setReportError(null);
    try {
      if (reportTarget.kind === "post") {
        await reportPlazaPost(reportTarget.id, reportReason.trim());
      } else {
        await reportPlazaComment(reportTarget.id, reportReason.trim());
      }
      setReportTarget(null);
      setReportReason("");
      dialogs.toast({ message: "已提交举报，我们会尽快复核", variant: "success" });
    } catch (error) {
      setReportError(error instanceof Error ? error.message : "提交失败，请重试");
    } finally {
      setReportBusy(false);
    }
  };

  const selectImage = async (file: File | null) => {
    if (!file) return;
    setComposerMessage(null);
    setImageBusy(true);
    try {
      // 与投稿图、答卷附件、认证卡同一套归一化（最长边 1600 / WebP）。
      // 预览也用压缩后的文件：省一次解码，手机端明显更快。
      const upload = await prepareImageForPublish(file);
      const uploaded = await uploadPlazaImage(upload);
      setImageAssetId(uploaded.mediaAssetId);
      setImagePreview((previous) => {
        if (previous) URL.revokeObjectURL(previous);
        return URL.createObjectURL(upload);
      });
    } catch (error) {
      setComposerMessage(error instanceof Error ? error.message : "图片上传失败");
    } finally {
      setImageBusy(false);
    }
  };

  const clearImage = () => {
    setImageAssetId(null);
    setImagePreview((previous) => {
      if (previous) URL.revokeObjectURL(previous);
      return null;
    });
  };

  const submitPost = async () => {
    if (submitting) return;
    const trimmed = content.trim();
    // 带图可以只配图不写字；不带图仍然要求 5 个字以上。
    if (!imageAssetId && trimmed.length < 5) {
      setComposerMessage("写下至少 5 个字，或者配一张图");
      return;
    }
    setSubmitting(true);
    setComposerMessage(null);
    try {
      await createPlazaPost(trimmed, anonymous, {
        imageAssetId,
        topic: topicInput.trim() || null,
      });
      setComposerOpen(false);
      setContent("");
      setTopicInput("");
      clearImage();
      // 新帖子可能不属于当前筛选的话题，回到「全部」才看得到自己刚发的内容。
      setTopicFilter(null);
      setReloadKey((key) => key + 1);
      setTab("treehole");
    } catch (error) {
      setComposerMessage(error instanceof Error ? error.message : "发布失败");
    } finally {
      setSubmitting(false);
    }
  };

  const activeFeed = tab === "treehole" ? posts : profiles;
  const submissionTarget = submissionTargetFromUrl(profiles.submissionBotUrl);

  return (
    <ScreenShell themeState={themeState}>
      <div className="relative">
        <PageHeader
          helpKey="plaza"
          title="广场"
          subtitle="答卷档案 · 树洞心里话"
          titleIcon={<TreePine className="h-4 w-4" />}
          backHref={null}
          wide
          actions={
            <>
              <ThemeAction themeState={themeState} />
              <button
                type="button"
                aria-label="关闭"
                title="关闭"
                className="survey-icon-btn"
                onClick={() => closeWebApp()}
              >
                <X className="h-4 w-4" />
              </button>
            </>
          }
          tabs={(
            [
              { id: "profiles", label: "答卷档案", icon: Users },
              { id: "treehole", label: "树洞", icon: TreePine },
            ] as const
          ).map((item) => {
            const TabIcon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => selectPlazaTab(item.id)}
                aria-pressed={tab === item.id}
                className={`inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-[var(--survey-button-radius)] border px-3 py-2 text-[13px] font-semibold transition-colors ${
                  tab === item.id
                    ? "border-transparent bg-[var(--survey-primary)] text-[var(--survey-primary-content)]"
                    : "border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] text-[var(--survey-body)]"
                }`}
              >
                <TabIcon className="h-4 w-4" aria-hidden="true" />
                {item.label}
              </button>
            );
          })}
        />

        <main className="mx-auto max-w-xl px-5 pb-28 pt-4 lg:max-w-[1200px]">
          {tab === "treehole" && (topics.length > 0 || topicFilter) ? (
            <div className="mb-3 flex gap-1.5 overflow-x-auto pb-1">
              <button
                type="button"
                onClick={() => setTopicFilter(null)}
                className={`shrink-0 rounded-full border px-3 py-1.5 text-[12px] font-semibold ${
                  topicFilter === null
                    ? "border-transparent bg-[var(--survey-primary)] text-[var(--survey-primary-content)]"
                    : "border-[var(--survey-card-border)] text-[var(--survey-muted)]"
                }`}
              >
                全部
              </button>
              {topics.map((entry) => (
                <button
                  key={entry.topic}
                  type="button"
                  onClick={() => setTopicFilter(entry.topic)}
                  className={`shrink-0 rounded-full border px-3 py-1.5 text-[12px] font-semibold ${
                    topicFilter === entry.topic
                      ? "border-transparent bg-[var(--survey-primary)] text-[var(--survey-primary-content)]"
                      : "border-[var(--survey-card-border)] text-[var(--survey-muted)]"
                  }`}
                >
                  #{entry.topic}# {entry.count}
                </button>
              ))}
            </div>
          ) : null}
          {profiles.communityGroupUrl ? (
            <div className="mb-3">
              <EntryRow
                href={profiles.communityGroupUrl}
                external
                icon={Users}
                title="加入 Telegram 群聊"
                subtitle="认识更多参与者，交流答卷档案和问卷内容"
              />
            </div>
          ) : null}
          {profiles.submissionBotUrl ? (
            <div className="mb-3">
              <EntryRow
                href={profiles.submissionBotUrl}
                external
                icon={Send}
                title={submissionTarget?.kind === "bot" ? "投稿机器人" : "网页投稿"}
                subtitle={`通过 ${submissionTarget?.label ?? ""} 投稿你的内容`}
              />
            </div>
          ) : null}
          {tab === "profiles" && profiles.surveyId !== null ? (
            <a
              href={`/s/${profiles.surveyId}`}
              className="mb-4 flex items-center justify-center gap-2 rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] px-4 py-3 text-sm font-semibold text-[var(--survey-primary-content)] shadow-md"
            >
              <PencilLine className="h-4 w-4" aria-hidden="true" />
              填写答卷档案问卷
            </a>
          ) : null}
          {activeFeed.error ? (
            <ErrorState message={activeFeed.error} onRetry={() => setReloadKey((key) => key + 1)} />
          ) : activeFeed.loading && activeFeed.items.length === 0 ? (
            <LoadingState label="正在加载内容" rows={2} />
          ) : !activeFeed.loading && activeFeed.items.length === 0 ? (
            <EmptyState
              icon={tab === "treehole" ? TreePine : Users}
              title={tab === "treehole" ? "树洞还没有内容" : "答卷档案还没有内容"}
              description={
                tab === "treehole"
                  ? "点击右下角按钮说出第一句心里话（可以匿名）。"
                  : profiles.surveyId
                    ? // 提交页的勾选项旧名在 /s/{id} 答题流程内（本轮硬约束不碰），
                      // 这里不复述旧名，只描述动作本身。
                      "填写一份个人介绍问卷，提交时勾选公开发布，就会出现在这里。"
                    : "还没有人公开答卷档案，先去逛逛树洞吧。"
              }
            />
          ) : tab === "treehole" ? (
            /* M9 社区网格化：≥lg 两列（偏移分页与布局无关，items-start 防拉伸） */
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2 lg:items-start lg:gap-4">
              {posts.items.map((post) => (
                <TreeHolePost key={post.id} post={post} onSelectTopic={setTopicFilter} onReport={openReport} />
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-start">
              {profiles.items.map((profile) => (
                <ProfileCard key={profile.id} profile={profile} />
              ))}
            </div>
          )}

          {activeFeed.items.length < activeFeed.total ? (
            <button
              type="button"
              onClick={activeFeed.loadMore}
              disabled={activeFeed.loading}
              className="mt-4 w-full rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] py-2.5 text-[13px] font-medium text-[var(--survey-body)] disabled:opacity-50"
            >
              {activeFeed.loading ? "加载中…" : `加载更多（${activeFeed.items.length}/${activeFeed.total}）`}
            </button>
          ) : null}
        </main>

        {tab === "treehole" ? (
          <button
            type="button"
            aria-label="投稿树洞"
            onClick={openComposer}
            className="fixed bottom-[calc(env(safe-area-inset-bottom)+84px)] right-5 z-20 inline-flex items-center justify-center gap-2 rounded-full bg-[var(--survey-primary)] p-4 text-sm font-bold text-[var(--survey-primary-content)] shadow-lg transition-[transform,box-shadow] duration-[var(--fx-dur-fast)] ease-[var(--fx-ease)] hover:-translate-y-0.5 hover:shadow-[var(--fx-glow-md)] active:scale-95 lg:bottom-8 lg:right-8 lg:px-5 lg:py-3.5"
          >
            <Pencil className="h-5 w-5 lg:h-4 lg:w-4" aria-hidden="true" />
            <span className="hidden lg:inline">写树洞</span>
          </button>
        ) : null}

        {composerOpen ? (
          <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-5">
            <button
              type="button"
              aria-label="关闭投稿"
              className="absolute inset-0 bg-black/50 backdrop-blur-[2px]"
              onClick={() => setComposerOpen(false)}
            />
            <div
              role="dialog"
              aria-modal="true"
              aria-label="投稿树洞"
              className="relative z-10 w-full rounded-t-3xl border-t border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-5 pb-[calc(env(safe-area-inset-bottom)+20px)] shadow-[0_-12px_40px_-16px_rgba(15,23,42,.3)] sm:max-w-lg sm:rounded-[var(--survey-radius)] sm:border sm:pb-5 sm:shadow-2xl"
            >
              <div className="flex items-center justify-between">
                <span className="text-[15px] font-semibold text-[var(--survey-heading)]">投稿树洞</span>
                <button
                  type="button"
                  className="survey-icon-btn h-8 w-8"
                  aria-label="关闭"
                  onClick={() => setComposerOpen(false)}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <textarea
                value={content}
                onChange={(event) => setContent(event.target.value.slice(0, 500))}
                rows={4}
                autoFocus
                placeholder="写下你想说的话（5-500 字，配图后可以只发图）…"
                className="mt-3 w-full resize-none rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-bg)] p-3 text-sm text-[var(--survey-body)] outline-none focus:border-[var(--survey-primary)]"
              />

              {imagePreview ? (
                <div className="relative mt-2.5 overflow-hidden rounded-[var(--survey-radius)] border border-[var(--survey-card-border)]">
                  <img src={imagePreview} alt="配图预览" className="max-h-52 w-full object-cover" />
                  <button
                    type="button"
                    aria-label="移除配图"
                    onClick={clearImage}
                    className="absolute right-2 top-2 grid h-8 w-8 place-items-center rounded-full bg-black/55 text-white"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              ) : null}

              <div className="mt-2.5 flex items-center gap-2">
                <label
                  className={`flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--survey-card-border)] px-3 py-1.5 text-xs font-medium text-[var(--survey-body)] ${
                    imageBusy ? "opacity-60" : ""
                  }`}
                >
                  <ImagePlus className="h-3.5 w-3.5" />
                  {imageBusy ? "上传中…" : imageAssetId ? "换一张" : "配图"}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/gif"
                    className="hidden"
                    disabled={imageBusy}
                    onChange={(event) => {
                      const file = event.target.files?.[0] ?? null;
                      // 允许重复选择同一个文件：清空 value。
                      event.target.value = "";
                      void selectImage(file);
                    }}
                  />
                </label>
                <input
                  value={topicInput}
                  maxLength={20}
                  onChange={(event) => setTopicInput(event.target.value)}
                  placeholder="#话题#（可选）"
                  className="min-w-0 flex-1 rounded-full border border-[var(--survey-card-border)] bg-[var(--survey-bg)] px-3 py-1.5 text-xs text-[var(--survey-body)] outline-none focus:border-[var(--survey-primary)]"
                />
              </div>
              <div className="mt-2 flex items-center justify-between">
                <div className="flex gap-1.5">
                  {(
                    [
                      { id: true, label: "匿名", icon: EyeOff },
                      { id: false, label: "署名", icon: UserRound },
                    ] as const
                  ).map((option) => {
                    const OptionIcon = option.icon;
                    return (
                      <button
                        key={String(option.id)}
                        type="button"
                        onClick={() => setAnonymous(option.id)}
                        className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium ${
                          anonymous === option.id
                            ? "border-[var(--survey-primary)] bg-[var(--survey-primary-soft)] text-[var(--survey-primary)]"
                            : "border-[var(--survey-card-border)] text-[var(--survey-muted)]"
                        }`}
                      >
                        <OptionIcon className="h-3.5 w-3.5" aria-hidden="true" />
                        {option.label}
                      </button>
                    );
                  })}
                </div>
                <span className="text-[11px] text-[var(--survey-muted)]">{content.trim().length}/500</span>
              </div>
              {composerMessage ? <p className="mt-2 text-xs text-[var(--app-danger)]">{composerMessage}</p> : null}
              <button
                type="button"
                disabled={submitting || imageBusy || (!imageAssetId && content.trim().length < 5)}
                onClick={() => void submitPost()}
                className="mt-3 w-full rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] py-2.5 text-sm font-semibold text-[var(--survey-primary-content)] disabled:opacity-50"
              >
                {submitting ? "发布中…" : "发布到树洞广场"}
              </button>
            </div>
          </div>
        ) : null}

        {/* 举报理由弹层（0096）：必填、≤200 字（与服务端截断口径一致）。 */}
        {reportTarget ? (
          <div
            className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-5"
            role="dialog"
            aria-modal="true"
            aria-label={reportTarget.kind === "post" ? "举报此帖" : "举报此评论"}
            onClick={() => {
              if (!reportBusy) setReportTarget(null);
            }}
          >
            <div
              className="w-full max-w-sm rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-5 shadow-2xl"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-start justify-between">
                <h3 className="text-sm font-bold text-[var(--survey-heading)]">
                  {reportTarget.kind === "post" ? "举报此帖" : "举报此评论"}
                </h3>
                <button
                  type="button"
                  aria-label="关闭举报"
                  className="survey-icon-btn h-8 w-8"
                  disabled={reportBusy}
                  onClick={() => setReportTarget(null)}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              {reportTarget.excerpt ? (
                <p className="mt-2 line-clamp-3 rounded-xl bg-[var(--survey-bg)] px-3 py-2 text-xs leading-5 text-[var(--survey-muted)]">
                  {reportTarget.excerpt}
                </p>
              ) : null}
              <div className="mt-3 flex items-center justify-between">
                <p className="text-xs font-semibold text-[var(--survey-muted)]">举报理由（必填）</p>
                <span className="text-[11px] tabular-nums text-[var(--survey-muted)]">
                  {reportReason.trim().length}/{REPORT_REASON_MAX}
                </span>
              </div>
              <textarea
                value={reportReason}
                rows={3}
                maxLength={REPORT_REASON_MAX}
                onChange={(event) => {
                  setReportReason(event.target.value);
                  setReportError(null);
                }}
                placeholder="说说这条内容的问题…"
                className="mt-1.5 w-full resize-none rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-bg)] p-3 text-sm leading-6 text-[var(--survey-body)] outline-none focus:border-[var(--survey-primary)]"
              />
              {reportError ? <p className="mt-1 text-xs text-[var(--app-danger)]">{reportError}</p> : null}
              <button
                type="button"
                disabled={reportBusy}
                onClick={() => void submitReport()}
                className="mt-3 w-full rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] py-2.5 text-sm font-semibold text-[var(--survey-primary-content)] disabled:opacity-50"
              >
                {reportBusy ? "提交中…" : "提交举报"}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </ScreenShell>
  );
}
