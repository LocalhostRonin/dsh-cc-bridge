// Three breaks of the old designs as fixed traces, plus the injected-entry witness.
// Each module repeats the same traces against one DESIGN. Run: quint test session_test.qnt --main=<old1_test|old2_test|old3_test|new4_test|mut8_test|new9_test|mut10_test|mut11_test|mut12_test>
// new4_test also holds the queue-channel traces (ack, no ack, after-turn write, several queued, abort).
// new9_test holds the retry traces: a failed request the host asks for again.

module old1_test {
  import session(DESIGN = 1).* from "./session"


  // break 1: clean T1; T2 parks on a call; DSH compacts (head replaced) between the rounds
  run compactionBetweenRounds =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(compaction(2))
      .then(begin)
  run compactionThenNextTurn = compactionBetweenRounds.then(finish(0, Set())).then(userMsg)

  // break 1 variant: an older entry rewritten (prune / image offload) between the rounds
  run rewriteBetweenRounds =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(rewrite(0))
      .then(begin)
  run rewriteThenNextTurn = rewriteBetweenRounds.then(finish(0, Set())).then(userMsg)

  // break 2: the assistant entry DSH stores differs from what the CLI streamed
  run storedReplyDiffers =
    init.then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(rewrite(1))
      .then(begin)
  run storedReplyThenNextTurn = storedReplyDiffers.then(finish(0, Set())).then(userMsg)

  // break 3, parallel round: parallel round; the CLI answers call 2 itself; the host's result for it is never taken
  run parallelOneUntaken =
    init.then(userMsg).then(begin).then(finish(2, Set(2))).then(hostRunsTools(false))
      .then(begin).then(finish(0, Set())).then(userMsg)

  // break 3, single call: single call the CLI answers itself
  run singleUntaken =
    init.then(userMsg).then(begin).then(finish(1, Set(1))).then(hostRunsTools(false))
      .then(begin).then(finish(0, Set())).then(userMsg)

  // break 3, in-turn half: after the untaken result the turn parks on a second round
  run untakenThenSecondRound =
    init.then(userMsg).then(begin).then(finish(1, Set(1))).then(hostRunsTools(false))
      .then(begin).then(finish(1, Set())).then(hostRunsTools(false))

  // a time sample injected after the results of a parked round
  run injectedMidTurn =
    init.then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(inject)
      .then(begin)
  run injectedThenNextTurn = injectedMidTurn.then(finish(0, Set())).then(userMsg)

  // parallel round whose results the host appends in the other order
  run reorderedResults =
    init.then(userMsg).then(begin).then(finish(2, Set())).then(hostRunsTools(true))
      .then(begin).then(finish(0, Set())).then(userMsg)

  run b1_compaction = compactionBetweenRounds.expect(not(SEEN_MATCHES))
  run b1_compaction_resumes_stale = compactionThenNextTurn.expect(not(RECORD_EXACT) and planNow.mode == Resume)
  run b1_rewrite_resumes_stale = rewriteThenNextTurn.expect(not(RECORD_EXACT) and planNow.mode == Resume)
  run b2_stored_reply_resumes_stale = storedReplyThenNextTurn.expect(not(RECORD_EXACT) and planNow.mode == Resume)
  run b3_v5_lost = parallelOneUntaken.expect(not(NO_LOST_RESULT) and planNow.mode == Resume)
  run b3_v6_lost = singleUntaken.expect(not(NO_LOST_RESULT) and planNow.mode == Resume)
  run injected_goes_fresh = injectedMidTurn.expect(s.g.fired.contains("fresh") and not(wInjectedMidTurnSameSession))
}

module old2_test {
  import session(DESIGN = 2).* from "./session"


  // break 1: clean T1; T2 parks on a call; DSH compacts (head replaced) between the rounds
  run compactionBetweenRounds =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(compaction(2))
      .then(begin)
  run compactionThenNextTurn = compactionBetweenRounds.then(finish(0, Set())).then(userMsg)

  // break 1 variant: an older entry rewritten (prune / image offload) between the rounds
  run rewriteBetweenRounds =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(rewrite(0))
      .then(begin)
  run rewriteThenNextTurn = rewriteBetweenRounds.then(finish(0, Set())).then(userMsg)

  // break 2: the assistant entry DSH stores differs from what the CLI streamed
  run storedReplyDiffers =
    init.then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(rewrite(1))
      .then(begin)
  run storedReplyThenNextTurn = storedReplyDiffers.then(finish(0, Set())).then(userMsg)

