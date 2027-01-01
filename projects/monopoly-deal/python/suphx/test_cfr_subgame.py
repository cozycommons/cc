"""Unit tests for Gen 3 P5 Classic 2P Neural-Leaf DCFR Subgame Re-Solver.

Run from ``projects/monopoly-deal``::

    /private/tmp/suphx-v2/venv/bin/python -m unittest python.suphx.test_cfr_subgame
"""

from __future__ import annotations

import random
import unittest

from .cfr_subgame_lab import (
    MAX_UNIQUE_LEAVES,
    BoardOutcome,
    BoardWinProbModel,
    ClassicJsnSubgame,
    EffectOutcome,
    ExtensiveGame,
    TerminalLeaf,
    compare_determinized_vs_dcfr,
    compute_exploitability,
    format_benchmark_report,
    make_random_leaf_table,
    prior_from_opponent_radar,
    solve_cfr_plus,
    solve_dcfr,
)


def _dummy_leaf_eval(outcome: BoardOutcome, d_jsn: int) -> float:
    score = 0.50
    if outcome.bomb == EffectOutcome.LANDED:
        score += 0.35
    elif outcome.bomb == EffectOutcome.BLOCKED:
        score -= 0.15
    if outcome.bait == EffectOutcome.LANDED:
        score += 0.10
    score -= 0.04 * outcome.a_jsn_spent
    score -= 0.04 * (d_jsn - outcome.d_jsn_spent)
    return min(max(score, 0.0), 1.0)


