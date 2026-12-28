import {createGhostFade, createHintGate, inferLock, moveCells, streakAfter, toPosition} from './coach-rules.js';

const REVIEWED = 5;
const IDLE = {hint: null, guide: null, why: null, review: null, reviewing: false, locks: 0, unavailable: false};

/**
 * Coaches one Practice game. It works out each lock from two spawn events, judges it after the
 * fact, and keeps the game for the review. `showGhosts` draws on the movie, `onChange` gets
 * what the panel shows.
 */
export function createPracticeCoach({client, rank, unaided = false, showGhosts, onChange}) {
  let view = IDLE;
  let live = null, decision = null;
  let locks, streak, gate, fade, round = 0;
  const show = change => {
    view = {...view, ...change};
    onChange(view);
  };
  const failed = error => {
    if (error.code === 'Unavailable') show({unavailable: true, hint: null, guide: null});
  };
  // The engine loads again after a failure, so any answer means it is back.
  const answered = async request => {
    const answer = await request;
    if (view.unavailable) show({unavailable: false});
    return answer;
  };
  function reset() {
    locks = [];
    streak = {combo: -1, b2b: 0};
    gate = createHintGate();
    fade = createGhostFade();
    round += 1;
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
    const asked = round;
    explain(lock, 'live').then(report => {
      if (asked !== round) return;
      lock.report = report;
      fade.record(report);
      // The rank may have changed since, and a lower one must not hear the old wording. The pause
      // runs from the lock on screen now, which can be later than the one this judges.
      const hint = report.rank === rank && gate.offer(locks.length, report);
      if (hint) show({hint});
    }, failed);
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
      if (live?.serial !== serial || !best || !fade.opacity(unaided)) return;
      showGhosts(serial, best.line.slice(0, 2).map((move, index) =>
        ({kind: 'ghost', piece: move.piece, cells: moveCells(move), n: index + 1})));
      show({guide: `${best.line[0].hold ? 'Hold, then place' : 'Place'} ${best.line[0].piece} on ghost 1.`});
    }, failed);
  }

  reset();
  return {
    spawn({serial, ...event}) {
      const seen = toPosition(event);
      if (!seen) {live = null; decision = null; return;}
      if (event.canHold && decision) {
        const lock = inferLock(decision, seen);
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
      if (view.reviewing || view.review) this.review();
    },
    setUnaided(next) {
      unaided = next;
      guide();
    },
    /** The player asked, so this ignores the pause between hints. */
    async why() {
      const lock = locks.at(-1);
      if (!lock) return;
      try {
        const report = await explain(lock, 'why');
        if (lock === locks.at(-1) && report.rank === rank) show({why: [report.headline, ...report.bullets.slice(0, 2)].map(({text}) => text)});
      } catch (error) {failed(error);}
    },
    /** Judges the costliest moves again with the deep search and keeps those that still differ. */
    async review() {
      const asked = ++round;
      show({reviewing: true, review: null});
      try {
        for (const lock of locks) {
          lock.report ??= await judged(lock);
          if (asked !== round) return;
        }
        const matters = ({report}) => report && !report.estimated_advantage.about_equal;
        const cost = ({report}) => report.estimated_advantage.score_delta;
        const worst = locks.filter(matters).sort((a, b) => cost(b) - cost(a)).slice(0, REVIEWED);
        const moments = [];
        for (const lock of worst) {
          moments.push({...lock, report: await judged(lock, 'deep')});
          if (asked !== round) return;
        }
        show({reviewing: false, review: moments.filter(matters).sort((a, b) => cost(b) - cost(a))});
      } catch (error) {
        if (asked === round) show({reviewing: false});
        failed(error);
      }
    },
    close: () => client.close(),
  };
}
