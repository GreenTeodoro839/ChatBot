/**
 * 会话状态机的轻量形式化模型，对应 doc/android/04-conformance.md 的层 3。
 *
 * 服务端只有持久化回复和一条进行中的轮次；客户端有当前会话、展示内容、草稿、
 * 流状态、乐观写入和前后台。正文抽象成 `List[str]`（每个增量一段），不建模 UI。
 *
 * 5 条不变量在文件末尾。用 Quint 检查：
 *   quint typecheck conformance/session_fsm.qnt
 *   quint run conformance/session_fsm.qnt --max-samples=1000 --max-steps=30 \
 *     --invariants noStuckStreaming sessionIsolation safeOptimisticRollback \
 *                  eventualConvergence singleActiveStream
 *
 * conformance/fsm-traces.json 里的动作序列由 conformance/fsm-model.ts 执行，
 * 动作名与这里一一对应。
 */
module session_fsm {
  // -------------------------------------------------------------------------
  // 类型
  // -------------------------------------------------------------------------

  type StreamState = | SS_Idle | SS_Sending | SS_Streaming | SS_Reconnecting
  type Lifecycle = | LF_Foreground | LF_Background
  type ReplyStatus = | RS_Pending | RS_Streaming | RS_Done | RS_Stopped | RS_Error

  type VisibleReply = { id: str, status: ReplyStatus, text: List[str] }

  type ServerTurn = {
    active: bool,
    turnId: str,
    replyId: str,
    started: bool,
    terminal: bool,
    /** 已经发出的正文增量数，客户端据此保证每条增量只应用一次 */
    deltas: int,
    buffered: List[str],
  }

  /**
   * revision 只统计影响展示内容的变化（新增回复、状态、正文），用于判断客户端
   * 是否已经观察到服务端的最新状态；轮次开始/收尾本身不算。
   */
  type ServerSession = { replies: List[VisibleReply], turn: ServerTurn, revision: int }

  type ServerState = { s1: ServerSession, s2: ServerSession }

  type Optimistic = {
    active: bool,
    pending: bool,
    sessionId: str,
    replyId: str,
    text: str,
  }

  type ClientState = {
    activeSessionId: str,
    displayedSession: str,
    draftText: str,
    streamState: StreamState,
    optimistic: Optimistic,
    lifecycle: Lifecycle,
    streams: List[str],
    visible: List[VisibleReply],
    cacheS1: List[VisibleReply],
    cacheS2: List[VisibleReply],
    droppedEvents: int,
    reconnectStatus: int,
    receivedDeltas: int,
    /** 已观察到的展示相关服务端版本；-1 表示缓存可能过期 */
    syncedRevision: int,
  }

  // -------------------------------------------------------------------------
  // 常量与工具
  // -------------------------------------------------------------------------

  pure val NoTurn: ServerTurn = {
    active: false,
    turnId: "",
    replyId: "",
    started: false,
    terminal: false,
    deltas: 0,
    buffered: List(),
  }

  pure val NoOptimistic: Optimistic = {
    active: false,
    pending: false,
    sessionId: "",
    replyId: "",
    text: "",
  }

  pure val EmptyReplies: List[VisibleReply] = List()

  pure val EmptyStreams: List[str] = List()

  pure val EmptySession: ServerSession = { replies: List(), turn: NoTurn, revision: 0 }

  pure def single(id: str): List[str] = List().append(id)

  pure def newReply(replyId: str): VisibleReply = { id: replyId, status: RS_Pending, text: List() }

  pure def sessionOf(server: ServerState, id: str): ServerSession =
    if (id == "s1") server.s1 else server.s2

  pure def withSession(server: ServerState, id: str, session: ServerSession): ServerState =
    if (id == "s1") server.with("s1", session) else server.with("s2", session)

  pure def setSession(server: ServerState, id: str, replies: List[VisibleReply], turn: ServerTurn): ServerState =
    withSession(server, id, { replies: replies, turn: turn, revision: sessionOf(server, id).revision })

  pure def turnOf(server: ServerState, id: str): ServerTurn = sessionOf(server, id).turn

  pure def revisionOf(server: ServerState, id: str): int = sessionOf(server, id).revision

  pure def bump(server: ServerState, id: str): ServerState =
    withSession(server, id, sessionOf(server, id).with("revision", revisionOf(server, id) + 1))

  pure def hasReply(replies: List[VisibleReply], id: str): bool =
    replies.indices().exists(i => replies[i].id == id)

  pure def findReply(replies: List[VisibleReply], id: str): VisibleReply =
    replies.foldl(newReply(""), (found, reply) => if (reply.id == id) reply else found)