class SubgameStructureAndMaskingTest(unittest.TestCase):
    def test_terminal_and_unique_leaf_budget_all_classic_configs(self) -> None:
        max_board_leaves = 0
        max_terminal_leaves = 0
        for a_jsn in (0, 1, 2):
            for plays_left in (1, 2, 3):
                for has_bait in (False, True):
                    sg = ClassicJsnSubgame(
                        a_jsn=a_jsn,
                        plays_left=plays_left,
                        prior=(0.30, 0.40, 0.30),
                        leaf_evaluator=_dummy_leaf_eval,
                        has_bait=has_bait,
                    )
                    sg.game.validate_perfect_recall()
                    self.assertLessEqual(
                        sg.num_unique_board_leaves,
                        MAX_UNIQUE_LEAVES,
                        f"a_jsn={a_jsn}, pl={plays_left}, bait={has_bait}",
                    )
                    self.assertLessEqual(
                        sg.num_unique_terminal_leaves,
                        MAX_UNIQUE_LEAVES,
                        f"a_jsn={a_jsn}, pl={plays_left}, bait={has_bait}",
                    )
                    self.assertLessEqual(
                        sg.num_terminal_nodes,
                        MAX_UNIQUE_LEAVES,
                        f"a_jsn={a_jsn}, pl={plays_left}, bait={has_bait}",
                    )
                    max_board_leaves = max(max_board_leaves, sg.num_unique_board_leaves)
                    max_terminal_leaves = max(
                        max_terminal_leaves, sg.num_unique_terminal_leaves
                    )

        # Worst-case Classic 2P (a_jsn=1, plays_left=3, has_bait=True, d_jsn in {0,1,2}):
        # exactly 14 unique public board leaves and 28 terminal (outcome, d_jsn) leaves.
        self.assertEqual(max_board_leaves, 14)
        self.assertEqual(max_terminal_leaves, 28)

    def test_single_batched_neural_leaf_call_parity(self) -> None:
        calls: list[int] = []

        def batched_eval(leaves: list[TerminalLeaf] | tuple[TerminalLeaf, ...]) -> list[float]:
            calls.append(len(leaves))
            return [_dummy_leaf_eval(leaf.outcome, leaf.d_jsn_orig) for leaf in leaves]

        sg_batched = ClassicJsnSubgame(
            a_jsn=1,
            plays_left=3,
            prior=(0.25, 0.45, 0.30),
            batched_leaf_evaluator=batched_eval,
            has_bait=True,
        )
        sg_scalar = ClassicJsnSubgame(
            a_jsn=1,
            plays_left=3,
            prior=(0.25, 0.45, 0.30),
            leaf_evaluator=_dummy_leaf_eval,
            has_bait=True,
        )

        # Must invoke neural evaluator in ONE single batch with <= 28 leaves.
        self.assertEqual(len(calls), 1)
        self.assertLessEqual(calls[0], MAX_UNIQUE_LEAVES)

        sol_b = sg_batched.solve_dcfr(iterations=200)
        sol_s = sg_scalar.solve_dcfr(iterations=200)
        self.assertAlmostEqual(sol_b.game_value_p0, sol_s.game_value_p0, places=12)
        self.assertAlmostEqual(sol_b.exploitability, sol_s.exploitability, places=12)

    def test_legal_action_masking_d_jsn_zero_cannot_play_jsn(self) -> None:
        sg = ClassicJsnSubgame(
            a_jsn=1,
            plays_left=3,
            prior=(1.0, 0.0, 0.0),
            leaf_evaluator=_dummy_leaf_eval,
            has_bait=True,
        )
        defender_infosets = [m for m in sg.game.infosets if m.player == 1]
        self.assertEqual(defender_infosets, [])
        counter_infosets = [m for m in sg.game.infosets if ":c" in m.key]
        self.assertEqual(counter_infosets, [])

    def test_legal_action_masking_plays_left_zero_cannot_counter(self) -> None:
        # plays_left=1: playing Bomb or Bait consumes the last play -> pl=0, so Attacker
        # CANNOT CounterJSN even with a_jsn=2 and CANNOT play a follow-up Bomb after Bait.
        sg1 = ClassicJsnSubgame(
            a_jsn=2,
            plays_left=1,
            prior=(0.4, 0.6, 0.0),
            leaf_evaluator=_dummy_leaf_eval,
            has_bait=True,
        )
        keys1 = set(sg1.game.key_to_id)
        self.assertFalse(any(":c" in k for k in keys1))
        self.assertFalse(any("post_bait" in k for k in keys1))
        for leaf in sg1.terminal_leaves:
            self.assertEqual(leaf.outcome.a_jsn_spent, 0)
            self.assertGreaterEqual(leaf.outcome.plays_left_rem, 0)

        # plays_left=2, a_jsn=1: immediate Bomb leaves pl=1 (CounterJSN legal!),
        # whereas Bait -> FireBomb leaves pl=0 (post-bait CounterJSN ILLEGAL!).
        sg2 = ClassicJsnSubgame(
            a_jsn=1,
            plays_left=2,
            prior=(0.3, 0.4, 0.3),
            leaf_evaluator=_dummy_leaf_eval,
            has_bait=True,
        )
        keys2 = set(sg2.game.key_to_id)
        self.assertIn("A:bomb_imm:c1", keys2)
        self.assertIn("A:post_bait:accepted", keys2)
        self.assertIn("A:post_bait:jsned", keys2)
        self.assertNotIn("A:bait_acc_bomb:c1", keys2)
        self.assertNotIn("A:bait_jsn_bomb:c1", keys2)

    def test_legal_action_masking_a_jsn_zero_no_bait_and_classic_3jsn_cap(self) -> None:
        # a_jsn=0 -> never allowed to CounterJSN.
        sg_no_ajsn = ClassicJsnSubgame(
            a_jsn=0,
            plays_left=3,
            prior=(0.2, 0.5, 0.3),
            leaf_evaluator=_dummy_leaf_eval,
            has_bait=True,
        )
        self.assertFalse(any(":c" in k for k in sg_no_ajsn.game.key_to_id))

        # has_bait=False -> root has only {FireBombNow, Hold}.
        sg_no_bait = ClassicJsnSubgame(
            a_jsn=1,
            plays_left=3,
            prior=(0.3, 0.4, 0.3),
            leaf_evaluator=_dummy_leaf_eval,
            has_bait=False,
        )
        self.assertEqual(sg_no_bait.legal_root_actions, ("FireBombNow", "Hold"))
        self.assertEqual(
            sg_no_bait.game.infosets[sg_no_bait.game.key_to_id["A:root"]].actions,
            ("FireBombNow", "Hold"),
        )
        self.assertFalse(any("bait" in k for k in sg_no_bait.game.key_to_id))

        # Classic 3-JSN conservation: a_jsn=2 => d_jsn=2 is physically impossible.
        sg_a2 = ClassicJsnSubgame(
            a_jsn=2,
            plays_left=3,
            prior=(0.2, 0.5, 0.3),
            leaf_evaluator=_dummy_leaf_eval,
            has_bait=True,
        )
        self.assertAlmostEqual(sg_a2.effective_prior[2], 0.0, places=12)
        self.assertAlmostEqual(sum(sg_a2.effective_prior), 1.0, places=12)
        self.assertFalse(any(k.startswith("D2:") for k in sg_a2.game.key_to_id))

    def test_prior_from_opponent_radar_parity(self) -> None:
        p0, p1, p2 = prior_from_opponent_radar(jsn=0.65, two_plus_jsn=0.18, a_jsn=1)
        self.assertAlmostEqual(p0, 0.35, places=9)
        self.assertAlmostEqual(p1, 0.47, places=9)
        self.assertAlmostEqual(p2, 0.18, places=9)
        self.assertAlmostEqual(p0 + p1 + p2, 1.0, places=12)

        # When a_jsn=2 in Classic, two_plus_jsn is zeroed and renormalized cleanly.
        q0, q1, q2 = prior_from_opponent_radar(jsn=0.60, two_plus_jsn=0.20, a_jsn=2)
        self.assertEqual(q2, 0.0)
        self.assertAlmostEqual(q0 + q1, 1.0, places=12)
        self.assertAlmostEqual(q0, 0.40, places=9)
        self.assertAlmostEqual(q1, 0.60, places=9)


