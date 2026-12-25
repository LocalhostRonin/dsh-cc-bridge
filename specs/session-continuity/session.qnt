// session-continuity: what the Claude Code (CC) session has seen vs the DSH history.
//
// One DSH session key. The harness calls stream() with its history H; the bridge
// either sends into an existing CC session (deliver to a parked query, push into a
// live idle query, or --resume a CC session id) or starts a fresh CC session from H.
//
// DESIGN selects the bridge behaviour:
//   1 OLD, pointer design  pointer = closing call's history ++ reply
//   2 OLD, shown design    pointer = record of what was handed over (shown) ++ reply
//   3 OLD, taken design    as 2, but a result counts only once the CLI took it; untaken -> no pointer
//   4 NEW             one rule: exact record R; H == R ++ new and new acceptable -> send new, else fresh
//   5 NEW mutant      no take check (assumes every handed result was taken)
//   6 NEW mutant      parked delivery without the prefix check (OLD-style resultsFor)
//   7 NEW mutant      on an untaken result, restart fresh after output was streamed
//   8 NEW mutant      records a user-role entry when it is written to the CLI input, not on its replay ack
//   9 NEW + retry     after a failure the host retries: rewind the CC session to the last clean reply
//                     (--resume-session-at) and restate everything the history holds after it
//  10 retry mutant    keeps the record but resumes plainly: the CC session still holds the failed turn
//  11 retry mutant    rewinds the CC session but keeps the failed turn's entries in the record
//  12 retry mutant    after a rewind restates only the user-role entries, so replies and results are lost
//
// NEW channel: user-role entries are written into the CLI's input stream
// (priority 'next'); the CLI queues them and absorbs them into its next request, mid-turn right
// after the round's tool results. With replay-user-messages the SDK echoes each absorbed entry
// (isReplay). An entry enters R only on that echo (action ack). No echo by the next
// message_start/result (finish) = untaken: the record is deleted. A queued entry the CLI never
// echoed may still be absorbed later (lateAbsorb, possibly as a turn of its own) or never (queueLost).
//
// RETRY channel (DESIGN >= 9): a failed request leaves the CC transcript holding the turn's input,
// maybe part of a reply, and an error entry E. mark is how much of the transcript the last clean
// reply closed; rewinding keeps that much. The bridge keeps the matching record as anchor.
//
// Entries are abstract: (kind, id, version). A rewrite bumps the version; a CC-written
// tool result (the CLI answered the call itself) has version 1, host results start at 0.
// X is a reply the CLI wrote in a turn of its own that no stream() call asked for.
// Results of one round are compared as a set (canon sorts each adjacent result pair by id):
// the CLI sends a round's tool_results in one user message, in call order.
module session {
  const DESIGN: int

  type Kind = U | I | A | T | S | P | X | E
  type Entry = { k: Kind, n: int, v: int, calls: List[int] }
  // queued: written to the CLI input, not absorbed yet; stray: the CLI ran a turn no stream() call asked for
  type CC = { seen: List[Entry], alive: bool, onDisk: bool, calls: List[int], own: Set[int], purpose: bool,
              queued: List[Entry], stray: bool, mark: int }
  type Mode = Fresh | Resume | Push | Deliver | Rewind | Miss
  type Plan = { mode: Mode, cc: int, k: int }
  type Bridge = {
    ptrOn: bool, ptrCC: int, ptr: List[Entry],
    live: bool, liveCC: int, shown: List[Entry], expected: Set[int], handed: Set[int],
    recOn: bool, recCC: int, rec: List[Entry], parked: bool, expect: Set[int],
    sentExpect: Set[int], ownSeen: Set[int], tainted: bool, awaitAck: List[Entry],
    anchorOn: bool, anchor: List[Entry], rewind: bool,
  }
  type Flight = { on: bool, cc: int, mode: Mode }
  type Ghost = {
    badSend: bool, fallbackAfterOutput: bool, injSame: bool, resumedAcross: bool,
    delivered: bool, fired: Set[str], last: str, nUsers: int, ackedInj: bool,
  }
  type Sys = { h: List[Entry], ccs: int -> CC, br: Bridge, fl: Flight, nextN: int, nextCC: int, g: Ghost }

  var s: Sys

  pure val MAXH = 12

