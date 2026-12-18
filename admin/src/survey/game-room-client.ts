/**
 * 五子棋联机对局的客户端通道（批次 W3）。
 *
 * 与服务端的契约（先读后写，两处都是既有实现、只消费不改动语义）：
 * - REST：POST /api/game/rooms（创建）、POST /api/game/rooms/:id/join、
 *   GET /api/game/rooms/:id/state、POST /api/game/rooms/:id/close
 *   （src/http/game-api.ts，响应 { ok, roomRef, view, role }，错误统一
 *   { ok:false, code, message }）。
 * - WS：GET /api/game/rooms/:id/ws 升级，消息形状见
 *   src/game/multiplayer/engine-types.ts 的 GameServerMessage/GameClientMessage
 *   （type-only import，不把 Worker 代码拖进前端包）。ready/start/leave/落子
 *   全走 WS（REST 只开放 create/join/state/close）。
 *
 * 身份：沿用 identityHeaders()（./api.ts）这一套凭证——浏览器 WebSocket API
 * 不允许自定义请求头，所以升级请求把 identityHeaders() 打进
 * Sec-WebSocket-Protocol 子协议（game-auth.<base64url(JSON)>），Worker 侧
 * handleRoomSocket 解回同一套头再走 resolveParticipant。没有新身份体系，
 * 只是同一批凭证为 WS 握手换了个传输面。
 *
 * 断线恢复：连接断开按 1s→2s→4s…15s 封顶自动重连；重连成功后先拉一次
 * REST /state 兜底补齐断线期间错过的变更，再交给 WS 推送维持实时。
 */
import type {
  GameChatChannel,
  GameChatMessage,
  GameClientMessage,
  GamePlayerView,
  GamePublicView,
} from "../../../src/game/multiplayer/engine-types";
import { identityHeaders } from "./api";
import { sessionParticipantIdentity } from "./participant-token";
import { gameErrorText, nextWsHostIndexOnFailure, roomCodeToId, wsHostCandidateFor } from "./game-room-logic";
import { parseGameTypes, type GameConnectionStatus, type GameTypeInfo } from "./game-lobby-logic";

/** 动作（落子/悔棋/求和/认输）等待 action_result 的超时：超过即提示连接不稳。 */
const ACTION_TIMEOUT_MS = 8000;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 15000;

// ---------------------------------------------------------------------------
// REST 辅助
// ---------------------------------------------------------------------------

export interface GameApiFailure {
  code: string;
  message: string;
}

export type GameApiResult<T> = { ok: true; data: T } | { ok: false; error: GameApiFailure };

/** 进入房间时随 create/join 带上的展示名（来自 pt 链接的 Telegram 资料）。 */
export function selfDisplayName(): string | null {
  const identity = sessionParticipantIdentity();
  const name = (identity?.firstName ?? identity?.username ?? "").trim();
  return name ? name.slice(0, 24) : null;
}