class SolverConvergenceAndExactNashTest(unittest.TestCase):
    def test_dcfr_exploitability_under_1e4_across_20_randomized_zero_sum_tables(self) -> None:
        rng = random.Random(2026)
        configs = [
            (0, 2, (0.40, 0.40, 0.20), True),
            (0, 3, (0.30, 0.50, 0.20), True),
            (1, 2, (0.35, 0.40, 0.25), True),
            (1, 3, (0.20, 0.45, 0.35), True),
            (2, 3, (0.45, 0.55, 0.00), True),
        ]
        max_dcfr_exp = 0.0
        for idx in range(20):
            a_jsn, pl, prior, has_bait = configs[idx % len(configs)]
            sg = make_random_leaf_table(
                rng,
                a_jsn=a_jsn,
                plays_left=pl,
                prior=prior,
                has_bait=has_bait,
                low=0.0,
                high=1.0,
            )
            dcfr = sg.solve_dcfr(iterations=200)
            cfr_plus = sg.solve_cfr_plus(iterations=200)
            max_dcfr_exp = max(max_dcfr_exp, dcfr.exploitability)

            self.assertLess(
                dcfr.exploitability,
                1e-4,
                f"Random table #{idx} cfg={(a_jsn, pl)} DCFR exp={dcfr.exploitability:.3e} >= 1e-4",
            )
            self.assertLess(
                cfr_plus.exploitability,
                1e-3,
                f"Random table #{idx} CFR+ exp={cfr_plus.exploitability:.3e} >= 1e-3",
            )
            # Verify every infoset strategy is a valid probability distribution.
            for strat in dcfr.strategies:
                self.assertAlmostEqual(sum(strat), 1.0, places=9)
                self.assertTrue(all(-1e-12 <= p <= 1.0 + 1e-12 for p in strat))

            # Verify exploitability report identities.
            rep = compute_exploitability(sg.game, dcfr.strategies)
            self.assertAlmostEqual(rep.exploitability, 0.5 * rep.nash_conv, places=12)
            self.assertAlmostEqual(
                rep.nash_conv, rep.attacker_regret + rep.defender_regret, places=9
            )

        self.assertLess(max_dcfr_exp, 1e-4)

    def test_dcfr_exploitability_under_1e4_across_20_randomized_endgame_boards(self) -> None:
        rng = random.Random(77)
        for idx in range(20):
            hold_wp = rng.uniform(0.35, 0.65)
            model = BoardWinProbModel(
                hold_wp=hold_wp,
                bomb_landed_wp=rng.uniform(0.80, 0.98),
                bomb_blocked_wp=rng.uniform(0.20, hold_wp),
                bait_landed_hold_wp=rng.uniform(hold_wp, 0.78),
                bait_blocked_hold_wp=rng.uniform(0.30, hold_wp + 0.05),
                bait_and_bomb_landed_wp=rng.uniform(0.88, 0.99),
                bait_landed_bomb_blocked_wp=rng.uniform(0.22, 0.52),
                bait_blocked_bomb_landed_wp=rng.uniform(0.78, 0.96),
                bait_blocked_bomb_blocked_wp=rng.uniform(0.18, 0.45),
                a_jsn_spent_penalty=rng.uniform(0.03, 0.16),
                d_jsn_rem_penalty=rng.uniform(0.02, 0.09),
                extra_play_bonus=rng.uniform(0.005, 0.025),
            )
            p0 = rng.uniform(0.05, 0.75)
            p1 = rng.uniform(0.10, 0.70)
            p2 = rng.uniform(0.05, 0.50)
            a_jsn = idx % 3
            pl = 2 + (idx % 2)
            sg = ClassicJsnSubgame(
                a_jsn=a_jsn,
                plays_left=pl,
                prior=(p0, p1, p2),
                leaf_evaluator=model,
                has_bait=True,
            )
            dcfr = sg.solve_dcfr(iterations=200)
            self.assertLess(
                dcfr.exploitability,
                1e-4,
                f"Endgame board #{idx} DCFR exp={dcfr.exploitability:.3e} >= 1e-4",
            )

    def test_exact_nash_matching_pennies(self) -> None:
        g = ExtensiveGame()
        hh = g.add_terminal(1.0)
        ht = g.add_terminal(-1.0)
        th = g.add_terminal(-1.0)
        tt = g.add_terminal(1.0)
        p1_h = g.add_decision(1, "P1", ("H", "T"), (hh, ht))
        p1_t = g.add_decision(1, "P1", ("H", "T"), (th, tt))
        g.root = g.add_decision(0, "P0", ("H", "T"), (p1_h, p1_t))

        sol = solve_dcfr(g, iterations=200)
        self.assertLess(sol.exploitability, 1e-4)
        self.assertAlmostEqual(sol.prob("P0", "H"), 0.5, places=3)
        self.assertAlmostEqual(sol.prob("P1", "H"), 0.5, places=3)
        self.assertAlmostEqual(sol.game_value_p0, 0.0, places=3)

        sol_plus = solve_cfr_plus(g, iterations=200)
        self.assertLess(sol_plus.exploitability, 1e-3)

    def test_exact_nash_asymmetric_bait_matrix_game(self) -> None:
        # 2x2 zero-sum game: [[0.8, 0.2], [0.4, 0.7]]
        # Analytical Nash: p* = (1/3, 2/3), q* = (5/9, 4/9), v* = 8/15.
        g = ExtensiveGame()
        n00 = g.add_terminal(0.8)
        n01 = g.add_terminal(0.2)
        n10 = g.add_terminal(0.4)
        n11 = g.add_terminal(0.7)
        d0 = g.add_decision(1, "D", ("Accept", "JSN"), (n00, n01))
        d1 = g.add_decision(1, "D", ("Accept", "JSN"), (n10, n11))
        g.root = g.add_decision(0, "A", ("Bomb", "Bait"), (d0, d1))

        sol = solve_dcfr(g, iterations=200)
        self.assertLess(sol.exploitability, 1e-4)
        self.assertAlmostEqual(sol.prob("A", "Bomb"), 1.0 / 3.0, delta=2e-3)
        self.assertAlmostEqual(sol.prob("D", "Accept"), 5.0 / 9.0, delta=2e-3)
        self.assertAlmostEqual(sol.game_value_p0, 8.0 / 15.0, delta=1e-3)

    def test_exact_nash_extensive_bluff_bait_toy_game(self) -> None:
        # Classic extensive-form Bluff/Bait game scaled to win probabilities [0, 1]
        # (affine transform 0.5 + 0.25*u of half-street Bomb-vs-Bluff):
        # Nature deals Bomb (0.5) or Bluff (0.5).
        # Bomb:  Check -> 0.75; Bet -> P1 {Fold -> 0.75, Call -> 1.00}
        # Bluff: Check -> 0.25; Bet -> P1 {Fold -> 0.75, Call -> 0.00}
        # Exact analytical Nash:
        #   P(Bet | Bomb)  = 1.0
        #   P(Bet | Bluff) = 1/3
        #   P(Call | Bet)  = 2/3
        #   Game value v*  = 0.5 + 1/12 = 7/12
        g = ExtensiveGame()
        bomb_chk = g.add_terminal(0.75)
        bomb_fold = g.add_terminal(0.75)
        bomb_call = g.add_terminal(1.00)
        d_on_bomb = g.add_decision(1, "D:on_bet", ("Fold", "Call"), (bomb_fold, bomb_call))
        a_bomb = g.add_decision(0, "A:bomb", ("Check", "Bet"), (bomb_chk, d_on_bomb))

        bluff_chk = g.add_terminal(0.25)
        bluff_fold = g.add_terminal(0.75)
        bluff_call = g.add_terminal(0.00)
        d_on_bluff = g.add_decision(1, "D:on_bet", ("Fold", "Call"), (bluff_fold, bluff_call))
        a_bluff = g.add_decision(0, "A:bluff", ("Check", "Bet"), (bluff_chk, d_on_bluff))

        g.root = g.add_chance((a_bomb, a_bluff), (0.5, 0.5))
        g.validate_perfect_recall()

        sol = solve_dcfr(g, iterations=200)
        self.assertLess(sol.exploitability, 1e-4)
        self.assertAlmostEqual(sol.prob("A:bomb", "Bet"), 1.0, delta=1e-3)
        self.assertAlmostEqual(sol.prob("A:bluff", "Bet"), 1.0 / 3.0, delta=3e-3)
        self.assertAlmostEqual(sol.prob("D:on_bet", "Call"), 2.0 / 3.0, delta=3e-3)
        self.assertAlmostEqual(sol.game_value_p0, 7.0 / 12.0, delta=1e-3)

        # Verify plain non-predictive DCFR also converges cleanly.
        sol_plain = solve_dcfr(g, iterations=500, predictive=False)
        self.assertLess(sol_plain.exploitability, 2e-4)

    def test_exact_nash_inside_classic_jsn_subgame(self) -> None:
        # Construct a ClassicJsnSubgame (a_jsn=0, plays_left=2, prior=(0, 0.5, 0.5))
        # where FireBaitFirst dominates root, D2 always JSNs Bait (and blocks Bomb),
        # and (D1:bait:r1, A:post_bait:jsned) forms an exact analytical 2x2 mixed Nash:
        #   - If D1 Accepts Bait: A holds Bomb for 0.70 (vs FireBomb -> D1 JSNs -> 0.20)
        #   - If D1 JSNs Bait:
        #       * A HoldBomb: d=1 -> 0.40, d=2 -> 0.50
        #       * A FireBomb: d=1 -> 0.90, d=2 -> 0.20
        # Analytical equilibrium:
        #   - Make D1 indifferent between Accept (0.70) and PlayJSN (0.40*(1-p) + 0.90*p):
        #       0.40 + 0.50*p = 0.70  =>  p* = P(FireBomb | jsned) = 0.60
        #   - Make A indifferent at A:post_bait:jsned between HoldBomb and FireBomb
        #     given D2 always JSNs (weight 0.5) and D1 JSNs with prob q (weight 0.5*q):
        #       0.5*q*0.40 + 0.5*0.50 = 0.5*q*0.90 + 0.5*0.20
        #       0.25*q = 0.15  =>  q* = P(PlayJSN | D1, bait) = 0.60
        #   - Exact game value v* = 0.5 * 0.70 + 0.5 * (0.40*0.50 + 0.60*0.20)
        #                        = 0.35 + 0.5 * 0.32 = 0.51!
        def analytical_eval(outcome: BoardOutcome, d_jsn: int) -> float:
            if outcome.bait == EffectOutcome.NOT_PLAYED:
                return 0.10  # Hold and FireBombNow dominated
            if outcome.bait == EffectOutcome.LANDED:
                if outcome.bomb == EffectOutcome.NOT_PLAYED:
                    return 0.70 if d_jsn == 1 else 0.75
                return 0.20
            # Bait blocked:
            if outcome.bomb == EffectOutcome.NOT_PLAYED:
                return 0.40 if d_jsn == 1 else 0.50
            if outcome.bomb == EffectOutcome.LANDED:
                return 0.90  # d_jsn == 1, d_rem == 0
            return 0.20  # d_jsn == 2, Bomb blocked

        sg = ClassicJsnSubgame(
            a_jsn=0,
            plays_left=2,
            prior=(0.0, 0.5, 0.5),
            leaf_evaluator=analytical_eval,
            has_bait=True,
        )
        sol = sg.solve_dcfr(iterations=200)
        self.assertLess(sol.exploitability, 1e-4)
        self.assertAlmostEqual(sol.prob("A:root", "FireBaitFirst"), 1.0, delta=1e-3)
        self.assertAlmostEqual(sol.prob("A:post_bait:jsned", "FireBomb"), 0.60, delta=4e-3)
        self.assertAlmostEqual(sol.prob("D1:bait:r1", "PlayJSN"), 0.60, delta=4e-3)
        self.assertAlmostEqual(sol.prob("D2:bait:r1", "PlayJSN"), 1.0, delta=1e-3)
        self.assertAlmostEqual(sol.game_value_p0, 0.51, delta=1e-3)


