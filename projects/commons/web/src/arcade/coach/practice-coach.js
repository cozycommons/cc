import {boardOf, columnsOf, createGhostFade, createHintGate, inferLock, moveCells, streakAfter, toPosition} from './coach-rules.js';

const REVIEWED = 5;
const IDLE = {hint: null, guide: null, why: null, review: null, reviewing: false, locks: 0, unavailable: false};

/**
 * Coaches one Practice game. It works out each lock from two spawn events, judges it after the
 * fact, and keeps the game for the review. `showGhosts` draws on the movie, `onChange` gets
 * what the panel shows. `reconnect` starts another worker after a crash.
 */
export function createPracticeCoach({client, reconnect, rank, unaided = false, showGhosts, onChange}) {
  let view = IDLE;
  let live = null, decision = null;
  let locks, streak, gate, fade, closed = false;
  // `game` counts games and `round` reviews, so asking for a review drops no judgment of this game.
  let game = 0, round = 0;
  // The last review of this game that ended, and the rank it was worded for.
  let finished = null;
  const show = change => {
    // Closing fails what is still out, and the next game may already be on the page.
    if (closed) return;
    view = {...view, ...change};
    onChange(view);
  };
  const failed = source => error => {
    if (source === client && error.code === 'Unavailable' && !view.unavailable) {
      show({unavailable: true, hint: null, guide: null});
    }
  };
  const back = source => {
    if (source === client && !source.closed && view.unavailable) show({unavailable: false});
  };
  const answered = async (request, source = client) => {
    try {
      const answer = await request;
      back(source);
      return answer;
    } catch (error) {
      // The engine has to run to refuse a move, so that is an answer too.
      if (!['Unavailable', 'Closed', 'Superseded', 'EngineFailure'].includes(error.code)) back(source);
      throw error;
    }
  };
  // A worker that crashed never answers again. Only a new game or a question from the player starts
  // another, so one that keeps crashing is not started again with every piece.
  function revive() {
    if (!client.closed || !reconnect || closed) return;
    try {
      const next = reconnect();
      client.close();
      client = next;
      client.onFailure?.(failed(client));
    } catch { /* The old one goes on saying that it is unavailable. */ }
  }
  function reset() {
    revive();
    locks = [];
    streak = {combo: -1, b2b: 0};
    gate = createHintGate();
    fade = createGhostFade();
    game += 1;
    round += 1;
    finished = null;
    show({...IDLE, unavailable: view.unavailable});
  }
  const explain = ({state, played, spins}, lane, preset) =>
    answered(client.explainMove({state, played, spins, rank, preset}, lane));

  // A move the engine cannot judge is left out. Only a lost worker ends a review.
  const judged = (lock, preset) => explain(lock, 'review', preset).catch(error => {
    if (['Unavailable', 'Closed'].includes(error.code)) throw error;
    return null;
  });

  function judge(lock) {
    const asked = game;
    explain(lock, 'live').then(report => {
      if (asked !== game) return;
      lock.report = report;
      fade.record(report);
      // The rank may have changed since, and a lower one must not hear the old wording. The pause
      // runs from the lock on screen now, which can be later than the one this judges.
      const hint = report.rank === rank && gate.offer(locks.length, report);
      if (hint) show({hint});
    }, failed(client));
  }
  function guide() {
    if (!live) return;
    const {serial, position} = live;
    if (!fade.opacity(unaided)) {
      // Judging the last lock can still bring the ghosts back, so ask again once it is done.
      showGhosts(serial, []);
      show({guide: null});
      if (unaided) return;
    }
    answered(client.search({state: position, top: 1}, 'ghost')).then(({moves: [best]}) => {
      if (live?.serial !== serial || !best?.line.length || !fade.opacity(unaided)) return;
      const [first, second] = best.line;
      const ghosts = [{kind: 'ghost', piece: first.piece, cells: moveCells(first), n: 1}];
      let text = `${first.hold ? 'Hold, then place' : 'Place'} ${first.piece} on ghost 1.`;
      if (second) {
        const cells = moveCells(second);
        // The second move uses the rows left after the first lock.
        if (boardOf(position).place(ghosts[0].cells).lines) {
          text += ` Next, ${second.hold ? 'hold and ' : ''}place ${second.piece} in ${columnsOf(cells)}.`;
        } else {
          ghosts.push({kind: 'ghost', piece: second.piece, cells, n: 2});
        }
      }
      showGhosts(serial, ghosts);
      show({guide: text});
    }, failed(client));
  }

  client.onFailure?.(failed(client));
  reset();
  return {
    spawn({serial, ...event}) {
      if (view.guide) show({guide: null});
      const seen = toPosition(event);
      if (!seen) {live = null; decision = null; return;}
      if (event.canHold) {
        const lock = decision && inferLock(decision, seen);
        if (lock) {
          const entry = {...lock, state: decision, number: locks.length + 1};
          locks.push(entry);
          streak = streakAfter(streak, {lines: lock.lines, spin: lock.spins[0]});
          show({locks: locks.length, why: null, ...(gate.isFresh(entry.number) ? {} : {hint: null})});
          judge(entry);
        } else if (!event.board.length) reset();
      }
      const position = {...seen, ...streak};
      // After a hold the same decision goes on, so it is judged from before the hold.
      if (event.canHold) decision = position;
      live = {serial, position};
      guide();
    },
    clear() {
      live = null;
      show({guide: null});
    },
    setRank(next) {
      rank = next;
      show({hint: null, why: null});
      // Starting over also drops the answers a running review still waits for.
      if (view.reviewing || finished) this.review();
    },
    setUnaided(next) {
      unaided = next;
      guide();
    },
    /** The player asked, so this ignores the pause between hints. */
    async why() {
      const lock = locks.at(-1);
      if (!lock) return;
      revive();
      const source = client;
      try {
        const report = await explain(lock, 'why');
        if (lock !== locks.at(-1)) return;
        // The rank changed meanwhile, and the player still waits for an answer.
        if (report.rank !== rank) {await this.why(); return;}
        show({why: [report.headline, ...report.bullets.slice(0, 2)].map(({text}) => text)});
      } catch (error) {
        failed(source)(error);
        if (lock === locks.at(-1) && !['Unavailable', 'Closed', 'Superseded'].includes(error.code)) {
          show({why: ['The coach cannot judge this piece.']});
        }
      }
    },
    /**
     * Lists every judged move in order. The deep search judges the costliest ones again. If that
     * fails, the last finished review is shown again, unless it was worded for another rank.
     */
    async review() {
      const asked = ++round;
      revive();
      const source = client;
      show({reviewing: true, review: null});
      try {
        const cached = locks.every(({report}) => report?.estimated_advantage.about_equal);
        for (const lock of locks) {
          if (lock.report) continue;
          const report = await judged(lock);
          // The live judgment may have come first, and a replaced request has none to give.
          lock.report ??= report;
          if (asked !== round) return;
        }
        const moves = locks.filter(({report}) => report).map(lock => ({...lock}));
        const cost = ({report}) => report.estimated_advantage.score_delta;
        const costly = moves.filter(({report}) => !report.estimated_advantage.about_equal).sort((a, b) => cost(b) - cost(a));
        for (const [place, move] of costly.entries()) {
          const report = (place < REVIEWED && await judged(move, 'deep')) || move.report;
          if (asked !== round) return;
          // Only costly moves are explained, so only these need the wording of the rank chosen now.
          move.report = report.rank === rank ? report : await judged(move);
          if (asked !== round) return;
        }
        finished = {rank, review: moves.filter(({report}) => report)};
        show({reviewing: false, review: finished.review});
        // A cached review is useful even while the replacement is still loading the engine.
        if (cached && view.unavailable && !source.closed && await source.ready()) back(source);
      } catch (error) {
        if (asked === round) show({reviewing: false, review: finished?.rank === rank ? finished.review : null});
        failed(source)(error);
      }
    },
    close() {
      closed = true;
      client.close();
    },
  };
}