  // ---------- entries and histories ----------
  pure def entry(k: Kind, n: int): Entry = { k: k, n: n, v: 0, calls: List() }
  pure def isUserRole(e: Entry): bool = e.k == U or e.k == I
  pure def allUser(l: List[Entry]): bool = l.foldl(true, (ok, e) => ok and isUserRole(e))
  pure def allResults(l: List[Entry]): bool = l.foldl(true, (ok, e) => ok and e.k == T)
  pure def setOf(l: List[int]): Set[int] = l.foldl(Set(), (acc, x) => acc.union(Set(x)))
  pure def idsOf(l: List[Entry]): Set[int] = l.foldl(Set(), (acc, e) => if (e.k == T) acc.union(Set(e.n)) else acc)
  pure def inList(e: Entry, l: List[Entry]): bool = l.foldl(false, (found, x) => found or x == e)

  pure def lastA(h: List[Entry]): int = h.indices().fold(-1, (acc, i) => if (h[i].k == A and i > acc) i else acc)
  pure def tailAfterLastA(h: List[Entry]): List[Entry] = h.slice(lastA(h) + 1, h.length())
  pure def pending(h: List[Entry]): Set[int] = {
    val i = lastA(h)
    if (i < 0) Set() else setOf(h[i].calls).exclude(idsOf(tailAfterLastA(h)))
  }
  pure def lastCalls(h: List[Entry]): List[int] = {
    val i = lastA(h)
    if (i < 0) List() else h[i].calls
  }
  // the harness asks for a reply: history non-empty, every call answered, last entry not a reply
  pure def callable(h: List[Entry]): bool =
    h.length() > 0 and pending(h) == Set() and h[h.length() - 1].k != A

  pure def canon(l: List[Entry]): List[Entry] = l.foldl(List(), (acc, e) => {
    val n = acc.length()
    if (e.k == T and n > 0 and acc[n - 1].k == T and acc[n - 1].n > e.n)
      acc.slice(0, n - 1).append(e).append(acc[n - 1])
    else acc.append(e)
  })
  pure def isPrefix(p: List[Entry], h: List[Entry]): bool =
    p.length() <= h.length() and p.indices().forall(i => p[i] == h[i])

  // ---------- the CC side ----------
  pure def ccOf(s: Sys, c: int): CC = s.ccs.get(c)
  pure def alive(s: Sys, c: int): bool = s.ccs.keys().contains(c) and s.ccs.get(c).alive
  // the tool results the CLI appends after a parked round, in call order;
  // a call it answered itself gets its own result, never the host's
  pure def ccTakes(cc: CC, hostTs: List[Entry]): List[Entry] =
    cc.calls.foldl(List(), (acc, c) =>
      if (cc.own.contains(c)) acc.append({ k: T, n: c, v: 1, calls: List() })
      else acc.concat(hostTs.select(e => e.n == c)))
  pure val noCC: CC = { seen: List(), alive: false, onDisk: false, calls: List(), own: Set(), purpose: false,
                        queued: List(), stray: false, mark: 0 }
  // a dead process takes its input queue with it
  pure def dead(cc: CC): CC = { ...cc, alive: false, queued: List() }

  // ---------- OLD (DESIGN 1..3) ----------
  pure def resultsFor(h: List[Entry], want: Set[int]): List[Entry] = {
    val t = tailAfterLastA(h)
    if (allResults(t)) t.select(e => want.contains(e.n)) else List()
  }
  pure def oldResumes(br: Bridge, h: List[Entry]): bool =
    br.ptrOn and isPrefix(br.ptr, h) and h.length() > br.ptr.length()
      and allUser(h.slice(br.ptr.length(), h.length()))
  pure def planOld(s: Sys): Plan =
    if (s.br.live and alive(s, s.br.liveCC) and resultsFor(s.h, s.br.expected).length() > 0)
      { mode: Deliver, cc: s.br.liveCC, k: lastA(s.h) + 1 }
    else if (oldResumes(s.br, s.h))
      (if (ccOf(s, s.br.ptrCC).onDisk) { mode: Resume, cc: s.br.ptrCC, k: s.br.ptr.length() }
       else { mode: Miss, cc: 0, k: 0 })
    else { mode: Fresh, cc: 0, k: 0 }