  // break 3, parallel round: parallel round; the CLI answers call 2 itself; the host's result for it is never taken
  run parallelOneUntaken =
    init.then(userMsg).then(begin).then(finish(2, Set(2))).then(hostRunsTools(false))
      .then(begin).then(finish(0, Set())).then(userMsg)

  // break 3, single call: single call the CLI answers itself
  run singleUntaken =
    init.then(userMsg).then(begin).then(finish(1, Set(1))).then(hostRunsTools(false))
      .then(begin).then(finish(0, Set())).then(userMsg)

  // break 3, in-turn half: after the untaken result the turn parks on a second round
  run untakenThenSecondRound =
    init.then(userMsg).then(begin).then(finish(1, Set(1))).then(hostRunsTools(false))
      .then(begin).then(finish(1, Set())).then(hostRunsTools(false))

  // a time sample injected after the results of a parked round
  run injectedMidTurn =
    init.then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(inject)
      .then(begin)
  run injectedThenNextTurn = injectedMidTurn.then(finish(0, Set())).then(userMsg)

  // parallel round whose results the host appends in the other order
  run reorderedResults =
    init.then(userMsg).then(begin).then(finish(2, Set())).then(hostRunsTools(true))
      .then(begin).then(finish(0, Set())).then(userMsg)

  run b1_compaction_in_turn = compactionBetweenRounds.expect(not(SEEN_MATCHES))
  run b1_compaction_next_fresh = compactionThenNextTurn.expect(RECORD_EXACT and planNow.mode == Fresh)
  run b1_rewrite_in_turn = rewriteBetweenRounds.expect(not(SEEN_MATCHES))
  run b2_stored_reply_in_turn = storedReplyDiffers.expect(not(SEEN_MATCHES))
  run b3_v5_lost = parallelOneUntaken.expect(not(NO_LOST_RESULT) and not(RECORD_EXACT) and planNow.mode == Resume)
  run b3_v6_lost = singleUntaken.expect(not(NO_LOST_RESULT) and planNow.mode == Resume)
}

module old3_test {
  import session(DESIGN = 3).* from "./session"


  // break 1: clean T1; T2 parks on a call; DSH compacts (head replaced) between the rounds
  run compactionBetweenRounds =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(compaction(2))
      .then(begin)
  run compactionThenNextTurn = compactionBetweenRounds.then(finish(0, Set())).then(userMsg)

  // break 1 variant: an older entry rewritten (prune / image offload) between the rounds
  run rewriteBetweenRounds =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(rewrite(0))
      .then(begin)
  run rewriteThenNextTurn = rewriteBetweenRounds.then(finish(0, Set())).then(userMsg)

  // break 2: the assistant entry DSH stores differs from what the CLI streamed
  run storedReplyDiffers =
    init.then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(rewrite(1))
      .then(begin)
  run storedReplyThenNextTurn = storedReplyDiffers.then(finish(0, Set())).then(userMsg)

  // break 3, parallel round: parallel round; the CLI answers call 2 itself; the host's result for it is never taken
  run parallelOneUntaken =
    init.then(userMsg).then(begin).then(finish(2, Set(2))).then(hostRunsTools(false))
      .then(begin).then(finish(0, Set())).then(userMsg)

  // break 3, single call: single call the CLI answers itself
  run singleUntaken =
    init.then(userMsg).then(begin).then(finish(1, Set(1))).then(hostRunsTools(false))
      .then(begin).then(finish(0, Set())).then(userMsg)

  // break 3, in-turn half: after the untaken result the turn parks on a second round
  run untakenThenSecondRound =
    init.then(userMsg).then(begin).then(finish(1, Set(1))).then(hostRunsTools(false))
      .then(begin).then(finish(1, Set())).then(hostRunsTools(false))

  // a time sample injected after the results of a parked round
  run injectedMidTurn =
    init.then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(inject)
      .then(begin)
  run injectedThenNextTurn = injectedMidTurn.then(finish(0, Set())).then(userMsg)

  // parallel round whose results the host appends in the other order
  run reorderedResults =
    init.then(userMsg).then(begin).then(finish(2, Set())).then(hostRunsTools(true))
      .then(begin).then(finish(0, Set())).then(userMsg)