  pure def setReplyStatus(replies: List[VisibleReply], id: str, status: ReplyStatus): List[VisibleReply] =
    replies.foldl(EmptyReplies, (acc, r) =>
      acc.append(if (r.id == id) r.with("status", status) else r))

  pure def appendReplyText(replies: List[VisibleReply], id: str, chunk: str): List[VisibleReply] =
    replies.foldl(EmptyReplies, (acc, r) =>
      acc.append(
        if (r.id == id)
          r.with("text", r.text.append(chunk)).with("status", RS_Streaming)
        else r))

  pure def removeReply(replies: List[VisibleReply], id: str): List[VisibleReply] =
    replies.foldl(EmptyReplies, (acc, r) => if (r.id == id) acc else acc.append(r))

  pure def sameReplies(left: List[VisibleReply], right: List[VisibleReply]): bool =
    left.length() == right.length() and
    left.indices().forall(i => left[i] == right[i])

  pure def hasStream(client: ClientState, id: str): bool =
    client.streams.indices().exists(i => client.streams[i] == id)

  pure def cacheOf(client: ClientState, id: str): List[VisibleReply] =
    if (id == "s1") client.cacheS1 else client.cacheS2

  pure def withCache(client: ClientState, id: str, replies: List[VisibleReply]): ClientState =
    if (id == "s1") client.with("cacheS1", replies) else client.with("cacheS2", replies)

  pure def writeCache(client: ClientState): ClientState =
    withCache(client, client.displayedSession, client.visible)

  pure def showServer(client: ClientState, server: ServerState, id: str): ClientState =
    withCache(client.with("visible", sessionOf(server, id).replies), id, sessionOf(server, id).replies)

  pure def stable(client: ClientState): bool =
    client.lifecycle == LF_Foreground and client.streamState == SS_Idle

  // -------------------------------------------------------------------------
  // 状态
  // -------------------------------------------------------------------------

  var server: ServerState
  var client: ClientState
  /** 0 表示还没有响应；其余是 HTTP 状态码 */
  var lastResponse: int

  // -------------------------------------------------------------------------
  // 服务端动作
  // -------------------------------------------------------------------------