async function callGameApi(
  path: string,
  init: { method: "GET" | "POST"; body?: string },
): Promise<GameApiResult<Record<string, unknown>>> {
  try {
    const response = await fetch(path, {
      method: init.method,
      headers: {
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...identityHeaders(),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return { ok: false, error: { code: "network_error", message: gameErrorText("network_error") } };
    if (body.ok !== true) {
      const code = typeof body.code === "string" ? body.code : "unknown_error";
      return {
        ok: false,
        error: {
          code,
          // 错误码统一收敛成中文可读文案：服务端 message 缺失/不可读时按
          // code 映射（gameErrorText），不再裸抛英文码。
          message: gameErrorText(code, typeof body.message === "string" ? body.message : null),
        },
      };
    }
    return { ok: true, data: body };
  } catch {
    return { ok: false, error: { code: "network_error", message: gameErrorText("network_error") } };
  }
}

export interface GameRoomSnapshot {
  roomId: number;
  roomRef: string;
  view: GamePlayerView | GamePublicView;
  role: "player" | "spectator";
  /**
   * 查看者自己的座位令牌（REST 信封 you 字段）：定位信封 players / 引擎座位
   * 里的「我的行」。修复 1 起服务端不再下发 participantHash——公开对位键
   * 统一是 seatToken（随机铸造、无冒充价值）。
   */
  selfSeatToken: string | null;
  /** 满员/已开局坐不下，服务端自动降级为观战（屏层据此提示）。 */
  spectatorFallback?: boolean;
}

function snapshotFromResponse(payload: Record<string, unknown>): GameApiResult<GameRoomSnapshot> {
  const roomRef = typeof payload.roomRef === "string" ? payload.roomRef : "";
  const roomId = roomCodeToId(roomRef);
  const view = (payload.view ?? null) as GamePlayerView | GamePublicView | null;
  if (roomId === null || view === null) {
    return { ok: false, error: { code: "bad_response", message: gameErrorText("bad_response") } };
  }
  return {
    ok: true,
    data: {
      roomId,
      roomRef,
      view,
      role: payload.role === "player" ? "player" : "spectator",
      selfSeatToken: typeof payload.you === "string" && payload.you !== "" ? payload.you : null,
      ...(payload.spectatorFallback === true ? { spectatorFallback: true } : {}),
    },
  };
}

/**
 * 创建房间（房主）。gameType 由调用方从玩法列表（GET /api/game/types）选择
 * 传入——本层不再硬编码玩法；未注册的 gameType 由服务端以 unknown_game_type
 * 拒绝（错误文案经 gameErrorText 收敛成中文）。config 是可选的玩法级配置
 * （如狼人杀的时限/托管/板子预设），原样透传给 POST 体——合法性由服务端
 * 引擎 createRoom 权威校验，这里不做任何玩法解释。
 */
export async function createGameRoom(
  gameType: string,
  displayName: string | null,
  config?: Record<string, unknown>,
  visibility: "public" | "private" = "public",
): Promise<GameApiResult<GameRoomSnapshot>> {
  const result = await callGameApi("/api/game/rooms", {
    method: "POST",
    body: JSON.stringify({
      gameType,
      ...(displayName ? { displayName } : {}),
      ...(config !== undefined ? { config } : {}),
      visibility,
    }),
  });
  if (!result.ok) return result;
  return snapshotFromResponse(result.data);
}

/**
 * 已注册玩法列表（GET /api/game/types）。响应只有玩法元数据、不含任何房间
 * 或玩家信息；解析失败/空列表返回错误，调用方回退到 FALLBACK_GAME_TYPES。
 */
export async function fetchGameTypes(): Promise<GameApiResult<GameTypeInfo[]>> {
  const result = await callGameApi("/api/game/types", { method: "GET" });
  if (!result.ok) return result;
  const types = parseGameTypes(result.data);
  if (types === null) {
    return { ok: false, error: { code: "bad_response", message: gameErrorText("bad_response") } };
  }
  return { ok: true, data: types };
}

/** 公共房间列表（0108）：仅 public + 状态过滤；私人房不进列表（仅房间码可入）。 */
export interface GameRoomListItem {
  id: number;
  gameType: string;
  status: string;
  visibility: string;
  createdAt: string;
  isMine: boolean;
}

export async function fetchGameRooms(
  status: "lobby" | "playing" = "lobby",
  gameType?: string,
): Promise<GameApiResult<{ rooms: GameRoomListItem[] }>> {
  const params = new URLSearchParams({ status, limit: "50" });
  if (gameType) params.set("gameType", gameType);
  try {
    const response = await fetch(`/api/game/rooms?${params.toString()}`, {
      method: "GET",
      headers: { ...identityHeaders() },
    });
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return { ok: false, error: { code: "network_error", message: gameErrorText("network_error") } };
    if (body.ok === false) {
      const code = typeof body.code === "string" ? body.code : "unknown_error";
      return {
        ok: false,
        error: { code, message: gameErrorText(code, typeof body.message === "string" ? body.message : null) },
      };
    }
    if (Array.isArray(body.rooms)) {
      return { ok: true, data: { rooms: body.rooms as GameRoomListItem[] } };
    }
    return { ok: false, error: { code: "bad_response", message: gameErrorText("bad_response") } };
  } catch {
    return { ok: false, error: { code: "network_error", message: gameErrorText("network_error") } };
  }
}

/** 加入（或重入）房间：已是玩家时服务端幂等返回当前视图。 */
export async function joinGameRoom(
  roomId: number,
  displayName: string | null,
): Promise<GameApiResult<GameRoomSnapshot>> {
  const result = await callGameApi(`/api/game/rooms/${roomId}/join`, {
    method: "POST",
    body: JSON.stringify({ ...(displayName ? { displayName } : {}) }),
  });
  if (!result.ok) return result;
  return snapshotFromResponse(result.data);
}

/** 当前裁剪视图（REST 读）：WS 重连后与进入房间前都用它兜底。 */
export async function fetchGameRoomState(roomId: number): Promise<GameApiResult<GameRoomSnapshot>> {
  const result = await callGameApi(`/api/game/rooms/${roomId}/state`, { method: "GET" });
  if (!result.ok) return result;
  return snapshotFromResponse(result.data);
}

/** 房主关闭房间（终态，审计与目录表由服务端收口）。 */
export async function closeGameRoom(roomId: number): Promise<GameApiResult<{ roomRef: string }>> {
  const result = await callGameApi(`/api/game/rooms/${roomId}/close`, { method: "POST", body: "{}" });
  if (!result.ok) return result;
  return {
    ok: true,
    data: { roomRef: typeof result.data.roomRef === "string" ? result.data.roomRef : "" },
  };
}

// ---------------------------------------------------------------------------
// WebSocket 连接
// ---------------------------------------------------------------------------

// 连接状态类型移到 game-lobby-logic.ts（纯层）以供 Board 注册表复用，这里
// 原样再导出保持既有 import 路径不变。
export type { GameConnectionStatus };

export interface GameRoomConnectionOptions {
  roomId: number;
  /** 每条 state 推送/REST 兜底都会回调；屏层以此为准渲染。 */
  onState: (view: GamePlayerView | GamePublicView, role: "player" | "spectator") => void;
  /** 可继续使用的错误（非致命）：屏层弹提示，连接保持。 */
  onNotice: (message: string) => void;
  /** 房间没了（回收/不存在）：屏层退出房间视图，连接停止重连。 */
  onFatal: (message: string) => void;
  /** 连接状态变化（attempt 从 1 起，首次连接为 1，重连依次递增）。 */
  onStatus: (status: GameConnectionStatus, attempt: number) => void;
  /** 在线人数推送（presence）：对手掉线提示的信号源。缺省忽略。 */
  onPresence?: (counts: { players: number; spectators: number }) => void;
  /** 房间内聊天（收到即中继，含自己的回显与他人的转发）。缺省忽略。 */
  onChat?: (message: GameChatMessage) => void;
  /** 进房/重连时的文字聊天补发（服务端按人裁剪；语音/图片不落盘不在历史里）。缺省忽略。 */
  onChatHistory?: (messages: GameChatMessage[]) => void;
  /** 通道形态切换通知：WS 降级到 REST 轮询时通知屏层禁用仅限 WS 的聊天输入。 */
  onTransport?: (mode: "ws" | "polling") => void;
}

/**
 * 页面会话内记住已验证可用的主机序号：后续进房不再从死源试起。候选表与
 * 轮换决策在 game-room-logic（纯函数，root tsc 的 WebWorker lib 也能编译，
 * 单测从这里导入；背景：emoemok.top 中继剥 WS 升级头，联机对局必须能
 * 直连 Cloudflare 自定义域——详见该处注释）。
 */
let preferredWsHostIndex = 0;

/** WS 升级地址：hostIndex 选源（""=同源），路径 /api/game/rooms/:id/ws。 */
export function gameRoomSocketUrl(roomId: number, hostIndex = 0): string {
  const host = wsHostCandidateFor(hostIndex);
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${host || window.location.host}/api/game/rooms/${roomId}/ws`;
}

/**
 * 把 identityHeaders() 编进 WS 子协议（game-auth.<base64url(JSON)>）。
 * 子协议必须是 RFC 6455 token（无空格/=），所以用 base64url 并去 padding；
 * Worker 侧解回时补 padding。TextEncoder 走一遍保证 UTF-8 安全。
 */
export function gameAuthSubprotocol(): string {
  const json = JSON.stringify(identityHeaders());
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `game-auth.${encoded}`;
}

interface PendingAction {
  resolve: () => void;
  reject: (message: string) => void;
  timer: ReturnType<typeof setTimeout>;
}

class GameRoomSocketConnection {
  private socket: WebSocket | null = null;
  private disposed = false;
  /** 当前这次断线后的第几次重连尝试（首次连接为 0）。 */
  private attempts = 0;
  /** 已经成功连上过至少一次（用于区分「首连」与「重连后兜底拉状态」）。 */
  private everOpened = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pending = new Map<string, PendingAction>();

  constructor(private readonly options: GameRoomConnectionOptions) {}

  /** 开始连接。重复调用是空操作（已连接/已在重连排队时不叠加）。 */
  connect(): void {
    if (this.disposed || this.socket !== null) return;
    this.openSocket();
  }

  /** 彻底关闭：停止重连，挂起的动作全部失败。组件卸载/退出房间时调用。 */
  dispose(): void {
    this.disposed = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject("连接已关闭");
    }
    this.pending.clear();
    this.socket?.close();
    this.socket = null;
  }

  /**
   * 发送一个玩家动作（move/resign/offer_draw/accept_draw/request_undo/accept_undo），
   * 等待对应 action_result：成功 resolve，被服务端拒绝时以中文原因 reject。
   */
  sendAction(action: string, payload?: unknown, baseVersion?: number): Promise<void> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject("连接断开了，正在重连，请稍后再试");
    }
    const actionId =
      typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `act-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(actionId);
        reject("连接不稳定，操作没有收到回应，请稍后再试");
      }, ACTION_TIMEOUT_MS);
      this.pending.set(actionId, { resolve, reject, timer });
      this.send({
        type: "action",
        actionId,
        action,
        ...(payload === undefined ? {} : { payload }),
        ...(baseVersion === undefined ? {} : { baseVersion }),
      } satisfies GameClientMessage);
    });
  }

  /** 准备切换（大厅阶段）。结果靠广播回来的 state 更新。 */
  sendReady(ready: boolean): void {
    this.send({ type: "ready", ready });
  }

  /** 开局（仅房主，引擎校验双方已准备）。 */
  sendStart(): void {
    this.send({ type: "start" });
  }

  /** 离开房间。 */
  sendLeave(): void {
    this.send({ type: "leave" });
  }

  /**
   * 房间内聊天三类信封（chat_text/chat_voice/chat_image）：fire-and-forget，
   * 上屏以服务端回显（onChat）为准；被拒（超限/限流/频道无资格）走 error
   * 帧 → onNotice。语音/图片的 base64 已由采集层压到协议上限内，服务端
   * 会再校验一次（超限明确错误码）。
   */
  sendChatText(channel: GameChatChannel, text: string, clientId: string): void {
    this.send({ type: "chat_text", channel, text, clientId });
  }

  sendChatVoice(
    channel: GameChatChannel,
    voice: { audioBase64: string; durationMs: number; mimeType: string },
    clientId: string,
  ): void {
    this.send({
      type: "chat_voice",
      channel,
      audioBase64: voice.audioBase64,
      durationMs: voice.durationMs,
      mimeType: voice.mimeType,
      clientId,
    });
  }

  sendChatImage(channel: GameChatChannel, dataUrl: string, clientId: string): void {
    this.send({ type: "chat_image", channel, dataUrl, clientId });
  }

  // ------------------------------------------------------------------
  // 内部
  // ------------------------------------------------------------------

  private send(message: GameClientMessage): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    try {
      this.socket.send(JSON.stringify(message));
    } catch {
      // 发送失败等价于断开：onclose 会接手重连。
    }
  }

  private openSocket(): void {
    if (this.disposed) return;
    this.options.onStatus("connecting", Math.max(1, this.attempts));
    // 主机候选轮换：中继源剥 WS 升级头时此处拿到的是同源 URL，握手必败，
    // onclose 轮换到下一个候选；一旦某源握手成功即粘住（见 onclose）。
    const hostIndex = preferredWsHostIndex;
    let socket: WebSocket;
    try {
      socket = new WebSocket(gameRoomSocketUrl(this.options.roomId, hostIndex), gameAuthSubprotocol());
    } catch {
      this.socket = null;
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.everOpened = true;
      const wasReconnect = this.attempts > 0;
      this.attempts = 0;
      this.options.onStatus("open", 0);
      // 重连成功后先拉一次 REST 视图兜底（getState 恢复）：断线期间错过的
      // 状态变更由它补齐，此后的 WS 推送维持实时。
      if (wasReconnect) void this.restoreAfterReconnect();
    };
    socket.onmessage = (event: MessageEvent) => this.handleMessage(event.data);
    socket.onclose = () => {
      if (this.socket === socket) this.socket = null;
      this.failPending("连接已断开，操作没有完成");
      if (this.disposed) {
        this.options.onStatus("closed", this.attempts);
        return;
      }
      preferredWsHostIndex = nextWsHostIndexOnFailure(hostIndex, this.everOpened, this.attempts);
      this.options.onStatus("closed", this.attempts);
      this.scheduleReconnect();
    };
    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        // close 在某些 readyState 下抛错；onclose 仍会触发。
      }
    };
  }

  private async restoreAfterReconnect(): Promise<void> {
    const result = await fetchGameRoomState(this.options.roomId);
    if (this.disposed) return;
    if (!result.ok) {
      if (result.error.code === "room_not_found") {
        this.options.onFatal(gameErrorText("room_not_found"));
        this.dispose();
      }
      return; // 其它错误交给后续 WS 推送与下一次重连兜底。
    }
    this.options.onState(result.data.view, result.data.role);
  }

  private handleMessage(data: unknown): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(data));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const message = parsed as Record<string, unknown>;
    if (message.type === "state") {
      this.options.onState(
        message.view as GamePlayerView | GamePublicView,
        message.role === "player" ? "player" : "spectator",
      );
      return;
    }
    if (message.type === "action_result") {
      const actionId = typeof message.actionId === "string" ? message.actionId : "";
      const pending = actionId ? this.pending.get(actionId) : undefined;
      if (pending) {
        this.pending.delete(actionId);
        clearTimeout(pending.timer);
        if (message.ok === true) {
          pending.resolve();
        } else {
          pending.reject(actionErrorText(message.error));
        }
        return;
      }
      // ready/start/leave 等一次性消息的失败也提示（无挂起 promise 可 reject）。
      if (message.ok !== true) this.options.onNotice(actionErrorText(message.error));
      return;
    }
    if (message.type === "error") {
      const text = gameErrorText(typeof message.code === "string" ? message.code : null, message.message as string);
      if (message.code === "room_not_found") {
        this.options.onFatal(text);
        this.dispose();
        return;
      }
      this.options.onNotice(text);
    }
    if (message.type === "presence") {
      const players = typeof message.onlinePlayers === "number" ? message.onlinePlayers : null;
      const spectators = typeof message.onlineSpectators === "number" ? message.onlineSpectators : null;
      if (players !== null && spectators !== null) this.options.onPresence?.({ players, spectators });
    }
    // 房间内聊天：单条转发帧（含自己的回显）；载荷形状不对整帧丢弃（服务端
    // 是唯一事实来源，这里只按形状防御）。
    if (message.type === "chat") {
      const chat = message.message as GameChatMessage | undefined;
      if (chat && typeof chat.seq === "number" && typeof chat.channel === "string") {
        this.options.onChat?.(chat);
      }
      return;
    }
    if (message.type === "chat_history") {
      if (Array.isArray(message.messages)) {
        this.options.onChatHistory?.(message.messages as GameChatMessage[]);
      }
    }
  }

  private failPending(message: string): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(message);
    }
    this.pending.clear();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null) return;
    this.attempts += 1;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** (this.attempts - 1), RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }
}

