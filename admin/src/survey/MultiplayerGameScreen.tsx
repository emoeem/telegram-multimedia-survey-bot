import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, Eye, Link2, LogOut, Swords, Volume2, VolumeX, WifiOff } from "lucide-react";
import { PageHeader } from "./PageHeader";
import { ScreenShell, ThemeAction, usePublicTheme } from "./ScreenShell";
import { ErrorState } from "./PublicPrimitives";
import { useDialogs } from "../components/Dialogs";
import { safeCopy } from "./clipboard";
import { GameLobbyEntry, GameLobbyRoomPanel } from "./GameLobby";
import { ChatPanel } from "./ChatPanel";
import { UnknownGameBoard, resolveGameBoard } from "./game-boards";
import { FALLBACK_GAME_TYPES, findGameType, isRoomPlayerReady, type RoomPlayerRow } from "./game-lobby-logic";
import {
  closeGameRoom,
  createGameRoom,
  fetchGameRoomState,
  fetchGameTypes,
  GameRoomConnection,
  joinGameRoom,
  selfDisplayName,
  type GameConnectionStatus,
  fetchGameRooms,
  type GameRoomListItem,
} from "./game-room-client";
import { chatTabsFor, mergeChatMessage, normalizeRoomCode, opponentLikelyOffline } from "./game-room-logic";
import {
  buildWerewolfRoomConfig,
  werewolfChatMembership,
  WEREWOLF_DEFAULT_HOST_CONFIG,
  type WerewolfHostConfigForm,
} from "./game-room-logic";
import { WerewolfHostConfigPanel } from "./WerewolfBoard";
import {
  armGameSoundGestureUnlock,
  countdownTickDue,
  deriveGameSoundEvents,
  gameSoundIsEnabled,
  playGameSound,
  setGameSoundEnabled,
  subscribeGameSound,
} from "./game-sound";
import type {
  GameChatChannel,
  GameChatMessage,
  GamePlayerView,
  GamePublicView,
} from "../../../src/game/multiplayer/engine-types";

/**
 * 多人对局房（/game，批次：Lobby/Board 分层）。
 *
 * 三层结构，新增玩法只加 Board 组件 + 注册（game-boards.tsx 一行）：
 * - 房间壳（本文件）：连接管理（WS + 断线重连 + REST 兜底）、房间头
 *   （房间码/复制/关闭/离开）、连接/观战/掉线横幅，以及 Board 按
 *   view.gameType 分发（未知玩法渲染 UnknownGameBoard）；
 * - 大厅层（GameLobby.tsx）：创建/加入/玩家列表/准备/开局/观战提示，
 *   完全 gameType 无关；
 * - Board 层（*BoardPanel）：玩法私有渲染（棋盘/牌桌/悔棋求和/结算）。
 *
 * 「我是谁」不引入新身份体系：REST create/join/state 信封带 you（Worker
 * 鉴权后自己的座位令牌 seatToken，见 game-api.ts——修复 1 起 `you` 不再携带
 * participantHash，公开对位键统一是座位令牌），用它对回信封 players 即
 * 得到自己的 isHost/ready；WS 帧不重复携带——身份在一次连接内不变。
 *
 * 玩法列表来自 GET /api/game/types（失败回退 FALLBACK_GAME_TYPES 静态五子
 * 棋入口）；?type=<gameType> 预选创建的玩法，?room=<房间码> 直达加入。
 */
