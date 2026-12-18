import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Coins,
  Dices,
  Gamepad2,
  House,
  Luggage,
  Medal,
  Megaphone,
  Palette,
  ScrollText,
  Send,
  Settings,
  Shield,
  Sparkles,
  Swords,
  Ticket,
  TriangleAlert,
  Trophy,
  X,
  Zap,
} from "lucide-react";
import { safeCopy } from "./clipboard";
import {
  ackAdultPackLocally,
  isAdultPackAckedLocally,
  TRIAL_ADULT_CONFIRM_LABEL,
  trialAdultNoticeLines,
} from "./trial-adult-ack";
import { fetchGameTypes } from "./game-room-client";
import { gameEntryHref, type GameTypeInfo } from "./game-lobby-logic";
import { vibrateSuccess, vibrateFail, vibrateLight, notify, requestNotificationPermission } from "./haptics";
import { useDialogs } from "../components/Dialogs";
import {
  loadGlobalPreset,
  saveGlobalPreset,
  themeBackgroundStyle,
  themeCssVars,
  ThemePickerSheet,
  useResolvedPreset,
} from "./theme-ui";
import { createTrialShare } from "./plaza-api";
import { submissionTargetFromUrl } from "./submission-target";
import { BottomNav } from "./BottomNav";
import { HelpButton } from "./help-button";
import { closeWebApp } from "./navigation";
import { PluginGamePlay } from "./PluginGamePlay";
import {
  fetchTrialActiveRun,
  fetchTrialGameTypeLeaderboard,
  fetchTrialHistory,
  fetchTrialLeaderboard,
  fetchTrialMe,
  fetchTrialPacks,
  confirmTrialShop,
  rerollTrialCoins,
  sendTrialAction,
  startTrialRun,
  TRIAL_SHOP_CONFIG,
  type TrialGrade,
  type TrialGameType,
  type TrialGradeCopy,
  type TrialHistoryItem,
  type TrialLeaderboardEntry,
  type TrialMode,
  type TrialPack,
  type TrialPersona,
  type TrialRun,
  type TrialRunStatus,
  type TrialShopEconomy,
  type TrialTask,
} from "./trial-api";
import type { UnlockedAchievement } from "./api";
import type { GameRunView } from "../../../src/game-plugin/types";

const PERSONA_OPTIONS: { id: TrialPersona; label: string; hint: string }[] = [
  { id: "male", label: "公", hint: "任务按公向文案抽取" },
  { id: "female", label: "母", hint: "任务按母向文案抽取" },
];

const MODE_OPTIONS: { id: TrialMode; label: string; hint: string }[] = [
  { id: "normal", label: "普通", hint: "标准楼层，按部就班" },
  { id: "hell", label: "地狱", hint: "更多楼层，混入惩罚任务" },
];

const GRADE_STYLE: Record<TrialGrade, { ring: string; badge: string }> = {
  S: {
    ring: "from-amber-300 to-yellow-600",
    badge: "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
  },
  A: {
    ring: "from-emerald-300 to-teal-600",
    badge: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300",
  },
  B: {
    ring: "from-sky-300 to-indigo-600",
    badge: "bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300",
  },
  C: {
    ring: "from-slate-300 to-slate-500",
    badge: "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
  },
};

type HomeTab = "home" | "runs" | "board";
// 0106 门禁下沉：页级 18+ 门（原 "gate" 整页拦截）已移除，首页包卡直接渲染；
// adult 包改为「包卡徽标 + 按包确认弹层」，ack 语义见 trial-adult-ack.ts。
type Screen = "home" | "shop" | "run" | "done" | "plugin";

/** 插件玩法局在首页「进行中」卡片的挂点：run 是摘要 + 开局/恢复时的当帧视图。 */
type ActivePluginRun = { run: TrialRun; view: GameRunView };
/** 插件玩法宿主屏的挂点：交给 PluginGamePlay 的最小身份信息。 */
type PluginPlayTarget = { packId: number; pluginId: string; title: string };

/** 榜单视角：单包榜（默认）或玩法总榜（该玩法全部任务包合并计分）。 */
type BoardScope = { packId: number } | { gameType: string; label: string };
type BoardEntry = TrialLeaderboardEntry & { packId?: number };

const SHOP_PRICES: Record<string, number> = Object.fromEntries(
  TRIAL_SHOP_CONFIG.items.map((item) => [item.kind, item.price]),
);

function formatDayTime(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isNaN(date.getTime())) {
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return iso.slice(0, 16).replace("T", " ");
}

function statusLabel(status: TrialRunStatus): string {
  if (status === "completed") return "已通关";
  if (status === "abandoned") return "已放弃";
  return "进行中";
}

function personaLabel(persona: TrialPersona): string {
  return persona === "male" ? "公" : "母";
}

function modeLabel(mode: TrialMode): string {
  return mode === "hell" ? "地狱" : "普通";
}