function actionErrorText(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const record = error as { code?: unknown; message?: unknown };
    return gameErrorText(
      typeof record.code === "string" ? record.code : null,
      typeof record.message === "string" ? record.message : null,
    );
  }
  return gameErrorText("unknown_error", "操作没有成功，请稍后再试");
}

// ---------------------------------------------------------------------------
// REST 轮询通道 + 门面：WS 反复握手失败时自动降级
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 1800;
const POLL_ERROR_BACKOFF_MS = 6000;
const POLL_CHAT_NOTICE = "实时通道受限，已切换轮询模式：房间聊天暂不可用，棋步延迟约 2 秒";

/**
 * REST 轮询传输：GET /state 驱动视图（按 version 去重），动作走纯 HTTP
 * 控制面（/ready /start /leave /action）。emoemok.top 的 Vercel 中继不转发
 * WS 升级头（2026-11-22 事故），大陆访客只能从中继域进来——这条通道让
 * 对局在任何 HTTP 可达的入口都可用；聊天帧只存在于 WS，轮询模式下提示并
 * 静默丢弃。DO 侧与 WS 共用同一引擎分发与广播，轮询端动作实时推给对手。
 */
class GameRoomPollingConnection {
  private disposed = false;
  private started = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastVersion: number | null = null;
  private isConnected = false;
  private consecutiveErrors = 0;
  private chatNoticeShown = false;