  run b1_compaction_in_turn = compactionBetweenRounds.expect(not(SEEN_MATCHES))
  run b2_stored_reply_in_turn = storedReplyDiffers.expect(not(SEEN_MATCHES))
  run b3_v5_closed_across_turns = parallelOneUntaken.expect(ALL and planNow.mode == Fresh)
  run b3_v6_closed_across_turns = singleUntaken.expect(ALL and planNow.mode == Fresh)
  run b3_in_turn_second_round = untakenThenSecondRound.expect(not(NO_LOST_RESULT) and planNow.mode == Deliver)
  run b3_in_turn_second_round_sent = untakenThenSecondRound.then(begin).expect(not(SEEN_MATCHES))
  run injected_goes_fresh = injectedMidTurn.expect(s.g.fired.contains("fresh") and not(wInjectedMidTurnSameSession))
}

module new4_test {
  import session(DESIGN = 4).* from "./session"


  // break 1: clean T1; T2 parks on a call; DSH compacts (head replaced) between the rounds
  run compactionBetweenRounds =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(compaction(2))
      .then(begin)
  run compactionThenNextTurn = compactionBetweenRounds.then(finish(0, Set())).then(userMsg)

  // break 1 variant: an older entry rewritten (prune / image offload) between the rounds
  run rewriteBetweenRounds =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(rewrite(0))
      .then(begin)
  run rewriteThenNextTurn = rewriteBetweenRounds.then(finish(0, Set())).then(userMsg)

  // break 2: the assistant entry DSH stores differs from what the CLI streamed
  run storedReplyDiffers =
    init.then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(rewrite(1))
      .then(begin)
  run storedReplyThenNextTurn = storedReplyDiffers.then(finish(0, Set())).then(userMsg)

  // break 3, parallel round: parallel round; the CLI answers call 2 itself; the host's result for it is never taken
  run parallelOneUntaken =
    init.then(userMsg).then(begin).then(finish(2, Set(2))).then(hostRunsTools(false))
      .then(begin).then(finish(0, Set())).then(userMsg)

  // break 3, single call: single call the CLI answers itself
  run singleUntaken =
    init.then(userMsg).then(begin).then(finish(1, Set(1))).then(hostRunsTools(false))
      .then(begin).then(finish(0, Set())).then(userMsg)

  // break 3, in-turn half: after the untaken result the turn parks on a second round
  run untakenThenSecondRound =
    init.then(userMsg).then(begin).then(finish(1, Set(1))).then(hostRunsTools(false))
      .then(begin).then(finish(1, Set())).then(hostRunsTools(false))

  // a time sample injected after the results of a parked round
  run injectedMidTurn =
    init.then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(inject)
      .then(begin)
  run injectedThenNextTurn = injectedMidTurn.then(finish(0, Set())).then(userMsg)

  // parallel round whose results the host appends in the other order
  run reorderedResults =
    init.then(userMsg).then(begin).then(finish(2, Set())).then(hostRunsTools(true))
      .then(begin).then(finish(0, Set())).then(userMsg)

  run b1_compaction_fresh = compactionBetweenRounds.expect(ALL and s.fl.mode == Fresh)
  run b1_compaction_then_same = compactionThenNextTurn.expect(ALL and planNow.mode == Push)
  run b1_rewrite_fresh = rewriteBetweenRounds.expect(ALL and s.fl.mode == Fresh)
  run b2_stored_reply_fresh = storedReplyDiffers.expect(ALL and s.fl.mode == Fresh)
  run b3_v5_fresh = parallelOneUntaken.expect(ALL and s.br.tainted and planNow.mode == Fresh)
  run b3_v6_fresh = singleUntaken.expect(ALL and planNow.mode == Fresh)
  run b3_in_turn_fresh = untakenThenSecondRound.expect(ALL and planNow.mode == Fresh)
  run reordered_results_same_session = reorderedResults.expect(ALL and planNow.mode == Push)