  // ---------- NEW (DESIGN 4..7) ----------
  pure def parkedOk(newE: List[Entry], want: Set[int]): bool = {
    val n = want.size()
    newE.length() >= n and allResults(newE.slice(0, n)) and idsOf(newE.slice(0, n)) == want
      and allUser(newE.slice(n, newE.length()))
  }
  pure def planNew(d: int, s: Sys): Plan = {
    val br = s.br
    val usable = br.recOn and not(br.tainted) and isPrefix(canon(br.rec), canon(s.h))
    val newE = s.h.slice(br.rec.length(), s.h.length())
    if (br.rewind)
      (if (usable and newE.length() > 0)
         (if (ccOf(s, br.recCC).onDisk) { mode: Rewind, cc: br.recCC, k: br.rec.length() }
          else { mode: Miss, cc: 0, k: 0 })
       else { mode: Fresh, cc: 0, k: 0 })
    else if (d == 6 and br.recOn and br.parked and alive(s, br.recCC) and resultsFor(s.h, br.expect).length() > 0)
      { mode: Deliver, cc: br.recCC, k: lastA(s.h) + 1 }
    else if (d != 6 and usable and br.parked and alive(s, br.recCC) and parkedOk(newE, br.expect)
             and br.expect.intersect(br.ownSeen) == Set())
      { mode: Deliver, cc: br.recCC, k: br.rec.length() }
    else if (usable and not(br.parked) and newE.length() > 0 and allUser(newE))
      (if (alive(s, br.recCC)) { mode: Push, cc: br.recCC, k: br.rec.length() }
       else if (ccOf(s, br.recCC).onDisk) { mode: Resume, cc: br.recCC, k: br.rec.length() }
       else { mode: Miss, cc: 0, k: 0 })
    else { mode: Fresh, cc: 0, k: 0 }
  }

  pure def plan(d: int, s: Sys): Plan = if (d <= 3) planOld(s) else planNew(d, s)
  pure def sendsInto(p: Plan): bool =
    p.mode == Resume or p.mode == Push or p.mode == Deliver or p.mode == Rewind
  // the transcript the next request would carry: all of it, or what a rewind keeps
  pure def heldBy(d: int, cc: CC, rewinding: bool): List[Entry] =
    if (rewinding and d != 10) cc.seen.slice(0, cc.mark) else cc.seen

  // ---------- transitions (pure) ----------
  pure def fire(g: Ghost, name: str): Ghost = { ...g, fired: g.fired.union(Set(name)), last: name }
  pure def kill(ccs: int -> CC, c: int): int -> CC =
    if (ccs.keys().contains(c)) ccs.set(c, dead(ccs.get(c))) else ccs

  pure def beginFresh(d: int, s: Sys): Sys = {
    val c = s.nextCC
    val killed = if (d <= 3) (if (s.br.live) kill(s.ccs, s.br.liveCC) else s.ccs)
                 else (if (s.br.recOn) kill(s.ccs, s.br.recCC) else s.ccs)
    val ccs1 = killed.put(c, { ...noCC, seen: s.h, alive: true, onDisk: true })
    val br1 = if (d <= 3)
      { ...s.br, ptrOn: false, live: false, shown: s.h, expected: Set(), handed: Set() }
    else
      { ...s.br, recOn: true, recCC: c, rec: s.h, parked: false, expect: Set(),
        sentExpect: Set(), ownSeen: Set(), tainted: false, awaitAck: List(),
        anchorOn: false, anchor: List(), rewind: false }
    { ...s, ccs: ccs1, br: br1, fl: { on: true, cc: c, mode: Fresh }, nextCC: c + 1,
      g: fire({ ...s.g, nUsers: 0, ackedInj: false }, "fresh") }
  }