  constructor(private readonly options: GameRoomConnectionOptions) {}

  connect(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.options.onStatus("connecting", 1);
    void this.poll();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async sendAction(action: string, payload?: unknown, baseVersion?: number): Promise<void> {
    const actionId =
      typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `act-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const result = await callGameApi(`/api/game/rooms/${this.options.roomId}/action`, {
      method: "POST",
      body: JSON.stringify({
        actionId,
        action,
        ...(payload === undefined ? {} : { payload }),
        ...(baseVersion === undefined ? {} : { baseVersion }),
      }),
    });
    if (!result.ok) {
      if (result.error.code === "room_not_found") {
        this.options.onFatal(gameErrorText("room_not_found"));
        this.dispose();
      }
      return Promise.reject(actionErrorText(result.error));
    }
    // 幂等重放被拒（accepted:false）：与 WS 的 action_result 语义一致，按拒绝处理。
    if (result.data.accepted === false) {
      return Promise.reject(
        actionErrorText({ code: result.data.code, message: result.data.message ?? "动作已被处理过" }),
      );
    }
    this.pollNow();
  }

  sendReady(ready: boolean): void {
    void this.sendControl("ready", { ready });
  }

  sendStart(): void {
    void this.sendControl("start", {});
  }

  sendLeave(): void {
    void this.sendControl("leave", {});
  }

  sendChatText(_channel: GameChatChannel, _text: string, _clientId: string): void {
    this.noticeChatUnavailable();
  }

  sendChatVoice(
    _channel: GameChatChannel,
    _voice: { audioBase64: string; durationMs: number; mimeType: string },
    _clientId: string,
  ): void {
    this.noticeChatUnavailable();
  }

  sendChatImage(_channel: GameChatChannel, _dataUrl: string, _clientId: string): void {
    this.noticeChatUnavailable();
  }

  private noticeChatUnavailable(): void {
    if (this.chatNoticeShown) return;
    this.chatNoticeShown = true;
    this.options.onNotice(POLL_CHAT_NOTICE);
  }

  private async sendControl(path: "ready" | "start" | "leave", body: Record<string, unknown>): Promise<void> {
    const result = await callGameApi(`/api/game/rooms/${this.options.roomId}/${path}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (this.disposed) return;
    if (!result.ok) {
      if (result.error.code === "room_not_found") {
        this.options.onFatal(gameErrorText("room_not_found"));
        this.dispose();
        return;
      }
      this.options.onNotice(actionErrorText(result.error));
      return;
    }
    this.pollNow();
  }

  /** 动作后的即时刷新：清掉在排的定时器，下一拍立刻拉一次 state。 */
  private pollNow(): void {
    if (this.disposed) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, 50);
  }

