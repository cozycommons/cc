import unittest

import alpha_forks


def act(card, kind, targets=()):
    return {"card": card, "class": kind, "targets": list(targets), "label": card or kind}


def row(*acts, plays=1):
    seat = {"sets": [], "full_sets": 0, "bank": 0, "bank_cards": []}
    position = {"hand": [], "plays_left": plays, "owed": 0, "seats": [seat, seat]}
    return {"ruleset": "no_mercy", "topic": "main", "seat": 0, "effect": None, "position": position, "acts": acts}


class GoAgainTest(unittest.TestCase):
    PLAY = act("Go Again", "play an action card")
    BANK = act("Go Again", "bank an action card")
    END = act(None, "end the turn")

    def test_a4_compares_go_again_with_a_move_that_keeps_it(self):
        a4 = alpha_forks.BY_ID["A4"]
        self.assertEqual(alpha_forks.sides(a4, row(self.PLAY, self.BANK, self.END)), [0, 2])
        self.assertEqual(alpha_forks.sides(a4, row(self.BANK, self.END, self.PLAY)), [2, 1])
        self.assertIsNone(alpha_forks.sides(a4, row(self.PLAY, self.BANK)))
        self.assertIsNone(alpha_forks.sides(a4, row(self.PLAY, self.END, plays=2)))

    def test_banking_other_cards_stays_quiet(self):
        cash = act("$2M Cash", "bank money")
        self.assertTrue(alpha_forks.quiet(None, cash))
        self.assertFalse(alpha_forks.quiet(None, act("Tough Luck", "bank an action card")))


if __name__ == "__main__":
    unittest.main()