  pure def beginSend(d: int, s: Sys, p: Plan): Sys = {
    val c = p.cc
    val cc0 = { ...ccOf(s, c), seen: heldBy(d, ccOf(s, c), p.mode == Rewind) }
    val newE = s.h.slice(p.k, s.h.length())
    val restated = p.mode == Rewind
    val ts = if (restated) List() else newE.select(e => e.k == T)
    // a rewound session holds nothing past the mark, so replies and results go in with the user entries
    val users = if (restated and d != 12) newE else newE.select(e => isUserRole(e))
    // NEW: user-role entries go into the CLI input queue and reach CC.seen only when absorbed (ack);
    // OLD: resume prompt, seen at once (an OLD delivery never carries user-role entries)
    val queue = d >= 4
    val ccSeen1 = if (p.mode == Deliver) cc0.seen.concat(ccTakes(cc0, ts))
                  else if (queue) cc0.seen
                  else cc0.seen.concat(newE)
    // what is handed over, not what ought to be: an entry left out of the send has to fail here
    val bad = s.g.badSend or canon(cc0.seen.concat(ts).concat(users)) != canon(s.h)
    val ccs0 = if (d <= 3 and p.mode == Resume and s.br.live) kill(s.ccs, s.br.liveCC) else s.ccs
    val ccs1 = ccs0.set(c, { ...cc0, seen: ccSeen1, alive: true,
                             queued: if (queue) cc0.queued.concat(users) else cc0.queued })
    val br1 =
      if (d <= 3 and p.mode == Deliver)
        { ...s.br, expected: Set(),
          shown: if (d == 3) s.br.shown.concat(ts.select(e => not(cc0.own.contains(e.n))))
                 else s.br.shown.concat(ts),
          handed: if (d == 3) s.br.handed.union(idsOf(ts).intersect(cc0.own)) else s.br.handed }
      else if (d <= 3)
        { ...s.br, ptrOn: false, live: false, shown: s.h, expected: Set(), handed: Set() }
      else
        { ...s.br, rec: s.br.rec.concat(if (d == 8) newE else ts), parked: false, expect: Set(),
          sentExpect: if (p.mode == Deliver) s.br.expect else Set(), ownSeen: Set(), awaitAck: users,
          rewind: false }
    val g0 = { ...s.g, badSend: bad,
               resumedAcross: s.g.resumedAcross or p.mode == Resume or p.mode == Push,
               delivered: s.g.delivered or p.mode == Deliver,
               nUsers: users.length(), ackedInj: false }
    val g1 = if (p.mode == Deliver and users.length() >= 2) fire(g0, "several-queued") else g0
    val name = if (p.mode == Deliver) "deliver" else if (p.mode == Push) "push"
      else if (p.mode == Rewind) (if (newE.select(e => e.k == T) == List()) "rewind" else "rewind-tools")
      else "resume"
    { ...s, ccs: ccs1, br: br1, fl: { on: true, cc: c, mode: p.mode }, g: fire(g1, name) }
  }

  // the SDK echoes (isReplay) a queued entry the CLI absorbed into the request after the results
  pure def applyAck(d: int, s: Sys, e: Entry): Sys = {
    val c = s.fl.cc
    val cc0 = ccOf(s, c)
    val q1 = cc0.queued.select(x => x != e)
    val br1 = if (inList(e, s.br.awaitAck))
        { ...s.br, awaitAck: s.br.awaitAck.select(x => x != e),
          rec: if (d == 8) s.br.rec else s.br.rec.append(e) }
      else s.br
    val g0 = { ...s.g, ackedInj: s.g.ackedInj or e.k == I }
    val g1 = if (s.fl.mode == Deliver and q1 == List() and s.g.nUsers >= 2) fire(g0, "several-acked") else g0
    { ...s, ccs: s.ccs.set(c, { ...cc0, seen: cc0.seen.append(e), queued: q1 }), br: br1, g: fire(g1, "ack") }
  }

  pure def applyBegin(d: int, s: Sys): Sys = {
    val p = plan(d, s)
    if (sendsInto(p)) beginSend(d, s, p)
    else if (p.mode == Miss) { ...beginFresh(d, s), g: fire(beginFresh(d, s).g, "miss-fallback") }
    else beginFresh(d, s)
  }

  pure def callsFrom(n: int, nCalls: int): List[int] =
    if (nCalls == 0) List() else if (nCalls == 1) List(n + 1) else List(n + 1, n + 2)