  private async poll(): Promise<void> {
    if (this.disposed) return;
    const result = await fetchGameRoomState(this.options.roomId);
    if (this.disposed) return;
    if (!result.ok) {
      if (result.error.code === "room_not_found") {
        this.options.onFatal(gameErrorText("room_not_found"));
        this.dispose();
        return;
      }
      this.isConnected = false;
      this.consecutiveErrors += 1;
      this.options.onStatus("closed", this.consecutiveErrors);
      this.schedule(POLL_ERROR_BACKOFF_MS);
      return;
    }
    if (!this.isConnected) {
      this.isConnected = true;
      this.consecutiveErrors = 0;
      this.options.onStatus("open", 0);
    }
    if (result.data.view.version !== this.lastVersion) {
      this.lastVersion = result.data.view.version;
      this.options.onState(result.data.view, result.data.role);
    }
    this.schedule(POLL_INTERVAL_MS);
  }

  private schedule(delay: number): void {
    if (this.disposed || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, delay);
  }
}

/** WS 连续两次握手失败仍从未开过 → 降级轮询（中继剥升级头的场景，约 1 秒判定）。 */
const WS_FALLBACK_AFTER_CLOSED = 2;

/**
 * 对屏幕层公开的连接类（公开 API 与历史版本完全一致）。内部 WS 优先（主机
 * 候选轮换，见 game-room-logic），WS 反复握手失败仍从未开过时整体切 REST
 * 轮询；一旦 WS 成功过就粘住 WS 不再降级。房间不存在等真实错误在轮询通道
 * 会以明确的 HTTP 语义浮出（room_not_found → onFatal）。
 */