  action serverAccept(sessionId: str, replyId: str, turnId: str): bool = all {
    not(turnOf(server, sessionId).active),
    not(hasReply(sessionOf(server, sessionId).replies, replyId)),
    server' = bump(setSession(server, sessionId,
      sessionOf(server, sessionId).replies.append(newReply(replyId)),
      { active: true, turnId: turnId, replyId: replyId, started: false, terminal: false,
        deltas: 0, buffered: List() }), sessionId),
    client' = client,
    lastResponse' = 200,
  }

  action serverAcceptConflict(sessionId: str): bool = all {
    turnOf(server, sessionId).active,
    server' = server,
    client' = client,
    lastResponse' = 409,
  }

  action serverStart(sessionId: str): bool = all {
    turnOf(server, sessionId).active,
    not(turnOf(server, sessionId).started),
    not(turnOf(server, sessionId).terminal),
    server' = bump(setSession(server, sessionId,
      setReplyStatus(sessionOf(server, sessionId).replies, turnOf(server, sessionId).replyId, RS_Streaming),
      turnOf(server, sessionId).with("started", true)
        .with("buffered", turnOf(server, sessionId).buffered.append("start"))), sessionId),
    client' = client,
    lastResponse' = lastResponse,
  }

  action serverDelta(sessionId: str, text: str): bool = all {
    turnOf(server, sessionId).active,
    turnOf(server, sessionId).started,
    not(turnOf(server, sessionId).terminal),
    server' = bump(setSession(server, sessionId,
      appendReplyText(sessionOf(server, sessionId).replies, turnOf(server, sessionId).replyId, text),
      turnOf(server, sessionId)
        .with("deltas", turnOf(server, sessionId).deltas + 1)
        .with("buffered", turnOf(server, sessionId).buffered.append("text_delta"))), sessionId),
    client' = client,
    lastResponse' = lastResponse,
  }

  action serverDone(sessionId: str): bool = all {
    turnOf(server, sessionId).active,
    turnOf(server, sessionId).started,
    not(turnOf(server, sessionId).terminal),
    server' = bump(setSession(server, sessionId,
      setReplyStatus(sessionOf(server, sessionId).replies, turnOf(server, sessionId).replyId, RS_Done),
      turnOf(server, sessionId).with("terminal", true)
        .with("buffered", turnOf(server, sessionId).buffered.append("done"))), sessionId),
    client' = client,
    lastResponse' = lastResponse,
  }

  action serverError(sessionId: str): bool = all {
    turnOf(server, sessionId).active,
    turnOf(server, sessionId).started,
    not(turnOf(server, sessionId).terminal),
    server' = bump(setSession(server, sessionId,
      setReplyStatus(sessionOf(server, sessionId).replies, turnOf(server, sessionId).replyId, RS_Error),
      turnOf(server, sessionId).with("terminal", true)
        .with("buffered", turnOf(server, sessionId).buffered.append("error"))), sessionId),
    client' = client,
    lastResponse' = lastResponse,
  }

  /** 任意观看者（手机或 Web）停止；服务端收尾为 stopped */
  action serverStop(sessionId: str): bool = all {
    turnOf(server, sessionId).active,
    not(turnOf(server, sessionId).terminal),
    server' = bump(setSession(server, sessionId,
      setReplyStatus(sessionOf(server, sessionId).replies, turnOf(server, sessionId).replyId, RS_Stopped),
      turnOf(server, sessionId).with("terminal", true)
        .with("buffered", turnOf(server, sessionId).buffered.append("done"))), sessionId),
    client' = client,
    lastResponse' = lastResponse,
  }

  action serverFinish(sessionId: str): bool = all {
    turnOf(server, sessionId).active,
    turnOf(server, sessionId).terminal,
    server' = setSession(server, sessionId, sessionOf(server, sessionId).replies, NoTurn),
    client' = client,
    lastResponse' = lastResponse,
  }

  // -------------------------------------------------------------------------
  // 客户端动作
  // -------------------------------------------------------------------------

  action clientSend(sessionId: str, replyId: str, text: str): bool = all {
    client.displayedSession == sessionId,
    client.streamState == SS_Idle,
    not(client.optimistic.active and client.optimistic.pending),
    client.lifecycle == LF_Foreground,
    not(hasReply(client.visible, replyId)),
    client' = writeCache(
      client.with("visible", client.visible.append(newReply(replyId)))
        .with("draftText", "")
        .with("optimistic",
          { active: true, pending: true, sessionId: sessionId, replyId: replyId, text: text })
        .with("streamState", SS_Sending)
        .with("receivedDeltas", 0)),
    server' = server,
    lastResponse' = 0,
  }

  action clientNetworkDrop(sessionId: str): bool = all {
    client.displayedSession == sessionId,
    client.streamState != SS_Idle,
    client' = client.with("streams", List())
      .with("streamState", SS_Reconnecting)
      .with("reconnectStatus", 0),
    server' = server,
    lastResponse' = 0,
  }

  action clientReconnectStream(sessionId: str): bool = any {
    // 有进行中的一轮：从头重发，接着看
    all {
      client.displayedSession == sessionId,
      client.streamState == SS_Sending or client.streamState == SS_Reconnecting,
      turnOf(server, sessionId).active,
      not(turnOf(server, sessionId).terminal),
      not(client.optimistic.active and client.optimistic.pending) or
        client.optimistic.replyId == turnOf(server, sessionId).replyId,
      client' = showServer(
        client.with("streams", single(sessionId))
          .with("streamState", SS_Streaming)
          .with("reconnectStatus", 200)
          .with("receivedDeltas", turnOf(server, sessionId).deltas)
          .with("syncedRevision", revisionOf(server, sessionId))
          .with("optimistic",
            if (client.optimistic.active and client.optimistic.pending)
              client.optimistic.with("pending", false)
            else client.optimistic),
        server, sessionId),
      server' = server,
      lastResponse' = 200,
    },
    // 没有进行中的一轮：404，或者刚结束、只发一条空流就关掉
    all {
      client.displayedSession == sessionId,
      client.streamState == SS_Sending or client.streamState == SS_Reconnecting,
      not(turnOf(server, sessionId).active) or turnOf(server, sessionId).terminal,
      client' = client.with("streams", List())
        .with("streamState", SS_Reconnecting)
        .with("reconnectStatus", 404),
      server' = server,
      lastResponse' = 404,
    },
  }

  action clientReloadSession(sessionId: str): bool = all {
    client.displayedSession == sessionId,
    client' = showServer(
      client.with("streamState",
          if (turnOf(server, sessionId).active and not(turnOf(server, sessionId).terminal))
            SS_Reconnecting
          else SS_Idle)
        .with("receivedDeltas", turnOf(server, sessionId).deltas)
        .with("syncedRevision", revisionOf(server, sessionId))
        .with("optimistic",
          if (client.optimistic.active and client.optimistic.pending and
              hasReply(sessionOf(server, sessionId).replies, client.optimistic.replyId))
            client.optimistic.with("pending", false)
          else client.optimistic),
      server, sessionId),
    server' = server,
    lastResponse' = 200,
  }

  action clientReceiveStart(sessionId: str): bool = all {
    client.displayedSession == sessionId,
    turnOf(server, sessionId).active,
    turnOf(server, sessionId).started,
    client' = showServer(
      client.with("streams", single(sessionId))
        .with("streamState", SS_Streaming)
        .with("receivedDeltas", turnOf(server, sessionId).deltas)
        .with("syncedRevision", revisionOf(server, sessionId))
        .with("optimistic",
          if (client.optimistic.active and client.optimistic.pending and
              client.optimistic.replyId == turnOf(server, sessionId).replyId)
            client.optimistic.with("pending", false)
          else client.optimistic),
      server, sessionId),
    server' = server,
    lastResponse' = 200,
  }

  action clientReceiveDelta(sessionId: str, replyId: str, text: str): bool = all {
    hasStream(client, sessionId),
    client.displayedSession == sessionId,
    turnOf(server, sessionId).active,
    turnOf(server, sessionId).replyId == replyId,
    client.receivedDeltas < turnOf(server, sessionId).deltas,
    client' = writeCache(
      client.with("visible", appendReplyText(client.visible, replyId, text))
        .with("receivedDeltas", client.receivedDeltas + 1)
        .with("syncedRevision", revisionOf(server, sessionId))),
    server' = server,
    lastResponse' = lastResponse,
  }

  action clientReceiveDone(sessionId: str, replyId: str, status: ReplyStatus): bool = all {
    hasStream(client, sessionId),
    turnOf(server, sessionId).active,
    turnOf(server, sessionId).terminal,
    findReply(sessionOf(server, sessionId).replies, replyId).status == status,
    client' = writeCache(
      client.with("visible", setReplyStatus(client.visible, replyId, status))
        .with("streams", List())
        .with("streamState", SS_Idle)
        .with("syncedRevision", revisionOf(server, sessionId))),
    server' = server,
    lastResponse' = lastResponse,
  }

  action clientDropLateEvent(sessionId: str): bool = all {
    not(hasStream(client, sessionId)),
    client' = client.with("droppedEvents", client.droppedEvents + 1),
    server' = server,
    lastResponse' = lastResponse,
  }

  action clientSwitchSession(sessionId: str): bool = all {
    not(client.optimistic.active and client.optimistic.pending),
    client' = client.with("streams", List())
      .with("activeSessionId", sessionId)
      .with("displayedSession", sessionId)
      .with("visible", cacheOf(client, sessionId))
      .with("streamState", SS_Reconnecting)
      .with("reconnectStatus", 0)
      .with("syncedRevision", -1),
    server' = server,
    lastResponse' = 0,
  }

  action clientRollbackOptimistic(sessionId: str, reason: str): bool = any {
    // 重接 404、重读也没有这条回复：撤回消息，文字放回草稿
    all {
      client.optimistic.active,
      client.optimistic.pending,
      client.optimistic.sessionId == sessionId,
      not(hasReply(sessionOf(server, sessionId).replies, client.optimistic.replyId)),
      reason == "reconnect404",
      client.reconnectStatus == 404,
      client' = writeCache(
        client.with("visible", removeReply(client.visible, client.optimistic.replyId))
          .with("draftText", client.optimistic.text)
          .with("optimistic", client.optimistic.with("pending", false))
          .with("streams", List())
          .with("streamState", SS_Idle)),
      server' = server,
      lastResponse' = lastResponse,
    },
    // 开流前收到 409：撤回消息，文字放回草稿，接上另一台设备已经开着的一轮
    all {
      client.optimistic.active,
      client.optimistic.pending,
      client.optimistic.sessionId == sessionId,
      not(hasReply(sessionOf(server, sessionId).replies, client.optimistic.replyId)),
      reason == "conflict409",
      lastResponse == 409,
      turnOf(server, sessionId).active,
      turnOf(server, sessionId).replyId != client.optimistic.replyId,
      client' = writeCache(
        client.with("visible", removeReply(client.visible, client.optimistic.replyId))
          .with("draftText", client.optimistic.text)
          .with("optimistic", client.optimistic.with("pending", false))
          .with("streams", List())
          .with("streamState", SS_Reconnecting)),
      server' = server,
      lastResponse' = lastResponse,
    },
  }

  action clientBackground = all {
    client' = client.with("lifecycle", LF_Background),
    server' = server,
    lastResponse' = lastResponse,
  }

  action clientForeground = all {
    client' = client.with("lifecycle", LF_Foreground)
      .with("streamState",
        if (client.streamState == SS_Streaming) SS_Streaming else SS_Reconnecting),
    server' = server,
    lastResponse' = lastResponse,
  }

  action clientProcessKill = all {
    client' = client.with("streams", List())
      .with("visible", List())
      .with("cacheS1", List())
      .with("cacheS2", List())
      .with("optimistic", NoOptimistic)
      .with("streamState", SS_Reconnecting)
      .with("receivedDeltas", 0)
      .with("syncedRevision", -1),
    server' = server,
    lastResponse' = lastResponse,
  }

  action clientReopen(sessionId: str): bool = all {
    client.lifecycle == LF_Foreground,
    client' = showServer(
      client.with("activeSessionId", sessionId)
        .with("displayedSession", sessionId)
        .with("streamState",
          if (turnOf(server, sessionId).active and not(turnOf(server, sessionId).terminal))
            SS_Reconnecting
          else SS_Idle)
        .with("receivedDeltas", turnOf(server, sessionId).deltas)
        .with("syncedRevision", revisionOf(server, sessionId)),
      server, sessionId),
    server' = server,
    lastResponse' = 200,
  }

  // -------------------------------------------------------------------------
  // 初始状态与随机步
  // -------------------------------------------------------------------------

  action init = all {
    server' = { s1: EmptySession, s2: EmptySession },
    client' = {
      activeSessionId: "s1",
      displayedSession: "s1",
      draftText: "",
      streamState: SS_Idle,
      optimistic: NoOptimistic,
      lifecycle: LF_Foreground,
      streams: List(),
      visible: List(),
      cacheS1: List(),
      cacheS2: List(),
      droppedEvents: 0,
      reconnectStatus: 0,
      receivedDeltas: 0,
      syncedRevision: 0,
    },
    lastResponse' = 0,
  }

  action step = any {
    serverAccept("s1", "r1", "t1"),
    serverAcceptConflict("s1"),
    serverStart("s1"),
    serverDelta("s1", "chunk"),
    serverDone("s1"),
    serverError("s1"),
    serverStop("s1"),
    serverFinish("s1"),
    clientSend("s1", "r1", "hello"),
    clientNetworkDrop("s1"),
    clientReconnectStream("s1"),
    clientReloadSession("s1"),
    clientReceiveStart("s1"),
    clientReceiveDelta("s1", "r1", "chunk"),
    clientReceiveDone("s1", "r1", RS_Done),
    clientReceiveDone("s1", "r1", RS_Stopped),
    clientReceiveDone("s1", "r1", RS_Error),
    clientDropLateEvent("s1"),
    clientSwitchSession("s1"),
    clientSwitchSession("s2"),
    clientRollbackOptimistic("s1", "reconnect404"),
    clientRollbackOptimistic("s1", "conflict409"),
    clientBackground,
    clientForeground,
    clientProcessKill,
    clientReopen("s1"),
  }

  // -------------------------------------------------------------------------
  // 5 条核心不变量
  // -------------------------------------------------------------------------

  /** 前台稳定态且服务端没有进行中的一轮时，界面不会停在 pending / streaming */
  val noStuckStreaming =
    not(stable(client)) or
    turnOf(server, client.displayedSession).active or
    not(client.visible.indices().exists(i =>
      client.visible[i].status == RS_Pending or client.visible[i].status == RS_Streaming))

  /** 展示的每条回复都属于当前会话；旧会话的迟到事件不会写进来 */
  val sessionIsolation =
    client.visible.indices().forall(i => {
      val reply = client.visible[i]
      (client.optimistic.active and client.optimistic.pending and
        client.optimistic.sessionId == client.displayedSession and
        client.optimistic.replyId == reply.id) or
      hasReply(sessionOf(server, client.displayedSession).replies, reply.id)
    })

  /** 未受理的乐观写入一旦落定，要么服务端有这条回复，要么文字已经回到草稿 */
  val safeOptimisticRollback =
    not(client.optimistic.active) or
    client.optimistic.pending or
    hasReply(sessionOf(server, client.optimistic.sessionId).replies, client.optimistic.replyId) or
    client.draftText == client.optimistic.text

  /** 服务端没有进行中的一轮且客户端空闲时，展示内容与服务端持久化会话完全一致 */
  val eventualConvergence =
    not(stable(client)) or
    turnOf(server, client.displayedSession).active or
    client.syncedRevision != revisionOf(server, client.displayedSession) or
    sameReplies(client.visible, sessionOf(server, client.displayedSession).replies)

  /** 同一会话至多一条活跃 SSE，且只可能是当前展示的会话 */
  val singleActiveStream =
    client.streams.length() <= 1 and
    (client.streams.length() == 0 or client.streams[0] == client.displayedSession)
}