  // queue channel. The injected entry is written to the CLI input with the delivery; it
  // enters R only on the replay ack, which comes after the round's results.
  run injected_written_not_recorded = injectedMidTurn.expect(ALL and s.fl.mode == Deliver
    and s.br.awaitAck.length() == 1 and not(inList(s.h[s.h.length() - 1], s.br.rec)))
  run injectedAcked = injectedMidTurn.then(ack(0)).then(finish(0, Set()))
  run injected_same_session = injectedAcked.expect(ALL and wInjectedMidTurnSameSession and not(s.br.tainted)
    and canon(s.br.rec) == canon(s.h))
  run injected_acked_then_push = injectedAcked.then(userMsg).expect(ALL and planNow.mode == Push)
  // acked, then the turn parks on a second round: the next delivery stays in the same session
  run injected_acked_second_round = injectedMidTurn.then(ack(0)).then(finish(1, Set())).then(hostRunsTools(false))
    .expect(ALL and planNow.mode == Deliver)
  // no ack by the next message_start/result: untaken, record deleted, next call fresh
  run injectedUnacked = injectedMidTurn.then(finish(0, Set()))
  run injected_unacked_fresh = injectedUnacked.then(userMsg).expect(ALL and s.br.tainted and planNow.mode == Fresh)
  // ... absorbed later into a request of a turn the bridge does not stream
  run injected_late_absorbed = injectedUnacked.then(lateAbsorb(1, false)).then(userMsg)
    .expect(ALL and planNow.mode == Fresh)
  // written after the turn ended: the CLI runs it as a turn of its own, or never takes it
  run after_turn_new_turn = injectedUnacked.then(lateAbsorb(1, true)).then(userMsg)
    .expect(ALL and ccOf(s, 1).stray and planNow.mode == Fresh)
  run after_turn_lost = injectedUnacked.then(queueLost(1)).then(userMsg).expect(ALL and planNow.mode == Fresh)
  // the CLI answered the round's only call itself, so it was not waiting: the entry is still absorbed
  // (acked) but the result is untaken; record deleted
  run injected_with_own_result = init.then(userMsg).then(begin).then(finish(1, Set(1))).then(hostRunsTools(false))
    .then(inject).then(begin).then(ack(0)).then(finish(0, Set())).then(userMsg)
    .expect(ALL and s.br.tainted and planNow.mode == Fresh)

  // several queued entries in one round
  run severalQueued =
    init.then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(inject).then(inject).then(begin)
  run several_both_acked = severalQueued.then(ack(0)).then(ack(0)).then(finish(0, Set())).then(userMsg)
    .expect(ALL and wSeveralAcked and wInjectedMidTurnSameSession and planNow.mode == Push)
  run several_one_acked = severalQueued.then(ack(0)).then(finish(0, Set())).then(userMsg)
    .expect(ALL and s.br.tainted and planNow.mode == Fresh)
  // the CLI absorbs them out of DSH order: R follows the echoes, so H is no longer R ++ new -> fresh
  run several_out_of_order = severalQueued.then(ack(1)).then(ack(0)).then(finish(0, Set())).then(userMsg)
    .expect(ALL and not(s.br.tainted) and planNow.mode == Fresh)

  // a queued entry during an aborted round
  run abort_with_queue = injectedMidTurn.then(abortFlight(false)).then(userMsg)
    .expect(ALL and wCutWithQueue and planNow.mode == Fresh)
  run abort_after_partial_ack = severalQueued.then(ack(0)).then(abortFlight(true))
    .expect(ALL and wCutWithQueue and planNow.mode == Fresh)
  run host_abort_parked_then_inject = init.then(userMsg).then(begin).then(finish(1, Set())).then(hostAbortParked)
    .then(hostRunsTools(false)).then(inject).expect(ALL and planNow.mode == Fresh)

  // idle: push into the live query; ack comes at the start of the new turn
  run pushAcked = init.then(userMsg).then(begin).then(finish(0, Set())).then(inject).then(userMsg)
    .then(begin).then(ack(0)).then(ack(0)).then(finish(0, Set()))
  run push_acked_same_session = pushAcked.expect(ALL and s.g.fired.contains("push") and not(s.br.tainted)
    and canon(s.br.rec) == canon(s.h))
  // process gone while idle: resume, same ack rule; the resumed process then stays up for the next push
  run resume_after_exit = init.then(userMsg).then(begin).then(finish(0, Set())).then(childExit(1, false))
    .then(userMsg).then(begin).then(ack(0)).then(finish(0, Set())).then(userMsg)
    .expect(ALL and s.g.fired.contains("resume") and not(s.br.tainted) and planNow.mode == Push)
}

module mut8_test {
  import session(DESIGN = 8).* from "./session"