  pure def applyFinish(d: int, s: Sys, nCalls: int, ownIdx: Set[int]): Sys = {
    val c = s.fl.cc
    val cc0 = ccOf(s, c)
    val calls = callsFrom(s.nextN, nCalls)
    val a = { k: A, n: s.nextN, v: 0, calls: calls }
    val own = ownIdx.filter(j => j <= nCalls).map(j => s.nextN + j)
    val parks = nCalls > 0
    val h1 = s.h.append(a)
    val fl0 = { on: false, cc: 0, mode: Fresh }
    if (d <= 3) {
      val writePtr = not(parks) and not(d == 3 and s.br.handed != Set())
      val ccs1 = s.ccs.set(c, { ...cc0, seen: cc0.seen.append(a), alive: parks, calls: calls, own: own })
      val br1 = { ...s.br,
        live: parks, liveCC: c, expected: setOf(calls),
        shown: if (parks) s.br.shown.append(a) else List(),
        handed: if (parks) s.br.handed else Set(),
        ptrOn: writePtr or s.br.ptrOn,
        ptrCC: if (writePtr) c else s.br.ptrCC,
        ptr: if (writePtr) (if (d == 1) h1 else s.br.shown.append(a)) else s.br.ptr }
      { ...s, h: h1, ccs: ccs1, br: br1, fl: fl0, nextN: s.nextN + 3, g: fire(s.g, "finish") }
    } else {
      val untaken = if (d == 5) Set() else s.br.sentExpect.intersect(cc0.own)
      val ccs1 = s.ccs.set(c, { ...cc0, seen: cc0.seen.append(a), alive: true, calls: calls, own: own })
      if (d == 7 and untaken != Set()) {
        val c2 = s.nextCC
        val ccs2 = kill(ccs1, c).put(c2, { ...noCC, seen: h1, alive: true, onDisk: true })
        { ...s, h: h1, ccs: ccs2, fl: fl0, nextN: s.nextN + 3, nextCC: c2 + 1,
          br: { ...s.br, recCC: c2, rec: h1, parked: false, expect: Set(), sentExpect: Set(), tainted: false,
                awaitAck: List() },
          g: fire({ ...s.g, fallbackAfterOutput: true }, "finish") }
      } else {
        // a written entry not echoed by the first message_start/result is untaken
        val unacked = d != 8 and s.br.awaitAck != List()
        val tainted1 = s.br.tainted or untaken != Set() or unacked
        val closes = d >= 9 and not(parks) and not(tainted1)
        val br1 = { ...s.br, rec: s.br.rec.append(a), parked: parks, expect: setOf(calls),
                    sentExpect: Set(), ownSeen: Set(), tainted: tainted1, awaitAck: List(),
                    anchorOn: closes or (s.br.anchorOn and not(tainted1)),
                    anchor: if (closes) s.br.rec.append(a) else s.br.anchor }
        val ccs3 = if (closes) ccs1.set(c, { ...ccs1.get(c), mark: ccs1.get(c).seen.length() }) else ccs1
        val g1 = { ...s.g, injSame: s.g.injSame or (s.fl.mode == Deliver and s.g.ackedInj and not(tainted1)) }
        { ...s, h: h1, ccs: ccs3, br: br1, fl: fl0, nextN: s.nextN + 3,
          g: fire(g1, if (untaken != Set()) "finish-untaken" else if (unacked) "finish-unacked" else "finish") }
      }
    }
  }

  // a running call is cut off (host abort, child exit, superseding stream, restart);
  // the CC transcript may hold part of the reply
  pure def cutFlight(d: int, s: Sys, partial: bool, name: str): Sys = {
    val c = s.fl.cc
    val cc0 = ccOf(s, c)
    val seen1 = if (partial) cc0.seen.append(entry(P, s.nextN)) else cc0.seen
    val br1 = if (d <= 3) { ...s.br, live: false, expected: Set(), shown: List(), handed: Set() }
              else { ...s.br, tainted: true, awaitAck: List() }
    val g0 = if (cc0.queued != List()) fire(s.g, "cut-with-queue") else s.g
    { ...s, ccs: s.ccs.set(c, dead({ ...cc0, seen: seen1 })), br: br1,
      fl: { on: false, cc: 0, mode: Fresh }, nextN: s.nextN + 1, g: fire(g0, name) }
  }

  // the request failed with a code the host retries; the history gains no reply
  pure def failFlight(d: int, s: Sys, partial: bool): Sys = {
    val c = s.fl.cc
    val cc0 = ccOf(s, c)
    val seen1 = (if (partial) cc0.seen.append(entry(P, s.nextN)) else cc0.seen).append(entry(E, s.nextN))
    val br1 = if (s.br.anchorOn)
        { ...s.br, rec: if (d == 11) s.br.rec else s.br.anchor, parked: false, expect: Set(),
          sentExpect: Set(), ownSeen: Set(), tainted: false, awaitAck: List(), rewind: true }
      else { ...s.br, recOn: false, awaitAck: List() }
    { ...s, ccs: s.ccs.set(c, dead({ ...cc0, seen: seen1 })), br: br1, fl: { on: false, cc: 0, mode: Fresh },
      nextN: s.nextN + 1, g: fire(s.g, if (s.br.anchorOn) "fail-kept" else "fail-forgot") }
  }

  pure val initBridge: Bridge = {
    ptrOn: false, ptrCC: 0, ptr: List(), live: false, liveCC: 0, shown: List(), expected: Set(), handed: Set(),
    recOn: false, recCC: 0, rec: List(), parked: false, expect: Set(), sentExpect: Set(), ownSeen: Set(),
    tainted: false, awaitAck: List(), anchorOn: false, anchor: List(), rewind: false,
  }

