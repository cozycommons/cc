#!/usr/bin/env python3
"""Offline add-path replay of trusted, locally captured (args, kwargs) pickle cases.

Use a fixture in a temporary directory, never commit private captured inputs.
Example: PYTHONPATH=backend python scripts/benchmark_add_path.py /tmp/cases.pkl
--reference accepts a saved add_path.py to measure the old algorithm on identical inputs.
No store, network, or production data path is opened by this runner.
"""
import argparse
import importlib.util
import os
import pickle
from pathlib import Path
import tempfile
from time import perf_counter


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('fixture', type=Path, help='Trusted local pickle of [(args, kwargs), ...]')
    parser.add_argument('--budgets', type=int, nargs='+', default=[6000, 120000])
    parser.add_argument('--reference', type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='courtside-add-path-bench-') as runtime:
        os.environ['COURTSIDE_DATA_DIR'] = runtime
        from courtside import add_path
        engine = add_path
        if args.reference:
            spec = importlib.util.spec_from_file_location('courtside.benchmark_reference', args.reference)
            engine = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(engine)
        with args.fixture.open('rb') as source:
            cases = pickle.load(source)
        print('version days adds nodes gain first_step truncated seconds')
        for budget in args.budgets:
            engine.NODE_BUDGET = budget
            for positional, keywords in cases:
                start = perf_counter()
                result = engine.build(*positional, **keywords)
                seconds = perf_counter()-start
                steps = result['plan'].get('path_steps', result['plan']['steps'])
                step = steps[0] if steps else {}
                first = f"{(step.get('add') or {}).get('name', '-')} for {(step.get('drop') or {}).get('name', 'empty')}"
                print(engine.VERSION, len(positional[2]), positional[5]['remaining_matchup'],
                      budget, result['plan']['gain'], repr(first), result['truncated'], f'{seconds:.3f}', flush=True)


if __name__ == '__main__':
    main()