export class GameRoomConnection {
  private inner: GameRoomSocketConnection | GameRoomPollingConnection | null = null;
  private disposed = false;
  private wsEverOpened = false;
  private closedWithoutOpen = 0;

  constructor(private readonly options: GameRoomConnectionOptions) {}

  /** 开始连接。重复调用是空操作。 */
  connect(): void {
    if (this.disposed || this.inner !== null) return;
    const socket = new GameRoomSocketConnection({
      ...this.options,
      onStatus: (status, attempt) => {
        if (this.disposed) return;
        if (status === "open") {
          this.wsEverOpened = true;
          this.closedWithoutOpen = 0;
          this.options.onStatus(status, attempt);
          return;
        }
        if (status === "closed") {
          this.closedWithoutOpen += 1;
          if (!this.wsEverOpened && this.closedWithoutOpen >= WS_FALLBACK_AFTER_CLOSED) {
            this.fallBackToPolling();
            return;
          }
        }
        this.options.onStatus(status, attempt);
      },
    });
    this.inner = socket;
    socket.connect();
  }

  /** 彻底关闭：停止当前通道的一切活动，挂起的动作全部失败。 */
  dispose(): void {
    this.disposed = true;
    this.inner?.dispose();
    this.inner = null;
  }

  sendAction(action: string, payload?: unknown, baseVersion?: number): Promise<void> {
    return this.inner?.sendAction(action, payload, baseVersion) ?? Promise.reject("连接已关闭");
  }

  sendReady(ready: boolean): void {
    this.inner?.sendReady(ready);
  }

  sendStart(): void {
    this.inner?.sendStart();
  }

  sendLeave(): void {
    this.inner?.sendLeave();
  }

  sendChatText(channel: GameChatChannel, text: string, clientId: string): void {
    this.inner?.sendChatText(channel, text, clientId);
  }

  sendChatVoice(
    channel: GameChatChannel,
    voice: { audioBase64: string; durationMs: number; mimeType: string },
    clientId: string,
  ): void {
    this.inner?.sendChatVoice(channel, voice, clientId);
  }

  sendChatImage(channel: GameChatChannel, dataUrl: string, clientId: string): void {
    this.inner?.sendChatImage(channel, dataUrl, clientId);
  }

  private fallBackToPolling(): void {
    if (this.disposed || this.inner === null) return;
    this.inner.dispose();
    this.inner = null;
    const polling = new GameRoomPollingConnection(this.options);
    this.inner = polling;
    this.options.onTransport?.("polling");
    this.options.onNotice(POLL_CHAT_NOTICE);
    polling.connect();
  }
}