class DeterminizedFusionBenchmarkTest(unittest.TestCase):
    def test_dcfr_beats_determinized_fusion_across_classic_regimes(self) -> None:
        summary = compare_determinized_vs_dcfr(iterations=200)
        by_name = {r.name: r for r in summary.regimes}

        self.assertEqual(len(summary.regimes), 6)
        self.assertLess(summary.max_dcfr_exploitability, 1e-4)
        self.assertLessEqual(summary.max_unique_board_leaves, MAX_UNIQUE_LEAVES)
        self.assertLessEqual(summary.max_terminal_leaves, MAX_UNIQUE_LEAVES)

        # Positive mean EV advantage over determinized strategy fusion against BOTH
        # best-responding Defender AND realistic Bayesian Defender!
        self.assertGreater(summary.mean_ev_gain_vs_br_pp, 3.0)
        self.assertGreater(summary.mean_ev_gain_vs_bayesian_def_pp, 2.0)

        # Individual strategy-fusion regimes must show clear positive EV gain.
        for key in (
            "1-JSN bait",
            "double-JSN duel",
            "0-plays-left uncounterable bomb (post-bait)",
            "low JSN prior",
        ):
            r = by_name[key]
            self.assertGreater(
                r.ev_gain_vs_br_pp,
                2.0,
                f"Expected >2.0 pp gain vs BR on {key}, got {r.ev_gain_vs_br_pp:+.2f} pp",
            )
            self.assertGreater(
                r.ev_gain_vs_bayesian_def_pp,
                2.0,
                f"Expected >2.0 pp gain vs Bayesian Defender on {key}, got {r.ev_gain_vs_bayesian_def_pp:+.2f} pp",
            )

        # High JSN prior: PIMC gets exploited by BR Defender (mixed equilibrium).
        self.assertGreater(by_name["high JSN prior"].ev_gain_vs_br_pp, 1.0)

        # Low vs high JSN prior must shift DCFR root strategy from Bomb -> Bait/Hold.
        self.assertGreater(
            by_name["low JSN prior"].dcfr_root_probs["FireBombNow"],
            by_name["high JSN prior"].dcfr_root_probs["FireBombNow"] + 0.5,
        )

        # On a 1-play turn (plays_left=1), no sequential Attacker decision exists -> 0 fusion gap.
        one_play = by_name["0-plays-left uncounterable bomb (1-play turn)"]
        self.assertAlmostEqual(one_play.ev_gain_vs_br_pp, 0.0, delta=0.05)

        # Never worse than determinized search against a Best-Responding Defender (up to 1e-4 tol).
        for r in summary.regimes:
            self.assertGreaterEqual(r.ev_gain_vs_br_pp, -0.02)

        report = format_benchmark_report(summary)
        self.assertIn("1-JSN bait", report)
        self.assertIn("double-JSN duel", report)


if __name__ == "__main__":
    unittest.main()