export function TrialScreen() {
  // 0106 门禁下沉：页级 18+ 门移除，首屏直接进首页（无整页拦截）。
  const [screen, setScreen] = useState<Screen>("home");
  const [activeTab, setActiveTab] = useState<HomeTab>("home");
  const [packs, setPacks] = useState<TrialPack[] | null>(null);
  const [gameTypes, setGameTypes] = useState<TrialGameType[]>([]);
  const [submissionBotUrl, setSubmissionBotUrl] = useState<string | null>(null);
  const [shopEconomy, setShopEconomy] = useState<TrialShopEconomy | null>(null);
  const [packsError, setPacksError] = useState<string | null>(null);
  const [persona, setPersona] = useState<TrialPersona | null>(null);
  const [mode, setMode] = useState<TrialMode>("normal");
  const [packId, setPackId] = useState<number | null>(null);
  const [expandedPackId, setExpandedPackId] = useState<number | null>(null);
  const [startFloor, setStartFloor] = useState("1");
  const [starting, setStarting] = useState(false);
  const [shopQty, setShopQty] = useState({ skipTickets: 0, boosters: 0, shields: 0 });
  const [shopBusy, setShopBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [activeRun, setActiveRun] = useState<TrialRun | null>(null);
  const [activeTask, setActiveTask] = useState<TrialTask | null>(null);
  const [activeLoading, setActiveLoading] = useState(true);
  const [busyActive, setBusyActive] = useState(false);
  // 插件玩法（game_type 非 tower）的局：服务端返回 {run(摘要), view}，
  // 与爬塔的 run(完整字段) 不同型，走独立的挂点与屏，绝不塞进爬塔渲染。
  const [activePlugin, setActivePlugin] = useState<ActivePluginRun | null>(null);
  const [pluginPlay, setPluginPlay] = useState<PluginPlayTarget | null>(null);
  const [pluginFinished, setPluginFinished] = useState(false);

  const [run, setRun] = useState<TrialRun | null>(null);
  const [task, setTask] = useState<TrialTask | null>(null);
  const [acting, setActing] = useState(false);
  const [earnedFlash, setEarnedFlash] = useState<string | null>(null);

  const [settlement, setSettlement] = useState<{
    grade: TrialGrade;
    copy: TrialGradeCopy;
    run: TrialRun;
    newAchievements?: UnlockedAchievement[];
  } | null>(null);
  const lastConfigRef = useRef<{ packId: number; persona: TrialPersona; mode: TrialMode; startFloor: number } | null>(
    null,
  );

  const [history, setHistory] = useState<TrialHistoryItem[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [boardPackId, setBoardPackId] = useState<number | null>(null);
  const [boardScope, setBoardScope] = useState<BoardScope | null>(null);
  const [boardMode, setBoardMode] = useState<TrialMode>("normal");
  const [boardEntries, setBoardEntries] = useState<BoardEntry[] | null>(null);
  const [boardLoading, setBoardLoading] = useState(false);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [sharedPostId, setSharedPostId] = useState<number | null>(null);
  const [themePreset, setThemePreset] = useState<string | null>(() => loadGlobalPreset());
  const [themePickerOpen, setThemePickerOpen] = useState(false);
  const [me, setMe] = useState<{ telegram: boolean; isAdmin: boolean } | null>(null);
  // 联机对战入口卡的数据源：GET /api/game/types（已注册玩法）。null = 拉取
  // 失败/未升级部署，回退到静态五子棋入口卡（入口在任何部署下都不消失）。
  const [gameEntries, setGameEntries] = useState<GameTypeInfo[] | null>(null);
  const [warningAckId, setWarningAckId] = useState<number | null>(null);
  // 0106 包级 18+：待确认 ack 的包（null = 无弹层）；确认后续跑被暂挂的开局
  // （pendingStart 存配置，避免把 ack 流程塞进 startGame 的回调）。
  const [adultAckPack, setAdultAckPack] = useState<TrialPack | null>(null);
  const pendingStartRef = useRef<{ packId: number; persona: TrialPersona; mode: TrialMode; startFloor: number } | null>(
    null,
  );

  const { confirm, toast } = useDialogs();

  const resolvedPreset = useResolvedPreset(themePreset);
  const themeVars = useMemo(() => {
    const theme = resolvedPreset ? { preset: resolvedPreset } : null;
    return { vars: themeCssVars(theme), background: themeBackgroundStyle(theme) };
  }, [resolvedPreset]);

  // 文案跟随配置的投稿入口：可能是机器人，也可能是一个网页（本部署配的是 /submit）。
  const submissionTarget = useMemo(() => submissionTargetFromUrl(submissionBotUrl), [submissionBotUrl]);

  useEffect(() => {
    let cancelled = false;
    void fetchTrialMe()
      .then((me) => {
        if (!cancelled) setMe(me);
      })
      .catch(() => {
        // Role info is non-critical: hide management shortcuts on failure.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 联机对战入口卡读已注册玩法列表：失败不报错（非关键数据），置 null 走静态回退。
  useEffect(() => {
    let cancelled = false;
    void fetchGameTypes().then((result) => {
      if (!cancelled) setGameEntries(result.ok ? result.data : null);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setWarningAckId(null);
  }, [task?.id]);

  const selectTheme = (preset: string | null) => {
    setThemePreset(preset);
    saveGlobalPreset(preset);
  };

  const refreshHome = useCallback(async () => {
    setActiveLoading(true);
    try {
      const response = await fetchTrialActiveRun();
      setActiveRun(response.run);
      setActiveTask(response.task);
      // 有 view 即插件局（爬塔局不带 view）；此时 run 是摘要，没有 phase 等爬塔字段。
      setActivePlugin(response.run && response.view ? { run: response.run, view: response.view } : null);
    } catch {
      setActiveRun(null);
      setActiveTask(null);
      setActivePlugin(null);
    } finally {
      setActiveLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetchTrialPacks();
        if (cancelled) return;
        setPacks(response.packs);
        setGameTypes(response.gameTypes ?? []);
        setSubmissionBotUrl(response.submissionBotUrl);
        setShopEconomy(response.shop ?? null);
        if (response.packs.length > 0) {
          setPackId((current) => current ?? response.packs[0]?.id ?? null);
        }
      } catch (error) {
        if (!cancelled) setPacksError(error instanceof Error ? error.message : "小游戏加载失败");
      }
    })();
    void refreshHome();
    return () => {
      cancelled = true;
    };
  }, [refreshHome]);

  const selectedPack = packs?.find((pack) => pack.id === packId) ?? null;
  // 服务端 normalizeGameType 保证非 tower 的 game_type 一定是已注册插件。
  const selectedPackIsPlugin = selectedPack !== null && selectedPack.gameType !== "tower";
  // 小游戏区按玩法分组：组顺序跟 packs 顺序（服务端已按 sort_order 排好），
  // 组标题取注册表的玩法名，未来新增玩法自动多一组。
  const packGroups = useMemo(() => {
    if (!packs) return [];
    const groups: { type: string; label: string; description: string; packs: TrialPack[] }[] = [];
    for (const pack of packs) {
      const meta = gameTypes.find((gt) => gt.id === pack.gameType);
      const label = pack.gameLabel || meta?.label || pack.gameType;
      let group = groups.find((g) => g.type === pack.gameType);
      if (!group) {
        group = { type: pack.gameType, label, description: meta?.description ?? "", packs: [] };
        groups.push(group);
      }
      group.packs.push(pack);
    }
    return groups;
  }, [packs, gameTypes]);
  const floorCount = selectedPack ? (mode === "hell" ? selectedPack.hellFloors : selectedPack.normalFloors) : 0;
  const floorOptions = Array.from({ length: floorCount }, (_, index) => index + 1);
  const normalizedStartFloor = Math.min(Math.max(Number(startFloor) || 1, 1), Math.max(floorCount, 1));

  const goHome = useCallback(() => {
    setScreen("home");
    setNotice(null);
    void refreshHome();
  }, [refreshHome]);

  const startGame = async (config?: { packId: number; persona: TrialPersona; mode: TrialMode; startFloor: number }) => {
    const effective = config ?? {
      packId: packId ?? selectedPack?.id ?? 0,
      persona: persona ?? "male",
      mode,
      startFloor: normalizedStartFloor,
    };
    if (!effective.packId) {
      setNotice("请先选择一个小游戏包");
      return;
    }
    if (!persona && !config) {
      setNotice("请选择你的身份（公 / 母）");
      return;
    }
    // 服务端 normalizeGameType 保证 game_type 非 tower 即已注册插件。
    const targetPack = packs?.find((pack) => pack.id === effective.packId) ?? null;
    const isPluginPack = targetPack !== null && targetPack.gameType !== "tower";
    // 0106 包级 18+ 第一道闸（客户端）：未 ack 的 adult 包先弹按包确认弹层，
    // 不发起开局请求；确认记录走包级键（键含 pack id，绝不回写全局键）。
    if (targetPack?.adult && !isAdultPackAckedLocally(effective.packId)) {
      pendingStartRef.current = effective;
      setAdultAckPack(targetPack);
      return;
    }
    setStarting(true);
    setNotice(null);
    void requestNotificationPermission();
    try {
      const response = await startTrialRun({
        packId: effective.packId,
        persona: effective.persona,
        mode: effective.mode,
        startingFloor: effective.startFloor,
        // 0106 包级 18+ 第二道闸（服务端请求参数确认）：adult 包显式携带，
        // 能走到这里说明本地包级键已 ack（第一道闸放行）。
        ...(targetPack?.adult ? { adultAck: true } : {}),
      });
      lastConfigRef.current = effective;
      if (isPluginPack) {
        // 插件玩法没有开局商店与楼层语义：直接进插件宿主屏（PluginGamePlay
        // 自带 18+ 门禁与进行中恢复），绝不把摘要 run 当爬塔渲染。
        setPluginPlay({ packId: effective.packId, pluginId: targetPack.gameType, title: targetPack.name });
        setPluginFinished(false);
        setScreen("plugin");
        return;
      }
      setRun(response.run);
      setTask(response.task);
      setEarnedFlash(null);
      setShopQty({ skipTickets: 0, boosters: 0, shields: 0 });
      setScreen(response.run.phase === "shop" ? "shop" : "run");
    } catch (error) {
      const message = error instanceof Error ? error.message : "开局失败";
      // 0106 451 自愈：本地包级键缺失而服务端认定 adult（管理员刚把包标成
      // 18+、首页包列表还是旧数据），直接弹按包确认弹层——确认后 pendingStart
      // 续跑开局，用户不用手动重试。
      if ((error as Error & { code?: string })?.code === "adult_ack_required" && targetPack) {
        pendingStartRef.current = effective;
        setAdultAckPack(targetPack);
        return;
      }
      if (message.includes("进行中")) {
        try {
          const active = await fetchTrialActiveRun();
          if (active.run) {
            // 撞上 run_active 恢复的可能是别的玩法（插件局），先分型再进屏。
            if (active.view) {
              setActivePlugin({ run: active.run, view: active.view });
              setPluginPlay({
                packId: active.run.packId,
                pluginId: active.run.plugin ?? "",
                title: active.run.packName,
              });
              setPluginFinished(false);
              setScreen("plugin");
              return;
            }
            lastConfigRef.current = {
              packId: active.run.packId,
              persona: active.run.persona,
              mode: active.run.mode,
              startFloor: active.run.startingFloor ?? 1,
            };
            setRun(active.run);
            setTask(active.task);
            setShopQty({ skipTickets: 0, boosters: 0, shields: 0 });
            setScreen(active.run.phase === "shop" ? "shop" : "run");
            return;
          }
        } catch {
          // fall through to the error banner below
        }
      }
      setNotice(message);
    } finally {
      setStarting(false);
    }
  };

  // 0106 包级 ack 确认（语义①，绝不回写全局键 trialAdultAgreement:v1——回写
  // 会立即废掉包级粒度）：先落本地包级键再续跑被暂挂的开局。服务端没有 ack
  // 偏好存储（请求参数确认语义，见 trial-adult-ack.ts 头注释③），无「写失败
  // 死状态」问题；下次开局如撞 451 会由 catch 里的自愈分支重弹确认。
  const confirmAdultAck = () => {
    const pack = adultAckPack;
    const effective = pendingStartRef.current;
    setAdultAckPack(null);
    pendingStartRef.current = null;
    if (!pack || !effective) return;
    ackAdultPackLocally(pack.id);
    void startGame(effective);
  };

  const resumeRun = async () => {
    if (!activeRun) return;
    setBusyActive(true);
    try {
      if (activePlugin) {
        // 插件局：进插件宿主屏接着玩；摘要 run 没有 phase/coins 等爬塔字段。
        setPluginPlay({
          packId: activeRun.packId,
          pluginId: activePlugin.run.plugin ?? "",
          title: activeRun.packName,
        });
        setPluginFinished(false);
        setScreen("plugin");
        return;
      }
      lastConfigRef.current = {
        packId: activeRun.packId,
        persona: activeRun.persona,
        mode: activeRun.mode,
        startFloor: activeRun.startingFloor ?? 1,
      };
      setRun(activeRun);
      setTask(activeTask);
      setShopQty({ skipTickets: 0, boosters: 0, shields: 0 });
      setScreen(activeRun.phase === "shop" ? "shop" : "run");
    } finally {
      setBusyActive(false);
    }
  };

  const abandonFromHome = async () => {
    if (!activeRun) return;
    if (!(await confirm({ message: "确定要放弃这一局吗？进度会保留在历史记录里。", variant: "danger" }))) return;
    setBusyActive(true);
    try {
      await sendTrialAction(activeRun.id, "abandon");
      setNotice("已放弃这一局");
      await refreshHome();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "操作失败");
    } finally {
      setBusyActive(false);
    }
  };

  const act = async (action: "complete" | "skip" | "abandon" | "boost" | "shield_exit") => {
    if (!run || acting) return;
    if (
      action === "abandon" &&
      !(await confirm({ message: "确定要放弃这一局吗？进度会保留在历史记录里。", variant: "danger" }))
    )
      return;
    if (action === "shield_exit" && !(await confirm({ message: "使用 1 个护盾提前结算本局？将以当前成绩记为通关。" })))
      return;
    setActing(true);
    setNotice(null);
    setEarnedFlash(null);
    try {
      const response = await sendTrialAction(run.id, action);
      if (response.run.status === "completed" && response.grade && response.gradeCopy) {
        vibrateSuccess();
        notify(`挑战完成 · ${response.grade}`, response.gradeCopy.title);
        setSettlement({
          grade: response.grade,
          copy: response.gradeCopy,
          run: response.run,
          newAchievements: response.newAchievements?.length ? response.newAchievements : undefined,
        });
        setHistory(null);
        setScreen("done");
      } else if (response.run.status === "abandoned") {
        vibrateFail();
        goHome();
        setNotice("已放弃这一局");
      } else {
        setRun(response.run);
        setTask(response.task);
        if (action === "complete") {
          vibrateSuccess();
          if (response.earned > 0) setEarnedFlash(`本层完成 +${response.earned} 分`);
        } else if (action === "abandon") {
          vibrateFail();
        } else {
          vibrateLight();
        }
        if (action === "boost") setNotice("本层已加倍，完成时积分 ×2");
        if (action === "skip") setNotice(`已使用跳过券（剩余 ${response.run.inventory.skipTickets} 张）`);
      }
    } catch (error) {
      vibrateFail();
      setNotice(error instanceof Error ? error.message : "操作失败");
    } finally {
      setActing(false);
    }
  };

  // Prices/caps/coin ranges are authoritative from the server (single source of
  // truth in the engine); the local config only supplies labels and fallbacks.
  const priceOf = (kind: string): number =>
    shopEconomy?.prices[kind as keyof TrialShopEconomy["prices"]] ?? SHOP_PRICES[kind] ?? 0;
  const capOf = (kind: string): number =>
    shopEconomy?.caps[kind as keyof TrialShopEconomy["caps"]] ??
    TRIAL_SHOP_CONFIG.items.find((item) => item.kind === kind)?.cap ??
    0;
  const rerollCap = shopEconomy?.rerollCap ?? 3;

  const shopTotal = () =>
    shopQty.skipTickets * priceOf("skipTicket") +
    shopQty.boosters * priceOf("booster") +
    shopQty.shields * priceOf("shield");

  const adjustShopQty = (kind: "skipTickets" | "boosters" | "shields", delta: number) => {
    setShopQty((current) => {
      const capKey = kind === "skipTickets" ? "skipTicket" : kind === "boosters" ? "booster" : "shield";
      const cap = capOf(capKey);
      const next = Math.min(Math.max(current[kind] + delta, 0), cap);
      const candidate = { ...current, [kind]: next };
      const candidateCost =
        candidate.skipTickets * priceOf("skipTicket") +
        candidate.boosters * priceOf("booster") +
        candidate.shields * priceOf("shield");
      if (run && candidateCost > run.coins) return current;
      return candidate;
    });
  };

  const rerollCoins = async () => {
    if (!run || shopBusy) return;
    setShopBusy(true);
    setNotice(null);
    try {
      const response = await rerollTrialCoins(run.id);
      vibrateLight();
      setRun(response.run);
      setNotice("金币已重摇，重新挑选道具吧");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "重摇失败");
    } finally {
      setShopBusy(false);
    }
  };

  const confirmShop = async () => {
    if (!run || shopBusy) return;
    const total = shopTotal();
    if (total > run.coins) {
      setNotice("金币不够，减少购买或先重摇");
      return;
    }
    setShopBusy(true);
    setNotice(null);
    try {
      const response = await confirmTrialShop(run.id, {
        skipTickets: shopQty.skipTickets,
        boosters: shopQty.boosters,
        shields: shopQty.shields,
      });
      vibrateSuccess();
      setRun(response.run);
      setTask(response.task);
      setEarnedFlash(null);
      setScreen("run");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "出发失败");
    } finally {
      setShopBusy(false);
    }
  };

  const loadHistory = async () => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const response = await fetchTrialHistory();
      setHistory(response.runs);
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : "记录加载失败");
    } finally {
      setHistoryLoading(false);
    }
  };

  const loadBoard = async (scope: BoardScope, targetMode: TrialMode) => {
    setBoardLoading(true);
    setBoardError(null);
    try {
      const response =
        "packId" in scope
          ? await fetchTrialLeaderboard(scope.packId, targetMode)
          : await fetchTrialGameTypeLeaderboard(scope.gameType, targetMode);
      setBoardEntries(response.entries);
    } catch (error) {
      setBoardError(error instanceof Error ? error.message : "排行榜加载失败");
    } finally {
      setBoardLoading(false);
    }
  };

  // 玩法总榜入口：按当前选中的 mode 渲染对应分榜（normal 与 hell 不混榜）。
  const openGameTypeBoard = (gameType: string, label: string) => {
    const scope = { gameType, label };
    setBoardScope(scope);
    setBoardMode(mode);
    setBoardEntries(null);
    setActiveTab("board");
    void loadBoard(scope, mode);
  };

  const changeTab = (tab: HomeTab) => {
    setActiveTab(tab);
    if (tab === "runs" && history === null) void loadHistory();
    if (tab === "board") {
      const scope =
        boardScope ??
        (() => {
          const targetPackId = boardPackId ?? packId ?? packs?.[0]?.id ?? null;
          return targetPackId ? ({ packId: targetPackId } as BoardScope) : null;
        })();
      if (scope) {
        setBoardScope(scope);
        if ("packId" in scope) setBoardPackId(scope.packId);
        if (boardEntries === null) void loadBoard(scope, boardMode);
      }
    }
  };

  const changeBoardPack = (nextPackId: number) => {
    const scope: BoardScope = { packId: nextPackId };
    setBoardPackId(nextPackId);
    setBoardScope(scope);
    setBoardEntries(null);
    void loadBoard(scope, boardMode);
  };

  const backToPackBoard = () => {
    const targetPackId = boardPackId ?? packId ?? packs?.[0]?.id ?? null;
    if (!targetPackId) return;
    changeBoardPack(targetPackId);
  };

  const changeBoardMode = (nextMode: TrialMode) => {
    setBoardMode(nextMode);
    setBoardEntries(null);
    if (boardScope) void loadBoard(boardScope, nextMode);
  };

  const choosePersona = (value: TrialPersona) => {
    setPersona(value);
    setNotice(null);
  };

  const chooseMode = (value: TrialMode) => {
    setMode(value);
    setStartFloor("1");
    setNotice(null);
  };

  const choosePack = (value: number) => {
    setPackId(value);
    setStartFloor("1");
    setNotice(null);
  };

  const copySummary = async () => {
    if (!settlement) return;
    const { grade, copy, run: finishedRun } = settlement;
    const text = [
      `【小游戏 · ${finishedRun.packName}】`,
      `结局评级：${grade} · ${copy.title}`,
      copy.text,
      `完成 ${finishedRun.completedTasks} 层 · 积分 ${finishedRun.score} · ${modeLabel(finishedRun.mode)} · ${personaLabel(finishedRun.persona)}`,
      "",
      "网页小游戏 · 虚构角色扮演",
    ].join("\n");
    try {
      const ok = await safeCopy(text);
      if (!ok) {
        setNotice("复制失败，请手动截图分享");
        return;
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setNotice("复制失败，请手动截图分享");
    }
  };

  const shareToTreehole = async (finishedRun: TrialRun) => {
    if (shareBusy) return;
    setShareBusy(true);
    setNotice(null);
    try {
      const response = await createTrialShare(finishedRun.id);
      setSharedPostId(response.post.id);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "晒进度失败");
    } finally {
      setShareBusy(false);
    }
  };

  useEffect(() => {
    if (!adultAckPack) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setAdultAckPack(null);
        pendingStartRef.current = null;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [adultAckPack]);

  const renderHeader = (title: string, subtitle: string, showBack: boolean, withTabs = false) => (
    <header
      className={`sticky top-0 z-30 border-b border-[var(--survey-card-border)] bg-[var(--survey-header-bg)] backdrop-blur-md ${
        showBack ? "lg:top-0" : "lg:top-14"
      }`}
    >
      <div className="mx-auto max-w-xl px-4 pb-2.5 pt-[calc(env(safe-area-inset-top,0px)+10px)] lg:max-w-[1200px]">
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            {showBack ? (
              <button
                type="button"
                aria-label="返回小游戏大厅"
                title="返回小游戏大厅"
                className="survey-home-link shrink-0"
                onClick={goHome}
              >
                <ArrowLeft className="h-4 w-4 shrink-0" strokeWidth={2.5} />
                <span>大厅</span>
              </button>
            ) : null}
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="shrink-0 text-[var(--survey-primary)]" aria-hidden="true">
                  <Sparkles className="h-4 w-4" />
                </span>
                <h1 className="truncate text-[15px] font-bold text-[var(--survey-heading)] lg:font-[family-name:var(--fx-font-serif)] lg:text-[17px] lg:tracking-[0.04em]">
                  {title}
                </h1>
              </div>
              <p className="mt-0.5 truncate text-[11px] text-[var(--survey-muted)]">{subtitle}</p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              aria-label="选择主题"
              title="选择主题"
              className="survey-icon-btn"
              onClick={() => setThemePickerOpen(true)}
            >
              <Palette className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label="退出挑战"
              title="退出挑战"
              className="survey-icon-btn"
              onClick={() => closeWebApp()}
            >
              <X className="h-4 w-4" />
            </button>
            <HelpButton helpKey="trial" />
          </div>
        </div>
        {withTabs ? (
          <div className="mt-2.5 flex gap-1.5 overflow-x-auto pb-0.5" role="tablist" aria-label="小游戏页签">
            {(
              [
                { id: "home", label: "开局", icon: House },
                { id: "runs", label: "我的记录", icon: ScrollText },
                { id: "board", label: "排行榜", icon: Trophy },
              ] as const
            ).map((tab) => {
              const TabIcon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => changeTab(tab.id)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-4 py-1.5 text-[13px] font-semibold transition-colors ${
                    isActive
                      ? "bg-[var(--survey-primary)] text-[var(--survey-primary-content)]"
                      : "text-[var(--survey-muted)] hover:bg-[var(--survey-primary-soft)] hover:text-[var(--survey-heading)]"
                  }`}
                >
                  <TabIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  {tab.label}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    </header>
  );

  // 0106 包级 18+ 确认弹层（原页级门禁 renderGate 的包卡化）：文案与 /s 内嵌
  // 玩法（GamePlayer/PluginGamePlay 的 TrialAdultGateCard）共用同一组常量
  // （trialAdultNoticeLines，修复 3），确认只对当前包生效（包级 ack，语义见
  // trial-adult-ack.ts；与旧全局键 trialAdultAgreement:v1 不互通、不迁移）。
  const renderAdultAckModal = () =>
    adultAckPack ? (
      <div
        className="fixed inset-0 z-50 grid place-items-center bg-black/55 px-5 backdrop-blur-[2px]"
        role="dialog"
        aria-modal="true"
        aria-label="18+ 内容确认"
        onClick={() => {
          setAdultAckPack(null);
          pendingStartRef.current = null;
        }}
      >
        <div
          className="w-full max-w-md overflow-hidden rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] shadow-xl"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="p-6">
            <div className="rounded-2xl border border-[var(--survey-card-border)] bg-[var(--survey-bg)] p-4 text-[13px] leading-6 text-[var(--survey-body)]">
              <p className="flex items-start gap-1.5">
                <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden="true" />
                <span>
                  {trialAdultNoticeLines(adultAckPack.name).map((line, index) => (
                    <span key={line} className={index === 0 ? "block" : "mt-1 block"}>
                      {line}
                    </span>
                  ))}
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={confirmAdultAck}
              className="mt-6 w-full rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] py-3 text-sm font-bold text-[var(--survey-primary-content)] shadow-lg shadow-[color-mix(in_srgb,var(--survey-primary)_35%,transparent)] transition-transform hover:scale-[1.01] active:scale-[0.99]"
            >
              {TRIAL_ADULT_CONFIRM_LABEL}
            </button>
            <button
              type="button"
              onClick={() => {
                setAdultAckPack(null);
                pendingStartRef.current = null;
              }}
              className="mt-2 w-full rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] py-2.5 text-sm font-medium text-[var(--survey-muted)]"
            >
              取消
            </button>
          </div>
        </div>
      </div>
    ) : null;

  const renderHomeContent = () => (
    /* M9 用户验收重设计（统一折叠卡）：全部玩法（联机 + 爬塔包）收进同一张
     * 卡片网格——手机每列一个、PC 两列；卡片默认折叠（图标+名称+元信息+两行
     * 描述），点击展开该玩法的完整开局内容。联机卡点击即进入该玩法的等待
     * 大厅（/game?type=x，房间列表可直加）；爬塔包展开后含身份/模式/起始层/
     * 准备清单与开局 CTA——任务本来就是游戏的一部分，不再另辟侧栏。 */
    <main className="mx-auto max-w-xl space-y-4 px-5 py-5 lg:max-w-[1200px]">
      {me?.isAdmin ? (
        <section className="rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="inline-flex items-center gap-1.5 text-sm font-bold text-[var(--survey-heading)]">
                <Settings className="h-4 w-4 text-[var(--survey-muted)]" aria-hidden="true" />
                管理员快捷入口
              </p>
              <p className="mt-0.5 text-[11px] text-[var(--survey-muted)]">
                在这里手动编写小游戏包与任务文案，保存后玩家端实时生效
              </p>
            </div>
            <a
              href="/admin/task-packs"
              className="shrink-0 rounded-full bg-[var(--survey-primary)] px-4 py-2 text-xs font-bold text-[var(--survey-primary-content)]"
            >
              打开小游戏管理
            </a>
          </div>
        </section>
      ) : null}
      {notice ? (
        <div className="rounded-xl border border-[var(--survey-card-border)] bg-[var(--survey-primary-soft)] px-4 py-2.5 text-[13px] font-medium text-[var(--survey-primary)]">
          {notice}
        </div>
      ) : null}

      {activeLoading ? (
        <div className="rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-4 text-sm text-[var(--survey-muted)]">
          检查进行中的挑战…
        </div>
      ) : activeRun ? (
        <div className="rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm font-bold text-[var(--survey-heading)]">
                进行中 · {activePlugin?.run.pluginTitle ?? activeRun.packName}
              </p>
              <p className="mt-0.5 text-xs text-[var(--survey-muted)]">
                {activePlugin
                  ? `进度 ${activePlugin.run.step ?? activePlugin.run.currentFloor}/${
                      activePlugin.run.total ?? activePlugin.run.maxFloor
                    } 步 · 积分 ${activeRun.score}`
                  : activeRun.phase === "shop"
                    ? "还在开局商店，挑好道具就能出发"
                    : `第 ${activeRun.currentFloor}/${activeRun.maxFloor} 层 · 积分 ${activeRun.score}`}
              </p>
            </div>
            <span className="shrink-0 rounded-full bg-amber-100 px-2.5 py-1 text-[11px] font-semibold text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
              未完成
            </span>
          </div>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              disabled={busyActive}
              onClick={() => void resumeRun()}
              className="flex-1 rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] py-2 text-sm font-semibold text-[var(--survey-primary-content)] disabled:opacity-50"
            >
              {activePlugin ? "继续小游戏" : activeRun.phase === "shop" ? "进入商店" : "继续挑战"}
            </button>
            <button
              type="button"
              disabled={busyActive}
              onClick={() => void abandonFromHome()}
              className="rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] px-4 py-2 text-sm font-medium text-[var(--survey-muted)] disabled:opacity-50"
            >
              放弃
            </button>
          </div>
        </div>
      ) : null}

      {submissionBotUrl ? (
        <a
          href={submissionBotUrl}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-3 rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] px-4 py-3 transition hover:-translate-y-0.5 hover:shadow-md"
        >
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[var(--survey-primary-soft)] text-[var(--survey-primary)]">
            <Send className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1 text-left">
            <span className="block text-[13px] font-semibold text-[var(--survey-heading)]">
              {submissionTarget?.kind === "bot" ? "投稿机器人" : "网页投稿"}
            </span>
            <span className="mt-0.5 block text-[11px] leading-4 text-[var(--survey-muted)]">
              通过 {submissionTarget?.label ?? ""} 投稿你的内容
            </span>
          </span>
          <ArrowRight className="h-4 w-4 shrink-0 text-[var(--survey-muted)]" />
        </a>
      ) : null}

      {/* 游戏网格：联机入口 + 爬塔包，统一折叠卡（手机 1 列 / PC 2 列） */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-start">
        {/* 联机对战：点击即进入该玩法的等待大厅（房间列表可直加） */}
        {gameEntries !== null ? (
          gameEntries.map((game) => (
            <a
              key={game.name}
              href={gameEntryHref(game.name)}
              className="survey-card group flex flex-col p-4 transition-[transform,box-shadow] duration-[var(--fx-dur)] ease-[var(--fx-ease)] hover:-translate-y-0.5 hover:shadow-[var(--fx-glow-md)]"
            >
              <span className="flex items-center gap-3">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-[var(--survey-primary-soft)] text-[var(--survey-primary)]">
                  <Swords className="h-5 w-5" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-bold text-[var(--survey-heading)]">
                    {game.displayName} · 联机对战
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--survey-muted)]">
                    <span className="rounded-full bg-[var(--survey-bg)] px-2 py-0.5">
                      {game.minPlayers === game.maxPlayers
                        ? `${game.minPlayers} 人对局`
                        : `${game.minPlayers ?? 2}–${game.maxPlayers ?? game.minPlayers ?? 2} 人`}
                    </span>
                    <span className="rounded-full bg-[var(--survey-bg)] px-2 py-0.5">实时房间</span>
                  </span>
                </span>
                <ArrowRight
                  className="h-4 w-4 shrink-0 text-[var(--survey-muted)] transition-transform group-hover:translate-x-0.5"
                  aria-hidden="true"
                />
              </span>
              <span className="mt-2 line-clamp-2 block text-xs leading-5 text-[var(--survey-muted)]">
                {game.description || "进入房间等待大厅，一键加入公开房或创建房间与好友实时对弈。"}
              </span>
            </a>
          ))
        ) : (
          <a
            href="/game"
            className="survey-card group flex flex-col p-4 transition-[transform,box-shadow] duration-[var(--fx-dur)] ease-[var(--fx-ease)] hover:-translate-y-0.5 hover:shadow-[var(--fx-glow-md)]"
          >
            <span className="flex items-center gap-3">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-[var(--survey-primary-soft)] text-[var(--survey-primary)]">
                <Swords className="h-5 w-5" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-bold text-[var(--survey-heading)]">五子棋 · 联机对战</span>
                <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--survey-muted)]">
                  <span className="rounded-full bg-[var(--survey-bg)] px-2 py-0.5">实时房间</span>
                  <span className="rounded-full bg-[var(--survey-bg)] px-2 py-0.5">等待大厅有房即加</span>
                </span>
              </span>
              <ArrowRight
                className="h-4 w-4 shrink-0 text-[var(--survey-muted)] transition-transform group-hover:translate-x-0.5"
                aria-hidden="true"
              />
            </span>
            <span className="mt-2 line-clamp-2 block text-xs leading-5 text-[var(--survey-muted)]">
              黑白轮流落子，先连成五子的一方获胜；支持一键加入公开房间或创建好友房。
            </span>
          </a>
        )}

        {/* 爬塔/插件小游戏包：折叠卡，展开即完整开局内容（任务=游戏的一部分） */}
        {packs === null ? (
          [0, 1, 2].map((i) => (
            <div
              key={i}
              className="animate-pulse rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-4"
            >
              <div className="h-4 w-28 rounded bg-[var(--survey-card-border)]" />
              <div className="mt-2 h-3 w-2/3 rounded bg-[var(--survey-card-border)]" />
            </div>
          ))
        ) : packs.length === 0 ? (
          <div className="rounded-[var(--survey-radius)] border border-dashed border-[var(--survey-card-border)] p-4 text-center lg:col-span-2">
            <p className="text-[13px] text-[var(--survey-muted)]">暂无可用小游戏，请联系管理员。</p>
          </div>
        ) : (
          packGroups.map((group) =>
            group.packs.map((pack) => {
              const isExpanded = expandedPackId === pack.id;
              return (
                <div
                  key={pack.id}
                  className={`rounded-[var(--survey-radius)] border p-4 transition-colors lg:col-span-1 ${
                    isExpanded
                      ? "border-[var(--survey-primary)] bg-[var(--survey-card-bg)] shadow-sm"
                      : "border-[var(--survey-card-border)] bg-[var(--survey-card-bg)]"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      choosePack(pack.id);
                      if (!isExpanded) setExpandedPackId(pack.id);
                      else setExpandedPackId(null);
                    }}
                    aria-expanded={isExpanded}
                    className="block w-full text-left"
                  >
                    <span className="flex items-center gap-3">
                      <span className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-[var(--survey-primary-soft)] text-[var(--survey-primary)]">
                        <Gamepad2 className="h-5 w-5" aria-hidden="true" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-bold text-[var(--survey-heading)]">{pack.name}</span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--survey-muted)]">
                          <span className="rounded-full bg-[var(--survey-bg)] px-2 py-0.5">{group.label}</span>
                          {pack.adult ? (
                            <span className="rounded-full bg-amber-100 px-2 py-0.5 font-bold text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
                              18+
                            </span>
                          ) : null}
                          <span className="rounded-full bg-[var(--survey-bg)] px-2 py-0.5">
                            {pack.gameType === "tower" ? `${pack.normalFloors}/${pack.hellFloors} 层` : "即开即玩"}
                          </span>
                        </span>
                      </span>
                      <ChevronDown
                        className={`h-4 w-4 shrink-0 text-[var(--survey-muted)] transition-transform ${isExpanded ? "rotate-180" : ""}`}
                        aria-hidden="true"
                      />
                    </span>
                    <span className="mt-2 line-clamp-2 block text-xs leading-5 text-[var(--survey-muted)]">
                      {pack.description ?? "（暂无描述）"}
                    </span>
                  </button>
                  {isExpanded ? (
                    <div className="mt-3 border-t border-[var(--survey-card-border)] pt-3">
                      <p className="text-xs font-semibold text-[var(--survey-muted)]">身份</p>
                      <div className="mt-2 grid grid-cols-2 gap-2">
                        {PERSONA_OPTIONS.map((option) => (
                          <button
                            key={option.id}
                            type="button"
                            onClick={() => choosePersona(option.id)}
                            className={`rounded-xl border p-2.5 text-left transition-colors ${
                              persona === option.id
                                ? "border-[var(--survey-primary)] bg-[var(--survey-primary-soft)]"
                                : "border-[var(--survey-card-border)]"
                            }`}
                          >
                            <span className="block text-[13px] font-bold text-[var(--survey-heading)]">
                              {option.label}
                            </span>
                            <span className="mt-0.5 block text-[11px] leading-4 text-[var(--survey-muted)]">
                              {option.hint}
                            </span>
                          </button>
                        ))}
                      </div>
                      <p className="mt-3 text-xs font-semibold text-[var(--survey-muted)]">模式</p>
                      <div className="mt-2 grid grid-cols-2 gap-2">
                        {MODE_OPTIONS.map((option) => (
                          <button
                            key={option.id}
                            type="button"
                            onClick={() => chooseMode(option.id)}
                            className={`rounded-xl border p-2.5 text-left transition-colors ${
                              mode === option.id
                                ? "border-[var(--survey-primary)] bg-[var(--survey-primary-soft)]"
                                : "border-[var(--survey-card-border)]"
                            }`}
                          >
                            <span className="block text-[13px] font-bold text-[var(--survey-heading)]">
                              {option.label}
                            </span>
                            <span className="mt-0.5 block text-[11px] leading-4 text-[var(--survey-muted)]">
                              {option.hint}
                            </span>
                          </button>
                        ))}
                      </div>
                      {!selectedPackIsPlugin ? (
                        <>
                          <p className="mt-3 text-xs font-semibold text-[var(--survey-muted)]">
                            起始层（1–{floorCount}）
                          </p>
                          <select
                            aria-label="起始层"
                            value={String(normalizedStartFloor)}
                            onChange={(event) => setStartFloor(event.target.value)}
                            className="select mt-2 w-full border-[var(--survey-card-border)] text-sm"
                          >
                            {floorOptions.map((floor) => (
                              <option key={floor} value={floor}>
                                第 {floor} 层开始
                              </option>
                            ))}
                          </select>
                          {pack.prepItems.length > 0 || pack.prepText ? (
                            <div className="mt-3 rounded-xl border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-3 text-left">
                              <p className="inline-flex items-center gap-1.5 text-xs font-bold text-[var(--survey-heading)]">
                                <Luggage className="h-4 w-4 text-[var(--survey-primary)]" aria-hidden="true" />
                                开始前请准备好
                              </p>
                              {pack.prepText ? (
                                <p className="mt-1 text-[11px] leading-5 text-[var(--survey-muted)]">{pack.prepText}</p>
                              ) : null}
                              {pack.prepItems.length > 0 ? (
                                <ul className="mt-2 space-y-1.5">
                                  {pack.prepItems.map((item) => (
                                    <li key={item} className="flex items-start gap-2 text-xs text-[var(--survey-body)]">
                                      <span className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border border-[var(--survey-card-border)]" />
                                      <span>{item}</span>
                                    </li>
                                  ))}
                                </ul>
                              ) : null}
                            </div>
                          ) : null}
                        </>
                      ) : null}
                      <button
                        type="button"
                        disabled={starting || !persona}
                        onClick={() => void startGame()}
                        className="mt-4 w-full rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] py-2.5 text-sm font-bold text-[var(--survey-primary-content)] shadow-lg shadow-[color-mix(in_srgb,var(--survey-primary)_30%,transparent)] disabled:opacity-40"
                      >
                        {starting
                          ? "正在开局…"
                          : !persona
                            ? "先选择身份"
                            : selectedPackIsPlugin
                              ? "开始小游戏"
                              : `以「${personaLabel(persona)} · ${modeLabel(mode)}」开始`}
                      </button>
                      {selectedPackIsPlugin ? null : (
                        <p className="mt-2 text-center text-[11px] text-[var(--survey-muted)]">
                          开局获得随机金币，商店可买跳过券 / 加倍券 / 护盾 · 进度自动云端保存
                        </p>
                      )}
                    </div>
                  ) : null}
                </div>
              );
            }),
          )
        )}
      </div>
    </main>
  );

  const renderShop = () => {
    if (!run) return null;
    const economyRange = shopEconomy
      ? run.mode === "hell"
        ? shopEconomy.hellCoins
        : shopEconomy.normalCoins
      : run.mode === "hell"
        ? TRIAL_SHOP_CONFIG.hellCoins
        : TRIAL_SHOP_CONFIG.normalCoins;
    const total = shopTotal();
    const remaining = Math.max(0, run.coins - total);
    const rerollsLeft = Math.max(0, rerollCap - (run.coinRerolls ?? 0));
    const rerollDisabled = shopBusy || rerollsLeft <= 0;
    return (
      <>
        {renderHeader("开局商店", `${run.packName} · ${personaLabel(run.persona)} · ${modeLabel(run.mode)}`, true)}
        <main className="mx-auto max-w-xl space-y-4 px-5 py-5 lg:max-w-2xl">
          {notice ? (
            <div className="rounded-xl border border-[var(--survey-card-border)] bg-[var(--survey-primary-soft)] px-4 py-2.5 text-[13px] font-medium text-[var(--survey-primary)]">
              {notice}
            </div>
          ) : null}

          <section className="rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="inline-flex items-center gap-1.5 text-sm font-bold text-[var(--survey-heading)]">
                  <Coins className="h-4 w-4 text-[var(--survey-primary)]" aria-hidden="true" />
                  开局金币{" "}
                  <span className="text-xl font-black text-[var(--survey-primary)] tabular-nums">{run.coins}</span>
                </p>
                <p className="mt-1 text-[11px] leading-4 text-[var(--survey-muted)]">
                  {modeLabel(run.mode)}模式范围 {economyRange[0]}–{economyRange[1]}
                  {rerollsLeft > 0 ? `，还可重摇 ${rerollsLeft} 次` : "，重摇次数已用完"}
                </p>
              </div>
              <button
                type="button"
                disabled={rerollDisabled}
                onClick={() => void rerollCoins()}
                className="shrink-0 rounded-full border border-[var(--survey-card-border)] px-4 py-2 text-xs font-semibold text-[var(--survey-body)] disabled:opacity-50"
              >
                {shopBusy ? (
                  "重摇中…"
                ) : rerollsLeft > 0 ? (
                  <span className="inline-flex items-center gap-1.5">
                    <Dices className="h-3.5 w-3.5" aria-hidden="true" />
                    重摇金币（{rerollsLeft}）
                  </span>
                ) : (
                  "重摇已用完"
                )}
              </button>
            </div>
          </section>

          <section className="space-y-2.5">
            {TRIAL_SHOP_CONFIG.items.map((item) => {
              const qtyKey =
                item.kind === "skipTicket" ? "skipTickets" : item.kind === "booster" ? "boosters" : "shields";
              const qty = shopQty[qtyKey];
              const price = priceOf(item.kind);
              const cap = capOf(item.kind);
              const canAdd = qty < cap && (!run || total + price <= run.coins);
              return (
                <article
                  key={item.kind}
                  className="rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-[var(--survey-heading)]">{item.label}</p>
                      <p className="mt-1 text-xs leading-5 text-[var(--survey-muted)]">{item.description}</p>
                    </div>
                    <span className="shrink-0 rounded-full bg-[var(--survey-primary-soft)] px-2.5 py-1 text-[11px] font-bold text-[var(--survey-primary)]">
                      {price} 币
                    </span>
                  </div>
                  <div className="mt-3 flex items-center justify-between">
                    <span className="text-[11px] text-[var(--survey-muted)]">单局上限 {cap}</span>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        aria-label="减少"
                        disabled={shopBusy || qty <= 0}
                        onClick={() => adjustShopQty(qtyKey, -1)}
                        className="h-8 w-8 rounded-full border border-[var(--survey-card-border)] text-base font-bold text-[var(--survey-body)] disabled:opacity-40"
                      >
                        −
                      </button>
                      <span className="w-6 text-center text-base font-black text-[var(--survey-heading)]">{qty}</span>
                      <button
                        type="button"
                        aria-label="增加"
                        disabled={shopBusy || !canAdd}
                        onClick={() => adjustShopQty(qtyKey, 1)}
                        className="h-8 w-8 rounded-full bg-[var(--survey-primary)] text-base font-bold text-[var(--survey-primary-content)] disabled:opacity-40"
                      >
                        +
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </section>

          <section className="rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-4">
            <div className="flex items-center justify-between text-sm">
              <span className="text-[var(--survey-muted)]">合计</span>
              <span className="font-bold text-[var(--survey-heading)]">{total} 币</span>
            </div>
            <div className="mt-1.5 flex items-center justify-between text-sm">
              <span className="text-[var(--survey-muted)]">购买后剩余</span>
              <span className="font-bold text-[var(--survey-primary)]">{remaining} 币</span>
            </div>
            <button
              type="button"
              disabled={shopBusy}
              onClick={() => void confirmShop()}
              className="mt-4 w-full rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] py-3 text-sm font-bold text-[var(--survey-primary-content)] disabled:opacity-50"
            >
              {shopBusy ? "出发中…" : total === 0 ? "不买东西，直接出发" : "购买并出发"}
            </button>
            <button
              type="button"
              disabled={shopBusy}
              onClick={() => void act("abandon")}
              className="mt-3 w-full py-2 text-center text-[13px] font-medium text-red-400 disabled:opacity-50"
            >
              放弃这一局
            </button>
            {selectedPack && (selectedPack.prepItems.length > 0 || selectedPack.prepText) ? (
              <p className="mt-3 rounded-lg border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-2.5 text-[11px] leading-5 text-[var(--survey-muted)]">
                <p className="flex items-start gap-1.5 text-[13px]">
                  <Luggage className="mt-0.5 h-4 w-4 shrink-0 text-[var(--survey-primary)]" aria-hidden="true" />
                  <span>出发前记得按准备清单确认：{selectedPack.prepItems.join("、")}</span>
                </p>
                {selectedPack.prepText ? `。${selectedPack.prepText}` : ""}
              </p>
            ) : null}
          </section>
        </main>
      </>
    );
  };

  const renderRunsContent = () => (
    <main className="mx-auto max-w-xl px-5 py-5 lg:max-w-2xl">
      {historyLoading && history === null ? (
        <p className="text-sm text-[var(--survey-muted)]">加载中…</p>
      ) : historyError ? (
        <p className="text-sm text-red-500">{historyError}</p>
      ) : history === null ? (
        <button
          type="button"
          onClick={() => void loadHistory()}
          className="text-sm font-medium text-[var(--survey-primary)]"
        >
          加载记录
        </button>
      ) : history.length === 0 ? (
        <div className="rounded-[var(--survey-radius)] border border-dashed border-[var(--survey-card-border)] p-8 text-center text-sm text-[var(--survey-muted)]">
          还没有挑战记录，去开一局吧
        </div>
      ) : (
        <div className="space-y-2">
          {history.map((item) => (
            <article
              key={item.id}
              className="rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-4"
            >
              <div className="flex items-center justify-between gap-2">
                <p className="truncate text-sm font-bold text-[var(--survey-heading)]">{item.packName}</p>
                {item.status === "completed" && item.grade ? (
                  <span
                    className={`shrink-0 rounded-full px-2.5 py-0.5 text-xs font-black ${GRADE_STYLE[item.grade].badge}`}
                  >
                    {item.grade} 级
                  </span>
                ) : (
                  <span className="shrink-0 rounded-full bg-[var(--survey-bg)] px-2.5 py-0.5 text-[11px] text-[var(--survey-muted)]">
                    {statusLabel(item.status)}
                  </span>
                )}
              </div>
              <p className="mt-1.5 text-xs leading-5 text-[var(--survey-muted)]">
                {personaLabel(item.persona)} · {modeLabel(item.mode)} ·{" "}
                {/* 插件局（服务端把 step/total 写进 currentFloor/maxFloor）没有「层」语义。 */}
                {item.plugin
                  ? `进度 ${item.currentFloor}/${item.maxFloor} 步`
                  : `${item.status === "completed" ? "到达" : "止步于"}第 ${item.currentFloor} 层`}{" "}
                · 积分 {item.score} · {formatDayTime(item.startedAt)}
              </p>
            </article>
          ))}
        </div>
      )}
    </main>
  );

  const renderBoardContent = () => {
    const targetPackId = boardPackId ?? packId ?? packs?.[0]?.id ?? null;
    const isGameTypeBoard = boardScope !== null && "gameType" in boardScope;
    const packNameOf = (packId: number) => packs?.find((pack) => pack.id === packId)?.name ?? `#${packId}`;
    return (
      <main className="mx-auto max-w-xl space-y-4 px-5 py-5 lg:max-w-2xl">
        <div className="rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-4">
          {isGameTypeBoard && boardScope && "gameType" in boardScope ? (
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold text-[var(--survey-muted)]">玩法总榜</p>
                <p className="mt-0.5 truncate text-sm font-bold text-[var(--survey-heading)]">
                  {boardScope.label} · 全部任务包合并计分
                </p>
              </div>
              <button
                type="button"
                onClick={backToPackBoard}
                disabled={!targetPackId}
                className="shrink-0 rounded-full border border-[var(--survey-card-border)] px-3 py-1.5 text-[11px] font-semibold text-[var(--survey-muted)] disabled:opacity-40"
              >
                按任务包看
              </button>
            </div>
          ) : (
            <>
              <p className="text-xs font-semibold text-[var(--survey-muted)]">任务包</p>
              <select
                aria-label="任务包"
                value={String(targetPackId ?? "")}
                disabled={packs === null || packs.length === 0}
                onChange={(event) => changeBoardPack(Number(event.target.value))}
                className="select mt-2 w-full border-[var(--survey-card-border)] text-sm"
              >
                {packs?.map((pack) => (
                  <option key={pack.id} value={pack.id}>
                    {pack.name}
                  </option>
                ))}
              </select>
            </>
          )}
          <div className="mt-3 grid grid-cols-2 gap-2">
            {MODE_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                onClick={() => changeBoardMode(option.id)}
                className={`rounded-xl border py-2 text-sm font-semibold ${
                  boardMode === option.id
                    ? "border-[var(--survey-primary)] bg-[var(--survey-primary-soft)] text-[var(--survey-primary)]"
                    : "border-[var(--survey-card-border)] text-[var(--survey-muted)]"
                }`}
              >
                {option.label}模式
              </button>
            ))}
          </div>
        </div>

        <p className="mt-1 text-[11px] text-[var(--survey-muted)]">
          仅统计 Telegram 实名玩家的最好成绩，匿名挑战不上榜
        </p>
        {boardLoading && boardEntries === null ? (
          <p className="text-sm text-[var(--survey-muted)]">加载中…</p>
        ) : boardError ? (
          <p className="text-sm text-red-500">{boardError}</p>
        ) : boardEntries === null ? (
          <button
            type="button"
            onClick={() => boardScope && void loadBoard(boardScope, boardMode)}
            disabled={!boardScope}
            className="text-sm font-medium text-[var(--survey-primary)] disabled:opacity-40"
          >
            加载排行榜
          </button>
        ) : boardEntries.length === 0 ? (
          <div className="rounded-[var(--survey-radius)] border border-dashed border-[var(--survey-card-border)] p-8 text-center text-sm text-[var(--survey-muted)]">
            该模式下还没有通关记录
          </div>
        ) : (
          <div className="space-y-2">
            {boardEntries.map((entry, index) => (
              <article
                key={entry.runId}
                className={`flex items-center gap-3 rounded-[var(--survey-radius)] border p-3.5 ${
                  entry.mine
                    ? "border-[var(--survey-primary)] bg-[var(--survey-primary-soft)]"
                    : "border-[var(--survey-card-border)] bg-[var(--survey-card-bg)]"
                }`}
              >
                <span
                  className={`grid h-7 w-7 shrink-0 place-items-center rounded-full text-[13px] font-black tabular-nums ${
                    index === 0
                      ? "bg-[var(--survey-primary)] text-[var(--survey-primary-content)]"
                      : index < 3
                        ? "bg-[var(--survey-primary-soft)] text-[var(--survey-primary)]"
                        : "text-[var(--survey-muted)]"
                  }`}
                >
                  {index + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-bold text-[var(--survey-heading)]">
                    {entry.displayName}
                    {entry.mine ? (
                      <span className="ml-1.5 text-[10px] font-semibold text-[var(--survey-primary)]">（我）</span>
                    ) : null}
                  </p>
                  <p className="mt-0.5 truncate text-[11px] text-[var(--survey-muted)]">
                    {entry.packId != null ? `${packNameOf(entry.packId)} · ` : ""}
                    完成 {entry.completedTasks} 题 · 爬过 {entry.floors} 层 · {formatDayTime(entry.finishedAt)}
                  </p>
                </div>
                <span className="shrink-0 text-right">
                  <span className="text-lg font-black text-[var(--survey-heading)]">{entry.score}</span>
                  <span className="text-[10px] text-[var(--survey-muted)]"> 分</span>
                </span>
              </article>
            ))}
          </div>
        )}
        <p className="text-center text-[11px] text-[var(--survey-muted)]">
          只展示已完成并结算的挑战 · 每位玩家取最好一局
          {isGameTypeBoard ? " · 玩法总榜合并该玩法全部任务包" : ""}
        </p>
      </main>
    );
  };

  const renderRun = () => {
    if (!run) return null;
    const warningUnacked = Boolean(task?.warning && warningAckId !== task.id);
    // 进度从起始层起算：一开局就在 0%，而不是按整栋楼显示 30%+。
    const progressStart = run.startingFloor ?? 1;
    const progress = Math.min(
      100,
      Math.max(0, Math.round(((run.currentFloor - progressStart) / Math.max(1, run.maxFloor - progressStart)) * 100)),
    );
    return (
      <>
        {renderHeader(run.packName, `${personaLabel(run.persona)} · ${modeLabel(run.mode)}`, true)}
        {warningUnacked && task ? (
          <div className="fixed inset-0 z-40">
            <button
              aria-label="关闭提醒遮罩"
              className="absolute inset-0 bg-black/60 backdrop-blur-[2px]"
              onClick={() => {}}
            />
            <div className="absolute inset-x-0 bottom-0 rounded-t-3xl border-t border-amber-300/40 bg-[var(--survey-card-bg)] p-5 pb-[calc(env(safe-area-inset-bottom)+20px)] shadow-[0_-16px_50px_-20px_rgba(180,83,9,.45)]">
              <TriangleAlert className="mx-auto h-10 w-10 text-amber-500" aria-hidden="true" />
              <h2 className="mt-2 text-center text-lg font-black text-[var(--survey-heading)]">开始前请先阅读提醒</h2>
              <p className="mt-1 text-center text-[11px] text-[var(--survey-muted)]">
                第 {run.currentFloor} 层任务「{task.title}」
              </p>
              <div className="mt-4 whitespace-pre-wrap rounded-2xl border border-amber-200/60 bg-amber-50 p-4 text-[13px] leading-6 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
                {task.warning}
              </div>
              <button
                type="button"
                onClick={() => setWarningAckId(task.id)}
                className="mt-4 w-full rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] py-3 text-sm font-bold text-[var(--survey-primary-content)]"
              >
                我已阅读并知晓（虚构扮演，注意安全）
              </button>
            </div>
          </div>
        ) : null}
        <main className="mx-auto max-w-xl space-y-4 px-5 py-5 lg:max-w-2xl">
          {notice ? (
            <div className="rounded-xl border border-[var(--survey-card-border)] bg-[var(--survey-primary-soft)] px-4 py-2.5 text-[13px] font-medium text-[var(--survey-primary)]">
              {notice}
            </div>
          ) : null}
          {earnedFlash ? (
            <div className="rounded-xl bg-emerald-100 px-4 py-2.5 text-center text-[13px] font-bold text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">
              {earnedFlash} · 已到第 {run.currentFloor} 层
            </div>
          ) : null}

          <section className="rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-4">
            <div className="flex items-center justify-between text-xs font-medium text-[var(--survey-muted)]">
              <span>楼层进度</span>
              <span>
                第 {run.currentFloor} / {run.maxFloor} 层
              </span>
            </div>
            <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-[var(--survey-bg)]">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[var(--survey-primary)] to-[var(--survey-secondary)] transition-[width] duration-500 ease-[var(--fx-ease)]"
                style={{ width: `${progress}%` }}
              />
            </div>
            <div className="mt-3 flex items-center justify-between text-xs text-[var(--survey-muted)]">
              <span>
                积分 <b className="text-base font-black text-[var(--survey-heading)]">{run.score}</b>
              </span>
              <span className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-[var(--survey-heading)]">
                <span className="inline-flex items-center gap-1">
                  <Ticket className="h-3.5 w-3.5" aria-hidden="true" />
                  跳过 ×{run.inventory.skipTickets}
                </span>
                <span className="inline-flex items-center gap-1">
                  <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                  加倍 ×{run.inventory.boosters}
                </span>
                <span className="inline-flex items-center gap-1">
                  <Shield className="h-3.5 w-3.5" aria-hidden="true" />
                  护盾 ×{run.inventory.shields}
                </span>
              </span>
            </div>
          </section>

          {task ? (
            <section className="rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-5 shadow-sm">
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs font-semibold tracking-wide text-[var(--survey-muted)]">
                  第 {run.currentFloor} 层任务
                </p>
                <span className="shrink-0 rounded-full bg-[var(--survey-primary-soft)] px-2.5 py-1 text-[11px] font-bold text-[var(--survey-primary)]">
                  {run.boosted ? `×2 · ${task.score * 2} 分` : `+${task.score} 分`}
                </span>
              </div>
              <h2 className="mt-2 inline-flex items-center gap-2 text-xl font-black leading-7 text-[var(--survey-heading)]">
                {run.boosted ? (
                  <Zap className="h-5 w-5 shrink-0 text-[var(--survey-primary)]" aria-hidden="true" />
                ) : null}
                {task.title}
              </h2>
              <p className="mt-3 whitespace-pre-wrap text-[15px] leading-7 text-[var(--survey-body)]">
                {task.description}
              </p>
            </section>
          ) : (
            <section className="rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-5 text-center text-sm text-[var(--survey-muted)]">
              正在抽取本层任务…
              <button
                type="button"
                disabled={acting}
                onClick={() => void act("abandon")}
                className="mt-3 block w-full rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] py-2 text-[13px] font-medium text-[var(--survey-body)]"
              >
                抽不到任务？放弃本局并保留进度
              </button>
            </section>
          )}

          <section className="space-y-2">
            <div className="flex gap-2">
              <button
                type="button"
                disabled={acting || !task}
                onClick={() => void act("complete")}
                className="flex-1 rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] py-3.5 text-sm font-bold text-[var(--survey-primary-content)] shadow-lg shadow-[color-mix(in_srgb,var(--survey-primary)_30%,transparent)] disabled:opacity-50"
              >
                {acting ? "处理中…" : task ? `完成 · +${run.boosted ? task.score * 2 : task.score} 分` : "完成"}
              </button>
              {!run.boosted && run.inventory.boosters > 0 && task ? (
                <button
                  type="button"
                  disabled={acting}
                  onClick={() => void act("boost")}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] px-4 py-3.5 text-sm font-semibold text-[var(--survey-body)] disabled:opacity-50"
                  title="本层完成后积分 ×2"
                >
                  <Zap className="h-4 w-4 text-[var(--survey-primary)]" aria-hidden="true" />
                  加倍
                </button>
              ) : null}
            </div>
            <button
              type="button"
              disabled={acting || !task || run.inventory.skipTickets <= 0}
              onClick={() => void act("skip")}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] py-2.5 text-sm font-semibold text-[var(--survey-body)] disabled:opacity-40"
              title={run.inventory.skipTickets <= 0 ? "商店里买跳过券后可用" : "跳过本层，不拿积分"}
            >
              <Ticket className="h-4 w-4 text-[var(--survey-primary)]" aria-hidden="true" />
              {run.inventory.skipTickets > 0 ? `跳过本层 ×${run.inventory.skipTickets}` : "没有跳过券"}
            </button>
            {run.inventory.shields > 0 ? (
              <button
                type="button"
                disabled={acting}
                onClick={() => void act("shield_exit")}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-[var(--survey-button-radius)] border border-emerald-200 py-2.5 text-[13px] font-semibold text-emerald-600 dark:border-emerald-900 dark:text-emerald-400"
              >
                <Shield className="h-4 w-4" aria-hidden="true" />
                用护盾提前结算（保留成绩）
              </button>
            ) : null}
          </section>
          <button
            type="button"
            disabled={acting}
            onClick={() => void act("abandon")}
            className="w-full rounded-[var(--survey-button-radius)] py-2 text-center text-[13px] font-medium text-red-400 hover:bg-red-50 disabled:opacity-50 dark:hover:bg-red-950/30"
          >
            放弃挑战并结算
          </button>
        </main>
      </>
    );
  };

  const renderDone = () => {
    if (!settlement) return null;
    const { grade, copy, run: finishedRun } = settlement;
    const style = GRADE_STYLE[grade];
    return (
      <>
        {renderHeader("挑战完成", finishedRun.packName, true)}
        <main className="mx-auto max-w-xl px-5 py-8 text-center lg:max-w-2xl">
          {notice ? (
            <div className="mb-5 rounded-xl border border-[var(--survey-card-border)] bg-[var(--survey-primary-soft)] px-4 py-2.5 text-[13px] font-medium text-[var(--survey-primary)]">
              {notice}
            </div>
          ) : null}
          <div
            className={`mx-auto grid h-24 w-24 place-items-center rounded-full bg-gradient-to-br text-white shadow-xl ${style.ring}`}
          >
            <span className="text-5xl font-black tracking-tight">{grade}</span>
          </div>
          <h1 className="mt-5 text-2xl font-black text-[var(--survey-heading)]">{copy.title}</h1>
          <p className="mx-auto mt-3 max-w-md text-[15px] leading-7 text-[var(--survey-body)]">{copy.text}</p>

          <div className="mx-auto mt-6 grid max-w-md grid-cols-3 gap-2">
            <div className="rounded-xl border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-3">
              <p className="text-lg font-black text-[var(--survey-heading)]">{finishedRun.completedTasks}</p>
              <p className="text-[11px] text-[var(--survey-muted)]">完成层数</p>
            </div>
            <div className="rounded-xl border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-3">
              <p className="text-lg font-black text-[var(--survey-heading)]">{finishedRun.score}</p>
              <p className="text-[11px] text-[var(--survey-muted)]">积分</p>
            </div>
            <div className="rounded-xl border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] p-3">
              <p className="text-lg font-black text-[var(--survey-heading)]">{modeLabel(finishedRun.mode)}</p>
              <p className="text-[11px] text-[var(--survey-muted)]">模式</p>
            </div>
          </div>

          {settlement.newAchievements?.length ? (
            <div className="mx-auto mt-5 max-w-md rounded-[var(--survey-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] px-4 py-3">
              <p className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--survey-heading)]">
                <Medal className="h-4 w-4 text-[var(--survey-primary)]" aria-hidden="true" />
                解锁新成就
              </p>
              <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                {settlement.newAchievements.map((item) => (
                  <span
                    key={item.code}
                    className="flex items-center gap-1.5 rounded-full bg-[var(--survey-primary-soft)] px-3 py-1 text-xs font-semibold text-[var(--survey-heading)]"
                  >
                    <span aria-hidden>{item.icon}</span>
                    {item.title}
                  </span>
                ))}
              </div>
              <a
                className="mt-2 inline-block text-[11px] font-semibold text-[var(--survey-primary)] underline"
                href="/me"
              >
                去「我的」看看全部徽章
              </a>
            </div>
          ) : null}

          <div className="mx-auto mt-6 flex max-w-md flex-col gap-2">
            <button
              type="button"
              disabled={shareBusy}
              onClick={() => void shareToTreehole(finishedRun)}
              className={
                sharedPostId
                  ? "rounded-[var(--survey-button-radius)] border border-emerald-200 bg-emerald-50 py-2.5 text-sm font-semibold text-emerald-600 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-400"
                  : "rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] py-2.5 text-sm font-bold text-[var(--survey-primary-content)] disabled:opacity-60"
              }
            >
              {shareBusy
                ? "发布中…"
                : sharedPostId
                  ? `已匿名晒到树洞 #${sharedPostId}`
                  : "匿名晒进度到树洞（自动同步频道）"}
            </button>
            {sharedPostId ? (
              <a
                href="/plaza?tab=treehole"
                className="rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] py-2.5 text-center text-sm font-semibold text-[var(--survey-body)]"
              >
                去树洞广场看看
              </a>
            ) : null}
            <button
              type="button"
              onClick={() => void copySummary()}
              className="rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] py-2.5 text-sm font-semibold text-[var(--survey-body)]"
            >
              {copied ? "已复制 ✓" : "复制结局文字"}
            </button>
            <button
              type="button"
              onClick={() => {
                setPackId(finishedRun.packId);
                setBoardPackId(finishedRun.packId);
                setBoardScope({ packId: finishedRun.packId });
                setBoardMode(finishedRun.mode);
                setBoardEntries(null);
                setScreen("home");
                setActiveTab("board");
                void loadBoard({ packId: finishedRun.packId }, finishedRun.mode);
              }}
              className="inline-flex items-center justify-center gap-1.5 rounded-[var(--survey-button-radius)] border border-[var(--survey-card-border)] bg-[var(--survey-card-bg)] py-2.5 text-sm font-semibold text-[var(--survey-body)]"
            >
              <Trophy className="h-4 w-4 text-[var(--survey-primary)]" aria-hidden="true" />
              看看这个任务包的排行榜
            </button>
            <button
              type="button"
              disabled={starting}
              onClick={() => {
                if (lastConfigRef.current) void startGame(lastConfigRef.current);
              }}
              className="rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] py-3 text-sm font-bold text-[var(--survey-primary-content)] disabled:opacity-60"
            >
              {starting ? "正在开局…" : "再来一局"}
            </button>
            <button
              type="button"
              onClick={() => {
                setHistory(null);
                goHome();
              }}
              className="rounded-[var(--survey-button-radius)] py-2 text-sm font-medium text-[var(--survey-muted)]"
            >
              返回大厅
            </button>
          </div>
          <p className="mt-3 text-[11px] text-[var(--survey-muted)]">
            晒进度需从 Telegram 机器人打开；匿名展示，不会带你的昵称。
          </p>
        </main>
      </>
    );
  };

  const renderThemePicker = () => (
    <ThemePickerSheet
      open={themePickerOpen}
      onClose={() => setThemePickerOpen(false)}
      selected={themePreset}
      onSelect={selectTheme}
      defaultLabel="默认主题"
    />
  );

  // 插件玩法宿主屏：骨架与爬塔 run 屏一致，玩法本身交给 PluginGamePlay
  // （它自带 18+ 门禁、进行中局恢复与服务端权威结算）。返回按钮由
  // renderHeader 的 showBack 提供，落到 goHome()。
  const renderPluginPlay = () =>
    pluginPlay ? (
      <>
        {renderHeader(pluginPlay.title, "插件玩法 · 自动保存", true)}
        <main className="mx-auto max-w-xl space-y-4 px-5 py-5 lg:max-w-2xl">
          {notice ? (
            <div className="rounded-xl border border-[var(--survey-card-border)] bg-[var(--survey-primary-soft)] px-4 py-2.5 text-[13px] font-medium text-[var(--survey-primary)]">
              {notice}
            </div>
          ) : null}
          {pluginFinished ? (
            <button
              type="button"
              onClick={() => {
                setPluginFinished(false);
                setPluginPlay(null);
                goHome();
              }}
              className="w-full rounded-[var(--survey-button-radius)] bg-[var(--survey-primary)] py-3 text-sm font-bold text-[var(--survey-primary-content)] shadow-lg shadow-[color-mix(in_srgb,var(--survey-primary)_30%,transparent)]"
            >
              完成，返回大厅
            </button>
          ) : null}
          <PluginGamePlay
            packId={pluginPlay.packId}
            pluginId={pluginPlay.pluginId}
            // /trial 场景没有答卷字段可回填，value 恒为 undefined（prop 必传）。
            value={undefined}
            persona={persona ?? run?.persona ?? "male"}
            mode={mode}
            onResult={(next) => {
              // completed=true 表示这一局已由服务端结算入榜；之后首页的
              // 「进行中」卡片靠 refreshHome 清掉，历史记录热更新。
              if (next.completed) {
                setNotice("本局已完成，成绩已计入排行");
                setPluginFinished(true);
                void refreshHome();
                if (history !== null) void loadHistory();
              }
            }}
          />
        </main>
      </>
    ) : null;

  if (screen === "run") {
    return (
      <div
        className="survey-glow min-h-dvh"
        data-theme={resolvedPreset ?? undefined}
        style={{ ...themeVars.vars, ...themeVars.background }}
      >
        {renderRun()}
        {renderThemePicker()}
      </div>
    );
  }

  if (screen === "plugin") {
    return (
      <div
        className="survey-glow min-h-dvh"
        data-theme={resolvedPreset ?? undefined}
        style={{ ...themeVars.vars, ...themeVars.background }}
      >
        {renderPluginPlay()}
        {renderThemePicker()}
      </div>
    );
  }

  if (screen === "shop") {
    return (
      <div
        className="survey-glow min-h-dvh"
        data-theme={resolvedPreset ?? undefined}
        style={{ ...themeVars.vars, ...themeVars.background }}
      >
        {renderShop()}
        {renderThemePicker()}
      </div>
    );
  }

  if (screen === "done") {
    return (
      <div
        className="survey-glow min-h-dvh"
        data-theme={resolvedPreset ?? undefined}
        style={{ ...themeVars.vars, ...themeVars.background }}
      >
        {renderDone()}
        {renderThemePicker()}
      </div>
    );
  }

  return (
    <div
      className="survey-glow min-h-dvh pb-24"
      data-theme={resolvedPreset ?? undefined}
      style={{ ...themeVars.vars, ...themeVars.background }}
    >
      {renderHeader("小游戏", "选一个玩法和包，开始你的挑战", false, true)}
      {activeTab === "home" ? renderHomeContent() : activeTab === "runs" ? renderRunsContent() : renderBoardContent()}
      {renderAdultAckModal()}
      {renderThemePicker()}
      <BottomNav />
    </div>
  );
}
