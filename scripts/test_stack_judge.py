import importlib.util
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("stack_judge", Path(__file__).with_name("stack-judge.py"))
judge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(judge)


class StackJudgeTests(unittest.TestCase):
    def test_memory_counts_swap_but_not_droppable_disk_cache(self):
        with tempfile.TemporaryDirectory() as name:
            folder = Path(name)
            (folder / "memory.current").write_text(f"{100 * judge.MIB}\n")
            (folder / "memory.swap.current").write_text(f"{30 * judge.MIB}\n")
            (folder / "memory.stat").write_text(
                f"anon {50 * judge.MIB}\nfile {45 * judge.MIB}\ninactive_file {40 * judge.MIB}\n")
            self.assertEqual(judge.sample(folder),
                             {"ram": 60, "swap": 30, "total": 90, "anon": 50, "disk_cache": 45})

    def test_the_table_has_a_column_for_each_candidate(self):
        result = {key: number for number, (_, key) in enumerate(judge.ROWS)}
        table = judge.compare({"a": result, "b": {**result, "settled": 7}}).splitlines()
        self.assertEqual(table[0], "| | a | b |")
        self.assertEqual(table[2], "| RAM + swap after load, MiB | 0 | 7 |")


if __name__ == "__main__":
    unittest.main()