  // ---------- actions ----------
  action init = s' = {
    h: List(), ccs: Map(0 -> noCC), br: initBridge, fl: { on: false, cc: 0, mode: Fresh },
    nextN: 1, nextCC: 1,
    g: { badSend: false, fallbackAfterOutput: false, injSame: false, resumedAcross: false,
         delivered: false, fired: Set(), last: "init", nUsers: 0, ackedInj: false },
  }

  action begin = all { not(s.fl.on), callable(s.h), s' = applyBegin(DESIGN, s) }

  action finish(nCalls: int, ownIdx: Set[int]): bool = all {
    s.fl.on, alive(s, s.fl.cc),
    s' = applyFinish(DESIGN, s, nCalls, ownIdx),
  }

  // the CLI absorbs queued entry j into the request after the round's results; the SDK echoes it
  action ack(j: int): bool = all {
    s.fl.on, alive(s, s.fl.cc), j >= 0, j < ccOf(s, s.fl.cc).queued.length(),
    s' = applyAck(DESIGN, s, ccOf(s, s.fl.cc).queued[j]),
  }

  // a queued entry with no echo in its window is absorbed later: into a later request, or, when the
  // CLI had already ended the turn, as a turn of its own (newTurn) that nobody streams
  action lateAbsorb(c: int, newTurn: bool): bool = {
    val cc0 = ccOf(s, c)
    all {
      alive(s, c), cc0.queued != List(), not(s.fl.on and s.fl.cc == c),
      s' = { ...s, ccs: s.ccs.set(c, { ...cc0,
                 seen: cc0.seen.concat(cc0.queued).concat(if (newTurn) List(entry(X, s.nextN)) else List()),
                 queued: List(), stray: cc0.stray or newTurn }),
             nextN: s.nextN + 1, g: fire(s.g, if (newTurn) "late-new-turn" else "late-absorb") },
    }
  }

  // a queued entry the CLI never takes (written after the turn ended into input it no longer reads)
  action queueLost(c: int): bool = all {
    alive(s, c), ccOf(s, c).queued != List(), not(s.fl.on and s.fl.cc == c),
    s' = { ...s, ccs: s.ccs.set(c, { ...ccOf(s, c), queued: List() }), g: fire(s.g, "queue-lost") },
  }

  action userMsg = all {
    not(s.fl.on), s.h.length() < MAXH, pending(s.h) == Set(),
    s' = { ...s, h: s.h.append(entry(U, s.nextN)), nextN: s.nextN + 1, g: fire(s.g, "user") },
  }

  action inject = all {
    not(s.fl.on), s.h.length() < MAXH, s.h.length() > 0, pending(s.h) == Set(),
    s' = { ...s, h: s.h.append(entry(I, s.nextN)), nextN: s.nextN + 1, g: fire(s.g, "inject") },
  }

  action hostRunsTools(swap: bool): bool = {
    val calls = lastCalls(s.h).select(c => pending(s.h).contains(c))
    val ordered = if (swap and calls.length() == 2) List(calls[1], calls[0]) else calls
    all {
      not(s.fl.on), pending(s.h) != Set(),
      s' = { ...s, h: s.h.concat(ordered.foldl(List(), (acc, c) => acc.append(entry(T, c)))),
             g: fire(s.g, if (swap and calls.length() == 2) "tools-reordered" else "tools") },
    }
  }

  // host aborts while a round is parked: the bridge drops the parked query
  action hostAbortParked = {
    val c = if (DESIGN <= 3) s.br.liveCC else s.br.recCC
    all {
      not(s.fl.on), pending(s.h) != Set(), alive(s, c),
      s' = { ...s, ccs: kill(s.ccs, c),
             br: if (DESIGN <= 3) { ...s.br, live: false } else s.br,
             g: fire(s.g, "abort-parked") },
    }
  }

  // only the retry designs: before them a failed turn drops the record, which abortFlight covers
  action failRetryable(partial: bool): bool = all {
    DESIGN >= 9, s.fl.on, alive(s, s.fl.cc), s' = failFlight(DESIGN, s, partial),
  }

  action abortFlight(partial: bool): bool = all { s.fl.on, s' = cutFlight(DESIGN, s, partial, "abort-flight") }

  // a second stream() on the same key supersedes the running one (claim/redeem)
  action supersede(partial: bool): bool = all {
    s.fl.on, callable(s.h),
    s' = applyBegin(DESIGN, cutFlight(DESIGN, s, partial, "supersede")),
  }

  action childExit(c: int, partial: bool): bool = all {
    alive(s, c),
    s' = if (s.fl.on and s.fl.cc == c) cutFlight(DESIGN, s, partial, "child-exit")
         else { ...s, ccs: kill(s.ccs, c), g: fire(s.g, "child-exit") },
  }

  action compaction(k: int): bool = all {
    not(s.fl.on), pending(s.h) == Set(), k >= 1, k < s.h.length(), s.h[k].k != T,
    s' = { ...s, h: List(entry(S, s.nextN)).concat(s.h.slice(k, s.h.length())), nextN: s.nextN + 1,
           g: fire(s.g, "compaction") },
  }

  action rewrite(i: int): bool = all {
    not(s.fl.on), i >= 0, i < s.h.length(),
    s' = { ...s, h: s.h.replaceAt(i, { ...s.h[i], v: s.h[i].v + 10 }), g: fire(s.g, "rewrite") },
  }

  action branch(i: int): bool = all {
    not(s.fl.on), i >= 1, i < s.h.length(), pending(s.h.slice(0, i)) == Set(),
    s' = { ...s, h: s.h.slice(0, i).append(entry(U, s.nextN)), nextN: s.nextN + 1, g: fire(s.g, "branch") },
  }

  action restart(partial: bool): bool = {
    val s0 = if (s.fl.on) cutFlight(DESIGN, s, partial, "restart") else s
    all {
      s.h.length() > 0,
      s' = { ...s0, ccs: s0.ccs.keys().mapBy(c => dead(s0.ccs.get(c))), br: initBridge,
             g: fire(s0.g, "restart") },
    }
  }

  // title / summary call: its own detached CC session; never reads or writes the record
  action purposeCall = all {
    s.h.length() > 0,
    s' = { ...s, ccs: s.ccs.put(s.nextCC, { ...noCC, seen: s.h, onDisk: true, purpose: true }),
           nextCC: s.nextCC + 1, g: fire(s.g, "purpose") },
  }

  action transcriptLost(c: int): bool = all {
    c > 0, s.ccs.keys().contains(c), s.ccs.get(c).onDisk, not(alive(s, c)),
    s' = { ...s, ccs: s.ccs.set(c, { ...s.ccs.get(c), onDisk: false }), g: fire(s.g, "transcript-lost") },
  }

  // NEW: the bridge sees, while parked, that the CLI answered a call itself (SDK user echo)
  action observeOwn(c: int): bool = all {
    DESIGN >= 4, not(s.fl.on), s.br.recOn, s.br.parked, ccOf(s, s.br.recCC).own.contains(c),
    not(s.br.ownSeen.contains(c)),
    s' = { ...s, br: { ...s.br, ownSeen: s.br.ownSeen.union(Set(c)) }, g: fire(s.g, "observe-own") },
  }

  action step = {
    nondet nCalls = 0.to(2).oneOf()
    nondet ownIdx = Set(1, 2).powerset().oneOf()
    nondet partial = Set(true, false).oneOf()
    nondet swap = Set(true, false).oneOf()
    nondet i = 0.to(MAXH).oneOf()
    nondet c = s.ccs.keys().oneOf()
    nondet oc = 1.to(s.nextN).oneOf()
    nondet j = 0.to(2).oneOf()
    any {
      begin, finish(nCalls, ownIdx), userMsg, inject, hostRunsTools(swap), hostAbortParked,
      abortFlight(partial), supersede(partial), childExit(c, partial), compaction(i), rewrite(i),
      branch(i), restart(partial), purposeCall, transcriptLost(c), observeOwn(oc),
      ack(j), lateAbsorb(c, partial), queueLost(c), failRetryable(partial),
    }
  }

  // a narrower walk for the retry designs, so that more traces reach a rewind, with and without a tool round
  action retryStep = {
    nondet nCalls = 0.to(2).oneOf()
    nondet partial = Set(true, false).oneOf()
    nondet swap = Set(true, false).oneOf()
    nondet i = 0.to(MAXH).oneOf()
    nondet j = 0.to(2).oneOf()
    any { begin, finish(nCalls, Set()), userMsg, inject, hostRunsTools(swap), ack(j), compaction(i), failRetryable(partial) }
  }

  // ---------- properties ----------
  val planNow: Plan = plan(DESIGN, s)

  // whenever the bridge sends into an existing CC session, CC.seen ++ sent == H
  val SEEN_MATCHES: bool = not(s.g.badSend)

  // a host result in the part of H the bridge would treat as already seen is seen by CC
  val NO_LOST_RESULT: bool =
    (not(s.fl.on) and callable(s.h) and sendsInto(planNow)) implies
      s.h.slice(0, planNow.k).select(e => e.k == T)
        .foldl(true, (ok, e) => ok and inList(e, heldBy(DESIGN, ccOf(s, planNow.cc), planNow.mode == Rewind)))

  // the record the bridge keeps (OLD pointer, NEW R) equals what its CC session saw
  val RECORD_EXACT: bool = not(s.fl.on) implies (
    if (DESIGN <= 3) (s.br.ptrOn implies canon(s.br.ptr) == canon(ccOf(s, s.br.ptrCC).seen))
    else ((s.br.recOn and not(s.br.tainted)) implies
      canon(s.br.rec) == canon(heldBy(DESIGN, ccOf(s, s.br.recCC), s.br.rewind))))

  val NO_SEND_AFTER_OUTPUT_ON_FALLBACK: bool = not(s.g.fallbackAfterOutput)

  // at most one live CC process holds this DSH session
  val ONE_HOLDER: bool =
    s.ccs.keys().filter(c => s.ccs.get(c).alive and not(s.ccs.get(c).purpose)).size() <= 1

  // the bridge never sends into a CC session that holds unabsorbed input or ran a turn of its own:
  // that input or turn would surface inside the reply to this call
  val NO_STRAY_TURN: bool =
    (not(s.fl.on) and callable(s.h) and sendsInto(planNow)) implies
      (ccOf(s, planNow.cc).queued == List() and not(ccOf(s, planNow.cc).stray))

  val ALL: bool = SEEN_MATCHES and NO_LOST_RESULT and RECORD_EXACT and NO_SEND_AFTER_OUTPUT_ON_FALLBACK
    and ONE_HOLDER and NO_STRAY_TURN

  // ---------- witnesses (want > 0 traces) ----------
  val wInjectedMidTurnSameSession: bool = s.g.injSame
  val wResumeAcrossTurns: bool = s.g.resumedAcross
  val wDeliver: bool = s.g.delivered
  val wCompaction: bool = s.g.fired.contains("compaction")
  val wRewrite: bool = s.g.fired.contains("rewrite")
  val wBranch: bool = s.g.fired.contains("branch")
  val wReordered: bool = s.g.fired.contains("tools-reordered")
  val wAbortParked: bool = s.g.fired.contains("abort-parked")
  val wAbortFlight: bool = s.g.fired.contains("abort-flight")
  val wSupersede: bool = s.g.fired.contains("supersede")
  val wChildExit: bool = s.g.fired.contains("child-exit")
  val wRestart: bool = s.g.fired.contains("restart")
  val wPurpose: bool = s.g.fired.contains("purpose")
  val wMiss: bool = s.g.fired.contains("miss-fallback")
  val wUntaken: bool = s.g.fired.contains("finish-untaken")
  val wObserveOwn: bool = s.g.fired.contains("observe-own")
  val wPush: bool = s.g.fired.contains("push")
  val wAck: bool = s.g.fired.contains("ack")
  val wUnacked: bool = s.g.fired.contains("finish-unacked")
  val wSeveralQueued: bool = s.g.fired.contains("several-queued")
  val wSeveralAcked: bool = s.g.fired.contains("several-acked")
  val wLateAbsorb: bool = s.g.fired.contains("late-absorb")
  val wLateNewTurn: bool = s.g.fired.contains("late-new-turn")
  val wQueueLost: bool = s.g.fired.contains("queue-lost")
  val wCutWithQueue: bool = s.g.fired.contains("cut-with-queue")
  val wFailKept: bool = s.g.fired.contains("fail-kept")
  val wFailForgot: bool = s.g.fired.contains("fail-forgot")
  val wRewind: bool = s.g.fired.contains("rewind")
  val wRewindTools: bool = s.g.fired.contains("rewind-tools")
}

module old1 { import session(DESIGN = 1).* }
module old2 { import session(DESIGN = 2).* }
module old3 { import session(DESIGN = 3).* }
module new4 { import session(DESIGN = 4).* }
module mut5 { import session(DESIGN = 5).* }
module mut6 { import session(DESIGN = 6).* }
module mut7 { import session(DESIGN = 7).* }
module mut8 { import session(DESIGN = 8).* }
module new9 { import session(DESIGN = 9).* }
module mut10 { import session(DESIGN = 10).* }
module mut11 { import session(DESIGN = 11).* }
module mut12 { import session(DESIGN = 12).* }