export function MultiplayerGameScreen() {
  const themeState = usePublicTheme();
  const { toast, confirm } = useDialogs();

  const [roomId, setRoomId] = useState<number | null>(null);
  const [view, setView] = useState<GamePlayerView | GamePublicView | null>(null);
  const [role, setRole] = useState<"player" | "spectator">("spectator");
  const [connection, setConnection] = useState<GameConnectionStatus>("closed");
  const [transportMode, setTransportMode] = useState<"ws" | "polling">("ws");
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joinInput, setJoinInput] = useState(() => {
    const fromUrl = new URLSearchParams(window.location.search).get("room");
    return fromUrl === null ? "" : fromUrl;
  });
  /** ?type= 预选玩法（创建用）；null = 跟随玩法列表首个。 */
  const [selectedType, setSelectedType] = useState<string | null>(() => {
    const raw = new URLSearchParams(window.location.search).get("type");
    return raw !== null && /^[a-z0-9_-]+$/.test(raw) ? raw : null;
  });
  /** 已注册玩法列表（null = 未拉到，渲染静态兜底，入口不闪空）。 */
  const [gameTypes, setGameTypes] = useState<typeof FALLBACK_GAME_TYPES | null>(null);
  /** 房间进入瞬间的剩余毫秒快照，与本地时钟配合做倒计时显示。 */
  const [syncedRemaining, setSyncedRemaining] = useState<{ ms: number | null; at: number }>({ ms: null, at: 0 });
  const [clockMs, setClockMs] = useState(() => Date.now());
  /** presence 推送的在线人数（null = 还没收到首条推送，不做掉线判定）。 */
  const [online, setOnline] = useState<{ players: number; spectators: number } | null>(null);
  /** 我的座位令牌（REST 快照 you 字段；一次连接内不变）。 */
  const [myHash, setMyHash] = useState<string | null>(null);
  /** 房间内聊天：服务端推送的全部消息（跨频道存放，ChatPanel 按页签过滤）。 */
  const [chatMessages, setChatMessages] = useState<GameChatMessage[]>([]);
  /** 狼人杀建房配置（时限/托管/板子预设）：仅创建狼人杀房间时随 config 下发。 */
  const [werewolfConfig, setWerewolfConfig] = useState<WerewolfHostConfigForm>(WEREWOLF_DEFAULT_HOST_CONFIG);

  const connRef = useRef<GameRoomConnection | null>(null);
  const versionRef = useRef(0);
  const autoJoinedRef = useRef(false);
  /** 上一帧房间视图：声音差分（deriveGameSoundEvents）用帧间对比推事件。 */
  const viewRef = useRef<GamePlayerView | GamePublicView | null>(null);
  /** myHash 的 ref 镜像：onState 回调闭包里拿到的是最新值而非挂连接时的旧值。 */
  const myHashRef = useRef<string | null>(null);
  /** 对局音效开关（页头小喇叭）：引擎订阅驱动同步。 */
  const [soundOn, setSoundOn] = useState(() => gameSoundIsEnabled());

  // 声音合规闸门：首次用户手势（pointerdown/touchstart/keydown）解锁
  // AudioContext——手势前 WS 推送驱动的任何声音都不播放。
  useEffect(() => {
    armGameSoundGestureUnlock();
    return subscribeGameSound(() => setSoundOn(gameSoundIsEnabled()));
  }, []);

  // 倒计时本地走秒：500ms 一跳，配合 syncedRemaining 换算剩余时间。
  useEffect(() => {
    const timer = setInterval(() => setClockMs(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);

  /** 本地走秒后的回合剩余毫秒（无时限/未同步为 null）——Board 与倒计时 tick 共用。 */
  const remainingNow = syncedRemaining.ms === null ? null : syncedRemaining.ms - (clockMs - syncedRemaining.at);

  // 倒计时 ≤10s 每秒 tick：纯函数判定「跨秒且真实走秒」，换手重置/重连跳变不响。
  const prevRemainingRef = useRef<number | null>(null);
  useEffect(() => {
    if (view === null || view.status !== "playing") {
      prevRemainingRef.current = null;
      return;
    }
    const prev = prevRemainingRef.current;
    prevRemainingRef.current = remainingNow;
    if (countdownTickDue(prev, remainingNow)) playGameSound("countdown_tick");
  }, [clockMs, remainingNow, view]);

  // 已注册玩法列表：入口卡与开局人数下限都从它来；拉不到（部署未升级/
  // 网络失败）回退静态五子棋入口，入口在任何部署下都不消失。
  useEffect(() => {
    let cancelled = false;
    void fetchGameTypes().then((result) => {
      if (!cancelled) setGameTypes(result.ok ? result.data : FALLBACK_GAME_TYPES);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // 卸载时彻底断开，不给休眠连接留尾巴。
  useEffect(
    () => () => {
      connRef.current?.dispose();
      connRef.current = null;
    },
    [],
  );

  // ------------------------------------------------------------------
  // 进入 / 退出房间
  // ------------------------------------------------------------------

  const syncGameUrl = useCallback((next: { type?: string | null; room?: number | null }) => {
    const url = new URL(window.location.href);
    if (next.type !== undefined) {
      if (next.type) url.searchParams.set("type", next.type);
      else url.searchParams.delete("type");
    }
    if (next.room !== undefined) {
      if (next.room !== null) url.searchParams.set("room", String(next.room));
      else url.searchParams.delete("room");
    }
    window.history.replaceState(null, "", url.toString());
  }, []);

  const hydrateRoomSnapshot = useCallback(
    (nextView: GamePlayerView | GamePublicView, nextRole: "player" | "spectator") => {
      viewRef.current = nextView;
      setView(nextView);
      setRole(nextRole);
      versionRef.current = nextView.version;
      setSyncedRemaining({ ms: nextView.remainingMs, at: Date.now() });
    },
    [],
  );

  const exitRoom = useCallback(() => {
    connRef.current?.dispose();
    connRef.current = null;
    setRoomId(null);
    setView(null);
    setRole("spectator");
    setConnection("closed");
    setTransportMode("ws");
    setReconnectAttempt(0);
    setSyncedRemaining({ ms: null, at: 0 });
    setOnline(null);
    myHashRef.current = null;
    setMyHash(null);
    viewRef.current = null;
    setChatMessages([]);
    versionRef.current = 0;
    syncGameUrl({ room: null });
  }, [syncGameUrl]);

  const attachConnection = useCallback(
    (id: number) => {
      connRef.current?.dispose();
      setTransportMode("ws");
      const connection = new GameRoomConnection({
        roomId: id,
        onState: (nextView, nextRole) => {
          // 对局声音的唯一入口：服务端权威状态的帧间差分推事件（首帧不响）。
          // 本地点击不预放——等回声，双方同一时刻听到同一个声音。
          const prevView = viewRef.current;
          viewRef.current = nextView;
          for (const sound of deriveGameSoundEvents({
            gameType: nextView.gameType,
            role: nextRole,
            myHash: myHashRef.current,
            prev: prevView,
            next: nextView,
          })) {
            playGameSound(sound);
          }
          setView(nextView);
          setRole(nextRole);
          versionRef.current = nextView.version;
          setSyncedRemaining({ ms: nextView.remainingMs, at: Date.now() });
        },
        onNotice: (message) => toast({ message, variant: "error" }),
        onFatal: (message) => {
          exitRoom();
          setError(message);
        },
        onStatus: (status, attempt) => {
          setConnection(status);
          setReconnectAttempt(attempt);
        },
        onTransport: (mode) => setTransportMode(mode),
        onPresence: (counts) => setOnline(counts),
        // 房间内聊天：单条推送按 seq 去重合入；重连/进房的历史整包替换。
        // 上屏以服务端为准（回显即上屏），被拒的消息不会出现在列表里。
        onChat: (message) => {
          setChatMessages((prev) => mergeChatMessage(prev, message));
          // 消息 pop 与对局音效同一条总线（自己的回显不响；历史补发不响）。
          if (message.fromSeat !== myHashRef.current) playGameSound("chat_pop");
        },
        onChatHistory: (messages) => setChatMessages(messages),
      });
      connRef.current = connection;
      setRoomId(id);
      setConnection("connecting");
      syncGameUrl({ room: id });
      connection.connect();
    },
    [exitRoom, syncGameUrl, toast],
  );

  const enterRoom = useCallback(
    async (id: number) => {
      setError(null);
      setBusy(true);
      try {
        const stateResult = await fetchGameRoomState(id);
        if (!stateResult.ok) {
          setError(
            stateResult.error.code === "room_not_found"
              ? "房间不存在或已被回收，请核对房间码"
              : stateResult.error.message,
          );
          return;
        }
        let snapshot = stateResult.data;
        if (snapshot.role !== "player") {
          // 还不是本房间玩家：先尝试入座。服务端在满员/已开局时不再报错，
          // 而是把请求降级为只读观战（spectatorFallback）——第三人进入房间
          // 就能看到对局，不占座位、不可操作。
          const joinResult = await joinGameRoom(id, selfDisplayName());
          if (joinResult.ok) {
            snapshot = joinResult.data;
            if (snapshot.role === "spectator") {
              toast({
                message: snapshot.spectatorFallback
                  ? "对局进行中或房间已满，你将以观战身份看这一局"
                  : "你以观战身份进入了房间",
                variant: "info",
              });
            }
          } else {
            const retry = await fetchGameRoomState(id);
            if (!retry.ok) {
              setError(joinResult.error.message);
              return;
            }
            snapshot = retry.data;
            toast({ message: "房间已满，你将以观战身份看这一局", variant: "info" });
          }
        }
        // 自己的座位令牌只随 REST 快照更新（身份一次连接内不变，WS 帧不重复
        // 携带）；信封 players 里以它定位「我的行」（修复 1：不再用哈希对位）。
        myHashRef.current = snapshot.selfSeatToken;
        setMyHash(snapshot.selfSeatToken);
        hydrateRoomSnapshot(snapshot.view, snapshot.role);
        attachConnection(snapshot.roomId);
      } finally {
        setBusy(false);
      }
    },
    [attachConnection, hydrateRoomSnapshot, toast],
  );

  // ?room=<房间码> 直达：进屏自动走加入流程（粘贴链接/深链接落地的路径）。
  useEffect(() => {
    if (autoJoinedRef.current) return;
    const rawParam = new URLSearchParams(window.location.search).get("room");
    if (rawParam === null) return;
    autoJoinedRef.current = true;
    const requested = normalizeRoomCode(rawParam);
    if (requested === null) {
      // 链接带了房间参数但解析不出：明说，而不是静默停在大厅。
      setError("链接里的房间码无效，请让好友重新发送邀请");
      return;
    }
    void enterRoom(requested);
  }, [enterRoom]);

  // ------------------------------------------------------------------
  // 玩法元数据（大厅入口与开局人数下限都来自它）
  // ------------------------------------------------------------------

  const types = gameTypes ?? FALLBACK_GAME_TYPES;
  /** 生效的创建玩法：?type= 命中已注册列表就用它，否则取列表首个。 */
  const effectiveType = useMemo(() => {
    if (selectedType !== null && findGameType(types, selectedType) !== null) return selectedType;
    return types[0]?.name ?? "gomoku";
  }, [selectedType, types]);
  const selectedGame = useMemo(() => findGameType(types, effectiveType), [types, effectiveType]);
  /** 房间内以实际对局的 gameType 为准，避免 ?room= 直入非默认玩法时标题误显「五子棋」。 */
  const activeGame = useMemo(
    () => findGameType(types, view?.gameType ?? effectiveType) ?? selectedGame,
    [effectiveType, selectedGame, types, view?.gameType],
  );

  // 0108 房间大厅：所选玩法等待中的公共房间（可点击直加）。挂载/换玩法/手动刷新时拉取。
  const [roomList, setRoomList] = useState<GameRoomListItem[]>([]);
  const [roomsLoading, setRoomsLoading] = useState(false);
  const [roomsError, setRoomsError] = useState<string | null>(null);
  const refreshRooms = useCallback(async () => {
    setRoomsLoading(true);
    setRoomsError(null);
    try {
      const result = await fetchGameRooms("lobby", effectiveType);
      if (!result.ok) {
        setRoomsError(result.error.message);
        setRoomList([]);
        return;
      }
      setRoomList((result.data.rooms ?? []).filter((room) => room.gameType === effectiveType));
    } catch (error) {
      setRoomsError(String(error));
    } finally {
      setRoomsLoading(false);
    }
  }, [effectiveType]);
  useEffect(() => {
    if (roomId === null) void refreshRooms();
  }, [roomId, refreshRooms]);

  // ------------------------------------------------------------------
  // 房间信封派生（先于动作回调声明）：我的行 + 在座状态
  // ------------------------------------------------------------------

  const players: RoomPlayerRow[] = useMemo(() => (view?.players ?? []) as RoomPlayerRow[], [view]);
  /** 「我的行」按自己的座位令牌对回信封 players；观战者不在座为 null。 */
  const mePlayer = useMemo(
    () => players.find((player) => player.seatToken === myHash && player.leftAt === null) ?? null,
    [myHash, players],
  );
  const amHost = mePlayer?.isHost ?? false;
  const myReady = mePlayer !== null && isRoomPlayerReady(mePlayer);

  // ------------------------------------------------------------------
  // 房间内动作
  // ------------------------------------------------------------------

  const copyRoomCode = useCallback(async () => {
    if (roomId === null) return;
    const copied = await safeCopy(String(roomId));
    toast(
      copied
        ? { message: "房间码已复制，发给好友就能一起玩", variant: "success" }
        : { message: "复制失败，请手动记下房间码", variant: "error" },
    );
  }, [roomId, toast]);

  const copyInviteLink = useCallback(async () => {
    if (roomId === null) return;
    const gameType = view?.gameType ?? effectiveType;
    const link = `${window.location.origin}/game?type=${encodeURIComponent(gameType)}&room=${roomId}`;
    const copied = await safeCopy(link);
    toast(
      copied
        ? { message: "邀请链接已复制，好友点开即可直接进入房间", variant: "success" }
        : { message: "复制失败，请手动复制地址栏链接", variant: "error" },
    );
  }, [effectiveType, roomId, toast, view?.gameType]);

  const handleCreate = useCallback(
    async (createVisibility: "public" | "private" = "public") => {
      setBusy(true);
      setError(null);
      try {
        // 狼人杀随建房下发房主配置（时限/托管/板子预设）；其它玩法无配置面。
        const config = effectiveType === "werewolf" ? buildWerewolfRoomConfig(werewolfConfig) : undefined;
        const result = await createGameRoom(effectiveType, selfDisplayName(), config, createVisibility);
        if (!result.ok) {
          setError(result.error.message);
          return;
        }
        // 建房是唯一不经 enterRoom 的进房路径：这里必须同步落「我的行」锚点
        // （REST 信封 you），否则 mePlayer 恒 null——房主在 lobby 被渲染成观战
        // （无准备/开局按钮、房间头无「关闭房间」），建→备→开局链路第一步即断。
        myHashRef.current = result.data.selfSeatToken;
        setMyHash(result.data.selfSeatToken);
        hydrateRoomSnapshot(result.data.view, result.data.role);
        attachConnection(result.data.roomId);
      } finally {
        setBusy(false);
      }
    },
    [attachConnection, effectiveType, hydrateRoomSnapshot, werewolfConfig],
  );

  const handleJoinInput = useCallback(async () => {
    const id = normalizeRoomCode(joinInput);
    if (id === null) {
      setError("房间码是创建房间时生成的一串数字，请核对后再试");
      return;
    }
    await enterRoom(id);
  }, [enterRoom, joinInput]);

  const leaveRoom = useCallback(() => {
    connRef.current?.sendLeave();
    exitRoom();
    window.setTimeout(() => void refreshRooms(), 250);
  }, [exitRoom, refreshRooms]);

  const startGame = useCallback(() => {
    connRef.current?.sendStart();
  }, []);

  const toggleReady = useCallback(() => {
    connRef.current?.sendReady(!myReady);
  }, [myReady]);

  const handleCloseRoom = useCallback(async () => {
    if (roomId === null) return;
    const agreed = await confirm({
      title: "关闭房间",
      message: "关闭后房间立即结束，双方都无法再进入。确定关闭吗？",
      confirmLabel: "关闭房间",
      variant: "danger",
    });
    if (!agreed) return;
    const result = await closeGameRoom(roomId);
    if (!result.ok) {
      toast({ message: result.error.message, variant: "error" });
      return;
    }
    toast({ message: "房间已关闭", variant: "success" });
    exitRoom();
  }, [confirm, exitRoom, roomId, toast]);

  /** Board 统一的动作通道：幂等键/版本号由 GameRoomConnection 收口。 */
  const sendBoardAction = useCallback(async (action: string, payload?: unknown) => {
    if (connRef.current === null) throw new Error("连接已关闭");
    await connRef.current.sendAction(action, payload, versionRef.current);
  }, []);

  // ChatPanel 的发送通道（fire-and-forget）：上屏以服务端回显为准，被拒
  // （超限/限流/频道无资格）经 error 帧 → onNotice 弹提示。
  const sendChatText = useCallback((channel: GameChatChannel, text: string, clientId: string) => {
    connRef.current?.sendChatText(channel, text, clientId);
  }, []);
  const sendChatVoice = useCallback(
    (
      channel: GameChatChannel,
      voice: { audioBase64: string; durationMs: number; mimeType: string },
      clientId: string,
    ) => {
      connRef.current?.sendChatVoice(channel, voice, clientId);
    },
    [],
  );
  const sendChatImage = useCallback((channel: GameChatChannel, dataUrl: string, clientId: string) => {
    connRef.current?.sendChatImage(channel, dataUrl, clientId);
  }, []);
  /** 可用频道页签：all 恒在；狼人杀把引擎视图里的狼人/出局资格传进
   * chatTabsFor 的 membership 参数点亮 wolves/dead 页签（存活狼人 → wolves，
   * 出局玩家 → dead）；其它玩法 membership 恒 false，页签集合与从前一致；
   * 观战者另可见「观战·出局」频道。 */
  const chatTabs = useMemo(() => chatTabsFor(role, werewolfChatMembership(view)), [role, view]);

  // ------------------------------------------------------------------
  // 渲染
  // ------------------------------------------------------------------

  const renderConnectionBanner = () => {
    if (view === null || connection === "open") return null;
    return (
      <div
        role="alert"
        className="flex items-center gap-2 rounded-xl bg-[color-mix(in_srgb,var(--app-warning)_14%,transparent)] px-3 py-2 text-[12px] font-medium text-[var(--app-warning)]"
      >
        <WifiOff className="h-4 w-4 shrink-0" aria-hidden="true" />
        {reconnectAttempt > 0 ? `连接中断，正在自动重连（第 ${reconnectAttempt} 次）…` : "正在连接房间…"}
      </div>
    );
  };

  /** 观战标识：第三人/满员降级进来的只读身份，一眼可辨。 */
  const renderSpectatorBadge = () => {
    if (view === null || role !== "spectator") return null;
    return (
      <div
        role="status"
        className="flex items-center gap-2 rounded-xl bg-[var(--survey-primary-soft)] px-3 py-2 text-[12px] font-semibold text-[var(--survey-primary)]"
      >
        <Eye className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          观战模式 · 你可以实时看这一局，但不能参与操作
          {online !== null && online.spectators > 1 ? `（当前 ${online.spectators} 人观战）` : ""}
        </span>
      </div>
    );
  };

  /** 对手掉线提示：presence 显示对局中在线玩家不足两人时亮起。 */
  const renderOfflineBanner = () => {
    const opponentOffline = opponentLikelyOffline(view?.status ?? null, online?.players ?? null);
    if (!opponentOffline || role !== "player") return null;
    return (
      <div
        role="alert"
        className="flex items-center gap-2 rounded-xl bg-[color-mix(in_srgb,var(--app-warning)_14%,transparent)] px-3 py-2 text-[12px] font-medium text-[var(--app-warning)]"
      >
        <WifiOff className="h-4 w-4 shrink-0" aria-hidden="true" />
        对方似乎已掉线，等待重连…（回合超时会判负）
      </div>
    );
  };

  const renderRoomHeader = () => (
    <section className="survey-card flex items-center justify-between gap-3 p-4">
      <div className="min-w-0">
        <p className="text-[11px] font-semibold text-[var(--survey-muted)]">房间码</p>
        <p className="text-2xl font-black tabular-nums tracking-[0.2em] text-[var(--survey-heading)]">{roomId}</p>
        <p className="mt-0.5 truncate text-[11px] text-[var(--survey-muted)]">
          把这串数字发给好友，对方在本页输入即可加入
        </p>
      </div>
      <div className="flex shrink-0 flex-col items-center gap-2">
        <div className="flex items-center gap-2">
          {/* 对局音效开关（小喇叭）：与「我的」设置同一状态源；切换给一声反馈。 */}
          <button
            type="button"
            className="survey-icon-btn"
            aria-label={soundOn ? "关闭对局音效" : "开启对局音效"}
            aria-pressed={soundOn}
            title={soundOn ? "关闭对局音效" : "开启对局音效"}
            onClick={() => {
              setGameSoundEnabled(!soundOn);
              if (!soundOn) playGameSound("turn_you");
            }}
          >
            {soundOn ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
          </button>
          <button
            type="button"
            className="survey-icon-btn"
            aria-label="复制房间码"
            title="复制房间码"
            onClick={() => void copyRoomCode()}
          >
            <Copy className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="survey-icon-btn"
            aria-label="复制邀请链接"
            title="复制邀请链接"
            onClick={() => void copyInviteLink()}
          >
            <Link2 className="h-4 w-4" />
          </button>
        </div>
        {amHost ? (
          <button
            type="button"
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--app-danger)]"
            onClick={() => void handleCloseRoom()}
          >
            <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
            关闭房间
          </button>
        ) : (
          <button
            type="button"
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--survey-muted)]"
            onClick={leaveRoom}
          >
            <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
            离开房间
          </button>
        )}
      </div>
    </section>
  );

  const renderRoom = () => {
    if (roomId === null) return null;
    if (view === null) {
      // WS 首帧还没到：只渲染房间头与占位，不落错误态。
      return (
        <div className="space-y-4">
          {renderRoomHeader()}
          {renderConnectionBanner()}
          <p className="py-10 text-center text-[13px] text-[var(--survey-muted)]">正在进入房间…</p>
        </div>
      );
    }
    if (view.status === "closed") {
      return (
        <div className="space-y-4">
          {renderRoomHeader()}
          <ErrorState message="房间已关闭，本局到此为止。回大厅再开一局，或把新房间码发给好友。" />
          <button type="button" className="btn btn-primary w-full" onClick={exitRoom}>
            返回大厅
          </button>
        </div>
      );
    }
    const lobbyMinPlayers = findGameType(types, view.gameType)?.minPlayers ?? null;
    const BoardPanel = resolveGameBoard(view.gameType);
    return (
      <div className="space-y-4">
        {renderRoomHeader()}
        {renderConnectionBanner()}
        {renderSpectatorBadge()}
        {renderOfflineBanner()}
        {view.status === "lobby" ? (
          <GameLobbyRoomPanel
            players={players}
            status={view.status}
            role={role}
            amHost={amHost}
            isPlayer={role === "player" && mePlayer !== null}
            myReady={myReady}
            minPlayers={lobbyMinPlayers}
            onToggleReady={toggleReady}
            onStart={startGame}
          />
        ) : null}
        {/* M8 房间双区：对局/结算 ≥lg 棋盘主列 + 聊天侧栏（sticky）；大厅态
        保持纵堆（等待面板本身轻量）。属性全部原样透传，不改任何回调。 */}
        <div
          className={
            view.status === "playing" || view.status === "settled" ? "room-stage-grid is-playing" : "room-stage-grid"
          }
        >
          {BoardPanel !== null ? (
            <BoardPanel
              view={view}
              role={role}
              connection={connection}
              online={online}
              remainingNow={remainingNow}
              sendAction={sendBoardAction}
              onExitRoom={exitRoom}
            />
          ) : (
            <UnknownGameBoard gameType={view.gameType} />
          )}
          {/* 房间内聊天：大厅（lobby）与对局（playing）都接入；settled 后服务端
          即焚拒新消息，面板只剩空列表提示。 */}
          <div className="room-chat-col min-w-0">
            <ChatPanel
              messages={chatMessages}
              myHash={myHash}
              role={role}
              connected={connection === "open" && transportMode !== "polling"}
              disabledReason={transportMode === "polling" ? "当前为轮询对局通道，房间聊天暂不可用" : null}
              tabs={chatTabs}
              onSendText={sendChatText}
              onSendVoice={sendChatVoice}
              onSendImage={sendChatImage}
              onNotice={(message) => toast({ message, variant: "error" })}
            />
          </div>
        </div>
      </div>
    );
  };

  return (
    <ScreenShell themeState={themeState}>
      <PageHeader
        helpKey="game"
        title={`${activeGame?.displayName ?? "五子棋"} · 联机对战`}
        subtitle={activeGame?.description || "创建房间或输入房间码，与好友实时对弈"}
        titleIcon={<Swords className="h-4 w-4" />}
        backHref="/trial"
        backLabel="小游戏"
        wide
        actions={<ThemeAction themeState={themeState} />}
      />
      <main className="mx-auto max-w-xl space-y-4 px-5 py-5 lg:max-w-[1200px]">
        {roomId === null ? (
          <GameLobbyEntry
            gameTypes={types}
            selectedType={effectiveType}
            onSelectType={(nextType) => {
              setSelectedType(nextType);
              syncGameUrl({ type: nextType });
            }}
            busy={busy}
            error={error}
            joinInput={joinInput}
            onJoinInputChange={setJoinInput}
            onJoinSubmit={() => void handleJoinInput()}
            onCreate={(visibility) => void handleCreate(visibility)}
            onDismissError={() => setError(null)}
            rooms={roomList}
            roomsLoading={roomsLoading}
            roomsError={roomsError}
            onRefreshRooms={() => void refreshRooms()}
            onJoinRoom={(roomIdTarget) => void enterRoom(roomIdTarget)}
            configPanel={
              effectiveType === "werewolf" ? (
                <WerewolfHostConfigPanel value={werewolfConfig} onChange={setWerewolfConfig} />
              ) : null
            }
          />
        ) : (
          renderRoom()
        )}
      </main>
    </ScreenShell>
  );
}