  run injectedMidTurn =
    init.then(userMsg).then(begin).then(finish(1, Set())).then(hostRunsTools(false))
      .then(inject)
      .then(begin)
  // recorded at write: an entry the CLI absorbed after the turn ended, as a turn of its own,
  // leaves R wrong and the next call pushes into a session with a stray turn
  run m8_after_turn_new_turn = injectedMidTurn.then(finish(0, Set())).then(lateAbsorb(1, true)).then(userMsg)
    .expect(not(RECORD_EXACT) and not(NO_STRAY_TURN) and planNow.mode == Push)
  run m8_unacked_pushes_into_queue = injectedMidTurn.then(finish(0, Set())).then(userMsg)
    .expect(not(NO_STRAY_TURN) and planNow.mode == Push)
}

module new9_test {
  import session(DESIGN = 9).* from "./session"

  // the first turn fails: there is no clean reply to rewind to, so the retry starts fresh
  run firstTurnFails = init.then(userMsg).then(begin).then(failRetryable(true)).then(begin)
  run first_turn_retry_fresh = firstTurnFails.expect(ALL and s.fl.mode == Fresh and wFailForgot)

  // a clean turn, then a resumed turn whose prompt CC stored before the request failed
  run resumedTurnFails =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(ack(0)).then(failRetryable(false))
  run retry_rewinds = resumedTurnFails.then(begin).expect(ALL and s.g.last == "rewind")
  run retry_rewinds_after_partial =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(ack(0)).then(failRetryable(true)).then(begin)
      .expect(ALL and s.g.last == "rewind")
  // the request failed before CC echoed the prompt
  run retry_rewinds_unechoed =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(failRetryable(false)).then(begin)
      .expect(ALL and s.g.last == "rewind")
  // two failures in a row, then success: the next turn is a plain resume of the same session
  run twice_then_plain_resume =
    resumedTurnFails.then(begin).then(ack(0)).then(failRetryable(true)).then(begin)
      .then(ack(0)).then(finish(0, Set())).then(userMsg).then(childExit(1, false)).then(begin)
      .expect(ALL and s.g.last == "resume" and s.fl.cc == 1)
  // the host adds runtime context before it asks again
  run retry_with_injected_context =
    resumedTurnFails.then(inject).then(begin).expect(ALL and s.g.last == "rewind")
  // a tool round fails on delivery: the retry rewinds past the call and restates call and result
  run toolRoundFails =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(ack(0)).then(finish(1, Set())).then(hostRunsTools(false))
      .then(begin).then(failRetryable(false))
  run tool_round_retry_rewinds = toolRoundFails.then(begin).expect(ALL and s.g.last == "rewind-tools")
  // compaction between the failure and the retry: the clean prefix is gone
  run compaction_after_failure_fresh =
    resumedTurnFails.then(compaction(2)).then(begin).expect(ALL and s.fl.mode == Fresh)
  // the retry is aborted: the record is untrusted, so the next call starts fresh
  run aborted_retry_fresh =
    resumedTurnFails.then(begin).then(abortFlight(true)).then(userMsg).expect(ALL and planNow.mode == Fresh)
  run restart_after_failure_fresh =
    resumedTurnFails.then(restart(false)).then(begin).expect(ALL and s.fl.mode == Fresh)
  run transcript_lost_after_failure =
    resumedTurnFails.then(transcriptLost(1)).then(begin).expect(ALL and s.g.fired.contains("miss-fallback"))
}

module mut10_test {
  import session(DESIGN = 10).* from "./session"

  // a plain resume keeps the failed turn in the CC session, so its prompt arrives twice
  run m10_plain_resume_duplicates =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(ack(0)).then(failRetryable(false)).then(begin)
      .expect(not(SEEN_MATCHES))
}

module mut11_test {
  import session(DESIGN = 11).* from "./session"

  // the CC session is rewound but the record still counts the failed prompt as seen, so it is lost
  run m11_stale_record_drops_prompt =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(ack(0)).then(failRetryable(false)).then(inject).then(begin)
      .expect(not(SEEN_MATCHES))
}

module mut12_test {
  import session(DESIGN = 12).* from "./session"

  // the rewound request leaves out the call and its result, which the CC session no longer holds
  run m12_partial_restatement_loses_tool_round =
    init.then(userMsg).then(begin).then(finish(0, Set()))
      .then(userMsg).then(begin).then(ack(0)).then(finish(1, Set())).then(hostRunsTools(false))
      .then(begin).then(failRetryable(false)).then(begin)
      .expect(not(SEEN_MATCHES))
}
